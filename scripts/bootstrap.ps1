<#
.SYNOPSIS
  Levanta el stack, aplica las migraciones SQL pendientes, crea en n8n las credenciales de Postgres y del
  servidor MCP, importa los workflows y, si el pipeline de adjuntos esta completo, activa el modo estricto de
  reenvio (scripts/modo-estricto.ps1).

.DESCRIPTION
  Es idempotente: reimportar sobrescribe las credenciales y workflows con el mismo id.
  Las credenciales OAuth de Gmail/Outlook NO se crean aquí: se conectan desde la UI (ver docs/setup-oauth.md).

.PARAMETER WithAI
  Levanta también Ollama (perfil "ai") y descarga OLLAMA_MODEL.

.PARAMETER SkipWorkflows
  Solo crea las credenciales. Útil para no pisar workflows que ya editaste en la UI.
#>
param([switch]$WithAI, [switch]$SkipWorkflows)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
# Workflows que solo usan credenciales creadas por este script, así que pueden publicarse ya.
$autoPublishIds = 'mhNormalizarGua2', 'mhReglasCorreo03', 'mhServidorMcp005', 'mhAdjGuardar0008', 'mhAntivirusAdj09',
                  'mhRetencionAdj14'
Set-Location $root

if (-not (Test-Path '.env')) { throw "Falta .env. Ejecuta primero: .\scripts\new-env.ps1" }

$cfg = @{}
Get-Content '.env' | Where-Object { $_ -match '^\s*([A-Z0-9_]+)=(.*)$' } | ForEach-Object {
    $cfg[$Matches[1]] = $Matches[2].Trim()
}
foreach ($k in 'N8N_ENCRYPTION_KEY', 'POSTGRES_PASSWORD', 'MAIL_APP_PASSWORD', 'MAIL_READER_PASSWORD', 'MCP_BEARER_TOKEN') {
    if (-not $cfg[$k]) { throw "La variable $k esta vacia en .env" }
}

# docker compose escribe su progreso en stderr. Con la salida del script redirigida (*> log, Tee-Object, 2>&1),
# PowerShell 5.1 convierte cada linea en un error y 'Stop' aborta (#390, como #229): se muestra y solo cuenta $LASTEXITCODE.
function Invoke-Docker {
    $ErrorActionPreference = 'Continue'
    & docker @args 2>&1 | ForEach-Object {
        if ($_ -is [Management.Automation.ErrorRecord]) { Write-Host $_.Exception.Message } else { $_ }
    }
    if ($LASTEXITCODE -ne 0) { throw "Fallo: docker $($args -join ' ')" }
}

# Para los finally: un fallo al limpiar no tapa el resultado ni el error del script.
function Invoke-DockerCleanup {
    try { Invoke-Docker @args | Out-Null } catch { }
}

if ($WithAI) {
    Invoke-Docker compose --profile ai up -d
} else {
    Invoke-Docker compose up -d
}

Write-Host 'Esperando a que n8n responda en http://localhost:5678 ...'
$deadline = (Get-Date).AddMinutes(3)
do {
    Start-Sleep -Seconds 3
    try { $ok = (Invoke-WebRequest 'http://localhost:5678/healthz' -UseBasicParsing -TimeoutSec 5).StatusCode -eq 200 } catch { $ok = $false }
} until ($ok -or (Get-Date) -gt $deadline)
if (-not $ok) { throw 'n8n no respondio a tiempo. Revisa: docker compose logs n8n' }

# /home/node/.n8n-files no existe en la imagen: el volumen mail_files nuevo queda como root:root
# y el usuario node no podria escribir. El dueno se guarda en el volumen, asi que basta una vez.
Invoke-Docker compose exec -T -u root n8n chown node:node /home/node/.n8n-files

# init.sql solo corre con el volumen vacio; el resto del esquema llega por sql/migrations (solo las pendientes).
& (Join-Path $PSScriptRoot 'migrate.ps1')

$credentials = @(
    @{
        id   = 'mailhubPgApp0001'
        name = 'Postgres mailhub (escritura)'
        type = 'postgres'
        data = @{ host = 'postgres'; port = 5432; database = $cfg['POSTGRES_DB']; user = 'mail_app'; password = $cfg['MAIL_APP_PASSWORD']; ssl = 'disable' }
    },
    @{
        id   = 'mailhubPgRead001'
        name = 'Postgres mailhub (solo lectura)'
        type = 'postgres'
        data = @{ host = 'postgres'; port = 5432; database = $cfg['POSTGRES_DB']; user = 'mail_reader'; password = $cfg['MAIL_READER_PASSWORD']; ssl = 'disable' }
    },
    @{
        id   = 'mailhubMcpBearer'
        name = 'MCP mailhub (Bearer)'
        type = 'httpBearerAuth'
        data = @{ token = $cfg['MCP_BEARER_TOKEN'] }
    },
    @{
        id   = 'mailhubOllama001'
        name = 'Ollama local'
        type = 'ollamaApi'
        data = @{ baseUrl = 'http://ollama:11434' }
    }
)

$tmp = Join-Path ([IO.Path]::GetTempPath()) ("mailhub-creds-{0}.json" -f [guid]::NewGuid())
try {
    [IO.File]::WriteAllText($tmp, (ConvertTo-Json -InputObject $credentials -Depth 5), (New-Object Text.UTF8Encoding $false))
    Invoke-Docker compose cp $tmp n8n:/tmp/mailhub-creds.json
    Invoke-Docker compose exec -T n8n n8n import:credentials --input=/tmp/mailhub-creds.json
} finally {
    Remove-Item $tmp -ErrorAction SilentlyContinue
    Invoke-DockerCleanup compose exec -T -u root n8n rm -f /tmp/mailhub-creds.json
}

if (-not $SkipWorkflows) {
    Invoke-Docker compose exec -T n8n n8n import:workflow --separate --input=/import/workflows
    # n8n 2.x solo deja llamar a sub-workflows publicados. Los que tienen triggers con OAuth
    # se publican desde la UI cuando ya tienen sus credenciales.
    foreach ($id in $autoPublishIds) {
        Invoke-Docker compose exec -T n8n n8n publish:workflow --id=$id
    }
    # Modo estricto de reenvio (#225): solo se activa si 01 descarga adjuntos, 02 llama a 08 y 08 y 09 estan
    # publicados; si falta algo, lo dice y sigue. Nunca lo desactiva.
    & (Join-Path $PSScriptRoot 'modo-estricto.ps1') -Activar -SiProcede
    # 10 (#60) es la fase de extraccion de 13: solo se publica si tika responde; si no, avisa y sigue.
    & (Join-Path $PSScriptRoot 'publicar-extraccion.ps1')
    # 13 (#65) llama a 09 y 10 cada 15 min: solo se publica si clamav-rest responde; si no, avisa y sigue.
    & (Join-Path $PSScriptRoot 'publicar-orquestador.ps1')
    Invoke-Docker compose restart n8n
}

if ($WithAI) {
    $model = if ($cfg['OLLAMA_MODEL']) { $cfg['OLLAMA_MODEL'] } else { 'qwen3.5:4b' }
    # ollama no tiene salida a Internet (#81): el script se la da solo durante la descarga.
    & (Join-Path $PSScriptRoot 'descargar-modelo.ps1') -Modelo $model
}

Write-Host ''
Write-Host 'Listo. Abre http://localhost:5678, crea tu usuario y sigue docs/setup-oauth.md para conectar las cuentas.'
