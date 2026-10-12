<#
.SYNOPSIS
  Restaura una copia hecha con scripts/backup.ps1 (o con migrate.ps1) en la base del stack.

.DESCRIPTION
  Copia el archivo al contenedor de Postgres con docker cp (sin pasar los bytes por PowerShell) y lo restaura
  primero en una base temporal. Solo si la restauracion termina sin errores sustituye la base actual; si falla,
  la base actual queda intacta. Se pierde todo lo posterior a la copia, tambien lo que haya hecho n8n.

  Con docker compose para n8n mientras restaura (tiene conexiones abiertas a la base) y lo vuelve a arrancar
  si estaba en marcha. Cierra antes cualquier otro cliente SQL conectado (puerto 5433).

  .sql  se restaura con psql en una sola transaccion. Debe ser UTF-8: las copias UTF-16 que generaba
        "pg_dump ... > archivo" en PowerShell 5.1 se rechazan, porque ya tienen los acentos corruptos (#165).
  .dump se restaura con pg_restore en una sola transaccion.

.PARAMETER Path
  Archivo .sql o .dump que restaurar.

.PARAMETER Force
  No pide confirmacion (para scripts).

.PARAMETER Container
  Nombre de un contenedor de Postgres (docker exec) en lugar del servicio postgres de docker compose.
  Para pruebas con un contenedor efimero (tests/sql/probar-backup.js); no para ni arranca n8n.

.EXAMPLE
  .\scripts\restore.ps1 -Path backups\mailhub-20261011-163000.sql
#>
[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'High')]
param(
    [Parameter(Mandatory = $true)][string]$Path,
    [switch]$Force,
    [string]$Container
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$Path = [IO.Path]::GetFullPath($Path)
if (-not (Test-Path $Path -PathType Leaf)) { throw "No existe $Path" }
$ext = [IO.Path]::GetExtension($Path).ToLowerInvariant()
if ($ext -notin '.sql', '.dump') { throw "Extension no admitida en $Path (usa .sql o .dump)" }

$head = New-Object byte[] 5
$fs = [IO.File]::OpenRead($Path)
try { $read = $fs.Read($head, 0, 5) } finally { $fs.Close() }
if ($read -lt 5) { throw "$Path esta vacio o incompleto." }
if ($ext -eq '.sql') {
    if (($head[0] -eq 0xFF -and $head[1] -eq 0xFE) -or ($head[0] -eq 0xFE -and $head[1] -eq 0xFF)) {
        throw "$Path esta en UTF-16 (copia hecha con 'pg_dump ... >' en PowerShell 5.1, #165). Sus acentos ya estan corruptos; no se restaura."
    }
    if ($head[0] -eq 0xEF -and $head[1] -eq 0xBB -and $head[2] -eq 0xBF) {
        throw "$Path empieza por un BOM UTF-8; pg_dump no lo genera, asi que el archivo se ha editado o convertido. No se restaura."
    }
} elseif ([Text.Encoding]::ASCII.GetString($head) -ne 'PGDMP') {
    throw "$Path no es una copia en formato custom de pg_dump."
}

if (-not ($Force -or $PSCmdlet.ShouldProcess('base del stack', "Sustituir por el contenido de $Path"))) { return }

$tag = [guid]::NewGuid().ToString('N').Substring(0, 12)
$remoteFile = "/tmp/mailhub-restore-$tag$ext"
$remoteScript = "/tmp/mailhub-restore-$tag.sh"
$localScript = Join-Path ([IO.Path]::GetTempPath()) "mailhub-restore-$tag.sh"
$target = if ($Container) { $Container } else { 'postgres' }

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

# Restaura en <base>_restaurando y solo si va bien cambia una base por otra. Si algo falla, borra la temporal.
$sh = @'
set -eu
file="$1"
tmp="${POSTGRES_DB}_restaurando"
dropdb -U "$POSTGRES_USER" --if-exists "$tmp"
createdb -U "$POSTGRES_USER" "$tmp"
ok=1
case "$file" in
  *.sql)  psql -X -q -v ON_ERROR_STOP=1 -1 -U "$POSTGRES_USER" -d "$tmp" -f "$file" > /dev/null || ok=0 ;;
  *.dump) pg_restore --exit-on-error -1 -U "$POSTGRES_USER" -d "$tmp" "$file" || ok=0 ;;
esac
if [ "$ok" -ne 1 ]; then
  dropdb -U "$POSTGRES_USER" --if-exists "$tmp"
  echo "La restauracion fallo; la base $POSTGRES_DB no se ha tocado." >&2
  exit 1
fi
if ! dropdb -U "$POSTGRES_USER" "$POSTGRES_DB"; then
  dropdb -U "$POSTGRES_USER" --if-exists "$tmp"
  echo "No se pudo sustituir $POSTGRES_DB (hay clientes conectados?); no se ha tocado." >&2
  exit 1
fi
psql -X -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres -c "ALTER DATABASE \"$tmp\" RENAME TO \"$POSTGRES_DB\""
'@

$n8nWasRunning = $false
Push-Location $root
try {
    if (-not $Container) {
        $n8nWasRunning = [bool](& docker compose ps -q --status running n8n)
        if ($n8nWasRunning) { Invoke-Docker compose stop n8n | Out-Null }
    }
    [IO.File]::WriteAllText($localScript, $sh.Replace("`r`n", "`n"), (New-Object Text.UTF8Encoding $false))
    Copy-Docker $localScript "${target}:$remoteScript"
    Copy-Docker $Path "${target}:$remoteFile"
    Invoke-InPostgres sh $remoteScript $remoteFile | Out-Host
    Write-Host "Restaurada $Path"
} finally {
    Remove-Item $localScript -ErrorAction SilentlyContinue
    if ($Container) { Invoke-DockerCleanup exec $Container rm -f $remoteFile $remoteScript }
    else { Invoke-DockerCleanup compose exec -T postgres rm -f $remoteFile $remoteScript }
    if ($n8nWasRunning) { Invoke-DockerCleanup compose start n8n }
    Pop-Location
}
