<#
.SYNOPSIS
  Crea .env a partir de .env.example rellenando los secretos vacíos con valores aleatorios.
#>
param([switch]$Force)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$envFile = Join-Path $root '.env'

if ((Test-Path $envFile) -and -not $Force) {
    throw ".env ya existe. Usa -Force para regenerarlo (cambiar N8N_ENCRYPTION_KEY rompe las credenciales ya guardadas)."
}

function New-Secret([int]$bytes = 32) {
    $buffer = New-Object byte[] $bytes
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($buffer)
    return -join ($buffer | ForEach-Object { $_.ToString('x2') })
}

$secrets = 'N8N_ENCRYPTION_KEY', 'POSTGRES_PASSWORD', 'MAIL_APP_PASSWORD', 'MAIL_READER_PASSWORD', 'MCP_BEARER_TOKEN',
    'PANEL_TOKEN', 'PANEL_DB_PASSWORD', 'ML_DB_PASSWORD'

$lines = Get-Content (Join-Path $root '.env.example') | ForEach-Object {
    if ($_ -match '^([A-Z0-9_]+)=$' -and $secrets -contains $Matches[1]) { "$($Matches[1])=$(New-Secret)" } else { $_ }
}
Set-Content -Path $envFile -Value $lines -Encoding ascii

Write-Host "Creado $envFile. Guarda una copia de N8N_ENCRYPTION_KEY fuera de esta maquina."
