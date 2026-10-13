<#
.SYNOPSIS
  Consulta, activa o desactiva el modo estricto de reenvio (ajuste attachments_pipeline de mail.settings, #225).

.DESCRIPTION
  Con el modo activo, 04 no reenvia un correo con adjuntos hasta que 08 los haya registrado todos (y 09 les haya dado
  veredicto limpio). Si pasan attachments_pipeline_timeout_min minutos sin que 08 los registre, el reenvio queda
  bloqueado con una alerta adjuntos_sin_procesar: nunca sale sin escanear. Apagado (por defecto), los reenvios se
  comportan como con la migracion 004.

  Solo tiene sentido con el pipeline de adjuntos vivo, asi que -Activar comprueba antes que:
    - todos los triggers de workflows/01 descargan adjuntos (options.downloadAttachments = true) y el nodo
      Cuenta que les sigue marca _attachments_downloaded = true,
    - workflows/02 llama a 08 (mhAdjGuardar0008),
    - 08 y 09 estan publicados en n8n.
  publicar-workflows.ps1 (desde bootstrap.ps1, o desde importar-workflow.ps1 al reimportar 01, 02, 08 o 09) lo llama
  con -Activar -SiProcede despues de publicar 08 y 09.
  El ajuste se cambia como superusuario dentro del contenedor de Postgres: mail_app solo puede leerlo.

.PARAMETER Activar
  Activa el modo estricto si el pipeline esta completo; si no, falla y dice que falta.

.PARAMETER Desactivar
  Vuelve al comportamiento de la 004.

.PARAMETER SiProcede
  Con -Activar: si falta algo, lo explica y termina sin error y sin cambiar nada (lo usa bootstrap.ps1).

.PARAMETER TimeoutMin
  Minutos que un reenvio puede esperar a 08 antes de bloquearse (5 a 1440; por defecto 60).

.PARAMETER Container
  Nombre de un contenedor de Postgres (docker exec) en lugar del servicio postgres de docker compose. Para pruebas.

.PARAMETER WorkflowsDir
  Carpeta de los workflows (por defecto, workflows). Para pruebas.
#>
param(
    [switch]$Activar,
    [switch]$Desactivar,
    [switch]$SiProcede,
    [ValidateRange(5, 1440)][int]$TimeoutMin,
    [string]$Container,
    [string]$WorkflowsDir
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not $WorkflowsDir) { $WorkflowsDir = Join-Path $root 'workflows' }
if ($Activar -and $Desactivar) { throw 'Usa -Activar o -Desactivar, no los dos.' }

# SQL solo ASCII, por stdin y como superusuario del contenedor: ninguna credencial pasa por la linea de comandos.
function Invoke-Sql([string]$Sql) {
    $psql = 'psql -X -q -At -v ON_ERROR_STOP=1 -U $POSTGRES_USER -d $POSTGRES_DB'
    if ($Container) {
        $out = $Sql | & docker exec -i $Container sh -c $psql
    } else {
        Push-Location $root
        try { $out = $Sql | & docker compose exec -T postgres sh -c $psql } finally { Pop-Location }
    }
    if ($LASTEXITCODE -ne 0) { throw "Fallo psql: $Sql" }
    $out
}

function Read-Workflow([string]$Name) {
    $path = Join-Path $WorkflowsDir $Name
    if (-not (Test-Path $path)) { return $null }
    [IO.File]::ReadAllText($path, [Text.Encoding]::UTF8) | ConvertFrom-Json
}

# Lo que falta para que el pipeline 01 -> 02 -> 08 -> 09 este vivo (vacio = listo).
function Get-Missing {
    $missing = @()
    $w01 = Read-Workflow '01-ingesta-correo.json'
    $triggers = @($w01.nodes | Where-Object { $_.type -in 'n8n-nodes-base.gmailTrigger', 'n8n-nodes-base.microsoftOutlookTrigger' })
    $noDownload = @($triggers | Where-Object { $_.parameters.options.downloadAttachments -ne $true })
    if (-not $triggers.Count) { $missing += '01 no tiene triggers de correo' }
    elseif ($noDownload.Count) { $missing += "01 no descarga adjuntos en $(($noDownload | ForEach-Object { $_.name }) -join ', ')" }
    # Sin la marca, 02 no distingue "sin adjuntos" de "no descargados" y un Gmail multipart/mixed quedaria retenido.
    $noFlag = @($triggers | Where-Object {
        $trigger = $_
        $next = @($w01.connections.($trigger.name).main)[0] | Select-Object -First 1
        $set = $w01.nodes | Where-Object { $_.name -eq $next.node -and $_.type -eq 'n8n-nodes-base.set' }
        -not @($set.parameters.assignments.assignments | Where-Object { $_.name -eq '_attachments_downloaded' -and $_.value -eq $true }).Count
    })
    if ($noFlag.Count) { $missing += "01 no marca _attachments_downloaded tras $(($noFlag | ForEach-Object { $_.name }) -join ', ')" }

    $w02 = Read-Workflow '02-normalizar-y-guardar.json'
    $calls08 = @($w02.nodes | Where-Object { $_.type -eq 'n8n-nodes-base.executeWorkflow' -and $_.parameters.workflowId.value -eq 'mhAdjGuardar0008' })
    if (-not $calls08.Count) { $missing += '02 no llama a 08 (mhAdjGuardar0008)' }

    $published = @()
    if ("$(Invoke-Sql "SELECT to_regclass('public.workflow_entity') IS NOT NULL;")".Trim() -eq 't') {
        $published = @(Invoke-Sql @'
SELECT id FROM public.workflow_entity
 WHERE id IN ('mhAdjGuardar0008', 'mhAntivirusAdj09') AND active AND "activeVersionId" IS NOT NULL AND NOT "isArchived";
'@ | Where-Object { $_ })
    }
    foreach ($id in 'mhAdjGuardar0008', 'mhAntivirusAdj09') {
        if ($published -notcontains $id) { $missing += "$id no esta publicado en n8n" }
    }
    $missing
}

function Set-Setting([string]$Key, [string]$Value) {
    Invoke-Sql @"
INSERT INTO mail.settings (key, value) VALUES ('$Key', '$Value')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
"@ | Out-Null
}

function Get-Setting([string]$Key, [string]$Default) {
    $v = "$(Invoke-Sql "SELECT value FROM mail.settings WHERE key = '$Key';")".Trim()
    if ($v) { $v } else { $Default }
}

if ("$(Invoke-Sql "SELECT to_regclass('mail.settings') IS NOT NULL;")".Trim() -ne 't') {
    throw 'Falta mail.settings: aplica antes las migraciones (scripts/migrate.ps1).'
}

if ($Activar) {
    $missing = @(Get-Missing)
    if ($missing.Count) {
        $msg = "Modo estricto sin activar. Falta: $($missing -join '; ')."
        if (-not $SiProcede) { throw $msg }
        Write-Host $msg
        if ((Get-Setting 'attachments_pipeline' 'off') -eq 'on') {
            Write-Warning 'El modo estricto ya estaba activo: los reenvios con adjuntos que 08 no registre se bloquearan. Si no es lo que quieres: scripts\modo-estricto.ps1 -Desactivar'
        }
    } else {
        Set-Setting 'attachments_pipeline' 'on'
    }
}
if ($Desactivar) { Set-Setting 'attachments_pipeline' 'off' }
if ($TimeoutMin) { Set-Setting 'attachments_pipeline_timeout_min' "$TimeoutMin" }

Write-Host ("Modo estricto de reenvio: {0} (bloqueo tras {1} min esperando a 08)" -f
    (Get-Setting 'attachments_pipeline' 'off'), (Get-Setting 'attachments_pipeline_timeout_min' '60'))
