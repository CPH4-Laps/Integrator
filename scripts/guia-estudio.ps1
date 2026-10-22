<#
.SYNOPSIS
  Guia de estudio personal a partir del correo, con la IA local (#787). Nada sale de la maquina.

.DESCRIPTION
  Llama a scripts/guia-estudio.js: prefiltro (etiquetas, terminos tecnicos y similitud de embeddings) y prefiltro ampliado
  de temas no tecnicos (#898, prompts/est-v4/prefiltro-amplio.json), extraccion por correo con qwen3.5:4b (prompts/est-v4,
  citas literales verificadas, enlaces elegidos de la lista del propio correo),
  agrupacion por temas con qwen3-embedding:0.6b, sintesis y flashcards por tema (prompts/est-tema-v1) y plan semanal.
  Escribe guia-estudio-<fecha>.md, guia-estudio-<fecha>.html y flashcards-<fecha>.csv (Anki) en -Carpeta, fuera de git.
  Lo ya extraido con la version vigente no se reprocesa: volver a ejecutarlo solo analiza correos nuevos y regenera la
  guia. La consola solo muestra conteos y tiempos (nunca asuntos, remitentes, enlaces ni temas).
  Necesita la migracion 033 (scripts/migrate.ps1) y el stack mailhub arrancado (Postgres y Ollama).

.PARAMETER Cuenta
  Ids de mail.accounts (uno o varios, #860): solo extrae y pone en la guia los correos de esas cuentas. Los archivos
  llevan los ids (guia-estudio-c1485-<fecha>.html; con varias, -c9-1485-5634), nunca la direccion. Sin -Cuenta, todas.

.PARAMETER SinGuia
  Extrae (y vectoriza los temas) pero no genera la guia: para ir en lotes pequenos con -MaxCorreos.

.PARAMETER Semanas
  Semanas del plan (1-52, por defecto 8).

.PARAMETER Horas
  Horas de estudio por semana (por defecto 6).

.PARAMETER Desde
  Solo correos recibidos desde esta fecha (AAAA-MM-DD).

.PARAMETER Regenerar
  Vuelve a analizar con el modelo todos los correos (si no, solo los nuevos).

.PARAMETER SoloGuia
  No llama al modelo para extraer: solo regenera la guia con lo ya guardado.

.PARAMETER MaxCorreos
  Como mucho este numero de correos al modelo en esta ejecucion (0 = todos los pendientes).

.PARAMETER MaxTemas
  Numero maximo de temas de la guia (por defecto 18).

.PARAMETER Umbral
  Similitud minima con los temas tecnicos semilla para que un boletin o un correo sin clasificar pase el prefiltro.

.PARAMETER CalibrarAmplio
  Solo muestra cuantos correos descartados sin senal rescataria el prefiltro ampliado (por tema y cuenta); no cambia nada.

.PARAMETER Calibrar
  Solo muestra cuantos correos superarian distintos umbrales de similitud (conteos); no cambia nada.

.PARAMETER Carpeta
  Carpeta de destino (por defecto C:\Code\Davi\informes-mailhub). Si esta dentro del repo, ponla en .gitignore.

.PARAMETER Contenedor
  Contenedor de Postgres (para pruebas); por defecto, el servicio postgres del proyecto compose mailhub.

.EXAMPLE
  .\scripts\guia-estudio.ps1
  .\scripts\guia-estudio.ps1 -SoloGuia -Semanas 4 -Horas 3
  .\scripts\guia-estudio.ps1 -Cuenta 1485 -MaxCorreos 40 -SinGuia
  .\scripts\guia-estudio.ps1 -SoloGuia -Cuenta 9,1485,5634
#>
param(
    # Texto y no [int[]]: con powershell -File llega '1485,5634' y en es-CO la coma se leeria como decimal.
    [ValidatePattern('^\d{1,9}(,\d{1,9})*$')][string[]]$Cuenta,
    [switch]$SinGuia,
    [ValidateRange(1, 52)][int]$Semanas = 8,
    [ValidateRange(0.5, 60)][double]$Horas = 6,
    [ValidatePattern('^\d{4}-\d{2}-\d{2}$')][string]$Desde,
    [switch]$Regenerar,
    [switch]$SoloGuia,
    [ValidateRange(0, 1000000)][int]$MaxCorreos = 0,
    [ValidateRange(2, 40)][int]$MaxTemas = 18,
    [ValidateRange(0, 1)][double]$Umbral = 0.55,
    [switch]$Calibrar,
    [switch]$CalibrarAmplio,
    [string]$Carpeta = 'C:\Code\Davi\informes-mailhub',
    [string]$Contenedor
)

$ErrorActionPreference = 'Stop'
$inv = [Globalization.CultureInfo]::InvariantCulture
$nodeArgs = @(
    (Join-Path $PSScriptRoot 'guia-estudio.js'),
    '--semanas', "$Semanas", '--horas', $Horas.ToString($inv), '--max-correos', "$MaxCorreos",
    '--max-temas', "$MaxTemas", '--umbral', $Umbral.ToString($inv), '--carpeta', $Carpeta
)
if ($Desde) { $nodeArgs += @('--desde', $Desde) }
if ($Cuenta) { $nodeArgs += @('--cuenta', ($Cuenta -join ',')) }
if ($SinGuia) { $nodeArgs += '--sin-guia' }
if ($Regenerar) { $nodeArgs += '--regenerar' }
if ($SoloGuia) { $nodeArgs += '--solo-guia' }
if ($Calibrar) { $nodeArgs += '--calibrar' }
if ($CalibrarAmplio) { $nodeArgs += '--calibrar-amplio' }
if ($Contenedor) { $nodeArgs += @('--contenedor', $Contenedor) }

$prev = [Console]::OutputEncoding
try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch { }
try {
    # docker escribe avisos en stderr: con Stop, PowerShell 5.1 los convertiria en error y cortaria el script.
    $ErrorActionPreference = 'Continue'
    & node @nodeArgs 2>&1 | ForEach-Object {
        if ($_ -is [Management.Automation.ErrorRecord]) { Write-Host $_.Exception.Message } else { $_ }
    }
    if ($LASTEXITCODE -ne 0) { throw "guia-estudio.js salio con $LASTEXITCODE" }
} finally {
    try { [Console]::OutputEncoding = $prev } catch { }
}
