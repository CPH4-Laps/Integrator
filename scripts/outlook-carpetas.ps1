<#
.SYNOPSIS
  Consulta o cambia por cuenta Outlook los dos ajustes de carpetas (#902, migracion 051): importar las demas carpetas en
  solo lectura y marcar como leido. Los dos estan desactivados por defecto.

.DESCRIPTION
  En Outlook mailhub nunca toca tus carpetas: no mueve, archiva, copia, borra, reenvia, responde, crea borradores ni
  crea, renombra o borra carpetas; solo pone o quita sus categorias 01-10 en los correos de la Bandeja de entrada (lista
  blanca en la base, en 03 y en 04). Ajustes de mail.accounts:
    - outlook_importar_carpetas: ademas de la Bandeja de entrada, importa los correos de las demas carpetas (salvo
      Borradores y Bandeja de salida) EN SOLO LECTURA, para guias, busqueda e informes: sin categorias ni ninguna accion
      sobre ellos. Empieza en la siguiente lectura del inventario (cada 6 h) o al momento con -Releer.
    - outlook_marcar_leido: permite que una regla marque como leido un correo de la Bandeja de entrada.
  Sin cambios solo muestra el estado de cada cuenta Outlook (id, ajustes y numero de carpetas; nunca la direccion ni los
  nombres de las carpetas).

.PARAMETER Cuenta
  Id de la cuenta en mail.accounts (el #N del panel o de scripts\diagnostico.ps1).

.PARAMETER ImportarCarpetas
  on u off: importar o no las demas carpetas en solo lectura.

.PARAMETER MarcarLeido
  on u off: permitir o no marcar como leido en la Bandeja de entrada.

.PARAMETER Releer
  Vuelve a leer el inventario de carpetas en la siguiente pasada (5 min) en vez de esperar a las 6 h.

.EXAMPLE
  .\scripts\outlook-carpetas.ps1
  .\scripts\outlook-carpetas.ps1 -Cuenta 12 -ImportarCarpetas on -Releer
  .\scripts\outlook-carpetas.ps1 -Cuenta 12 -ImportarCarpetas off
#>
param(
    [ValidateRange(1, 1000000)][int]$Cuenta,
    [ValidateSet('on', 'off')][string]$ImportarCarpetas,
    [ValidateSet('on', 'off')][string]$MarcarLeido,
    [switch]$Releer
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if ($ImportarCarpetas) {
    throw 'Decision del usuario (22-oct): de las demas carpetas no se guarda copia de ningun correo. -ImportarCarpetas ya no hace nada; el indice remitente-carpeta llega en una migracion posterior (#902).'
}
$cambia = [bool]($ImportarCarpetas -or $MarcarLeido -or $Releer)
if ($cambia -and -not $Cuenta) { throw 'Falta -Cuenta <id>.' }

$sql = ''
if ($ImportarCarpetas -or $MarcarLeido) {
    $sets = @()
    if ($ImportarCarpetas) { $sets += "outlook_importar_carpetas = $(if ($ImportarCarpetas -eq 'on') { 'true' } else { 'false' })" }
    if ($MarcarLeido) { $sets += "outlook_marcar_leido = $(if ($MarcarLeido -eq 'on') { 'true' } else { 'false' })" }
    $sql += "UPDATE mail.accounts SET $($sets -join ', ') WHERE provider = 'outlook' AND id = $Cuenta RETURNING 'cambiada', id;`n"
}
if ($Releer) {
    $sql += "UPDATE mail.mail_folder_scans s SET finished_at = now() - interval '7 hours', retry_after = NULL, errors_in_row = 0, updated_at = now() FROM mail.accounts a WHERE a.provider = 'outlook' AND a.id = $Cuenta AND s.provider = a.provider AND s.account = a.address AND s.state = 'terminado' RETURNING 'releer', a.id;`n"
}
$sql += "SELECT 'cuenta', a.id, CASE WHEN a.outlook_importar_carpetas THEN 'on' ELSE 'off' END, CASE WHEN a.outlook_marcar_leido THEN 'on' ELSE 'off' END, (SELECT count(*) FROM mail.mail_folders f WHERE f.provider = a.provider AND f.account = a.address), coalesce((SELECT s.state FROM mail.mail_folder_scans s WHERE s.provider = a.provider AND s.account = a.address), 'sin leer'), (SELECT count(*) FROM mail.outlook_folder_ids i WHERE i.provider = a.provider AND i.account = a.address AND i.state = 'importado') FROM mail.accounts a WHERE a.provider = 'outlook' ORDER BY a.id;`n"

$tmp = Join-Path ([IO.Path]::GetTempPath()) ("mailhub-carpetas-{0}.sql" -f [guid]::NewGuid().ToString('N').Substring(0, 8))
[IO.File]::WriteAllText($tmp, $sql, (New-Object Text.UTF8Encoding $false))
$ErrorActionPreference = 'Continue'
Push-Location $root
try {
    & docker compose cp $tmp postgres:/tmp/mailhub-carpetas.sql 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo copiar el SQL al contenedor de Postgres.' }
    $out = & docker compose exec -T postgres sh -c 'psql -X -q -At -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f /tmp/mailhub-carpetas.sql; r=$?; rm -f /tmp/mailhub-carpetas.sql; exit $r' 2>&1
    if ($LASTEXITCODE -ne 0) { throw 'Fallo psql (sin detalles para no mostrar datos). Comprueba que la migracion 051 esta aplicada.' }
} finally {
    Pop-Location
    Remove-Item $tmp -ErrorAction SilentlyContinue
}
if (($ImportarCarpetas -or $MarcarLeido) -and -not ($out | Where-Object { "$_" -like 'cambiada*' })) {
    Write-Warning "No hay ninguna cuenta Outlook con id $Cuenta."
}
if ($Releer -and -not ($out | Where-Object { "$_" -like 'releer*' })) {
    Write-Warning 'El inventario de esa cuenta aun no ha terminado su primera lectura (o se esta leyendo): no hace falta -Releer.'
}
foreach ($l in $out) {
    $p = "$l" -split '\|'
    if ($p[0] -eq 'cuenta') {
        Write-Host ("#{0}: importar otras carpetas (solo lectura) {1}, marcar como leido {2}, {3} carpetas en el inventario ({4}), {5} correos de otras carpetas importados" -f $p[1], $p[2], $p[3], $p[4], $p[5], $p[6])
    }
}
Write-Host 'Carpetas: solo lectura. mailhub nunca mueve, archiva, borra ni reenvia en Outlook; solo sus categorias 01-10 en la Bandeja de entrada.'
