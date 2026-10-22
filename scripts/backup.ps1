<#
.SYNOPSIS
  Copia de seguridad de la base del stack (correo unificado y datos de n8n), sin el historial de ejecuciones de n8n.

.DESCRIPTION
  pg_dump escribe la copia en un archivo DENTRO del contenedor de Postgres y despues se copia con docker cp,
  sin pasar los bytes por PowerShell: en Windows PowerShell 5.1, "pg_dump ... > archivo" guarda UTF-16 y
  corrompe los acentos (#165). Al terminar compara el sha256 de los dos lados y borra el archivo del contenedor.

  Formato segun la extension de -Path:
    .sql   texto plano UTF-8 sin BOM (pg_dump -Fp -E UTF8), legible; es el formato por defecto. Se comprueba que
           termina con "PostgreSQL database dump complete".
    .dump  formato custom comprimido (pg_dump -Fc). Se comprueba dentro del contenedor con pg_restore -l (indice) y
           leyendo el archivo entero con pg_restore -f /dev/null, sin restaurar nada.
  Para restaurar: .\scripts\restore.ps1 -Path <archivo>. Guarda aparte una copia de .env: sin la
  N8N_ENCRYPTION_KEY las credenciales de n8n de la copia no se pueden descifrar.

  Historial de ejecuciones de n8n (#885): por defecto la copia lleva el esquema de execution_entity, execution_data,
  execution_metadata, execution_annotations y execution_annotation_tags, pero no sus filas (--exclude-table-data):
  son las ejecuciones de las ultimas 48 h (#817), unos 1,8 GB. Al restaurar, n8n arranca sin historial de ejecuciones;
  workflows, credenciales cifradas, ajustes y todo el esquema mail se copian enteros. Si alguna otra tabla con filas
  apunta a una ejecucion (claves foraneas de test_case_execution o chat_hub_messages), la restauracion fallaria: en ese
  caso la copia se hace completa y lo avisa. Con -ConEjecuciones la copia es siempre completa.

.PARAMETER Path
  Archivo de destino (por defecto, backups\mailhub-<fecha>.sql en la raiz del repo). No se sobrescribe.

.PARAMETER ConEjecuciones
  Incluye tambien las filas del historial de ejecuciones de n8n.

.PARAMETER Container
  Nombre de un contenedor de Postgres (docker exec) en lugar del servicio postgres de docker compose.
  Para pruebas con un contenedor efimero (tests/sql/probar-backup.js).
#>
param(
    [string]$Path,
    [switch]$ConEjecuciones,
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

$tablasEjecuciones = @('public.execution_entity', 'public.execution_data', 'public.execution_metadata',
                       'public.execution_annotations', 'public.execution_annotation_tags')

$tag = [guid]::NewGuid().ToString('N').Substring(0, 12)
$remoteFile = "/tmp/mailhub-backup-$tag$([IO.Path]::GetExtension($Path).ToLowerInvariant())"
$remoteScript = "/tmp/mailhub-backup-$tag.sh"
$remoteSql = "/tmp/mailhub-backup-$tag-ejecuciones.sql"
$localScript = Join-Path ([IO.Path]::GetTempPath()) "mailhub-backup-$tag.sh"
$localSql = Join-Path ([IO.Path]::GetTempPath()) "mailhub-backup-$tag-ejecuciones.sql"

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

# Una linea "<filas que apuntan a ejecuciones desde otras tablas>|<tablas de ejecuciones que existen>".
$lista = ($tablasEjecuciones | ForEach-Object { "'$_'" }) -join ', '
$sqlEjecuciones = @"
WITH ex AS (SELECT to_regclass(t) AS oid FROM unnest(ARRAY[$lista]) t WHERE to_regclass(t) IS NOT NULL)
SELECT coalesce((SELECT sum((xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM %s WHERE %s',
           c.conrelid::regclass, (SELECT string_agg(format('%I IS NOT NULL', a.attname), ' AND ')
                                  FROM unnest(c.conkey) k JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k)),
           false, true, '')))[1]::text::bigint)
         FROM pg_constraint c
        WHERE c.contype = 'f' AND c.confrelid IN (SELECT oid FROM ex) AND c.conrelid NOT IN (SELECT oid FROM ex)), 0)
       || '|' || coalesce((SELECT string_agg(n.nspname || '.' || r.relname, ' ')
                             FROM ex JOIN pg_class r ON r.oid = ex.oid JOIN pg_namespace n ON n.oid = r.relnamespace), '');
"@

# Script de shell (LF) con las variables del propio contenedor: ninguna credencial pasa por la linea de comandos.
# Solo imprime estados, conteos y el sha256; nunca contenido de la base.
$sh = @'
set -eu
out="$1"; fmt="$2"; modo="$3"; sql="$4"
excl=""; tablas=""
if [ "$modo" = excluir ]; then
  r=$(psql -X -At -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f "$sql")
  refs="${r%%|*}"; tablas="${r#*|}"
  if [ "$refs" = 0 ]; then
    for t in $tablas; do excl="$excl --exclude-table-data=$t"; done
    echo "ejecuciones=sin filas (esquema incluido): ${tablas:-ninguna tabla}"
  else
    tablas=""
    echo "AVISO ejecuciones=incluidas: $refs filas de otras tablas apuntan a ejecuciones; la copia va completa."
  fi
else
  echo "ejecuciones=incluidas (-ConEjecuciones)"
fi
pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -E UTF8 -F "$fmt" $excl -f "$out"
if [ "$fmt" = c ]; then
  toc="$out.toc"
  pg_restore -l "$out" > "$toc"
  echo "indice=$(grep -c '^[0-9]' "$toc" || true) entradas, $(grep -c ' TABLE DATA ' "$toc" || true) con datos"
  for t in $tablas; do
    s="${t%%.*}"; n="${t#*.}"
    grep -q " TABLE $s $n " "$toc" || { rm -f "$toc"; echo "Falta el esquema de $t en la copia." >&2; exit 3; }
    if grep -q " TABLE DATA $s $n " "$toc"; then rm -f "$toc"; echo "La copia lleva filas de $t." >&2; exit 3; fi
  done
  rm -f "$toc"
  pg_restore -f /dev/null "$out"
  echo "lectura completa=ok"
else
  for t in $tablas; do
    grep -q "^CREATE TABLE $t (" "$out" || { echo "Falta el esquema de $t en la copia." >&2; exit 3; }
    if grep -q "^COPY $t " "$out"; then echo "La copia lleva filas de $t." >&2; exit 3; fi
  done
fi
echo "sha256=$(sha256sum "$out" | cut -d ' ' -f 1)"
'@
Push-Location $root
try {
    $dir = Split-Path -Parent $Path
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }
    $utf8 = New-Object Text.UTF8Encoding $false
    [IO.File]::WriteAllText($localScript, $sh.Replace("`r`n", "`n"), $utf8)
    [IO.File]::WriteAllText($localSql, $sqlEjecuciones.Replace("`r`n", "`n"), $utf8)
    Copy-Docker $localScript "${target}:$remoteScript"
    Copy-Docker $localSql "${target}:$remoteSql"
    $modo = if ($ConEjecuciones) { 'incluir' } else { 'excluir' }
    $remoteHash = $null
    foreach ($linea in @(Invoke-InPostgres sh $remoteScript $remoteFile $format $modo $remoteSql)) {
        $l = "$linea".Trim()
        if ($l -like 'sha256=*') { $remoteHash = $l.Substring(7) } elseif ($l) { Write-Host "  $l" }
    }
    if (-not $remoteHash) { throw 'El contenedor no devolvio el sha256 de la copia.' }
    Copy-Docker "${target}:$remoteFile" $Path

    $localHash = (Get-FileHash -Algorithm SHA256 -Path $Path).Hash.ToLowerInvariant()
    if ($localHash -ne $remoteHash) {
        Remove-Item $Path -ErrorAction SilentlyContinue
        throw "La copia no coincide con la del contenedor (sha256 $localHash frente a $remoteHash); se ha borrado."
    }
    $size = (Get-Item $Path).Length
    $head = New-Object byte[] 5
    $fs = [IO.File]::OpenRead($Path)
    try { [void]$fs.Read($head, 0, 5) } finally { $fs.Close() }
    if ($format -eq 'p') {
        if (($head[0] -eq 0xEF -and $head[1] -eq 0xBB) -or ($head[0] -eq 0xFF -and $head[1] -eq 0xFE)) {
            throw "La copia $Path empieza por un BOM; no deberia ocurrir con pg_dump."
        }
        # pg_dump escribe esta linea al final: sin ella el volcado esta cortado (#866). Length es Int64: con un Int32
        # como primer argumento, PowerShell 5.1 elige Min(Int32, Int32) y falla con copias de mas de 2 GiB (#885).
        $fs = [IO.File]::OpenRead($Path)
        try {
            $n = [int][Math]::Min([long]512, $fs.Length)
            [void]$fs.Seek(-$n, [IO.SeekOrigin]::End)
            $tail = New-Object byte[] $n
            [void]$fs.Read($tail, 0, $n)
        } finally { $fs.Close() }
        if ([Text.Encoding]::ASCII.GetString($tail) -notmatch 'PostgreSQL database dump complete') {
            Remove-Item $Path -ErrorAction SilentlyContinue
            throw "La copia $Path no termina con 'PostgreSQL database dump complete' (volcado incompleto); se ha borrado."
        }
    } elseif ([Text.Encoding]::ASCII.GetString($head) -ne 'PGDMP') {
        Remove-Item $Path -ErrorAction SilentlyContinue
        throw "La copia $Path no empieza por PGDMP (formato custom de pg_dump); se ha borrado."
    }
    Write-Host "Copia de seguridad: $Path ($size bytes, sha256 $localHash)"
} finally {
    Remove-Item $localScript, $localSql -ErrorAction SilentlyContinue
    if ($Container) { Invoke-DockerCleanup exec $Container rm -f $remoteFile $remoteScript $remoteSql "$remoteFile.toc" }
    else { Invoke-DockerCleanup compose exec -T postgres rm -f $remoteFile $remoteScript $remoteSql "$remoteFile.toc" }
    Pop-Location
}
