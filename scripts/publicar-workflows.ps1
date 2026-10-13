<#
.SYNOPSIS
  Publica en n8n los workflows de mailhub con las reglas del bootstrap (#367). Es el unico sitio donde estan esas
  reglas: lo llaman bootstrap.ps1 (todos) e importar-workflow.ps1 (el que se reimporta).

.DESCRIPTION
  n8n import:workflow despublica el workflow que importa y n8n 2.x solo deja llamar a sub-workflows publicados, asi
  que despues de importar hay que volver a publicar. Reglas:
    - $autoPublishIds (02, 03, 05, 08, 09, 12 y 14): solo usan credenciales que crea bootstrap.ps1; se publican siempre.
    - Con 01, 02, 08 o 09: modo-estricto.ps1 -Activar -SiProcede, que lo activa si el pipeline de adjuntos esta
      completo y nunca lo desactiva.
    - 10 Extraer contenido: solo si tika responde (publicar-extraccion.ps1).
    - 13 Orquestador de lotes: solo si clamav-rest responde (publicar-orquestador.ps1).
    - El resto (01, 04, 06, 07 y los de prueba 90 a 92) usa triggers o credenciales que se configuran en la UI: no se
      publica. Con -Ids, avisa de como publicarlo desde la UI.
  No reinicia n8n: lo hace quien lo llama (los triggers y schedules toman el estado nuevo tras el reinicio).

.PARAMETER Ids
  Ids de workflow a publicar segun las reglas (admite "a,b"). Sin -Ids, lo que hace bootstrap.ps1: $autoPublishIds,
  el modo estricto, 10 y 13.

.PARAMETER EsperaSeg
  Para publicar-extraccion.ps1 y publicar-orquestador.ps1: segundos maximos esperando a tika y clamav-rest (0 a 300;
  por defecto 60).

.PARAMETER Container
  Nombre de un contenedor de n8n (docker exec) en lugar del servicio n8n de docker compose. Para pruebas.

.PARAMETER PostgresContainer
  Nombre de un contenedor de Postgres para modo-estricto.ps1 en lugar del servicio postgres. Para pruebas.
#>
param(
    [string[]]$Ids,
    [ValidateRange(0, 300)][int]$EsperaSeg = 60,
    [string]$Container,
    [string]$PostgresContainer
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

# Workflows que solo usan credenciales creadas por bootstrap.ps1, asi que pueden publicarse ya.
$autoPublishIds = 'mhNormalizarGua2', 'mhReglasCorreo03', 'mhServidorMcp005', 'mhAdjGuardar0008', 'mhAntivirusAdj09', 'mhRetencionAdj14', 'mhEmbeddings0012'
# Los que decide modo-estricto.ps1: los triggers de 01, que 02 llame a 08 y que 08 y 09 esten publicados.
$estrictoIds = 'mhIngestaCorreo1', 'mhNormalizarGua2', 'mhAdjGuardar0008', 'mhAntivirusAdj09'
$extraccionId = 'mhExtraerConte10'
$orquestadorId = 'mhOrquestaLote13'

$todos = -not $Ids
$Ids = @($Ids | ForEach-Object { "$_" -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
if ($todos) { $Ids = @($autoPublishIds) + $extraccionId + $orquestadorId }

function Invoke-N8n([string[]]$Cmd) {
    # Con Stop, PowerShell 5.1 convierte en error la primera linea de stderr del comando nativo.
    $ErrorActionPreference = 'Continue'
    if ($Container) {
        $out = & docker exec $Container @Cmd 2>&1
    } else {
        Push-Location $root
        try { $out = & docker compose exec -T n8n @Cmd 2>&1 } finally { Pop-Location }
    }
    [pscustomobject]@{ Code = $LASTEXITCODE; Out = ("$($out -join ' ')").Trim() }
}

foreach ($id in @($Ids | Where-Object { $autoPublishIds -contains $_ })) {
    $p = Invoke-N8n @('n8n', 'publish:workflow', "--id=$id")
    if ($p.Code -ne 0) { throw "Fallo la publicacion de ${id}: $($p.Out)" }
    Write-Host "$id publicado."
}

if ($todos -or @($Ids | Where-Object { $estrictoIds -contains $_ }).Count) {
    $pg = @{}
    if ($PostgresContainer) { $pg.Container = $PostgresContainer }
    & (Join-Path $PSScriptRoot 'modo-estricto.ps1') -Activar -SiProcede @pg
}

$n8n = @{ EsperaSeg = $EsperaSeg }
if ($Container) { $n8n.Container = $Container }
if ($Ids -contains $extraccionId) { & (Join-Path $PSScriptRoot 'publicar-extraccion.ps1') @n8n }
if ($Ids -contains $orquestadorId) { & (Join-Path $PSScriptRoot 'publicar-orquestador.ps1') @n8n }

foreach ($id in @($Ids | Where-Object { $autoPublishIds -notcontains $_ -and $_ -ne $extraccionId -and $_ -ne $orquestadorId })) {
    Write-Warning ("$id queda SIN PUBLICAR: bootstrap.ps1 no lo publica porque usa triggers o credenciales que se " +
        'configuran en la UI (cuentas OAuth, Gemini, Ollama) o se ejecuta a mano. Para publicarlo: abre ' +
        'http://localhost:5678, entra en el workflow, comprueba que sus credenciales estan resueltas y pulsa Publish.')
}
