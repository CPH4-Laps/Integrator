<#
.SYNOPSIS
  Analiza con la IA local los correos de un remitente frente a un objetivo y genera un informe con pestanas (#795).
  Nada sale de la maquina.

.DESCRIPTION
  Llama a scripts/analizar-remitente.js: selecciona los correos cuyo From, Reply-To o Sender es del dominio (o de sus
  subdominios) o de la direccion indicada; los analiza uno a uno con qwen3.5:4b (prompts/rem-v1: tipo de contenido,
  porcentaje de contenido frente a venta, conceptos con cita literal, utilidad 0-5 para el objetivo y como aplicarlo) y
  sintetiza sobre esas extracciones (prompts/rem-sint-v1): veredicto si/parcial/no y, si el objetivo trata de
  personajes, una ficha de herramientas (perfiles con rasgos observables, plantilla y ejercicios).
  Escribe remitente-<hash>-<fecha>.html (pestanas Resumen y veredicto, Ficha, Conceptos, Correos clasificados y Solo
  venta) y el .xlsx equivalente en -Carpeta, fuera de git; el nombre no identifica al remitente. Lo ya analizado con la
  misma version, modelo y objetivo queda en mail.sender_analyses y no se vuelve a mandar al modelo. No cambia etiquetas
  ni encola acciones. La consola solo muestra conteos, tiempos, rutas y tamanos.
  Necesita la migracion 034 (scripts/migrate.ps1) y el stack mailhub arrancado (Postgres y Ollama).

.PARAMETER Remitente
  Dominio (ejemplo.test, incluye sus subdominios) o direccion (boletin@ejemplo.test). No se guarda en ningun sitio.

.PARAMETER Objetivo
  Para que quieres el contenido, en texto libre (por defecto, "desarrollo de personajes").

.PARAMETER Desde
  Solo correos recibidos desde esta fecha (AAAA-MM-DD).

.PARAMETER Regenerar
  Vuelve a analizar con el modelo todos los correos del remitente (si no, solo los nuevos o con error).

.PARAMETER SoloInforme
  No analiza correos nuevos: solo regenera el informe con lo ya guardado.

.PARAMETER MaxCorreos
  Como mucho este numero de correos al modelo en esta ejecucion (0 = todos los pendientes).

.PARAMETER Carpeta
  Carpeta de destino (por defecto C:\Code\Davi\informes-mailhub). Si esta dentro del repo, ponla en .gitignore.

.PARAMETER Contenedor
  Contenedor de Postgres; por defecto, el servicio postgres del proyecto compose mailhub.

.EXAMPLE
  .\scripts\analizar-remitente.ps1 -Remitente ejemplo.test
  .\scripts\analizar-remitente.ps1 -Remitente boletin@ejemplo.test -Objetivo "ideas para un taller de escritura" -Desde 2024-01-01
#>
param(
    [Parameter(Mandatory = $true)][ValidatePattern('^([A-Za-z0-9._%+-]+@)?[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$')][string]$Remitente,
    [ValidateLength(1, 200)][string]$Objetivo = 'desarrollo de personajes',
    [ValidatePattern('^\d{4}-\d{2}-\d{2}$')][string]$Desde,
    [switch]$Regenerar,
    [switch]$SoloInforme,
    [ValidateRange(0, 1000000)][int]$MaxCorreos = 0,
    [string]$Carpeta = 'C:\Code\Davi\informes-mailhub',
    [string]$Contenedor
)

$ErrorActionPreference = 'Stop'
$nodeArgs = @((Join-Path $PSScriptRoot 'analizar-remitente.js'), '--remitente', $Remitente, '--max-correos', "$MaxCorreos", '--carpeta', $Carpeta)
if ($Desde) { $nodeArgs += @('--desde', $Desde) }
if ($Regenerar) { $nodeArgs += '--regenerar' }
if ($SoloInforme) { $nodeArgs += '--solo-informe' }
if ($Contenedor) { $nodeArgs += @('--contenedor', $Contenedor) }

# El objetivo puede llevar acentos: viaja en base64 (UTF-8) para no depender de la pagina de codigos de la consola.
$nodeArgs += @('--objetivo-b64', [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Objetivo)))

$prev = [Console]::OutputEncoding
try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch { }
try {
    # docker escribe avisos en stderr: con Stop, PowerShell 5.1 los convertiria en error y cortaria el script.
    $ErrorActionPreference = 'Continue'
    & node @nodeArgs 2>&1 | ForEach-Object {
        if ($_ -is [Management.Automation.ErrorRecord]) { Write-Host $_.Exception.Message } else { $_ }
    }
    if ($LASTEXITCODE -ne 0) { throw "analizar-remitente.js salio con $LASTEXITCODE" }
} finally {
    try { [Console]::OutputEncoding = $prev } catch { }
}
