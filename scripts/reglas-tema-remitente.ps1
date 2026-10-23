<#
.SYNOPSIS
  Reglas remitente -> tema de estudio del usuario (#960, migracion 058): crea, lista, pausa, activa y aplica las de
  mail.sender_topic_rules.

.DESCRIPTION
  Una regla dice que todo el correo de un remitente (direccion exacta o dominio con sus subdominios), en todas las
  cuentas o en una, es de un tema de la guia (mail.tema_catalogo, p. ej. magia) y de una etiqueta de aprendizaje de la
  taxonomia 01-10 (por defecto 08 .../Lectura pendiente). Con la regla activa:
    - mail.taxonomy_labels pone esa etiqueta y quita Marketing y promociones, Candidato a papelera, Boletines,
      Notificaciones automaticas y Sin clasificar; 04 (Gmail) y el 00 de Outlook (solo categorias) lo reflejan por el
      camino de siempre, dentro del tope de 24 h y del freno. Nunca archiva, borra, marca leido ni reenvia.
    - el correo guardado y el que llegue quedan en ese tema en mail.tema_asignaciones (metodo regla_remitente); una
      correccion en el panel (pestana Clasificacion) manda sobre la regla.
    - guia-estudio.ps1 extrae primero sus correos (aunque el prefiltro los descartara) y los agrupa en ese tema, e
      informe-temas.ps1 los pone en ese tema sin preguntar al modelo.
  El remitente es un DATO de la base: este script nunca lo imprime (solo id, un hash corto y conteos) y no lo guarda
  en ningun archivo. Como superusuario dentro del contenedor de Postgres.

.PARAMETER Crear
  Crea la regla de -Remitente (o la reactiva y actualiza si ya existe) y la aplica al correo guardado.

.PARAMETER Remitente
  Direccion (boletin@ejemplo.test) o dominio (ejemplo.test, incluye sus subdominios).

.PARAMETER Tema
  Id del tema en mail.tema_catalogo (por ejemplo magia; los ids salen con -Listar).

.PARAMETER Etiqueta
  Etiqueta de la taxonomia: nombre completo o lo que va tras la ultima barra (por defecto 'Lectura pendiente').

.PARAMETER Cuenta
  Id de mail.accounts si la regla es solo para esa cuenta (sin -Cuenta: todas).

.PARAMETER Aplicar
  Vuelve a aplicar las reglas activas (o solo -Id) al correo guardado: temas, pendientes de la guia y conteos.

.PARAMETER Pausar
  Pausa las reglas -Id (el correo vuelve a su clasificacion normal en la siguiente vuelta de 04).

.PARAMETER Activar
  Activa las reglas -Id.

.PARAMETER Listar
  Reglas con id, ambito, tipo, hash corto, tema, etiqueta, estado y correos (lo que hace el script sin parametros).

.PARAMETER Contenedor
  Contenedor de Postgres (docker exec) en lugar del servicio postgres del proyecto compose mailhub. Para pruebas.

.EXAMPLE
  .\scripts\reglas-tema-remitente.ps1 -Crear -Remitente boletin@ejemplo.test -Tema magia
  .\scripts\reglas-tema-remitente.ps1 -Crear -Remitente ejemplo.test -Tema psicologia -Etiqueta Cursos -Cuenta 9
  .\scripts\reglas-tema-remitente.ps1 -Pausar -Id 3
#>
param(
    [switch]$Crear,
    [ValidatePattern('^([A-Za-z0-9._%+-]+@)?[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$')][string]$Remitente,
    [ValidatePattern('^[a-z0-9-]{2,40}$')][string]$Tema,
    [ValidatePattern('^[^''\\;]{2,80}$')][string]$Etiqueta = 'Lectura pendiente',
    [ValidateRange(1, 1000000000)][int]$Cuenta,
    [switch]$Aplicar,
    [switch]$Pausar,
    [switch]$Activar,
    [switch]$Listar,
    [long[]]$Id = @(),
    [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$')][string]$Contenedor
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$tag = [guid]::NewGuid().ToString('N').Substring(0, 10)
$tmp = [IO.Path]::GetTempPath()
$locales = New-Object System.Collections.Generic.List[string]
$remoto = "/tmp/mailhub-reglas-tema-$tag.sql"

function Invoke-Docker([string[]]$Cmd) {
    $ErrorActionPreference = 'Continue'
    Push-Location $root
    try { $out = & docker @Cmd 2>&1 } finally { Pop-Location }
    [pscustomobject]@{ Code = $LASTEXITCODE; Out = @($out | Where-Object { $_ -isnot [Management.Automation.ErrorRecord] } | ForEach-Object { "$_" }) }
}
# Sin detalles de error en pantalla: podrian llevar el remitente.
function Invoke-Psql([string]$Sql) {
    $local = Join-Path $tmp "mailhub-reglas-tema-$tag-$($locales.Count).sql"
    [IO.File]::WriteAllText($local, "\set ON_ERROR_STOP on`n$Sql", (New-Object Text.UTF8Encoding $false))
    $locales.Add($local)
    $r = if ($Contenedor) { Invoke-Docker @('cp', $local, "${Contenedor}:$remoto") } else { Invoke-Docker @('compose', 'cp', $local, "postgres:$remoto") }
    if ($r.Code -ne 0) { throw 'No se pudo copiar la consulta al contenedor de Postgres.' }
    $psql = "PGCLIENTENCODING=UTF8 psql -X -q -At -F '|' -U `$POSTGRES_USER -d `$POSTGRES_DB -f $remoto"
    $r = if ($Contenedor) { Invoke-Docker @('exec', $Contenedor, 'sh', '-c', $psql) } else { Invoke-Docker @('compose', 'exec', '-T', 'postgres', 'sh', '-c', $psql) }
    if ($r.Code -ne 0) { throw 'Fallo una consulta a la base (sin detalles para no mostrar datos).' }
    @($r.Out | Where-Object { $_ -ne '' })
}
function Get-Hash([string]$Texto) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { -join ($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Texto.ToLowerInvariant())) | Select-Object -First 4 | ForEach-Object { $_.ToString('x2') }) }
    finally { $sha.Dispose() }
}
function Show-Reglas {
    $filas = @(Invoke-Psql @'
SELECT r.id, coalesce('#' || r.account_id, 'todas'), CASE WHEN r.address IS NULL THEN 'dominio' ELSE 'direccion' END,
       encode(sha256(convert_to(coalesce(r.address, r.domain), 'UTF8')), 'hex'), r.tema_id, r.label, r.estado,
       (SELECT count(*) FROM mail.sender_topic_correos() c WHERE c.regla_id = r.id)
  FROM mail.sender_topic_rules r ORDER BY r.id;
'@)
    if (-not $filas.Count) { Write-Host 'No hay reglas remitente -> tema.'; return }
    $filas | ForEach-Object {
        $c = $_ -split '\|'
        [pscustomobject]@{ Id = [long]$c[0]; Cuentas = $c[1]; Tipo = $c[2]; Hash = $c[3].Substring(0, 8); Tema = $c[4]; Etiqueta = $c[5]; Estado = $c[6]; Correos = [int]$c[7] }
    } | Format-Table -AutoSize | Out-String -Width 220 | Write-Host
    $t = @(Invoke-Psql "SELECT string_agg(tema_id, ', ' ORDER BY tema_id) FROM mail.tema_catalogo WHERE tema_id <> 'otros';")
    Write-Host "Temas disponibles: $($t[-1])"
}
# $Regla: id de una regla o 'NULL' (todas, y quita los temas de las reglas pausadas).
function Invoke-Aplicar([string]$Regla) {
    $version = & node -e "process.stdout.write(require(process.argv[1]).PROMPT_VERSION)" (Join-Path $root 'prompts\est-v4\validacion.js')
    if ($LASTEXITCODE -ne 0 -or $version -notmatch '^[a-z0-9][a-z0-9._-]{0,39}$') { throw 'No se pudo leer la version del prompt de la guia.' }
    $r = @(Invoke-Psql @"
BEGIN;
SELECT 'temas|' || mail.sender_topic_aplicar($Regla)::text;
SELECT 'guia|' || mail.sender_topic_estudio('$version');
COMMIT;
SELECT 'etiquetas|' || json_build_object(
    'correos', count(*),
    'a_cambiar', count(*) FILTER (WHERE q.quiere IS DISTINCT FROM q.tiene),
    'quiere', (SELECT json_object_agg(l, n) FROM (SELECT l, count(*) AS n FROM mail.sender_topic_correos() c JOIN mail.emails e ON e.id = c.email_id,
                                                   unnest(mail.taxonomy_labels(e)) l GROUP BY l) z))
  FROM (SELECT ARRAY(SELECT x FROM unnest(mail.taxonomy_labels(e)) x ORDER BY x) AS quiere,
               ARRAY(SELECT g.name FROM mail.gmail_label_applied g WHERE g.email_id = e.id ORDER BY g.name) AS tiene
          FROM mail.sender_topic_correos() c JOIN mail.emails e ON e.id = c.email_id WHERE e.provider = 'gmail') q;
SELECT 'estudio|' || coalesce(json_object_agg(k, n), '{}') FROM (
    SELECT coalesce(s.status, 'sin_fila') || ':' || coalesce(CASE WHEN s.status = 'extraido' THEN CASE WHEN s.es_educativo THEN 'educativo' ELSE 'no_educativo' END ELSE s.motivo END, '-') AS k,
           count(*) AS n
      FROM mail.sender_topic_correos() c LEFT JOIN mail.study_extractions s ON s.email_id = c.email_id GROUP BY 1) z;
"@)
    foreach ($l in $r) {
        $k, $v = $l -split '\|', 2
        switch ($k) {
            'temas' { $j = $v | ConvertFrom-Json; Write-Host "Temas: $($j.correos) correos con regla, $($j.asignados) asignados al tema de su regla, $($j.con_correccion) con correccion tuya (se respeta), $($j.filas_quitadas) filas anteriores sustituidas."; Write-Host "  por cuenta: $(($j.por_cuenta.PSObject.Properties | ForEach-Object { "#$($_.Name)=$($_.Value)" }) -join ', ')  por tema: $(($j.por_tema.PSObject.Properties | ForEach-Object { "$($_.Name)=$($_.Value)" }) -join ', ')" }
            'guia' { Write-Host "Guia de estudio ($version): $v descartados pasan a pendientes (guia-estudio.ps1 los extrae primero)." }
            'etiquetas' { $j = $v | ConvertFrom-Json; Write-Host "Etiquetas Gmail: $($j.a_cambiar) de $($j.correos) correos cambiaran en las proximas vueltas de 04 (tope de 24 h y freno)."; if ($j.quiere) { $j.quiere.PSObject.Properties | ForEach-Object { Write-Host ("  {0,5}  {1}" -f $_.Value, $_.Name) } } }
            'estudio' { $j = $v | ConvertFrom-Json; Write-Host "Estado en la guia: $(($j.PSObject.Properties | ForEach-Object { "$($_.Name)=$($_.Value)" }) -join ', ')" }
        }
    }
}

$ids = if ($Id.Count) { 'ARRAY[' + (($Id | ForEach-Object { [string][long]$_ }) -join ',') + ']::bigint[]' } else { $null }
# Los nombres de las etiquetas llevan tildes: psql escribe UTF-8.
$prev = [Console]::OutputEncoding
try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch { }
try {
    if ($Crear) {
        if (-not $Remitente -or -not $Tema) { throw 'Con -Crear indica -Remitente y -Tema.' }
        $rem = $Remitente.ToLowerInvariant()
        $dir = if ($rem.Contains('@')) { "'$rem'" } else { 'NULL' }
        $dom = if ($rem.Contains('@')) { 'NULL' } else { "'$rem'" }
        $acc = if ($Cuenta) { "$Cuenta" } else { 'NULL' }
        $eti = $Etiqueta.Replace("'", "''")
        $r = @(Invoke-Psql @"
WITH l AS (
    SELECT m.name FROM mail.gmail_managed_labels m
     WHERE m.kind = 'taxonomia' AND (m.name = '$eti' OR m.name LIKE '%/' || '$eti')
     ORDER BY m.name = '$eti' DESC LIMIT 1
)
INSERT INTO mail.sender_topic_rules AS r (account_id, address, domain, tema_id, label, estado)
SELECT $acc, $dir, $dom, '$Tema', l.name, 'activa' FROM l
ON CONFLICT (coalesce(account_id, 0), coalesce(address, ''), coalesce(domain, ''))
DO UPDATE SET tema_id = EXCLUDED.tema_id, label = EXCLUDED.label, estado = 'activa'
RETURNING r.id, r.label;
"@)
        if (-not $r.Count) { throw "No hay ninguna etiqueta de la taxonomia que se llame '$Etiqueta'." }
        $c = $r[-1] -split '\|'
        Write-Host "Regla $($c[0]) activa (remitente $(Get-Hash $rem), tema $Tema, etiqueta $($c[1]), $(if ($Cuenta) { "cuenta #$Cuenta" } else { 'todas las cuentas' }))."
        Invoke-Aplicar "$([long]$c[0])"
    }
    if ($Pausar -or $Activar) {
        if (-not $ids) { throw 'Indica -Id con los ids de las reglas (salen con -Listar).' }
        $estado = if ($Activar) { 'activa' } else { 'pausada' }
        $r = @(Invoke-Psql "WITH u AS (UPDATE mail.sender_topic_rules SET estado = '$estado' WHERE id = ANY ($ids) RETURNING 1) SELECT count(*) FROM u;")
        Write-Host "Reglas marcadas como ${estado}: $($r[-1])."
        Invoke-Aplicar 'NULL'
    }
    if ($Aplicar) { Invoke-Aplicar $(if ($ids -and $Id.Count -eq 1) { "$($Id[0])" } else { 'NULL' }) }
    if ($Listar -or -not ($Crear -or $Pausar -or $Activar -or $Aplicar)) { Show-Reglas }
} finally {
    if ($Contenedor) { Invoke-Docker @('exec', $Contenedor, 'rm', '-f', $remoto) | Out-Null }
    else { Invoke-Docker @('compose', 'exec', '-T', 'postgres', 'rm', '-f', $remoto) | Out-Null }
    foreach ($l in $locales) { Remove-Item -LiteralPath $l -ErrorAction SilentlyContinue }
    try { [Console]::OutputEncoding = $prev } catch { }
}
