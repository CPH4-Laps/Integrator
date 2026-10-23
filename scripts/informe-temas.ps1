<#
.SYNOPSIS
  Informe de estudio por temas con una pestana por tema (HTML autocontenido y Excel), con la IA local (#792).

.DESCRIPTION
  Llama a scripts/informe-temas.js, que reutiliza lo ya extraido por la guia de estudio (#787, mail.study_extractions):
  no vuelve a analizar correos. Asigna cada recurso a un tema (dos solo si el modelo lo justifica con dos citas) de
  prompts/tema-asig-v3/taxonomia.json (#925; Magia, Becas y estudios con titulo, Transformacion fisica, Psicologia,
  Prompts y Notion, Desarrollo web y los tecnicos) en dos pasos: candidatos por embeddings y terminos (con terminos
  negativos) y verificacion con qwen3.5:4b, que debe citar literalmente el recurso; sin evidencia, "Otros". Las
  correcciones de la pestana Clasificacion del panel (mail.tema_correcciones) mandan sobre su recurso y sirven de
  ejemplo para los parecidos. Los vectores de los temas, las verificaciones y la sintesis por tema quedan en
  mail.study_topic_cache: volver a ejecutarlo sin cambios no llama a Ollama.
  Escribe informe-temas-<fecha>.html (pestanas Resumen, una por tema, Otros y Limpieza; buscador, filtros y orden) e
  informe-temas-<fecha>.xlsx (una hoja por tema) en -Carpeta, fuera de git. No cambia etiquetas ni encola acciones.
  La consola solo muestra conteos, rutas y tamanos (nunca asuntos, remitentes ni enlaces).
  Para incluir correos nuevos, ejecuta antes .\scripts\guia-estudio.ps1.

.PARAMETER Cuenta
  Ids de mail.accounts (uno o varios, #860): solo los correos de esas cuentas, tambien en la pestana Limpieza. Los
  archivos llevan los ids (informe-temas-c1485-<fecha>.html), nunca la direccion. Sin -Cuenta, todas.

.PARAMETER Desde
  Solo correos recibidos desde esta fecha (AAAA-MM-DD). Tambien limita la pestana Limpieza.

.PARAMETER Temas
  Temas adicionales: 'Nombre=termino1, termino2'. Se pueden pasar varios separados por comas.

.PARAMETER SoloGratis
  Solo recursos marcados como gratis.

.PARAMETER SinModelo
  No llama a Ollama: usa solo lo que ya esta en cache (lo que falte se asigna por terminos o va a Otros).

.PARAMETER Calibrar
  Solo muestra conteos de similitud y de terminos por tema; no escribe archivos.

.PARAMETER Metricas
  No escribe el informe: calcula metricas agregadas (margen entre el 1.o y el 2.o tema, "Otros", multi-tema, decisiones
  del modelo, acuerdo con el tema de est-v4, por cuenta y precision por tema contra tus correcciones, sin usar la
  correccion del propio recurso) y las guarda en metricas-temas-<version>-<fecha>.json. Solo numeros e ids de temas.

.PARAMETER VersionAsig
  tema-asig-v3 (por defecto) o tema-asig-v2 (la anterior, para comparar).

.PARAMETER Carpeta
  Carpeta de destino (por defecto C:\Code\Davi\informes-mailhub). Si esta dentro del repo, ponla en .gitignore.

.PARAMETER Contenedor
  Contenedor de Postgres; por defecto, el servicio postgres del proyecto compose mailhub.

.EXAMPLE
  .\scripts\informe-temas.ps1
  .\scripts\informe-temas.ps1 -Desde 2026-06-01 -SoloGratis
  .\scripts\informe-temas.ps1 -Temas 'Robotica=robot, ROS, robotica'
  .\scripts\informe-temas.ps1 -Cuenta 1485
#>
param(
    # Texto y no [int[]]: con powershell -File llega '1485,5634' y en es-CO la coma se leeria como decimal.
    [ValidatePattern('^\d{1,9}(,\d{1,9})*$')][string[]]$Cuenta,
    [ValidatePattern('^\d{4}-\d{2}-\d{2}$')][string]$Desde,
    [string[]]$Temas = @(),
    [switch]$SoloGratis,
    [switch]$SinModelo,
    [switch]$Calibrar,
    [switch]$Metricas,
    [ValidateSet('tema-asig-v3', 'tema-asig-v2')][string]$VersionAsig = 'tema-asig-v3',
    [string]$Carpeta = 'C:\Code\Davi\informes-mailhub',
    [string]$Contenedor
)

$ErrorActionPreference = 'Stop'
$nodeArgs = @((Join-Path $PSScriptRoot 'informe-temas.js'), '--carpeta', $Carpeta)
if ($Cuenta) { $nodeArgs += @('--cuenta', ($Cuenta -join ',')) }
if ($Desde) { $nodeArgs += @('--desde', $Desde) }
foreach ($t in $Temas) { if ($t -and $t.Trim()) { $nodeArgs += @('--tema', $t.Trim()) } }
if ($SoloGratis) { $nodeArgs += '--solo-gratis' }
if ($SinModelo) { $nodeArgs += '--sin-modelo' }
if ($Calibrar) { $nodeArgs += '--calibrar' }
if ($Metricas) { $nodeArgs += '--metricas' }
$nodeArgs += @('--version-asig', $VersionAsig)
if ($Contenedor) { $nodeArgs += @('--contenedor', $Contenedor) }

$prev = [Console]::OutputEncoding
try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch { }
try {
    # docker escribe avisos en stderr: con Stop, PowerShell 5.1 los convertiria en error y cortaria el script.
    $ErrorActionPreference = 'Continue'
    & node @nodeArgs 2>&1 | ForEach-Object {
        if ($_ -is [Management.Automation.ErrorRecord]) { Write-Host $_.Exception.Message } else { $_ }
    }
    if ($LASTEXITCODE -ne 0) { throw "informe-temas.js salio con $LASTEXITCODE" }
} finally {
    try { [Console]::OutputEncoding = $prev } catch { }
}
