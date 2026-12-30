<#
.SYNOPSIS
  Prepara, arranca o para la API local de solo lectura mailhub-brain (127.0.0.1:5690).

.DESCRIPTION
  -Preparar  Crea el rol mail_brain LOGIN (migracion 069), genera token y clave de BD, y los guarda
             SOLO en %USERPROFILE%\Code\Davi\mailhub-brain\config.json (fuera de git). No muestra secretos.
  -Arrancar  Arranca node brain\server.js en segundo plano. No toca n8n, panel ni Postgres.
  -Parar     Para solo el proceso de mailhub-brain (el PID guardado en el directorio local).
  Sin parametros muestra si /healthz responde.

  No lee .env. No reinicia contenedores.
#>
param(
    [switch]$Preparar,
    [switch]$Arrancar,
    [switch]$Parar
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$localDir = 'C:\Code\Davi\mailhub-brain'
$cfgPath = Join-Path $localDir 'config.json'
$pidPath = Join-Path $localDir 'brain.pid'
$logPath = Join-Path $localDir 'brain.log'

function New-Secret {
    $buffer = New-Object byte[] 32
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($buffer)
    -join ($buffer | ForEach-Object { $_.ToString('x2') })
}

function Invoke-Docker {
    $ErrorActionPreference = 'Continue'
    & docker @args 2>&1 | ForEach-Object {
        if ($_ -is [Management.Automation.ErrorRecord]) { Write-Host $_.Exception.Message } else { $_ }
    }
    if ($LASTEXITCODE -ne 0) { throw "Fallo: docker $($args -join ' ')" }
}

function Test-Brain {
    try { (Invoke-WebRequest 'http://127.0.0.1:5690/healthz' -UseBasicParsing -TimeoutSec 5).StatusCode -eq 200 } catch { $false }
}

function Set-RolBrain([string]$Clave) {
    if ($Clave -notmatch '^[0-9a-f]{32,128}$') { throw 'La clave de mail_brain no es hexadecimal.' }
    $psql = 'psql -X -q -At -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
    $hay = "SELECT count(*) FROM pg_roles WHERE rolname = 'mail_brain';" | & docker exec -i mailhub-postgres-1 sh -c $psql
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo consultar Postgres.' }
    if ("$hay".Trim() -ne '1') { throw 'Falta el rol mail_brain: aplica antes la migracion 069.' }
    "ALTER ROLE mail_brain LOGIN PASSWORD '$Clave';" | & docker exec -i mailhub-postgres-1 sh -c $psql | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo poner LOGIN al rol mail_brain.' }
}

Push-Location $root
try {
    if ($Parar) {
        if (Test-Path $pidPath) {
            $procId = [int]([IO.File]::ReadAllText($pidPath).Trim())
            $p = Get-Process -Id $procId -ErrorAction SilentlyContinue
            if ($p -and $p.ProcessName -match 'node') {
                Stop-Process -Id $procId -Force
            }
            Remove-Item $pidPath -ErrorAction SilentlyContinue
        }
        Write-Host 'mailhub-brain parado.'
        return
    }

    if ($Preparar) {
        if (-not (Test-Path $localDir)) { New-Item -ItemType Directory -Path $localDir | Out-Null }
        $token = New-Secret
        $dbPass = New-Secret
        Set-RolBrain $dbPass
        $obj = @{
            token = $token
            db_password = $dbPass
            db_host = '127.0.0.1'
            db_port = 5433
            db_name = 'n8n'
            port = 5690
            body_enabled = $false
            scopes = 'brain.meta,brain.messages'
            revisiones = 'C:\Code\Davi\informes-mailhub\candidatos-borrado-gmail-revision.jsonl'
        }
        $json = ($obj | ConvertTo-Json -Compress)
        [IO.File]::WriteAllText($cfgPath, $json, (New-Object Text.UTF8Encoding $false))
        Write-Host "Config local escrita (sin mostrar secretos): $cfgPath"
    }

    if ($Arrancar) {
        if (-not (Test-Path $cfgPath)) { throw "Falta $cfgPath : ejecuta antes .\scripts\brain.ps1 -Preparar" }
        if (-not (Test-Path (Join-Path $root 'brain\node_modules\pg'))) {
            Push-Location (Join-Path $root 'brain')
            try { npm install --omit=dev --no-fund --no-audit } finally { Pop-Location }
        }
        if (Test-Brain) {
            Write-Host 'mailhub-brain ya responde en http://127.0.0.1:5690'
            return
        }
        $env:MAILHUB_BRAIN_CONFIG = $cfgPath
        $node = (Get-Command node).Source
        $server = Join-Path $root 'brain\server.js'
        $p = Start-Process -FilePath $node -ArgumentList $server -WorkingDirectory (Join-Path $root 'brain') -PassThru -WindowStyle Hidden -RedirectStandardOutput $logPath -RedirectStandardError (Join-Path $localDir 'brain.err.log')
        [IO.File]::WriteAllText($pidPath, [string]$p.Id, (New-Object Text.UTF8Encoding $false))
        $limite = (Get-Date).AddSeconds(20)
        do { Start-Sleep -Milliseconds 400 } until ((Test-Brain) -or (Get-Date) -gt $limite)
        if (-not (Test-Brain)) { throw 'mailhub-brain no responde. Revisa el log local (sin secretos en la consola).' }
    }

    if (Test-Brain) { Write-Host 'mailhub-brain en marcha: http://127.0.0.1:5690' }
    else { Write-Host 'mailhub-brain no responde en http://127.0.0.1:5690' }
} finally {
    Pop-Location
}
