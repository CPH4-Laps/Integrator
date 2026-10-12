<#
.SYNOPSIS
  Genera los archivos de prueba EICAR (eicar.com y eicar.zip) dentro del contenedor de n8n, en el volumen mail_files.

.DESCRIPTION
  Copia scripts/fake-mail/eicar.js y binarios.js a una carpeta temporal del contenedor y los ejecuta con el Node de
  la imagen de n8n, como el usuario node. La firma se compone alli a partir de fragmentos: nunca se escribe en el
  disco de Windows ni pasa por PowerShell, asi que Microsoft Defender no la ve. El destino tiene que estar dentro
  de /home/node/.n8n-files (volumen mail_files), donde la lee el workflow 91 (#53). Ver tests/fixtures/README.md (#18).

.PARAMETER Destino
  Carpeta del contenedor (por defecto /home/node/.n8n-files/fixtures). Se sobrescriben eicar.com y eicar.zip.

.PARAMETER Container
  Nombre de un contenedor con la imagen de n8n (docker exec) en lugar del servicio n8n de docker compose.
  Para pruebas con un contenedor efimero (scripts/fake-mail/probar-eicar.js).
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
$local = Join-Path ([IO.Path]::GetTempPath()) "mailhub-eicar-$tag"
$remote = "/tmp/mailhub-eicar-$tag"

# docker compose escribe su progreso en stderr. Con la salida del script redirigida (*> log, Tee-Object, 2>&1),
# PowerShell 5.1 convierte cada linea en un error y 'Stop' aborta (#229): se muestra y solo cuenta $LASTEXITCODE.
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
    # Solo se copian los dos scripts (sin la firma completa); los archivos EICAR se crean dentro del contenedor.
    New-Item -ItemType Directory -Path $local | Out-Null
    Copy-Item (Join-Path $PSScriptRoot 'eicar.js'), (Join-Path $PSScriptRoot 'binarios.js') $local
    if ($Container) { Invoke-Docker cp $local "${target}:$remote" | Out-Null }
    else { Invoke-Docker compose cp $local "${target}:$remote" | Out-Null }

    $salida = Invoke-InN8n $target node "$remote/eicar.js" $Destino
    $salida | ForEach-Object { Write-Host $_ }
    Write-Host "Archivos EICAR generados en $Destino (contenedor $target). En Windows no se ha escrito nada."
} finally {
    Remove-Item $local -Recurse -Force -ErrorAction SilentlyContinue
    if ($Container) { Invoke-DockerCleanup exec -u root $Container rm -rf $remote }
    else { Invoke-DockerCleanup compose exec -T -u root n8n rm -rf $remote }
    Pop-Location
}
