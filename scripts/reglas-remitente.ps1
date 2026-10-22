<#
.SYNOPSIS
  Reglas de taxonomia por remitente (#871, migracion 047): propone, aplica, lista, exporta, activa o descarta las de
  mail.sender_rules, y recalcula las senales de promocion disfrazada tras cambiar mail.promo_patterns.

.DESCRIPTION
  Las reglas son DATOS de la base (dominio de remitente por cuenta -> una etiqueta de la taxonomia 01-10): los dominios
  del buzon real nunca van al repo y este script nunca los imprime; por pantalla solo salen conteos. -Exportar los
  escribe en un CSV fuera de git (C:\Code\Davi\informes-mailhub\) para revisarlos.

  Origenes:
    - dominio: las propone -Proponer a partir de agregados: un dominio con al menos -Min correos clasificados en una
      cuenta cuya etiqueta mayoritaria en Gmail (sin 01, Sin clasificar, Candidato a papelera ni Referencia futura)
      tiene al menos -Proporcion del total. Por defecto solo dominios con algun Sin clasificar (-Todos: todos). Quedan
      'propuesta' hasta -Aplicar.
    - promo: remitentes con muchas promociones disfrazadas de gratis; las activa la base sola (mail.sender_promo_refresh).
    - manual: las que crees tu con SQL (mandan sobre las demas).
  Nunca webmail personal ni el dominio de la propia cuenta. Una regla solo actua si nada mas da contexto al correo, y
  solo pone etiquetas administradas (04 las refleja en Gmail dentro del tope por cuenta; nunca archiva, marca leido,
  borra ni reenvia).

  Umbrales por defecto (mail.settings): reglas_remitente_min (5), reglas_remitente_proporcion (0.6),
  promo_remitente_min (3) y promo_remitente_proporcion (0.5). Patrones de promocion: tabla mail.promo_patterns
  (docs/guia-prueba-real.md, taxonomia).

.PARAMETER Proponer
  Crea o actualiza propuestas por dominio y muestra cuantas hay por etiqueta y cuenta.

.PARAMETER Aplicar
  Activa todas las propuestas por dominio (o solo -Id).

.PARAMETER Listar
  Resumen por cuenta, origen, estado y etiqueta (sin dominios). Es lo que hace el script sin parametros.

.PARAMETER Exportar
  Escribe todas las reglas (con dominio) en un CSV de -Destino, fuera de git.

.PARAMETER Descartar
  Marca como descartadas las reglas -Id (no se vuelven a proponer ni a activar solas).

.PARAMETER Activar
  Activa las reglas -Id (por ejemplo una propuesta concreta o una descartada).

.PARAMETER RecalcularPromo
  Vuelve a calcular las senales de todo el correo (~70 s) y corrige con ellas 16, la guia y los remitentes promocionales.
  Hazlo tras aplicar la migracion 047 y cada vez que edites mail.promo_patterns.

.PARAMETER Id
  Ids de mail.sender_rules (los da el CSV de -Exportar).

.EXAMPLE
  .\scripts\reglas-remitente.ps1 -Proponer
  .\scripts\reglas-remitente.ps1 -Exportar
  .\scripts\reglas-remitente.ps1 -Aplicar
  .\scripts\reglas-remitente.ps1 -Descartar -Id 12,15
#>
param(
    [switch]$Proponer,
    [switch]$Aplicar,
    [switch]$Listar,
    [switch]$Exportar,
    [switch]$Descartar,
    [switch]$Activar,
    [switch]$RecalcularPromo,
    [switch]$Todos,
    [ValidateRange(1, 1000)][int]$Min = 0,
    [ValidateRange(0.5, 1.0)][double]$Proporcion = 0,
    [long[]]$Id = @(),
    [string]$Destino = 'C:\Code\Davi\informes-mailhub'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$tag = [guid]::NewGuid().ToString('N').Substring(0, 10)
$tmp = [IO.Path]::GetTempPath()
$locales = New-Object System.Collections.Generic.List[string]

function Invoke-Docker([string[]]$Cmd) {
    $ErrorActionPreference = 'Continue'
    Push-Location $root
    try { $out = & docker @Cmd 2>&1 } finally { Pop-Location }
    [pscustomobject]@{ Code = $LASTEXITCODE; Out = @($out | Where-Object { $_ -isnot [Management.Automation.ErrorRecord] } | ForEach-Object { "$_" }) }
}
# Como superusuario dentro del contenedor (las funciones de proponer y aplicar no son de mail_app). Sin detalles de error
# en pantalla: podrian llevar un dominio.
function Invoke-Psql([string]$Sql, [string]$Extra = '') {
    $local = Join-Path $tmp "mailhub-remitentes-$tag-$($locales.Count).sql"
    [IO.File]::WriteAllText($local, "\set ON_ERROR_STOP on`n$Sql", (New-Object Text.UTF8Encoding $false))
    $locales.Add($local)
    $r = Invoke-Docker @('compose', 'cp', $local, "postgres:/tmp/mailhub-remitentes-$tag.sql")
    if ($r.Code -ne 0) { throw 'No se pudo copiar la consulta al contenedor de Postgres.' }
    $r = Invoke-Docker @('compose', 'exec', '-T', 'postgres', 'sh', '-c',
        "psql -X -q -At -F '|' -U `$POSTGRES_USER -d `$POSTGRES_DB $Extra -f /tmp/mailhub-remitentes-$tag.sql")
    if ($r.Code -ne 0) { throw 'Fallo una consulta a la base (sin detalles para no mostrar datos).' }
    @($r.Out | Where-Object { $_ -ne '' })
}
function Show-Resumen {
    $filas = @(Invoke-Psql 'SELECT cuenta, origen, estado, etiqueta, reglas, coalesce(correos, 0) FROM mail.sender_rules_resumen();')
    if (-not $filas.Count) { Write-Host 'No hay reglas por remitente.'; return }
    $filas | ForEach-Object {
        $c = $_ -split '\|'
        [pscustomobject]@{ Cuenta = "#$($c[0])"; Origen = $c[1]; Estado = $c[2]; Etiqueta = $c[3]; Reglas = [int]$c[4]; Correos = [int]$c[5] }
    } | Format-Table -AutoSize | Out-String -Width 200 | Write-Host
}
$ids = if ($Id.Count) { 'ARRAY[' + (($Id | ForEach-Object { [string][long]$_ }) -join ',') + ']::bigint[]' } else { 'NULL' }

try {
    if ($Proponer) {
        $m = if ($Min) { "$Min" } else { 'NULL' }
        $p = if ($Proporcion) { $Proporcion.ToString([Globalization.CultureInfo]::InvariantCulture) } else { 'NULL' }
        $t = if ($Todos) { 'true' } else { 'false' }
        $r = @(Invoke-Psql "BEGIN; SELECT mail.sender_rules_proponer($m, $p, $t)::text; COMMIT;")
        $j = $r[-1] | ConvertFrom-Json
        Write-Host "Propuestas por dominio (minimo $($j.min) correos clasificados, mayoria >= $($j.proporcion)): $($j.propuestas)"
        $j.por_etiqueta.PSObject.Properties | ForEach-Object { Write-Host ("  {0,4}  {1}" -f $_.Value, $_.Name) }
        $j.por_cuenta.PSObject.Properties | ForEach-Object { Write-Host ("  cuenta #{0}: {1}" -f $_.Name, $_.Value) }
        Write-Host 'Revisalas con -Exportar (CSV fuera de git) y activalas con -Aplicar (o -Activar -Id ...).'
    }
    if ($Aplicar) {
        $r = @(Invoke-Psql "SELECT mail.sender_rules_aplicar($ids, 'dominio');")
        Write-Host "Reglas por dominio activadas: $($r[-1]). 04 cambia las etiquetas en Gmail en los minutos siguientes (tope por cuenta)."
    }
    if ($Activar -or $Descartar) {
        if (-not $Id.Count) { throw 'Indica -Id con los ids de las reglas (los da el CSV de -Exportar).' }
        $estado = if ($Activar) { 'activa' } else { 'descartada' }
        $r = @(Invoke-Psql "WITH u AS (UPDATE mail.sender_rules SET estado = '$estado' WHERE id = ANY ($ids) RETURNING 1) SELECT count(*) FROM u;")
        Write-Host "Reglas marcadas como ${estado}: $($r[-1])."
    }
    if ($RecalcularPromo) {
        $r = @(Invoke-Psql 'SELECT mail.promo_recalcular();')
        Write-Host "Senales recalculadas: $($r[-1]) correos cambiaron."
        $r = @(Invoke-Psql 'SELECT mail.promo_corregir()::text;')
        $j = $r[-1] | ConvertFrom-Json
        Write-Host ("Corregido: {0} resultados de 16 sin gratis, {1} correos sin ia:*-gratis, {2} recursos de la guia a pago; remitentes promocionales activos: {3}." -f $j.intereses, $j.correos_sin_gratis, $j.guia_a_pago, $j.remitentes_promo)
    }
    if ($Exportar) {
        if (-not (Test-Path -LiteralPath $Destino)) { New-Item -ItemType Directory -Path $Destino | Out-Null }
        $csv = Join-Path $Destino ("reglas-remitente-{0}.csv" -f (Get-Date -Format 'yyyyMMdd-HHmm'))
        $dentro = "/tmp/mailhub-remitentes-$tag.csv"
        Invoke-Psql "\copy (SELECT id, account_id AS cuenta, domain AS dominio, origen, estado, label AS etiqueta, correos, proporcion, updated_at FROM mail.sender_rules ORDER BY account_id, origen, estado, domain) TO '$dentro' WITH (FORMAT csv, HEADER true)" | Out-Null
        $r = Invoke-Docker @('compose', 'cp', "postgres:$dentro", $csv)
        if ($r.Code -ne 0) { throw 'No se pudo copiar el CSV desde el contenedor.' }
        Write-Host "CSV con las reglas (lleva dominios del buzon: no lo subas ni lo compartas): $csv"
    }
    if ($Listar -or -not ($Proponer -or $Aplicar -or $Activar -or $Descartar -or $RecalcularPromo -or $Exportar)) {
        Show-Resumen
        $a = @(Invoke-Psql "SELECT key || '=' || value FROM mail.settings WHERE key ~ '^(reglas|promo)_remitente_' ORDER BY key;")
        Write-Host ('Umbrales (mail.settings): ' + ($a -join ', '))
    }
} finally {
    Invoke-Docker @('compose', 'exec', '-T', 'postgres', 'sh', '-c', "rm -f /tmp/mailhub-remitentes-$tag*") | Out-Null
    foreach ($l in $locales) { Remove-Item -LiteralPath $l -ErrorAction SilentlyContinue }
}
