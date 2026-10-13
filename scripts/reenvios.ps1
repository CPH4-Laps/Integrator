<#
.SYNOPSIS
  Consulta, activa o desactiva los reenvios automaticos (ajuste forwards_enabled de mail.settings, #659, D35).

.DESCRIPTION
  mailhub nunca reenvia correos por su cuenta: reenviar es una decision personal del usuario. Por defecto (migracion
  023) los reenvios estan desactivados: 03 no encola ningun forward y, si alguno llega a la cola (un 03 antiguo, una
  regla editada a mano), claim_actions lo cierra sin enviarlo, sin reintentos y con una alerta reenvios_desactivados.

  Sin parametros solo consulta el estado. -Activar pide confirmacion escribiendo ACTIVAR en una consola interactiva:
  no acepta la respuesta por una entrada redirigida ni desde otro programa. Con los reenvios activados:
    - 03 encola los forward_to de las reglas solo para cuentas personales; las m365 nunca reenvian (009);
    - 04 los envia respetando todas las retenciones: antivirus (C6), imagenes inline sin obtener, modo estricto;
    - los forward que se cerraron mientras estaban desactivados NO se envian.
  El ajuste se cambia como superusuario dentro del contenedor de Postgres: mail_app, mail_reader, mail_ai y mail_av no
  pueden escribir en mail.settings, asi que ni n8n, ni el MCP (05, 15) ni los asistentes (06, 07) lo cambian.

.PARAMETER Activar
  Activa los reenvios automaticos, tras la confirmacion interactiva.

.PARAMETER Desactivar
  Los vuelve a desactivar (sin confirmacion). Los forward que queden en cola se cierran sin enviar.

.PARAMETER Container
  Nombre de un contenedor de Postgres (docker exec) en lugar del servicio postgres de docker compose. Para pruebas.
#>
param(
    [switch]$Activar,
    [switch]$Desactivar,
    [string]$Container
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if ($Activar -and $Desactivar) { throw 'Usa -Activar o -Desactivar, no los dos.' }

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

function Get-Estado {
    $v = "$(Invoke-Sql "SELECT value FROM mail.settings WHERE key = 'forwards_enabled';")".Trim()
    if ($v -eq 'on') { 'on' } else { 'off' }
}

function Set-Estado([string]$Value) {
    Invoke-Sql @"
INSERT INTO mail.settings (key, value) VALUES ('forwards_enabled', '$Value')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
"@ | Out-Null
}

# Una consola de verdad: ni la entrada redirigida (un programa que responde por el usuario) ni un host sin consola.
function Test-Interactivo {
    [Environment]::UserInteractive -and $Host.Name -eq 'ConsoleHost' -and -not [Console]::IsInputRedirected
}

function Confirm-Activar {
    if (-not (Test-Interactivo)) {
        throw 'Reenvios sin activar: -Activar pide confirmacion en una consola interactiva. Ejecutalo tu, sin redirigir la entrada.'
    }
    Write-Host ''
    Write-Host 'Vas a ACTIVAR los reenvios automaticos (D35). Desde ese momento:'
    Write-Host '  - las reglas de 03 con forward_to reenviaran correos de tus cuentas personales (nunca de las m365);'
    Write-Host '  - 04 los enviara cuando el antivirus y el resto de retenciones lo permitan;'
    Write-Host '  - los reenvios que se cerraron mientras estaban desactivados NO se enviaran.'
    Write-Host 'Para volver atras: scripts\reenvios.ps1 -Desactivar'
    (Read-Host 'Escribe ACTIVAR para confirmar') -ceq 'ACTIVAR'
}

function Invoke-Reenvios {
    if ("$(Invoke-Sql "SELECT to_regclass('mail.settings') IS NOT NULL AND to_regprocedure('mail.forwards_disabled_reason()') IS NOT NULL;")".Trim() -ne 't') {
        throw 'Falta la migracion 023-reenvios-desactivados: aplicala antes con scripts\migrate.ps1.'
    }
    if ($Activar) {
        if ((Get-Estado) -eq 'on') {
            Write-Host 'Los reenvios automaticos ya estaban activados.'
        } elseif (Confirm-Activar) {
            Set-Estado 'on'
        } else {
            Write-Host 'Sin confirmar: no se cambia nada.'
        }
    }
    if ($Desactivar) { Set-Estado 'off' }

    if ((Get-Estado) -eq 'on') {
        Write-Host 'Reenvios automaticos: ACTIVADOS (los activaste tu; para desactivarlos: scripts\reenvios.ps1 -Desactivar)'
    } else {
        Write-Host 'Reenvios automaticos: desactivados (por defecto, D35). Ninguna regla reenvia correos.'
    }
}

# Al cargarlo con punto (". .\scripts\reenvios.ps1") solo define las funciones: lo usan las pruebas.
if ($MyInvocation.InvocationName -ne '.') { Invoke-Reenvios }
