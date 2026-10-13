<#
.SYNOPSIS
  Descarga o actualiza modelos de Ollama dandole salida a Internet solo mientras dura la descarga (#81).

.DESCRIPTION
  ollama esta solo en ollama_net (interna): no tiene salida a Internet. Este script crea una red puente temporal
  <proyecto>_ollama_descarga, la conecta al contenedor en marcha (sin reiniciarlo), ejecuta "ollama pull" de cada
  modelo y, pase lo que pase, desconecta y borra la red. Al terminar comprueba que ollama vuelve a estar solo en
  ollama_net. Los modelos ya cargados no se descargan de nuevo: pull solo baja las capas que cambian.

.PARAMETER Modelo
  Uno o varios modelos, por ejemplo qwen3.5:4b, glm-ocr, qwen3-embedding:0.6b.

.PARAMETER Contenedor
  Contenedor de Ollama. Por defecto, el del servicio ollama del proyecto de este directorio.

.EXAMPLE
  .\scripts\descargar-modelo.ps1 -Modelo qwen3.5:4b, glm-ocr, qwen3-embedding:0.6b
#>
param([Parameter(Mandatory)][string[]]$Modelo, [string]$Contenedor)

# Continue: en PowerShell 5.1 el stderr de docker con Stop corta el script; los fallos se comprueban con $LASTEXITCODE.
$ErrorActionPreference = 'Continue'
Set-Location (Split-Path -Parent $PSScriptRoot)

foreach ($m in $Modelo) {
    if ($m -notmatch '^[A-Za-z0-9][A-Za-z0-9._/:-]*$') { throw "Nombre de modelo no valido: $m" }
}
if (-not $Contenedor) {
    $Contenedor = (& docker compose ps -q ollama 2>$null | Select-Object -First 1)
    if (-not $Contenedor) { throw 'ollama no esta en marcha: docker compose --profile ai up -d' }
}
# Sin comillas dobles en la plantilla: PowerShell 5.1 las quita al pasar el argumento a docker.
$etiquetas = & docker inspect -f '{{json .Config.Labels}}' $Contenedor
if ($LASTEXITCODE -ne 0) { throw "No encuentro el contenedor $Contenedor" }
$proyecto = ($etiquetas | ConvertFrom-Json).'com.docker.compose.project'
if (-not $proyecto) { throw "$Contenedor no es de un proyecto de docker compose" }
$red = "${proyecto}_ollama_descarga"

& docker network inspect $red 2>$null | Out-Null
if ($LASTEXITCODE -ne 0) {
    & docker network create --driver bridge --label "mailhub.temporal=descarga-modelos" $red | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "No pude crear la red $red" }
}
$fallos = 0
try {
    & docker network connect $red $Contenedor
    if ($LASTEXITCODE -ne 0) { throw "No pude conectar $Contenedor a $red" }
    Write-Host "Salida temporal abierta: $Contenedor en $red"
    foreach ($m in $Modelo) {
        Write-Host "ollama pull $m"
        & docker exec $Contenedor ollama pull $m
        if ($LASTEXITCODE -ne 0) { $fallos++; Write-Warning "Fallo la descarga de $m" }
    }
} finally {
    & docker network disconnect -f $red $Contenedor 2>$null | Out-Null
    & docker network rm $red 2>$null | Out-Null
    $redes = (& docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' $Contenedor).Trim()
    Write-Host "Salida temporal cerrada. Redes de ollama: $redes"
    if ($redes -ne "${proyecto}_ollama_net") { Write-Warning "ollama deberia estar solo en ${proyecto}_ollama_net" }
}
& docker exec $Contenedor ollama list
if ($fallos) { throw "$fallos descargas fallaron" }
