<#
.SYNOPSIS
  Reimporta un workflow del repo en n8n y lo vuelve a publicar con las mismas reglas que bootstrap.ps1 (#367).

.DESCRIPTION
  n8n import:workflow a secas DESPUBLICA el workflow que importa, y n8n 2.x solo deja llamar a sub-workflows
  publicados: un 08, 09, 10 o 13 reimportado asi deja de funcionar sin avisar. Este script:
    1. Comprueba el archivo (existe y es el JSON de un workflow con id) antes de tocar n8n.
    2. Lo importa con n8n import:workflow. Con el mismo id sobrescribe el de n8n, incluidos los cambios hechos en la
       UI: exportalos antes si quieres conservarlos.
    3. Lo publica con scripts\publicar-workflows.ps1 -Ids <id>, las reglas del bootstrap: 02, 03, 05, 08, 09 y
       14 siempre; 10 solo si tika responde; 13 solo si clamav-rest responde; el resto queda sin publicar y avisa de
       como publicarlo desde la UI. Con 01, 02, 08 o 09 ejecuta modo-estricto.ps1 -Activar -SiProcede, que nunca
       desactiva el modo estricto.
    4. Reinicia n8n, como bootstrap.ps1, para que los triggers y schedules tomen el estado nuevo, y espera a que
       responda. -SinReiniciar lo evita.
  Es idempotente: reimportar el mismo archivo deja el mismo resultado.

.PARAMETER Path
  Archivo del workflow, por ejemplo workflows\08-guardar-adjuntos.json (relativo a la carpeta actual o al repo).

.PARAMETER EsperaSeg
  Segundos maximos esperando a tika o clamav-rest antes de publicar 10 o 13 (0 a 300; por defecto 60).

.PARAMETER SinReiniciar
  No reinicia n8n. Los triggers y schedules no toman el estado nuevo hasta el siguiente reinicio.

.PARAMETER Container
  Nombre de un contenedor de n8n (docker exec) en lugar del servicio n8n de docker compose. Para pruebas.

.PARAMETER PostgresContainer
  Nombre de un contenedor de Postgres para modo-estricto.ps1 en lugar del servicio postgres. Para pruebas.

.EXAMPLE
  .\scripts\importar-workflow.ps1 workflows\08-guardar-adjuntos.json
#>
param(
    [Parameter(Mandatory = $true, Position = 0)][string]$Path,
    [ValidateRange(0, 300)][int]$EsperaSeg = 60,
    [switch]$SinReiniciar,
    [string]$Container,
    [string]$PostgresContainer
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

$archivo = $null
foreach ($candidato in @($Path, (Join-Path (Get-Location) $Path), (Join-Path $root $Path))) {
    if ([IO.Path]::IsPathRooted($candidato) -and (Test-Path -LiteralPath $candidato -PathType Leaf)) { $archivo = $candidato; break }
}
if (-not $archivo) { throw "No existe el archivo $Path. No se ha tocado n8n." }
try {
    $wf = [IO.File]::ReadAllText($archivo, [Text.Encoding]::UTF8) | ConvertFrom-Json
} catch {
    throw "$Path no es un JSON valido ($($_.Exception.Message)). No se ha tocado n8n."
}
if (-not ($wf.id -is [string] -and $wf.id -cmatch '^[A-Za-z0-9]{16}$' -and @($wf.nodes).Count)) {
    throw "$Path no es un workflow de n8n con id de 16 caracteres. No se ha tocado n8n."
}
$id = $wf.id

function Invoke-Docker([string[]]$Cmd) {
    # Con Stop, PowerShell 5.1 convierte en error la primera linea de stderr del comando nativo.
    $ErrorActionPreference = 'Continue'
    Push-Location $root
    try { $out = & docker @Cmd 2>&1 } finally { Pop-Location }
    [pscustomobject]@{ Code = $LASTEXITCODE; Out = ("$($out -join ' ')").Trim() }
}
function Get-Exec([switch]$Root) {
    $usuario = if ($Root) { @('-u', 'root') } else { @() }
    if ($Container) { @('exec') + $usuario + @($Container) } else { @('compose', 'exec', '-T') + $usuario + @('n8n') }
}

$tmp = "/tmp/importar-$id.json"
$cp = if ($Container) { Invoke-Docker @('cp', $archivo, "${Container}:$tmp") } else { Invoke-Docker @('compose', 'cp', $archivo, "n8n:$tmp") }
if ($cp.Code -ne 0) { throw "No se pudo copiar $Path al contenedor de n8n: $($cp.Out)" }
try {
    $imp = Invoke-Docker ((Get-Exec) + @('n8n', 'import:workflow', "--input=$tmp"))
    if ($imp.Code -ne 0) { throw "Fallo la importacion de ${id}: $($imp.Out)" }
} finally {
    Invoke-Docker ((Get-Exec -Root) + @('rm', '-f', $tmp)) | Out-Null
}
Write-Host "$($wf.name) ($id) importado desde $Path. n8n import:workflow lo deja sin publicar: se publica con las reglas del bootstrap."

$pub = @{ Ids = @($id); EsperaSeg = $EsperaSeg }
if ($Container) { $pub.Container = $Container }
if ($PostgresContainer) { $pub.PostgresContainer = $PostgresContainer }
& (Join-Path $PSScriptRoot 'publicar-workflows.ps1') @pub

if ($SinReiniciar) {
    Write-Warning 'n8n sin reiniciar (-SinReiniciar): los triggers y schedules no toman el estado nuevo hasta el siguiente reinicio (docker compose restart n8n).'
    return
}
Write-Host 'Reiniciando n8n para que los triggers y schedules tomen el estado nuevo, como bootstrap.ps1...'
$r = if ($Container) { Invoke-Docker @('restart', $Container) } else { Invoke-Docker @('compose', 'restart', 'n8n') }
if ($r.Code -ne 0) { throw "Fallo el reinicio de n8n: $($r.Out)" }
$salud = "fetch('http://localhost:5678/healthz').then(r=>process.exit(r.status===200?0:1)).catch(()=>process.exit(1))"
$deadline = (Get-Date).AddMinutes(3)
do {
    Start-Sleep -Seconds 3
    $h = Invoke-Docker ((Get-Exec) + @('node', '-e', $salud))
} until ($h.Code -eq 0 -or (Get-Date) -gt $deadline)
if ($h.Code -ne 0) { throw 'n8n no respondio en 3 minutos tras el reinicio. Revisa: docker compose logs n8n' }
Write-Host 'n8n reiniciado y respondiendo.'
