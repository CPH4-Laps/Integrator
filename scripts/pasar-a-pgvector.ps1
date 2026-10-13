<#
.SYNOPSIS
  Pasa el Postgres del stack a la imagen con pgvector (#83) sobre el mismo volumen, con copia previa; o lo
  devuelve a postgres:17-alpine (-VueltaAtras).

.DESCRIPTION
  Las dos imagenes son Postgres 17 sobre Alpine: el directorio de datos (volumen pg_data) es compatible y no hace
  falta volcar y restaurar. El script solo recrea el contenedor de postgres; el volumen no se borra nunca.

  Pasos:
    1. Para n8n (si estaba en marcha) para que nadie escriba durante el cambio.
    2. Cuenta las filas de todas las tablas de la base (backups\mailhub-<fecha>-<paso>-filas-antes.txt).
    3. Copia previa en backups\: pg_dumpall del cluster entero (roles con sus contrasenas cifradas y todas las
       bases; para restaurar en un volumen vacio) y scripts\backup.ps1 de la base (para scripts\restore.ps1).
       Las dos se escriben dentro del contenedor y se copian con docker cp, sin pasar por PowerShell (#165).
    4. Recrea postgres con la imagen nueva (la construye si falta: Internet solo entonces) y espera a que este sano.
    5. Vuelve a contar y compara con el paso 2. Con pgvector, comprueba que CREATE EXTENSION vector funciona
       (dentro de una transaccion que se deshace: no deja la extension instalada).
    6. Vuelve a arrancar n8n. Si algo falla, n8n se queda parado y el script dice como volver atras.

  -VueltaAtras usa docker/postgres/vuelta-atras.yml (postgres:17-alpine) y solo sigue si ninguna base tiene la
  extension vector: con la migracion 003 aplicada, la imagen sin pgvector no puede leer sus tablas. En ese caso,
  restaura antes la copia previa a la 003 con scripts\restore.ps1 o deshaz la 003 (docs/postgres-pgvector.md).
  La vuelta atras dura mientras se use ese archivo: un "docker compose up -d" normal vuelve a la imagen con
  pgvector. Para mantenerla, en .env: COMPOSE_FILE=docker-compose.yml;docker/postgres/vuelta-atras.yml

  Respeta COMPOSE_PROJECT_NAME, COMPOSE_FILE y COMPOSE_ENV_FILES (las pruebas lo usan con un proyecto efimero).

.PARAMETER VueltaAtras
  Devuelve postgres a postgres:17-alpine sobre el mismo volumen.

.PARAMETER BackupDir
  Carpeta de la copia previa y de los recuentos (por defecto, backups\ en la raiz del repo).

.PARAMETER Force
  No pide confirmacion (para scripts).

.EXAMPLE
  .\scripts\pasar-a-pgvector.ps1
.EXAMPLE
  .\scripts\pasar-a-pgvector.ps1 -VueltaAtras
#>
[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'High')]
param(
    [switch]$VueltaAtras,
    [string]$BackupDir,
    [switch]$Force
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$paso = if ($VueltaAtras) { 'vuelta-atras' } else { 'pgvector' }
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backupDir = if ($BackupDir) { [IO.Path]::GetFullPath($BackupDir) } else { Join-Path $root 'backups' }
$tag = [guid]::NewGuid().ToString('N').Substring(0, 12)
$remoteScript = "/tmp/mailhub-pgvector-$tag.sh"
$remoteDump = "/tmp/mailhub-pgvector-$tag.sql"
$localScript = Join-Path ([IO.Path]::GetTempPath()) "mailhub-pgvector-$tag.sh"

# El stderr de docker (avisos, progreso) se muestra sin que PowerShell 5.1 lo convierta en error (#229).
function Invoke-Docker {
    $ErrorActionPreference = 'Continue'
    & docker @args 2>&1 | ForEach-Object {
        if ($_ -is [Management.Automation.ErrorRecord]) { Write-Host $_.Exception.Message } else { $_ }
    }
    if ($LASTEXITCODE -ne 0) { throw "Fallo: docker $($args -join ' ')" }
}
function Invoke-DockerCleanup {
    try { Invoke-Docker @args | Out-Null } catch { }
}

# Subcomandos que corren dentro del contenedor con sus propias variables: ninguna credencial pasa por la linea de comandos.
$sh = @'
set -eu
case "$1" in
  filas)
    psql -X -q -At -F ' ' -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" <<'SQL'
SELECT format('%I.%I', n.nspname, c.relname),
       (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM %I.%I', n.nspname, c.relname), false, true, '')))[1]::text
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%'
ORDER BY 1;
SQL
    ;;
  con-vector)
    for db in $(psql -X -At -U "$POSTGRES_USER" -d postgres -c "SELECT datname FROM pg_database WHERE datallowconn ORDER BY 1"); do
      n=$(psql -X -At -U "$POSTGRES_USER" -d "$db" -c "SELECT count(*) FROM pg_extension WHERE extname = 'vector'")
      [ "$n" = 0 ] || echo "$db"
    done
    ;;
  probar-vector)
    psql -X -q -At -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" <<'SQL'
BEGIN;
CREATE EXTENSION vector;
SELECT 'vector ' || extversion FROM pg_extension WHERE extname = 'vector';
SELECT 'halfvec ' || ('[1,0,0]'::halfvec(3) <=> '[0,1,0]'::halfvec(3));
ROLLBACK;
SQL
    ;;
  volcar)
    pg_dumpall -U "$POSTGRES_USER" -f "$2"
    sha256sum "$2" | cut -d ' ' -f 1
    ;;
esac
'@

# docker compose cp escribe su progreso en stderr: solo se muestra si falla.
function Copy-Docker([string]$From, [string]$To) {
    $ErrorActionPreference = 'Continue'
    $out = & docker compose cp $From $To 2>&1 | ForEach-Object {
        if ($_ -is [Management.Automation.ErrorRecord]) { $_.Exception.Message } else { "$_" }
    }
    if ($LASTEXITCODE -ne 0) { throw "Fallo: docker compose cp $From $To`n$($out -join "`n")" }
}
function Invoke-InPostgres {
    Copy-Docker $localScript "postgres:$remoteScript"
    Invoke-Docker compose exec -T postgres sh $remoteScript @args
}
function Get-PostgresImage {
    $id = "$(Invoke-Docker compose ps -q postgres)".Trim()
    if (-not $id) { return $null }
    "$(Invoke-Docker inspect --format '{{.Config.Image}}' $id)".Trim()
}
function Get-RowCounts([string]$Path) {
    $lines = @(Invoke-InPostgres filas | ForEach-Object { "$_" })
    [IO.File]::WriteAllText($Path, (($lines -join "`n") + "`n"), (New-Object Text.UTF8Encoding $false))
    $lines
}

Push-Location $root
$n8nWasRunning = $false
$ok = $false
$savedComposeFile = $env:COMPOSE_FILE
try {
    if ($VueltaAtras) {
        $base = if ($env:COMPOSE_FILE) { $env:COMPOSE_FILE } else { 'docker-compose.yml' }
        $env:COMPOSE_FILE = $base + [IO.Path]::PathSeparator + (Join-Path $root 'docker\postgres\vuelta-atras.yml')
    }
    $target = ((Invoke-Docker compose config --format json) -join "`n" | ConvertFrom-Json).services.postgres.image
    $current = Get-PostgresImage
    if (-not $current -or -not [bool]"$(Invoke-Docker compose ps -q --status running postgres)".Trim()) {
        throw 'postgres no esta en marcha. Arranca el stack (docker compose up -d) antes; con un volumen nuevo no hace falta este script.'
    }
    if ($current -eq $target) {
        Write-Host "postgres ya usa $target; nada que hacer."
        $ok = $true
        return
    }
    Write-Host "postgres: $current -> $target (mismo volumen)"
    [IO.File]::WriteAllText($localScript, $sh.Replace("`r`n", "`n"), (New-Object Text.UTF8Encoding $false))

    if ($VueltaAtras) {
        $withVector = @(Invoke-InPostgres con-vector | Where-Object { "$_".Trim() })
        if ($withVector.Count) {
            throw ("Bases con la extension vector: $($withVector -join ', '). postgres:17-alpine no puede leerlas. " +
                'Restaura antes la copia previa a la migracion 003 (scripts\restore.ps1) o deshaz la 003 con ' +
                'sql\deshacer\003-trozos-pgvector.sql (borra mail.chunks; los embeddings se regeneran). ' +
                'Ver docs\postgres-pgvector.md.')
        }
    }
    if (-not ($Force -or $PSCmdlet.ShouldProcess("postgres ($current)", "Copia previa y cambio a $target"))) {
        $ok = $true
        return
    }

    $n8nWasRunning = [bool]"$(Invoke-Docker compose ps -q --status running n8n)".Trim()
    if ($n8nWasRunning) {
        Write-Host 'Parando n8n durante el cambio...'
        Invoke-Docker compose stop n8n | Out-Null
    }

    if (-not (Test-Path $backupDir)) { New-Item -ItemType Directory -Path $backupDir | Out-Null }
    $prefix = Join-Path $backupDir "mailhub-$stamp-antes-de-$paso"
    $before = Get-RowCounts "$prefix-filas.txt"
    Write-Host "Filas antes: $($before.Count) tablas ($prefix-filas.txt)"

    $clusterDump = "$prefix-cluster.sql"
    $remoteHash = "$(Invoke-InPostgres volcar $remoteDump)".Trim()
    Copy-Docker "postgres:$remoteDump" $clusterDump
    $localHash = (Get-FileHash -Algorithm SHA256 -Path $clusterDump).Hash.ToLowerInvariant()
    if ($localHash -ne $remoteHash) { throw "La copia $clusterDump no coincide con la del contenedor (sha256 $localHash frente a $remoteHash)." }
    Write-Host "Copia del cluster (pg_dumpall): $clusterDump ($((Get-Item $clusterDump).Length) bytes, sha256 $localHash)"
    & (Join-Path $PSScriptRoot 'backup.ps1') -Path "$prefix.sql"

    if (-not $VueltaAtras) {
        $null = & docker image inspect $target 2>&1
        if ($LASTEXITCODE -ne 0) {
            Write-Host "Construyendo $target (necesita Internet)..."
            Invoke-Docker compose build postgres | Out-Host
        }
    }
    Write-Host "Recreando postgres con $target..."
    Invoke-Docker compose up -d --no-deps --wait --wait-timeout 180 postgres | Out-Host
    $now = Get-PostgresImage
    if ($now -ne $target) { throw "postgres usa $now en lugar de $target." }

    $after = Get-RowCounts "$prefix-filas-despues.txt"
    $diff = @(Compare-Object $before $after)
    if ($diff.Count) {
        throw "El recuento de filas ha cambiado ($prefix-filas.txt frente a $prefix-filas-despues.txt): $(($diff | ForEach-Object { "$($_.SideIndicator) $($_.InputObject)" }) -join '; ')"
    }
    Write-Host "Filas despues: iguales en las $($after.Count) tablas."
    if (-not $VueltaAtras) {
        $probe = @(Invoke-InPostgres probar-vector | ForEach-Object { "$_" })
        if (-not ($probe -match '^vector \d')) { throw "CREATE EXTENSION vector no funciona: $($probe -join ' ')" }
        Write-Host "pgvector disponible ($($probe -join ', ')); la extension no queda instalada hasta la migracion 003."
    }
    $ok = $true
} finally {
    Remove-Item $localScript -ErrorAction SilentlyContinue
    Invoke-DockerCleanup compose exec -T postgres rm -f $remoteScript $remoteDump
    if ($n8nWasRunning) {
        if ($ok) {
            Write-Host 'Arrancando n8n...'
            Invoke-DockerCleanup compose start n8n
        } else {
            Write-Host 'n8n se queda parado. Revisa el error; para volver a la imagen anterior sin perder datos:'
            Write-Host "  .\scripts\pasar-a-pgvector.ps1 $(if ($VueltaAtras) { '' } else { '-VueltaAtras' })".TrimEnd()
            Write-Host '  y, si faltaran datos, .\scripts\restore.ps1 -Path <copia previa de backups\>'
        }
    }
    $env:COMPOSE_FILE = $savedComposeFile
    Pop-Location
}
if ($ok) { Write-Host "Hecho: postgres con $target." }
