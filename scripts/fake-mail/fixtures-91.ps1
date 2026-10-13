<#
.SYNOPSIS
  Escribe en el volumen mail_files los adjuntos que inyecta el workflow 91 Prueba de adjuntos (#53).

.DESCRIPTION
  Copia el generador de correos fake (generar.js, adjuntos.js, binarios.js, eicar.js y fixtures-91.js) a una
  carpeta temporal del contenedor de n8n con docker compose cp y lo ejecuta con el Node de la imagen, como el
  usuario node. Los archivos se generan alli, identicos byte a byte a los del manifiesto: PDF limpio, pixel,
  falso PDF con MZ, ZIP y PDF cifrados, PDF de 30 MiB, eicar.com y eicar.zip. Los cifrados y EICAR nunca se
  escriben en el disco de Windows. Ver tests/fixtures/README.md.

.PARAMETER Destino
  Carpeta del contenedor (por defecto /home/node/.n8n-files/fixtures, la que lee 91). Se sobrescriben los archivos.

.PARAMETER Container
  Nombre de un contenedor con la imagen de n8n (docker exec) en lugar del servicio n8n de docker compose.
  Para pruebas con un proyecto efimero (tests/av/probar-91.js).
#>
param(
    [string]$Destino = '/home/node/.n8n-files/fixtures',
    [string]$Container
)

$ErrorActionPreference = 'Stop'
if ($Destino -cnotmatch '^/home/node/\.n8n-files(/[A-Za-z0-9_-][A-Za-z0-9._-]*)*/?$') {
    throw "Destino no admitido: $Destino (tiene que estar dentro de /home/node/.n8n-files, el volumen mail_files)."
}

$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$tag = [guid]::NewGuid().ToString('N').Substring(0, 12)
$local = Join-Path ([IO.Path]::GetTempPath()) "mailhub-fixtures91-$tag"
$remote = "/tmp/mailhub-fixtures91-$tag"

# docker compose escribe su progreso en stderr. Con la salida del script redirigida (*> log, Tee-Object, 2>&1),
# PowerShell 5.1 convierte cada linea en un error y 'Stop' aborta (#229, #364): se muestra y solo cuenta $LASTEXITCODE.
function Invoke-Docker {
    $ErrorActionPreference = 'Continue'
    & docker @args 2>&1 | ForEach-Object {
        if ($_ -is [Management.Automation.ErrorRecord]) { Write-Host $_.Exception.Message } else { $_ }
    }
    if ($LASTEXITCODE -ne 0) { throw "Fallo: docker $($args -join ' ')" }
}

# Para los finally: un fallo al limpiar no tapa el resultado ni el error del script.
function Invoke-DockerCleanup {
    try { Invoke-Docker @args | Out-Null } catch { }
}

function Invoke-InN8n {
    if ($Container) { Invoke-Docker exec @args } else { Invoke-Docker compose exec -T @args }
}
$target = if ($Container) { $Container } else { 'n8n' }

Push-Location $root
try {
    # Solo se copian scripts (ninguno contiene la firma EICAR completa ni un archivo cifrado).
    New-Item -ItemType Directory -Path $local | Out-Null
    foreach ($f in 'generar.js', 'adjuntos.js', 'binarios.js', 'eicar.js', 'fixtures-91.js') {
        Copy-Item (Join-Path $PSScriptRoot $f) $local
    }
    if ($Container) { Invoke-Docker cp $local "${target}:$remote" | Out-Null }
    else { Invoke-Docker compose cp $local "${target}:$remote" | Out-Null }

    $salida = Invoke-InN8n $target node "$remote/fixtures-91.js" $Destino
    $salida | ForEach-Object { Write-Host $_ }
    Write-Host "Adjuntos de 91 generados en $Destino (contenedor $target). En Windows no se ha escrito ningun binario."
} finally {
    Remove-Item $local -Recurse -Force -ErrorAction SilentlyContinue
    if ($Container) { Invoke-DockerCleanup exec -u root $Container rm -rf $remote }
    else { Invoke-DockerCleanup compose exec -T -u root n8n rm -rf $remote }
    Pop-Location
}
