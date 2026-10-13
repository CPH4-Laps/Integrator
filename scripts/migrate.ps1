<#
.SYNOPSIS
  Aplica las migraciones pendientes de sql/migrations a la base del stack.

.DESCRIPTION
  sql/init.sql solo se ejecuta con el volumen de Postgres vacio; los cambios de esquema posteriores van en
  sql/migrations/NNN-<slug>.sql. Cada archivo se aplica una sola vez, en orden, como superusuario y en una
  transaccion junto con su fila en mail.schema_migrations: si algo falla, no queda nada a medias ni registrado.
  Lo llama bootstrap.ps1, pero tambien se puede ejecutar solo (no toca workflows ni credenciales).

  Si hay migraciones pendientes y la bandeja ya tiene correos, antes hace una copia de seguridad completa
  con scripts/backup.ps1 en backups\ (se restaura con scripts/restore.ps1).

.PARAMETER List
  Solo muestra las migraciones aplicadas y las pendientes; no cambia nada.

.PARAMETER NoBackup
  No hace la copia de seguridad previa.

.PARAMETER BackupDir
  Carpeta de la copia de seguridad (por defecto, backups\ en la raiz del repo).

.PARAMETER Container
  Nombre de un contenedor de Postgres (docker exec) en lugar del servicio postgres de docker compose.
  Para pruebas con un contenedor efimero (tests/sql/probar-migraciones.js).

.PARAMETER MigrationsDir
  Carpeta de migraciones (por defecto, sql/migrations). Para pruebas.
#>
param(
    [switch]$List,
    [switch]$NoBackup,
    [string]$BackupDir,
    [string]$Container,
    [string]$MigrationsDir
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not $MigrationsDir) { $MigrationsDir = Join-Path $root 'sql\migrations' }
if (-not $BackupDir) { $BackupDir = Join-Path $root 'backups' }

$tag = [guid]::NewGuid().ToString('N').Substring(0, 12)
$localFiles = New-Object System.Collections.Generic.List[string]
$copied = $false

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

function Copy-ToPostgres([string]$Path, [string]$Remote) {
    if ($Container) { Invoke-Docker cp $Path "${Container}:$Remote" | Out-Null }
    else { Invoke-Docker compose cp $Path "postgres:$Remote" | Out-Null }
    $script:copied = $true
}

function Invoke-InPostgres([string]$Command) {
    # Usa el superusuario y la base del propio contenedor: ninguna credencial pasa por la linea de comandos.
    if ($Container) { Invoke-Docker exec $Container sh -c $Command }
    else { Invoke-Docker compose exec -T postgres sh -c $Command }
}

function New-SqlFile([string]$Sql) {
    $path = Join-Path ([IO.Path]::GetTempPath()) ("mailhub-mig-{0}-{1}.sql" -f $tag, $localFiles.Count)
    [IO.File]::WriteAllText($path, $Sql, (New-Object Text.UTF8Encoding $false))
    $localFiles.Add($path)
    $path
}

# Ejecuta uno o varios archivos SQL con psql. -Single: todos en una sola transaccion.
function Invoke-Psql([string[]]$Files, [switch]$Single, [switch]$Tuples) {
    $fileArgs = @()
    for ($i = 0; $i -lt $Files.Count; $i++) {
        $remote = "/tmp/mailhub-mig-$tag-$i.sql"
        Copy-ToPostgres $Files[$i] $remote
        $fileArgs += "-f $remote"
    }
    $opts = '-X -q -v ON_ERROR_STOP=1'
    if ($Single) { $opts += ' -1' }
    if ($Tuples) { $opts += ' -At' }
    Invoke-InPostgres ('psql ' + $opts + ' -U $POSTGRES_USER -d $POSTGRES_DB ' + ($fileArgs -join ' '))
}

$prevEncoding = [Console]::OutputEncoding
try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch { }
Push-Location $root
try {
    if (-not (Test-Path $MigrationsDir)) { throw "No existe la carpeta de migraciones: $MigrationsDir" }
    $files = @(Get-ChildItem -Path $MigrationsDir -Filter '*.sql' -File | Sort-Object Name)
    foreach ($f in $files) {
        if ($f.Name -cnotmatch '^\d{3}-[a-z0-9][a-z0-9-]*\.sql$') {
            throw "Nombre de migracion no valido: $($f.Name) (usa NNN-slug.sql, en minusculas)"
        }
    }
    $dup = $files | Group-Object { $_.Name.Substring(0, 3) } | Where-Object Count -gt 1
    if ($dup) { throw "Hay migraciones con el mismo numero: $(($dup | ForEach-Object { $_.Group.Name }) -join ', ')" }

    $exists = Invoke-Psql -Tuples (New-SqlFile "SELECT to_regclass('mail.schema_migrations') IS NOT NULL;")
    $applied = @()
    if ("$exists".Trim() -eq 't') {
        $applied = @(Invoke-Psql -Tuples (New-SqlFile 'SELECT version FROM mail.schema_migrations ORDER BY version;') |
            Where-Object { $_ })
    }
    $pending = @($files | Where-Object { $applied -notcontains $_.BaseName })
    foreach ($v in $applied) {
        if (-not ($files | Where-Object BaseName -eq $v)) { Write-Warning "La migracion $v esta aplicada pero no existe en $MigrationsDir" }
    }

    if ($List) {
        foreach ($f in $files) {
            $state = if ($applied -contains $f.BaseName) { 'aplicada ' } else { 'pendiente' }
            Write-Host "$state  $($f.BaseName)"
        }
        if (-not $files) { Write-Host "No hay migraciones en $MigrationsDir" }
        return
    }

    if (-not $pending) {
        Write-Host "Migraciones: ninguna pendiente ($($applied.Count) aplicadas)."
        return
    }

    Write-Host "Migraciones pendientes: $(($pending | ForEach-Object BaseName) -join ', ')"
    if (-not $NoBackup) {
        $emails = Invoke-Psql -Tuples (New-SqlFile 'SELECT count(*) FROM mail.emails;')
        if ([int]"$emails".Trim() -gt 0) {
            $dest = Join-Path $BackupDir ("mailhub-{0}-antes-de-{1}.sql" -f (Get-Date -Format 'yyyyMMdd-HHmmss'), $pending[0].BaseName)
            $backupArgs = @{ Path = $dest }
            if ($Container) { $backupArgs.Container = $Container }
            & (Join-Path $PSScriptRoot 'backup.ps1') @backupArgs
            Write-Host "Para volver atras: .\scripts\restore.ps1 -Path `"$dest`""
        }
    }

    $control = New-SqlFile @"
SET client_min_messages = warning;
CREATE TABLE IF NOT EXISTS mail.schema_migrations (
    version    text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
);
"@
    Invoke-Psql $control | Out-Host

    foreach ($m in $pending) {
        # La fila de control va primero: otra ejecucion simultanea espera a esta y luego falla por clave duplicada.
        $record = New-SqlFile "INSERT INTO mail.schema_migrations (version) VALUES ('$($m.BaseName)');"
        try {
            Invoke-Psql -Single $record, $m.FullName | Out-Host
        } catch {
            throw "Fallo la migracion $($m.BaseName): se deshizo entera y no se registro. Revisa el error de psql de arriba."
        }
        Write-Host "Aplicada $($m.BaseName)"
    }
} finally {
    if ($copied -and $Container) { Invoke-DockerCleanup exec $Container sh -c "rm -f /tmp/mailhub-mig-$tag*" }
    elseif ($copied) { Invoke-DockerCleanup compose exec -T postgres sh -c "rm -f /tmp/mailhub-mig-$tag*" }
    foreach ($p in $localFiles) { Remove-Item $p -ErrorAction SilentlyContinue }
    Pop-Location
    try { [Console]::OutputEncoding = $prevEncoding } catch { }
}
