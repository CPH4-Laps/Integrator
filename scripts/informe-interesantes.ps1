<#
.SYNOPSIS
  Informe local de correos interesantes (#774): cursos y becas gratis, herramientas gratis y webinars.

.DESCRIPTION
  Escribe un archivo Markdown con, por categoria (etiquetas ia:curso-gratis, ia:herramienta-gratis, ia:webinar-proximo,
  ia:webinar-grabado e ia:webinar-vencido de 16, migracion 030): fecha de recepcion, remitente, asunto, enlace principal
  o de grabacion y fecha del evento. El archivo es SOLO para ti y queda fuera de git (por defecto en
  C:\Code\Davi\informes-mailhub). Nada sale de la maquina.
  psql lo escribe dentro del contenedor de Postgres y se copia con docker compose cp (sin pasar por la consola): la
  consola solo muestra la ruta y el numero de filas por categoria, nunca asuntos, remitentes ni enlaces.

.PARAMETER Carpeta
  Carpeta de destino (se crea si no existe). Si esta dentro del repo, ponla en .gitignore.

.EXAMPLE
  .\scripts\informe-interesantes.ps1
#>
param([string]$Carpeta = 'C:\Code\Davi\informes-mailhub')

$ErrorActionPreference = 'Stop'
$raiz = Split-Path -Parent $PSScriptRoot
New-Item -ItemType Directory -Force -Path $Carpeta | Out-Null
$archivo = Join-Path $Carpeta ("interesantes-{0}.md" -f (Get-Date -Format 'yyyy-MM-dd-HHmm'))
$tmp = '/tmp/mailhub-interesantes.md'

# Solo ASCII (va por stdin); los acentos del informe van como escapes U&.
$sql = @'
BEGIN TRANSACTION READ ONLY;
SET LOCAL statement_timeout = '60s';
WITH cat(orden, tag, titulo) AS (VALUES
    (1, 'ia:curso-gratis', 'Cursos, becas y certificaciones gratis'),
    (2, 'ia:herramienta-gratis', U&'Herramientas, licencias y cr\00E9ditos gratis'),
    (3, 'ia:webinar-proximo', U&'Webinars pr\00F3ximos'),
    (4, 'ia:webinar-grabado', U&'Webinars pasados con grabaci\00F3n'),
    (5, 'ia:webinar-vencido', U&'Webinars pasados sin grabaci\00F3n (candidatos a revisar)')
), f AS (
    SELECT c.orden, c.titulo, e.received_at, r.event_date,
           replace(regexp_replace(left(coalesce(nullif(e.from_name, '') || ' <' || e.from_addr || '>', e.from_addr, ''), 120), '\s+', ' ', 'g'), '|', '/') AS de,
           replace(regexp_replace(left(coalesce(e.subject, ''), 160), '\s+', ' ', 'g'), '|', '/') AS asunto,
           replace(coalesce(r.recording_url, r.main_url, ''), '|', '%7C') AS enlace,
           r.recording_url IS NOT NULL AS es_grabacion
      FROM cat c
      JOIN mail.emails e ON c.tag = ANY (e.tags)
      LEFT JOIN mail.interest_results r ON r.email_id = e.id
)
SELECT string_agg(linea, E'\n' ORDER BY o1, o2, o3) FROM (
    SELECT 0 AS o1, 0 AS o2, 0::bigint AS o3,
           '# Correos interesantes (' || to_char(now() AT TIME ZONE 'America/Bogota', 'YYYY-MM-DD HH24:MI') || ')' || E'\n\n'
           || U&'Generado por scripts/informe-interesantes.ps1 con la IA local (#774). Solo para ti: no lo compartas.' AS linea
    UNION ALL
    SELECT c.orden, 0, 0, E'\n## ' || c.titulo || ' (' || (SELECT count(*) FROM f WHERE f.orden = c.orden) || ')' || E'\n\n'
           || U&'| Recibido | Remitente | Asunto | Enlace | Fecha del evento |' || E'\n' || '|---|---|---|---|---|'
      FROM cat c
    UNION ALL
    SELECT f.orden, 1, -extract(epoch FROM f.received_at)::bigint,
           '| ' || to_char(f.received_at AT TIME ZONE 'America/Bogota', 'YYYY-MM-DD') || ' | ' || f.de || ' | ' || f.asunto || ' | '
           || CASE WHEN f.enlace = '' THEN '' ELSE '[' || CASE WHEN f.es_grabacion THEN U&'grabaci\00F3n' ELSE 'enlace' END || '](' || f.enlace || ')' END
           || ' | ' || coalesce(to_char(f.event_date, 'YYYY-MM-DD'), '') || ' |'
      FROM f
) x;
ROLLBACK;
'@

Push-Location $raiz
# docker compose escribe su progreso en stderr: con Stop, PowerShell 5.1 lo convierte en error y corta el script.
$ErrorActionPreference = 'Continue'
try {
    $sql | & docker compose exec -T postgres sh -c "psql -X -q -At -v ON_ERROR_STOP=1 -U `"`$POSTGRES_USER`" -d `"`$POSTGRES_DB`" -o $tmp" 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "psql salio con $LASTEXITCODE" }
    & docker compose cp "postgres:$tmp" $archivo 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "docker compose cp salio con $LASTEXITCODE" }
    & docker compose exec -T postgres rm -f $tmp 2>&1 | Out-Null
    $conteo = @'
SELECT t.tag || '=' || count(e.id) FROM unnest(ARRAY['ia:curso-gratis', 'ia:herramienta-gratis', 'ia:webinar-proximo',
       'ia:webinar-grabado', 'ia:webinar-vencido']) t(tag) LEFT JOIN mail.emails e ON t.tag = ANY (e.tags) GROUP BY t.tag ORDER BY t.tag;
'@ | & docker compose exec -T postgres sh -c 'psql -X -q -At -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
} finally { Pop-Location }

Write-Output "Informe: $archivo"
Write-Output ("Filas por categoria: " + (($conteo | Where-Object { $_ }) -join ', '))
