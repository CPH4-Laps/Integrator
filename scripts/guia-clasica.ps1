<#
.SYNOPSIS
  Guia de estudio de un tema con el pipeline clasico en Python (#976), en sombra. Nada sale de la maquina.

.DESCRIPTION
  Llama a scripts\ml.ps1 guia (contenedor ml efimero): lee de Postgres con el rol mail_ml en una sesion READ ONLY (no
  cambia etiquetas, categorias ni temas), hace el grueso sin LLM (deduplicacion SimHash, limpieza por reglas con
  mail.promo_patterns, lexico de tema-asig-v3, k-means y TextRank) y solo al final pide al LLM local (qwen3.5:4b,
  num_ctx 8192, prompt gcl-v2) que redacte una seccion por concepto con unas 20-30 piezas. La redaccion cede ante
  13/16/17 y ante otro modelo cargado, y respeta el candado de Ollama (ver scripts\ml.ps1).
  Escribe guia-estudio-c<cuenta>-<fecha>-v2.md/.html y flashcards-c<cuenta>-<fecha>-v2.csv en la carpeta de informes
  (pestana Informes del panel). La consola solo muestra conteos y tiempos. Diseno: docs/clasificador-ml.md.

.PARAMETER Cuenta
  Id de mail.accounts (obligatorio).

.PARAMETER Tema
  Id del tema de prompts/tema-asig-v3/taxonomia.json (por defecto magia).

.PARAMETER MaxPiezas
  Piezas que recibe el LLM en total (6-40, por defecto 26).

.PARAMETER SinLlm
  Solo la parte clasica: secciones sin redaccion del modelo (fragmentos representativos y conceptos).

.PARAMETER Prompt
  Version del prompt de redaccion (prompts/gcl-vN, por defecto gcl-v2).

.PARAMETER Metricas
  Ruta de un JSON con las metricas agregadas (sin contenido), por ejemplo evidencias\976\metricas-guia.json.

.PARAMETER EnvFile
  .env a usar (por defecto, el de la raiz del repo).

.EXAMPLE
  .\scripts\guia-clasica.ps1 -Cuenta 5634 -Tema magia
  .\scripts\guia-clasica.ps1 -Cuenta 5634 -Tema magia -SinLlm
#>
param(
    [Parameter(Mandatory = $true)][ValidatePattern('^\d{1,9}$')][string]$Cuenta,
    [ValidatePattern('^[a-z0-9-]{2,40}$')][string]$Tema = 'magia',
    [ValidateRange(6, 40)][int]$MaxPiezas = 26,
    [switch]$SinLlm,
    [ValidatePattern('^gcl-v\d{1,2}$')][string]$Prompt = 'gcl-v2',
    [string]$Metricas,
    [string]$EnvFile
)

$ErrorActionPreference = 'Stop'
$orden = @('guia', '--cuenta', $Cuenta, '--tema', $Tema, '--max-piezas', "$MaxPiezas", '--prompt', $Prompt)
if ($SinLlm) { $orden += '--sin-llm' }
if ($Metricas) { $orden += @('--metricas', $Metricas) }
$extra = @{}
if ($EnvFile) { $extra['EnvFile'] = $EnvFile }
& (Join-Path $PSScriptRoot 'ml.ps1') @extra -Orden $orden
