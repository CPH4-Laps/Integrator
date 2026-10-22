<#
.SYNOPSIS
  Copia de seguridad completa de la base del stack (correo unificado y datos de n8n).

.DESCRIPTION
  pg_dump escribe la copia en un archivo DENTRO del contenedor de Postgres y despues se copia con docker cp,
  sin pasar los bytes por PowerShell: en Windows PowerShell 5.1, "pg_dump ... > archivo" guarda UTF-16 y
  corrompe los acentos (#165). Al terminar compara el sha256 de los dos lados y borra el archivo del contenedor.

  Formato segun la extension de -Path:
    .sql   texto plano UTF-8 sin BOM (pg_dump -Fp -E UTF8), legible; es el formato por defecto.
    .dump  formato custom comprimido (pg_dump -Fc).
  Para restaurar: .\scripts\restore.ps1 -Path <archivo>. Guarda aparte una copia de .env: sin la
  N8N_ENCRYPTION_KEY las credenciales de n8n de la copia no se pueden descifrar.

.PARAMETER Path
  Archivo de destino (por defecto, backups\mailhub-<fecha>.sql en la raiz del repo). No se sobrescribe.

.PARAMETER Container
  Nombre de un contenedor de Postgres (docker exec) en lugar del servicio postgres de docker compose.
  Para pruebas con un contenedor efimero (tests/sql/probar-backup.js).
#>
param(
    [string]$Path,
    [string]$Container
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not $Path) { $Path = Join-Path $root ("backups\mailhub-{0}.sql" -f (Get-Date -Format 'yyyyMMdd-HHmmss')) }
$Path = [IO.Path]::GetFullPath($Path)
$format = switch ([IO.Path]::GetExtension($Path).ToLowerInvariant()) {
    '.sql' { 'p' }
    '.dump' { 'c' }
    default { throw "Extension no admitida en $Path (usa .sql o .dump)" }
}
if (Test-Path $Path) { throw "Ya existe $Path; elige otro nombre." }

$tag = [guid]::NewGuid().ToString('N').Substring(0, 12)
$remoteFile = "/tmp/mailhub-backup-$tag$([IO.Path]::GetExtension($Path).ToLowerInvariant())"
$remoteScript = "/tmp/mailhub-backup-$tag.sh"
$localScript = Join-Path ([IO.Path]::GetTempPath()) "mailhub-backup-$tag.sh"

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

function Invoke-InPostgres {
    if ($Container) { Invoke-Docker exec $Container @args } else { Invoke-Docker compose exec -T postgres @args }
}

function Copy-Docker([string]$From, [string]$To) {
    if ($Container) { Invoke-Docker cp $From $To | Out-Null } else { Invoke-Docker compose cp $From $To | Out-Null }
}
$target = if ($Container) { $Container } else { 'postgres' }

# Script de shell (LF) con las variables del propio contenedor: ninguna credencial pasa por la linea de comandos.
$sh = @'
set -eu
pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -E UTF8 -F "$2" -f "$1"
sha256sum "$1" | cut -d ' ' -f 1
'@
Push-Location $root
try {
    $dir = Split-Path -Parent $Path
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }
    [IO.File]::WriteAllText($localScript, $sh.Replace("`r`n", "`n"), (New-Object Text.UTF8Encoding $false))
    Copy-Docker $localScript "${target}:$remoteScript"
    $remoteHash = "$(Invoke-InPostgres sh $remoteScript $remoteFile $format)".Trim()
    Copy-Docker "${target}:$remoteFile" $Path

    $localHash = (Get-FileHash -Algorithm SHA256 -Path $Path).Hash.ToLowerInvariant()
    if ($localHash -ne $remoteHash) {
        Remove-Item $Path -ErrorAction SilentlyContinue
        throw "La copia no coincide con la del contenedor (sha256 $localHash frente a $remoteHash); se ha borrado."
    }
    $size = (Get-Item $Path).Length
    if ($format -eq 'p') {
        $head = New-Object byte[] 3
        $fs = [IO.File]::OpenRead($Path)
        try { [void]$fs.Read($head, 0, 3) } finally { $fs.Close() }
        if (($head[0] -eq 0xEF -and $head[1] -eq 0xBB) -or ($head[0] -eq 0xFF -and $head[1] -eq 0xFE)) {
            throw "La copia $Path empieza por un BOM; no deberia ocurrir con pg_dump."
        }
        # pg_dump escribe esta linea al final: sin ella el volcado esta cortado (#866).
        $fs = [IO.File]::OpenRead($Path)
        try {
            $n = [int][Math]::Min(512, $fs.Length)
            [void]$fs.Seek(-$n, [IO.SeekOrigin]::End)
            $tail = New-Object byte[] $n
            [void]$fs.Read($tail, 0, $n)
        } finally { $fs.Close() }
        if ([Text.Encoding]::ASCII.GetString($tail) -notmatch 'PostgreSQL database dump complete') {
            Remove-Item $Path -ErrorAction SilentlyContinue
            throw "La copia $Path no termina con 'PostgreSQL database dump complete' (volcado incompleto); se ha borrado."
        }
    }
    Write-Host "Copia de seguridad: $Path ($size bytes, sha256 $localHash)"
} finally {
    Remove-Item $localScript -ErrorAction SilentlyContinue
    if ($Container) { Invoke-DockerCleanup exec $Container rm -f $remoteFile $remoteScript }
    else { Invoke-DockerCleanup compose exec -T postgres rm -f $remoteFile $remoteScript }
    Pop-Location
}
