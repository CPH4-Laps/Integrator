<#
.SYNOPSIS
  Consulta o cambia por cuenta Outlook los ajustes de carpetas (#902, migraciones 051 y 052): indice remitente-carpeta,
  marcar como leido y la categoria 01-10 de cada carpeta.

.DESCRIPTION
  En Outlook mailhub nunca toca tus carpetas: no mueve, archiva, copia, borra, reenvia, responde, crea borradores ni
  crea, renombra o borra carpetas; solo pone o quita sus categorias 01-10 en los correos de la Bandeja de entrada (lista
  blanca en la base, en 03 y en 04). De las demas carpetas no guarda copia de ningun correo: solo el indice
  remitente-carpeta (remitente, carpeta, numero de correos y fechas).
    - outlook_indice_remitentes (activado): el indice remitente-carpeta y la carpeta sugerida de cada correo nuevo.
    - outlook_marcar_leido (desactivado): permite que una regla marque como leido un correo de la Bandeja de entrada.
    - Categoria de una carpeta: los correos de la Bandeja de entrada de remitentes que guardas en esa carpeta reciben esa
      categoria. mailhub la propone por el nombre de la carpeta; con -Carpeta y -Categoria (o -SinCategoria) la fijas tu.
  Sin cambios solo muestra conteos por cuenta (nunca la direccion, remitentes ni nombres de carpetas).

.PARAMETER Cuenta
  Id de la cuenta en mail.accounts (el #N del panel o de scripts\diagnostico.ps1).

.PARAMETER Indice
  on u off: indice remitente-carpeta.

.PARAMETER MarcarLeido
  on u off: permitir o no marcar como leido en la Bandeja de entrada.

.PARAMETER Carpeta
  Ruta de la carpeta tal como sale en el informe o en el panel local (por ejemplo 'Bancos/Extractos').

.PARAMETER Categoria
  Nombre exacto de la categoria de la taxonomia 01-10 para esa carpeta (por ejemplo '05 FINANZAS/Bancos').

.PARAMETER SinCategoria
  Esa carpeta no da categoria a nadie.

.PARAMETER Releer
  Vuelve a leer el inventario y el indice en la siguiente pasada (5 min) en vez de esperar.

.EXAMPLE
  .\scripts\outlook-carpetas.ps1
  .\scripts\outlook-carpetas.ps1 -Cuenta 12 -Carpeta 'Facturas' -Categoria '06 COMPRAS Y SERVICIOS/Facturas'
  .\scripts\outlook-carpetas.ps1 -Cuenta 12 -Carpeta 'Varios' -SinCategoria
  .\scripts\outlook-carpetas.ps1 -Cuenta 12 -Indice off
#>
param(
    [ValidateRange(1, 1000000)][int]$Cuenta,
    [ValidateSet('on', 'off')][string]$Indice,
    [ValidateSet('on', 'off')][string]$MarcarLeido,
    [ValidateSet('on', 'off')][string]$ImportarCarpetas,
    [string]$Carpeta,
    [string]$Categoria,
    [switch]$SinCategoria,
    [switch]$Releer
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if ($ImportarCarpetas) {
    throw 'Decision del usuario (22-oct): de las demas carpetas no se guarda copia de ningun correo. -ImportarCarpetas ya no existe; usa el indice remitente-carpeta (-Indice) y scripts\proponer-reglas-outlook.ps1.'
}
if (($Categoria -or $SinCategoria) -and -not $Carpeta) { throw 'Con -Categoria o -SinCategoria hay que dar -Carpeta.' }
if ($Carpeta -and -not ($Categoria -or $SinCategoria)) { throw 'Con -Carpeta hay que dar -Categoria o -SinCategoria.' }
if ($Categoria -and $SinCategoria) { throw 'Usa -Categoria o -SinCategoria, no los dos.' }
$cambia = [bool]($Indice -or $MarcarLeido -or $Releer -or $Carpeta)
if ($cambia -and -not $Cuenta) { throw 'Falta -Cuenta <id>.' }
$q = { param($s) "'" + $s.Replace("'", "''") + "'" }

$sql = ''
if ($Indice -or $MarcarLeido) {
    $sets = @()
    if ($Indice) { $sets += "outlook_indice_remitentes = $(if ($Indice -eq 'on') { 'true' } else { 'false' })" }
    if ($MarcarLeido) { $sets += "outlook_marcar_leido = $(if ($MarcarLeido -eq 'on') { 'true' } else { 'false' })" }
    $sql += "UPDATE mail.accounts SET $($sets -join ', ') WHERE provider = 'outlook' AND id = $Cuenta RETURNING 'cambiada', id;`n"
}
if ($Carpeta) {
    $ruta = & $q $Carpeta.Trim()
    if ($SinCategoria) {
        $sql += "INSERT INTO mail.outlook_folder_categories (provider, account, folder_id, label, origen, activa) SELECT 'outlook', a.address, f.folder_id, '10 ARCHIVO Y CONTROL/Referencia futura', 'usuario', false FROM mail.accounts a JOIN mail.mail_folders f ON f.provider = a.provider AND f.account = a.address AND (f.path = $ruta OR (f.path IS NULL AND f.name = $ruta)) WHERE a.provider = 'outlook' AND a.id = $Cuenta ON CONFLICT (provider, account, folder_id) DO UPDATE SET activa = false, origen = 'usuario', updated_at = now() RETURNING 'mapa', folder_id;`n"
    } else {
        $cat = & $q $Categoria.Trim()
        $sql += "INSERT INTO mail.outlook_folder_categories (provider, account, folder_id, label, origen, activa) SELECT 'outlook', a.address, f.folder_id, m.name, 'usuario', true FROM mail.accounts a JOIN mail.mail_folders f ON f.provider = a.provider AND f.account = a.address AND (f.path = $ruta OR (f.path IS NULL AND f.name = $ruta)) JOIN mail.gmail_managed_labels m ON m.kind = 'taxonomia' AND m.name = $cat WHERE a.provider = 'outlook' AND a.id = $Cuenta ON CONFLICT (provider, account, folder_id) DO UPDATE SET label = EXCLUDED.label, activa = true, origen = 'usuario', updated_at = now() RETURNING 'mapa', folder_id;`n"
    }
}
if ($Releer) {
    $sql += "UPDATE mail.mail_folder_scans s SET finished_at = now() - interval '7 hours', retry_after = NULL, errors_in_row = 0, updated_at = now() FROM mail.accounts a WHERE a.provider = 'outlook' AND a.id = $Cuenta AND s.provider = a.provider AND s.account = a.address AND s.state = 'terminado' RETURNING 'releer', a.id;`n"
    $sql += "UPDATE mail.mail_folders f SET indexed_at = NULL FROM mail.accounts a WHERE a.provider = 'outlook' AND a.id = $Cuenta AND f.provider = a.provider AND f.account = a.address;`n"
}
$sql += "SELECT 'cuenta', a.id, CASE WHEN a.outlook_indice_remitentes THEN 'on' ELSE 'off' END, CASE WHEN a.outlook_marcar_leido THEN 'on' ELSE 'off' END, (SELECT count(*) FROM mail.mail_folders f WHERE f.provider = a.provider AND f.account = a.address), (SELECT count(*) FROM mail.mail_folders f WHERE f.provider = a.provider AND f.account = a.address AND f.indexable AND f.indexed_at IS NOT NULL), (SELECT count(DISTINCT o.sender) FROM mail.outlook_sender_folders o WHERE o.provider = a.provider AND o.account = a.address), (SELECT count(*) FROM mail.outlook_folder_categories c WHERE c.provider = a.provider AND c.account = a.address AND c.activa), coalesce((SELECT s.state FROM mail.mail_folder_scans s WHERE s.provider = a.provider AND s.account = a.address), 'sin leer') FROM mail.accounts a WHERE a.provider = 'outlook' ORDER BY a.id;`n"

$tmp = Join-Path ([IO.Path]::GetTempPath()) ("mailhub-carpetas-{0}.sql" -f [guid]::NewGuid().ToString('N').Substring(0, 8))
[IO.File]::WriteAllText($tmp, $sql, (New-Object Text.UTF8Encoding $false))
$ErrorActionPreference = 'Continue'
Push-Location $root
try {
    & docker compose cp $tmp postgres:/tmp/mailhub-carpetas.sql 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo copiar el SQL al contenedor de Postgres.' }
    $out = & docker compose exec -T postgres sh -c 'psql -X -q -At -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f /tmp/mailhub-carpetas.sql; r=$?; rm -f /tmp/mailhub-carpetas.sql; exit $r' 2>&1
    if ($LASTEXITCODE -ne 0) { throw 'Fallo psql (sin detalles para no mostrar datos). Comprueba que las migraciones 051 y 052 estan aplicadas.' }
} finally {
    Pop-Location
    Remove-Item $tmp -ErrorAction SilentlyContinue
}
if (($Indice -or $MarcarLeido) -and -not ($out | Where-Object { "$_" -like 'cambiada*' })) { Write-Warning "No hay ninguna cuenta Outlook con id $Cuenta." }
if ($Carpeta) {
    $m = @($out | Where-Object { "$_" -like 'mapa*' }).Count
    if ($m -eq 0) { Write-Warning 'Ninguna carpeta con esa ruta en esa cuenta (o la categoria no es de la taxonomia 01-10). Mira la ruta exacta en el informe o el panel local.' }
    else { Write-Host "Categoria de la carpeta guardada ($m carpeta). Se aplica en la siguiente vuelta de 04." }
}
if ($Releer -and -not ($out | Where-Object { "$_" -like 'releer*' })) { Write-Warning 'El inventario de esa cuenta aun no ha terminado su primera lectura (o se esta leyendo).' }
foreach ($l in $out) {
    $p = "$l" -split '\|'
    if ($p[0] -eq 'cuenta') {
        Write-Host ("#{0}: indice {1}, marcar como leido {2}, {3} carpetas, {4} indexadas, {5} remitentes unicos, {6} carpetas con categoria, lectura: {7}" -f $p[1], $p[2], $p[3], $p[4], $p[5], $p[6], $p[7], $p[8])
    }
}
Write-Host 'Carpetas: solo lectura. mailhub nunca mueve, archiva, borra ni reenvia en Outlook; solo sus categorias 01-10 en la Bandeja de entrada.'
