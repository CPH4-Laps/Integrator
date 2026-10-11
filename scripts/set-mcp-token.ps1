<#
.SYNOPSIS
  Copia MCP_BEARER_TOKEN de .env a la variable de entorno de usuario MAILHUB_MCP_TOKEN,
  que es la que lee .cursor/mcp.json. Reinicia Cursor despues de ejecutarlo.
#>
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$line = Get-Content (Join-Path $root '.env') | Where-Object { $_ -match '^MCP_BEARER_TOKEN=.+' } | Select-Object -First 1
if (-not $line) { throw 'MCP_BEARER_TOKEN esta vacio en .env' }

[Environment]::SetEnvironmentVariable('MAILHUB_MCP_TOKEN', $line.Split('=', 2)[1].Trim(), 'User')
Write-Host 'MAILHUB_MCP_TOKEN guardada para tu usuario. Cierra y vuelve a abrir Cursor para que la lea.'
