<#
.SYNOPSIS
  Reimporta en n8n un workflow de Gmail ya configurado (el 00 o el de una cuenta extra) con la version del repo,
  conservando su cuenta, su credencial de Gmail y el punto de lectura del trigger (#796, #797).

.DESCRIPTION
  El 00 del repo lleva una direccion de ejemplo y ninguna credencial: importarlo a secas dejaria la cuenta real sin
  configurar. Este script:
    1. Exporta de n8n el workflow con ese id (a un archivo temporal).
    2. Con scripts/parchear-workflow-gmail.js copia al JSON del repo la direccion de "Cuenta: Gmail" y de
       "04 - Por cuenta", la credencial de Gmail de los nodos que la usan y el staticData (punto de lectura del
       trigger y de los schedules). No imprime la direccion ni la credencial.
    3. Lo importa (n8n import:workflow lo deja sin publicar), lo publica y reinicia n8n para que los triggers tomen
       el estado nuevo. Borra los temporales (en Windows y en el contenedor) aunque algo falle.
  Importar sobrescribe los cambios hechos en la UI sobre ese workflow.

.PARAMETER Id
  Id del workflow en n8n (por defecto mhGmailCompleto0, el 00 principal). Con un id mhOutlookCta000N (#893), la cuenta
  Outlook: conserva su direccion, su tipo (personal o m365), su credencial Microsoft Outlook OAuth2 y su staticData
  (scripts/parchear-workflow-outlook.js).

.PARAMETER Path
  JSON del repo (por defecto workflows\00-mailhub-gmail-completo.json; para una cuenta extra,
  workflows\00-mailhub-gmail-cuenta.json, y para una cuenta Outlook, workflows\00-mailhub-outlook-cuenta.json; el id y
  el nombre se toman del exportado).

.PARAMETER SinReiniciar
  No reinicia n8n.

.PARAMETER ViaApi
  Sin reiniciar nada (#904): en lugar de import:workflow, publish:workflow y el reinicio, actualiza el workflow con la
  API publica de n8n del propio servidor (PUT /api/v1/workflows/{id} y POST .../activate), que vuelve a registrar sus
  triggers y schedules al momento. No manda el staticData: el servidor conserva el punto de lectura actual. Necesita
  una API key de n8n (Settings > n8n API) en el archivo -ClaveApi, fuera del repo; nunca se imprime ni pasa por la
  linea de comandos.

.PARAMETER ClaveApi
  Archivo con la API key de n8n para -ViaApi (por defecto C:\Code\Davi\n8n-api-key.txt).

.EXAMPLE
  .\scripts\actualizar-00.ps1
#>
param(
    [ValidatePattern('^[A-Za-z0-9]{16}$')][string]$Id = 'mhGmailCompleto0',
    [string]$Path,
    [switch]$SinReiniciar,
    [switch]$ViaApi,
    [string]$ClaveApi = 'C:\Code\Davi\n8n-api-key.txt'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$outlook = $Id -match '^mhOutlookCta[0-9]{4}$'
if (-not $Path) {
    $Path = if ($Id -eq 'mhGmailCompleto0') { 'workflows\00-mailhub-gmail-completo.json' }
            elseif ($outlook) { 'workflows\00-mailhub-outlook-cuenta.json' }
            else { 'workflows\00-mailhub-gmail-cuenta.json' }
}
$parcheador = if ($outlook) { 'parchear-workflow-outlook.js' } else { 'parchear-workflow-gmail.js' }
$archivo = if ([IO.Path]::IsPathRooted($Path)) { $Path } else { Join-Path $root $Path }
if (-not (Test-Path -LiteralPath $archivo -PathType Leaf)) { throw "No existe $Path. No se ha tocado n8n." }
if ($ViaApi -and -not (Test-Path -LiteralPath $ClaveApi -PathType Leaf)) {
    throw "Falta la API key de n8n en $ClaveApi (Settings > n8n API > Create an API key). No se ha tocado n8n."
}

function Invoke-Docker([string[]]$Cmd) {
    $ErrorActionPreference = 'Continue'
    Push-Location $root
    try { $out = & docker @Cmd 2>&1 } finally { Pop-Location }
    [pscustomobject]@{ Code = $LASTEXITCODE; Out = ("$($out -join ' ')").Trim() }
}

$tag = [guid]::NewGuid().ToString('N').Substring(0, 10)
$exportado = Join-Path ([IO.Path]::GetTempPath()) "mailhub-exp-$tag.json"
$parcheado = Join-Path ([IO.Path]::GetTempPath()) "mailhub-imp-$tag.json"
$remoto = "/tmp/mailhub-$tag.json"
$remotoJs = "/tmp/mailhub-api-$tag.js"
$remotoClave = "/tmp/mailhub-clave-$tag.txt"
$nuevo = $null
try {
    $r = Invoke-Docker @('compose', 'exec', '-T', 'n8n', 'n8n', 'export:workflow', "--id=$Id", "--output=$remoto")
    if ($r.Code -ne 0) { throw "No se pudo exportar $Id de n8n (existe?). No se ha tocado nada." }
    $r = Invoke-Docker @('compose', 'cp', "n8n:$remoto", $exportado)
    if ($r.Code -ne 0) { throw 'No se pudo copiar el exportado desde el contenedor.' }
    Invoke-Docker @('compose', 'exec', '-T', '-u', 'root', 'n8n', 'rm', '-f', $remoto) | Out-Null

    $nuevo = $archivo
    if ($Id -ne 'mhGmailCompleto0') {
        # Plantilla por cuenta: el id y el nombre son los del workflow ya importado.
        $nuevo = Join-Path ([IO.Path]::GetTempPath()) "mailhub-pla-$tag.json"
        & node -e "const fs=require('fs');const [a,e,s]=process.argv.slice(1);const w=JSON.parse(fs.readFileSync(a,'utf8'));let x=JSON.parse(fs.readFileSync(e,'utf8'));if(Array.isArray(x))x=x[0];w.id=x.id;w.name=x.name;fs.writeFileSync(s,JSON.stringify(w))" $archivo $exportado $nuevo
        if ($LASTEXITCODE -ne 0) { throw 'No se pudo preparar la plantilla por cuenta.' }
    }
    & node (Join-Path $PSScriptRoot $parcheador) --nuevo $nuevo --salida $parcheado --actual $exportado
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo parchear el workflow. No se ha tocado n8n.' }

    $r = Invoke-Docker @('compose', 'cp', $parcheado, "n8n:$remoto")
    if ($r.Code -ne 0) { throw 'No se pudo copiar el workflow al contenedor.' }
    if ($ViaApi) {
        $r = Invoke-Docker @('compose', 'cp', (Join-Path $PSScriptRoot 'n8n-api-actualizar.js'), "n8n:$remotoJs")
        if ($r.Code -ne 0) { throw 'No se pudo copiar el cliente de la API al contenedor.' }
        $r = Invoke-Docker @('compose', 'cp', $ClaveApi, "n8n:$remotoClave")
        if ($r.Code -ne 0) { throw 'No se pudo copiar la API key al contenedor.' }
        $r = Invoke-Docker @('compose', 'exec', '-T', 'n8n', 'node', $remotoJs, $remoto, $remotoClave, $Id)
        if ($r.Code -ne 0) { throw "La API de n8n no actualizo ${Id}: $($r.Out -replace '[^\s@]+@[^\s@]+', '<direccion>')" }
        Write-Host $r.Out
        return
    }
    $r = Invoke-Docker @('compose', 'exec', '-T', 'n8n', 'n8n', 'import:workflow', "--input=$remoto")
    if ($r.Code -ne 0) { throw "Fallo la importacion de ${Id}: $($r.Out -replace '[^\s@]+@[^\s@]+', '<direccion>')" }
    Write-Host "$Id importado (sin publicar)."
    $r = Invoke-Docker @('compose', 'exec', '-T', 'n8n', 'n8n', 'publish:workflow', "--id=$Id")
    if ($r.Code -ne 0) { throw "Importado pero NO publicado: publicalo desde la UI. $($r.Out -replace '[^\s@]+@[^\s@]+', '<direccion>')" }
    Write-Host "$Id publicado."
} finally {
    Invoke-Docker @('compose', 'exec', '-T', '-u', 'root', 'n8n', 'rm', '-f', $remoto, $remotoJs, $remotoClave) | Out-Null
    Remove-Item -LiteralPath $exportado, $parcheado -ErrorAction SilentlyContinue
    if ($nuevo -and $nuevo -ne $archivo) { Remove-Item -LiteralPath $nuevo -ErrorAction SilentlyContinue }
}

if ($SinReiniciar) {
    Write-Warning 'n8n sin reiniciar: los triggers y schedules no toman el estado nuevo hasta el siguiente reinicio.'
    return
}
Write-Host 'Reiniciando n8n para que los triggers y schedules tomen el estado nuevo...'
$r = Invoke-Docker @('compose', 'restart', 'n8n')
if ($r.Code -ne 0) { throw "Fallo el reinicio de n8n: $($r.Out)" }
$salud = "fetch('http://localhost:5678/healthz').then(r=>process.exit(r.status===200?0:1)).catch(()=>process.exit(1))"
$limite = (Get-Date).AddMinutes(3)
do {
    Start-Sleep -Seconds 3
    $h = Invoke-Docker @('compose', 'exec', '-T', 'n8n', 'node', '-e', $salud)
} until ($h.Code -eq 0 -or (Get-Date) -gt $limite)
if ($h.Code -ne 0) { throw 'n8n no respondio en 3 minutos tras el reinicio. Revisa: docker compose logs n8n' }
Write-Host 'n8n reiniciado y respondiendo.'
