<#
.SYNOPSIS
  Consulta, activa o desactiva por cuenta la etiqueta de Gmail "10 ARCHIVO Y CONTROL/Candidato a papelera" (#796).

.DESCRIPTION
  Ajuste mail.accounts.gmail_trash_candidates (migracion 034). Activado: mailhub crea esa etiqueta en Gmail y la pone a
  los correos que 03 marca como candidato-papelera (promociones, redes y avisos de apps sin adjuntos) y a los webinars
  vencidos, tambien en el historico. Desactivado: no la crea ni la pone, y la quita de los correos donde la puso (la
  etiqueta local candidato-papelera de 03 se conserva para los informes). Las cuentas Gmail que ya existian al aplicar
  la 034 quedan desactivadas; las nuevas, activadas.
  Sin -Activar ni -Desactivar solo muestra el estado de cada cuenta (id y ajuste, nunca la direccion). El cambio se
  aplica en la siguiente vuelta de 04 (cada minuto), dentro del tope de etiquetas de 24 h.

.PARAMETER Cuenta
  Id de la cuenta en mail.accounts (el #N de scripts\diagnostico.ps1).

.EXAMPLE
  .\scripts\candidato-papelera.ps1
  .\scripts\candidato-papelera.ps1 -Cuenta 9 -Activar
#>
param(
    [ValidateRange(1, 1000000)][int]$Cuenta,
    [switch]$Activar,
    [switch]$Desactivar
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if ($Activar -and $Desactivar) { throw 'Usa -Activar o -Desactivar, no los dos.' }
if (($Activar -or $Desactivar) -and -not $Cuenta) { throw 'Falta -Cuenta <id>.' }

$sql = ''
if ($Activar -or $Desactivar) {
    $valor = if ($Activar) { 'true' } else { 'false' }
    $sql += "UPDATE mail.accounts SET gmail_trash_candidates = $valor WHERE provider = 'gmail' AND id = $Cuenta RETURNING 'cambiada', id;`n"
}
$sql += "SELECT 'cuenta', id, CASE WHEN gmail_trash_candidates THEN 'activado' ELSE 'desactivado' END FROM mail.accounts WHERE provider = 'gmail' ORDER BY id;`n"

$tmp = Join-Path ([IO.Path]::GetTempPath()) ("mailhub-papelera-{0}.sql" -f [guid]::NewGuid().ToString('N').Substring(0, 8))
[IO.File]::WriteAllText($tmp, $sql, (New-Object Text.UTF8Encoding $false))
$ErrorActionPreference = 'Continue'
Push-Location $root
try {
    & docker compose cp $tmp postgres:/tmp/mailhub-papelera.sql 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo copiar el SQL al contenedor de Postgres.' }
    $out = & docker compose exec -T postgres sh -c 'psql -X -q -At -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f /tmp/mailhub-papelera.sql; r=$?; rm -f /tmp/mailhub-papelera.sql; exit $r' 2>&1
    if ($LASTEXITCODE -ne 0) { throw "Fallo psql: $out" }
} finally {
    Pop-Location
    Remove-Item $tmp -ErrorAction SilentlyContinue
}
if (($Activar -or $Desactivar) -and -not ($out | Where-Object { "$_" -like 'cambiada*' })) {
    Write-Warning "No hay ninguna cuenta Gmail con id $Cuenta."
}
foreach ($l in $out) {
    $p = "$l" -split '\|'
    if ($p[0] -eq 'cuenta') { Write-Host ("#{0}: candidato a papelera {1}" -f $p[1], $p[2]) }
}
