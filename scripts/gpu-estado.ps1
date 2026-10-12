<#
.SYNOPSIS
  VRAM, temperatura y potencia de la GPU NVIDIA con nvidia-smi, con aviso si se pasan los umbrales (#257).

.DESCRIPTION
  Una lectura por defecto. Con -Cada y -Durante muestrea mientras corre una tanda de mediciones con Ollama y al
  final imprime el maximo de VRAM y de temperatura. No hace peticiones a Ollama ni necesita el stack.
  Codigo de salida: 0 si todo queda por debajo de los umbrales, 2 si alguna lectura los pasa (hay que parar
  las mediciones y anotarlo en el issue), 1 si nvidia-smi no esta disponible.

.PARAMETER Cada
  Segundos entre lecturas (0 = una sola lectura).

.PARAMETER Durante
  Segundos de muestreo cuando -Cada es mayor que 0. Tambien se para al pasar un umbral.

.PARAMETER MaxVramGiB
  Umbral de VRAM total usada en la GPU, en GiB (por defecto 5,5).

.PARAMETER MaxTempC
  Umbral de temperatura de la GPU en grados C (por defecto 85).

.PARAMETER Etiqueta
  Texto que se antepone a cada linea (por ejemplo, "antes T1" o "despues T1").

.EXAMPLE
  .\scripts\gpu-estado.ps1 -Etiqueta "antes T1"
  .\scripts\gpu-estado.ps1 -Cada 5 -Durante 300 -Etiqueta T1
#>
param(
    [int]$Cada = 0,
    [int]$Durante = 0,
    [double]$MaxVramGiB = 5.5,
    [int]$MaxTempC = 85,
    [string]$Etiqueta = ''
)
$ErrorActionPreference = 'Stop'

if (-not (Get-Command nvidia-smi -ErrorAction SilentlyContinue)) {
    Write-Output 'nvidia-smi no esta disponible: revisa el driver NVIDIA de Windows.'
    exit 1
}

$inv = [Globalization.CultureInfo]::InvariantCulture
$campos = 'memory.used,memory.total,temperature.gpu,power.draw,utilization.gpu,clocks_event_reasons.active'

function Leer-Gpu {
    $linea = (& nvidia-smi "--query-gpu=$campos" --format=csv,noheader,nounits) | Select-Object -First 1
    $p = $linea -split ',\s*'
    $usada = [int]$p[0]
    [pscustomobject]@{
        hora       = Get-Date -Format 'HH:mm:ss'
        vram_mib   = $usada
        vram_gib   = [math]::Round($usada / 1024, 2)
        total_mib  = [int]$p[1]
        temp_c     = [int]$p[2]
        potencia_w = $p[3]
        uso_pct    = $p[4]
        limites    = $p[5]
    }
}

function Aviso-Umbral($l) {
    $aviso = ''
    if ($l.vram_gib -gt $MaxVramGiB) { $aviso += " SUPERA_VRAM(>$($MaxVramGiB.ToString($inv)) GiB)" }
    if ($l.temp_c -gt $MaxTempC) { $aviso += " SUPERA_TEMP(>$MaxTempC C)" }
    return $aviso
}

function Formatear-Lectura($l, $aviso) {
    $pref = if ($Etiqueta) { "[$Etiqueta] " } else { '' }
    return ("{0}GPU {1} vram={2} MiB ({3} GiB) de {4} MiB temp={5} C potencia={6} W uso={7} % limites={8}{9}" -f `
        $pref, $l.hora, $l.vram_mib, $l.vram_gib.ToString($inv), $l.total_mib, $l.temp_c, $l.potencia_w, $l.uso_pct, $l.limites, $aviso)
}

$superado = $false
$maxVram = 0
$maxTemp = 0
$fin = (Get-Date).AddSeconds([math]::Max($Durante, 0))
do {
    $l = Leer-Gpu
    $maxVram = [math]::Max($maxVram, $l.vram_mib)
    $maxTemp = [math]::Max($maxTemp, $l.temp_c)
    $aviso = Aviso-Umbral $l
    Write-Output (Formatear-Lectura $l $aviso)
    if ($aviso) { $superado = $true; break }
    if ($Cada -le 0) { break }
    Start-Sleep -Seconds $Cada
} while ((Get-Date) -lt $fin)

if ($Cada -gt 0) {
    $pref = if ($Etiqueta) { "[$Etiqueta] " } else { '' }
    Write-Output ("{0}MAXIMO vram={1} MiB ({2} GiB) temp={3} C" -f $pref, $maxVram, ([math]::Round($maxVram / 1024, 2)).ToString($inv), $maxTemp)
}
if ($superado) {
    Write-Output 'UMBRAL SUPERADO: para las mediciones y anotalo en el issue #257.'
    exit 2
}
exit 0
