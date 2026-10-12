<#
.SYNOPSIS
  Consulta o corrige el tipo (personal o m365) de una cuenta de mail.accounts (politica M365, #333).

.DESCRIPTION
  El correo de una cuenta m365 nunca se reenvia (docs/setup-oauth.md, 2.3). El tipo lo fija la ingesta con
  _account_kind del nodo "Cuenta: ..." de 01: sube una cuenta a m365, pero nunca la rebaja a personal. Este script es
  la via para corregirlo a mano:
    - sin parametros, lista las cuentas y su tipo;
    - -Tipo m365 sube la cuenta: sus forward pendientes se cancelan con una alerta (migracion 009);
    - -Tipo personal -Confirmar la rebaja: solo el superusuario puede hacerlo (mail_app no), y sus forward cancelados
      siguen cancelados.
  Corre como superusuario dentro del contenedor de Postgres. Rebaja una cuenta solo si es tuya y no de empresa: si
  01 la sigue marcando m365, cada ingesta la vuelve a subir.

.PARAMETER Cuenta
  Direccion de la cuenta, tal como aparece en el listado.

.PARAMETER Proveedor
  gmail u outlook. Solo hace falta si la misma direccion existe con los dos proveedores.

.PARAMETER Tipo
  personal o m365.

.PARAMETER Confirmar
  Necesario para rebajar una cuenta m365 a personal.

.PARAMETER Container
  Nombre de un contenedor de Postgres (docker exec) en lugar del servicio postgres de docker compose. Para pruebas.
#>
param(
    [string]$Cuenta,
    [ValidateSet('gmail', 'outlook')][string]$Proveedor,
    [ValidateSet('personal', 'm365')][string]$Tipo,
    [switch]$Confirmar,
    [string]$Container
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if ([bool]$Cuenta -ne [bool]$Tipo) { throw 'Usa -Cuenta y -Tipo juntos (o ninguno para listar las cuentas).' }

# SQL solo ASCII, por stdin y como superusuario del contenedor: ninguna credencial pasa por la linea de comandos.
function Invoke-Sql([string]$Sql) {
    $psql = 'psql -X -q -At -v ON_ERROR_STOP=1 -U $POSTGRES_USER -d $POSTGRES_DB'
    if ($Container) {
        $out = $Sql | & docker exec -i $Container sh -c $psql
    } else {
        Push-Location $root
        try { $out = $Sql | & docker compose exec -T postgres sh -c $psql } finally { Pop-Location }
    }
    if ($LASTEXITCODE -ne 0) { throw "Fallo psql: $Sql" }
    $out
}

function Show-Accounts {
    $rows = @(Invoke-Sql "SELECT provider, address, kind, CASE WHEN enabled THEN 'activa' ELSE 'desactivada' END FROM mail.accounts ORDER BY address, provider;" |
        Where-Object { $_ })
    if (-not $rows.Count) { Write-Host 'No hay cuentas: se crean en la primera ingesta, con _account_kind de 01.'; return }
    foreach ($row in $rows) {
        $p = $row -split '\|'
        Write-Host ('{0,-8} {1,-40} {2,-8} {3}' -f $p[0], $p[1], $p[2], $p[3])
    }
}

if ("$(Invoke-Sql "SELECT to_regprocedure('mail.cancel_m365_forwards(text,text,text)') IS NOT NULL;")".Trim() -ne 't') {
    throw 'Falta la migracion 009 (politica M365): aplicala antes con scripts/migrate.ps1.'
}

if (-not $Cuenta) { Show-Accounts; return }

$address = $Cuenta.Trim().ToLowerInvariant()
if ($address -notmatch '^[a-z0-9._%+-]+@[a-z0-9.-]+$') { throw "Direccion no valida: $Cuenta" }
$where = "address = '$address'" + $(if ($Proveedor) { " AND provider = '$Proveedor'" } else { '' })

$found = @(Invoke-Sql "SELECT provider || '|' || kind FROM mail.accounts WHERE $where;" | Where-Object { $_ })
if (-not $found.Count) { throw "No existe la cuenta $address$(if ($Proveedor) { " ($Proveedor)" }). Se crea en la primera ingesta." }
if ($found.Count -gt 1) { throw "$address existe en gmail y outlook: indica -Proveedor." }
$provider, $kind = $found[0] -split '\|'

if ($kind -eq $Tipo) {
    Write-Host "$address ($provider) ya es $Tipo."
} else {
    if ($Tipo -eq 'personal') {
        if (-not $Confirmar) {
            throw "$address ($provider) es m365: rebajarla a personal permite reenviar su correo. Si es una cuenta personal, repite con -Confirmar."
        }
        Write-Warning "$address ($provider) pasa a personal: su correo podra reenviarse. Los reenvios ya cancelados siguen cancelados. Comprueba que 01 la marca personal (_account_kind) o la proxima ingesta la volvera a subir a m365."
    }
    Invoke-Sql "UPDATE mail.accounts SET kind = '$Tipo' WHERE provider = '$provider' AND address = '$address';" | Out-Null
    Write-Host "$address ($provider): $kind -> $Tipo$(if ($Tipo -eq 'm365') { '. Sus reenvios pendientes quedan cancelados con una alerta.' })"
}
Show-Accounts
