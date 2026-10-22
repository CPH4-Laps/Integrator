<#
.SYNOPSIS
  Propuestas de reglas de bandeja de Outlook a partir del indice remitente-carpeta (#902, migracion 052): informe local
  y, aparte y solo si el usuario lo pide, aprobacion de las que elija.

.DESCRIPTION
  Sin parametros: recalcula mail.outlook_rule_proposals de cada cuenta Outlook (por remitente con 3 correos o mas y por
  dominio con 5 o mas, nunca webmail ni el dominio de la cuenta; conflicto si la carpeta dominante tiene menos del 60 %)
  y escribe el informe en C:\Code\Davi\informes-mailhub\reglas-outlook-<fecha>.html y .csv (fuera de git). En la
  consola solo salen conteos: los remitentes y las carpetas son datos personales.

  -Aplicar -Ids 1,2,3: aprueba esas propuestas (ids del ultimo informe) en mail.outlook_rule_requests, pidiendo que
  escribas APLICAR por cada lote de 20. Por defecto la regla solo asigna la categoria 01-10 de la carpeta; con -Mover,
  Outlook (no mailhub) movera a esa carpeta lo que llegue de ese remitente o dominio. Crear las reglas en Outlook
  (messageRules) esta fuera del pipeline automatico y de la lista blanca de 04: este script solo las deja aprobadas.

.PARAMETER Salida
  Carpeta del informe (por defecto C:\Code\Davi\informes-mailhub).

.EXAMPLE
  .\scripts\proponer-reglas-outlook.ps1
  .\scripts\proponer-reglas-outlook.ps1 -Aplicar -Ids 3,7
  .\scripts\proponer-reglas-outlook.ps1 -Aplicar -Ids 3 -Mover
#>
param(
    [string]$Salida = 'C:\Code\Davi\informes-mailhub',
    [switch]$Aplicar,
    [int[]]$Ids,
    [switch]$Mover
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if ($Aplicar -and -not $Ids) { throw 'Con -Aplicar hay que dar -Ids (los del ultimo informe).' }
if ($Mover -and -not $Aplicar) { throw '-Mover solo vale con -Aplicar.' }
$tag = [guid]::NewGuid().ToString('N').Substring(0, 8)

function Invoke-Sql([string]$Sql, [string]$Copiar) {
    $tmp = Join-Path ([IO.Path]::GetTempPath()) "mailhub-reglas-olk-$tag.sql"
    [IO.File]::WriteAllText($tmp, $Sql, (New-Object Text.UTF8Encoding $false))
    $ErrorActionPreference = 'Continue'
    Push-Location $root
    try {
        & docker compose cp $tmp "postgres:/tmp/mailhub-reglas-olk-$tag.sql" 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'No se pudo copiar el SQL al contenedor de Postgres.' }
        $out = & docker compose exec -T postgres sh -c "psql -X -q -At -v ON_ERROR_STOP=1 -U `"`$POSTGRES_USER`" -d `"`$POSTGRES_DB`" -f /tmp/mailhub-reglas-olk-$tag.sql; r=`$?; rm -f /tmp/mailhub-reglas-olk-$tag.sql; exit `$r" 2>&1
        if ($LASTEXITCODE -ne 0) { throw 'Fallo psql (sin detalles para no mostrar datos). Comprueba que la migracion 052 esta aplicada.' }
        if ($Copiar) {
            & docker compose cp "postgres:/tmp/mailhub-reglas-olk-$tag.csv" $Copiar 2>&1 | Out-Null
            $c = $LASTEXITCODE
            & docker compose exec -T postgres rm -f "/tmp/mailhub-reglas-olk-$tag.csv" 2>&1 | Out-Null
            if ($c -ne 0) { throw 'No se pudo copiar el CSV desde el contenedor.' }
        }
    } finally {
        Pop-Location
        Remove-Item $tmp -ErrorAction SilentlyContinue
    }
    @($out | Where-Object { "$_" -ne '' } | ForEach-Object { "$_" })
}

if ($Aplicar) {
    $lotes = @()
    for ($i = 0; $i -lt $Ids.Count; $i += 20) { $lotes += , @($Ids[$i..([Math]::Min($i + 19, $Ids.Count - 1))]) }
    $hechas = 0
    foreach ($lote in $lotes) {
        $lista = ($lote | ForEach-Object { [int]$_ }) -join ','
        $n = @(Invoke-Sql "SELECT count(*) FROM mail.outlook_rule_proposals WHERE id IN ($lista);")[0]
        Write-Host ("Lote de {0} ids: {1} existen en el ultimo informe. Accion de la regla: {2}." -f $lote.Count, $n, $(if ($Mover) { 'asignar la categoria Y que Outlook mueva a la carpeta' } else { 'solo asignar la categoria' }))
        $ok = Read-Host 'Escribe APLICAR para aprobar este lote (cualquier otra cosa lo salta)'
        if ($ok -cne 'APLICAR') { Write-Host 'Lote saltado.'; continue }
        $r = @(Invoke-Sql ("INSERT INTO mail.outlook_rule_requests (account, tipo, valor, folder_id, label, mover) SELECT account, tipo, valor, folder_id, label, {0} FROM mail.outlook_rule_proposals WHERE id IN ({1}) RETURNING id;" -f $(if ($Mover) { 'true' } else { 'false' }), $lista))
        $hechas += $r.Count
    }
    Write-Host "Reglas aprobadas: $hechas (mail.outlook_rule_requests, estado aprobada). mailhub no las ha creado en Outlook: el ejecutor de reglas es aparte y necesita tu aprobacion explicita (docs/setup-oauth.md, 2.5)."
    return
}

$fecha = Get-Date -Format 'yyyyMMdd-HHmm'
$csv = Join-Path ([IO.Path]::GetTempPath()) "mailhub-reglas-olk-$tag.csv"
try {
    $sql = @"
SELECT count(*) FROM (SELECT mail.outlook_reglas_proponer(a.address) FROM mail.accounts a WHERE a.provider = 'outlook' AND a.enabled) t;
\copy (SELECT p.id, a.id AS cuenta, p.tipo, p.valor, coalesce(f.path, f.name, '?') AS carpeta, p.n, p.total, round(100.0 * p.n / greatest(p.total, 1)) AS pct, p.conflicto, (SELECT count(DISTINCT x.folder_id) FROM mail.outlook_sender_folders x WHERE x.provider = 'outlook' AND x.account = p.account AND CASE WHEN p.tipo = 'remitente' THEN x.sender = p.valor ELSE x.domain = p.valor END) AS carpetas, coalesce(p.label, '') AS categoria FROM mail.outlook_rule_proposals p JOIN mail.accounts a ON a.provider = 'outlook' AND a.address = p.account LEFT JOIN mail.mail_folders f ON f.provider = 'outlook' AND f.account = p.account AND f.folder_id = p.folder_id ORDER BY p.n DESC, p.id) TO '/tmp/mailhub-reglas-olk-$tag.csv' WITH (FORMAT csv, HEADER true)
SELECT (SELECT count(*) FROM mail.mail_folders WHERE indexable), (SELECT count(*) FROM mail.mail_folders WHERE indexable AND indexed_at IS NOT NULL), (SELECT count(DISTINCT account || '/' || sender) FROM mail.outlook_sender_folders), (SELECT coalesce(sum(n), 0) FROM mail.outlook_sender_folders);
"@
    $out = Invoke-Sql $sql $csv
    $c = "$($out[-1])" -split '\|'
    Write-Host ("Indice: {0} carpetas indexables, {1} ya indexadas, {2} remitentes unicos, {3} correos contados (solo agregados)." -f $c[0], $c[1], $c[2], $c[3])
    & node (Join-Path $PSScriptRoot 'informe-reglas-outlook.js') --csv $csv --salida $Salida --fecha $fecha
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo generar el informe.' }
    Write-Host 'Ninguna regla creada. Revisa el informe y, si quieres, aprueba algunas con -Aplicar -Ids ...'
} finally {
    Remove-Item $csv -ErrorAction SilentlyContinue
}
