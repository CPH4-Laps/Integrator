<#
.SYNOPSIS
  Crea en n8n la credencial de Google Gemini (id fijo mailhubGemini001) e importa el workflow 07.
  La misma credencial la usan los tramos 16 y 17 (#999). Con -SkipWorkflow no pisa 07 ni 16/17.

.DESCRIPTION
  Toma la API key de la variable de entorno GEMINI_API_KEY o la pide de forma oculta.
  La key no se guarda en .env ni en ningun archivo: solo existe un instante en un JSON
  temporal que se borra del equipo y del contenedor al terminar; n8n la guarda cifrada.
  Es idempotente: volver a ejecutarlo sobrescribe la credencial y el workflow con el mismo id.
  No publica el workflow.

.PARAMETER SkipWorkflow
  Solo crea o actualiza la credencial. Util para no pisar cambios hechos al 07 en la UI.

.PARAMETER SkipCheck
  No comprueba la key contra la API de Google antes de guardarla.
#>
param([switch]$SkipWorkflow, [switch]$SkipCheck)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$model = 'gemini-3.8-flash'
$apiHost = 'https://generativelanguage.googleapis.com'
Set-Location $root

function Invoke-Docker {
    & docker @args
    if ($LASTEXITCODE -ne 0) { throw "Fallo: docker $($args -join ' ')" }
}

$running = & docker compose ps --status running --services
if ($LASTEXITCODE -ne 0 -or -not ($running -contains 'n8n')) {
    throw 'El servicio n8n no esta en marcha. Ejecuta: docker compose up -d'
}

if ($env:GEMINI_API_KEY) {
    Write-Host 'Usando la API key de la variable de entorno GEMINI_API_KEY.'
    $apiKey = $env:GEMINI_API_KEY.Trim()
} else {
    $secure = Read-Host 'Pega tu API key de Google AI Studio (no se mostrara)' -AsSecureString
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try {
        $apiKey = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr).Trim()
    } finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
}
if (-not $apiKey) { throw 'La API key esta vacia.' }

if (-not $SkipCheck) {
    Write-Host "Comprobando la API key y el modelo $model contra la API de Google..."
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    try {
        $null = Invoke-RestMethod -Uri "$apiHost/v1beta/models/$model" -Headers @{ 'x-goog-api-key' = $apiKey } -TimeoutSec 20
        Write-Host 'API key valida y modelo disponible.'
    } catch {
        $status = $null
        if ($_.Exception.Response) { $status = [int]$_.Exception.Response.StatusCode }
        if ($status -eq 404) {
            Write-Warning "La key funciona pero el modelo $model no aparece. Cambialo en los nodos Gemini del workflow 07."
        } elseif ($status -eq 400 -or $status -eq 401 -or $status -eq 403) {
            throw "Google rechazo la API key (HTTP $status). Revisala en https://aistudio.google.com/apikey"
        } else {
            throw "No se pudo comprobar la API key: $($_.Exception.Message). Usa -SkipCheck para guardarla sin comprobar."
        }
    }
}

$credentials = @(
    @{
        id   = 'mailhubGemini001'
        name = 'Google Gemini (API key)'
        type = 'googlePalmApi'
        data = @{ host = $apiHost; apiKey = $apiKey }
    }
)

$tmp = Join-Path ([IO.Path]::GetTempPath()) ("mailhub-gemini-{0}.json" -f [guid]::NewGuid())
try {
    [IO.File]::WriteAllText($tmp, (ConvertTo-Json -InputObject $credentials -Depth 5), (New-Object Text.UTF8Encoding $false))
    Invoke-Docker compose cp $tmp n8n:/tmp/mailhub-gemini.json
    Invoke-Docker compose exec -T n8n n8n import:credentials --input=/tmp/mailhub-gemini.json
} finally {
    Remove-Item $tmp -ErrorAction SilentlyContinue
    & docker compose exec -T -u root n8n rm -f /tmp/mailhub-gemini.json | Out-Null
    $apiKey = $null
    $credentials = $null
}
Write-Host 'Credencial "Google Gemini (API key)" creada o actualizada en n8n.'

if (-not $SkipWorkflow) {
    Invoke-Docker compose exec -T n8n n8n import:workflow --input=/import/workflows/07-asistente-gemini.json
    Write-Host 'Workflow "07 Asistente Gemini" importado (sin publicar: n8n import:workflow lo despublica si lo estaba).'
}

Write-Host ''
Write-Host 'Listo. Abre http://localhost:5678, entra en "07 Asistente Gemini" y usa Open chat o Generar ahora.'
Write-Host 'Para el resumen diario de las 07:00, publica el workflow (boton Publish).'
Write-Host 'Recuerda: con Gemini el contenido consultado sale hacia Google. Ver docs/gemini.md.'
