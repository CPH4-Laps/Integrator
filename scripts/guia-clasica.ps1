<#
.SYNOPSIS
  Guia de estudio de un tema con el pipeline clasico (#972), prototipo en sombra. Nada sale de la maquina.

.DESCRIPTION
  Llama a scripts/guia-clasica.js: lee de Postgres en una sesion READ ONLY (no cambia etiquetas, categorias ni temas),
  hace el grueso sin LLM (deduplicacion SimHash, limpieza por reglas con mail.promo_patterns, lexico de tema-asig-v3,
  k-means y TextRank) y solo al final pide al LLM local (qwen3.5:4b, num_ctx 8192, prompt gcl-v1) que redacte una
  seccion por concepto con unas 20-30 piezas. La redaccion cede ante 13/16/17 y ante otro modelo cargado.
  Escribe guia-estudio-c<cuenta>-<fecha>-v2.md/.html y flashcards-c<cuenta>-<fecha>-v2.csv en -Carpeta (pestana
  Informes del panel). La consola solo muestra conteos y tiempos. Diseno: docs/guia-clasica.md.

.PARAMETER Cuenta
  Id de mail.accounts (obligatorio).

.PARAMETER Tema
  Id del tema de prompts/tema-asig-v3/taxonomia.json (por defecto magia).

.PARAMETER MaxPiezas
  Piezas que recibe el LLM en total (6-40, por defecto 26).

.PARAMETER SinLlm
  Solo la parte clasica: secciones sin redaccion del modelo (fragmentos representativos y conceptos).

.PARAMETER Metricas
  Ruta de un JSON con las metricas agregadas (sin contenido), por ejemplo evidencias\972\metricas-guia.json.

.PARAMETER Carpeta
  Carpeta de destino (por defecto C:\Code\Davi\informes-mailhub).

.PARAMETER Contenedor
  Contenedor de Postgres (para pruebas); por defecto, el servicio postgres del proyecto compose mailhub.

.EXAMPLE
  .\scripts\guia-clasica.ps1 -Cuenta 5634 -Tema magia
  .\scripts\guia-clasica.ps1 -Cuenta 5634 -Tema magia -SinLlm
#>
param(
    [Parameter(Mandatory = $true)][ValidatePattern('^\d{1,9}$')][string]$Cuenta,
    [ValidatePattern('^[a-z0-9-]{2,40}$')][string]$Tema = 'magia',
    [ValidateRange(6, 40)][int]$MaxPiezas = 26,
    [switch]$SinLlm,
    [string]$Metricas,
    [string]$Carpeta = 'C:\Code\Davi\informes-mailhub',
    [string]$Contenedor
)

$ErrorActionPreference = 'Stop'
$nodeArgs = @((Join-Path $PSScriptRoot 'guia-clasica.js'), '--cuenta', $Cuenta, '--tema', $Tema, '--max-piezas', "$MaxPiezas", '--carpeta', $Carpeta)
if ($SinLlm) { $nodeArgs += '--sin-llm' }
if ($Metricas) { $nodeArgs += @('--metricas', $Metricas) }
if ($Contenedor) { $nodeArgs += @('--contenedor', $Contenedor) }

$prev = [Console]::OutputEncoding
try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch { }
try {
    # docker escribe avisos en stderr: con Stop, PowerShell 5.1 los convertiria en error y cortaria el script.
    $ErrorActionPreference = 'Continue'
    & node @nodeArgs 2>&1 | ForEach-Object {
        if ($_ -is [Management.Automation.ErrorRecord]) { Write-Host $_.Exception.Message } else { $_ }
    }
    if ($LASTEXITCODE -ne 0) { throw "guia-clasica.js salio con $LASTEXITCODE" }
} finally {
    try { [Console]::OutputEncoding = $prev } catch { }
}
