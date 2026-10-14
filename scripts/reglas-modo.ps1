<#
.SYNOPSIS
  Consulta o cambia el modo de las reglas de 03: activo, simulacro o pausado (ajuste rules_mode de mail.settings, #670).

.DESCRIPTION
  Con la migracion 025, 03 guarda su resultado con mail.apply_rules_guarded, que anota cada correo en mail.rule_log y:
    - simulacro (hasta rules_simulation_until): no aplica nada (ni etiquetas, ni alertas, ni acciones), solo lo anota;
    - pausado: lo mismo, hasta que lo reactives. Lo pone el freno automatico: mas de 300 acciones de reglas en 24 h en
      una cuenta, o una regla con acciones en mas del 50 % de un lote de mas de 20 correos (una sola alerta
      freno_reglas);
    - activo: aplica las reglas, con como mucho 50 correos con acciones en el buzon por ejecucion de 03.
  Un simulacro vencido cuenta como activo sin hacer nada.

  Sin parametros solo consulta el estado. -Activar pide confirmacion escribiendo ACTIVAR en una consola interactiva.
  El ajuste se cambia como superusuario dentro del contenedor de Postgres: n8n (mail_app) solo puede pausar.

.PARAMETER Simulacro
  Empieza (o alarga) un simulacro de -Dias dias (7 por defecto) o hasta -Hasta.

.PARAMETER Dias
  Duracion del simulacro en dias, desde ahora.

.PARAMETER Hasta
  Fin del simulacro (fecha y hora locales, por ejemplo '2026-10-20 23:59').

.PARAMETER Pausar
  Pausa las reglas (sin confirmacion): 03 solo anota.

.PARAMETER Activar
  Pasa a activo (termina el simulacro o la pausa), tras la confirmacion interactiva.

.PARAMETER Informe
  Resumen de mail.rule_log de los ultimos -Dias dias por regla, cuenta y modo, con los dominios de remitente y lo que
  habria disparado el freno. Sin asuntos ni cuerpos.

.PARAMETER Container
  Nombre de un contenedor de Postgres (docker exec) en lugar del servicio postgres de docker compose. Para pruebas.
#>
param(
    [switch]$Simulacro,
    [int]$Dias = 7,
    [Nullable[datetime]]$Hasta,
    [switch]$Pausar,
    [switch]$Activar,
    [switch]$Informe,
    [string]$Container
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (@($Simulacro, $Pausar, $Activar | Where-Object { $_ }).Count -gt 1) { throw 'Usa solo uno de -Simulacro, -Pausar o -Activar.' }
if ($Dias -lt 1 -or $Dias -gt 90) { throw '-Dias va de 1 a 90.' }

# SQL solo ASCII, por stdin y como superusuario del contenedor: ninguna credencial pasa por la linea de comandos.
function Invoke-Sql([string]$Sql, [string]$Flags = '-At') {
    $psql = "psql -X -q $Flags -P pager=off -v ON_ERROR_STOP=1 -U `$POSTGRES_USER -d `$POSTGRES_DB"
    if ($Container) {
        $out = $Sql | & docker exec -i $Container sh -c $psql
    } else {
        Push-Location $root
        try { $out = $Sql | & docker compose exec -T postgres sh -c $psql } finally { Pop-Location }
    }
    if ($LASTEXITCODE -ne 0) { throw "Fallo psql: $Sql" }
    $out
}

function Set-Ajuste([string]$Key, [string]$Value) {
    Invoke-Sql @"
INSERT INTO mail.settings (key, value) VALUES ('$Key', '$Value')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
"@ | Out-Null
}

function Test-Interactivo {
    [Environment]::UserInteractive -and $Host.Name -eq 'ConsoleHost' -and -not [Console]::IsInputRedirected
}

function Confirm-Activar {
    if (-not (Test-Interactivo)) {
        throw 'Reglas sin activar: -Activar pide confirmacion en una consola interactiva. Ejecutalo tu, sin redirigir la entrada.'
    }
    Write-Host ''
    Write-Host 'Vas a ACTIVAR las reglas de 03. Desde ese momento ponen etiquetas y alertas y encolan sus acciones en el'
    Write-Host 'buzon (con el limite de 50 correos por ejecucion y el freno de 300 acciones en 24 h o el 50 % de un lote).'
    Write-Host 'Lo anotado durante el simulacro o la pausa NO se aplica.'
    Write-Host 'Para volver atras: scripts\reglas-modo.ps1 -Pausar'
    (Read-Host 'Escribe ACTIVAR para confirmar') -ceq 'ACTIVAR'
}

function Show-Estado {
    $fila = "$(Invoke-Sql @"
SELECT coalesce((SELECT value FROM mail.settings WHERE key = 'rules_mode'), '(sin fila)') || '|' ||
       coalesce((SELECT value FROM mail.settings WHERE key = 'rules_simulation_until'), '') || '|' || mail.rules_mode();
"@)".Trim()
    $ajuste, $hasta, $efectivo = $fila -split '\|', 3
    switch ($efectivo) {
        'simulacro' { Write-Host "Reglas de 03: SIMULACRO hasta $hasta. Solo se anota lo que harian (mail.rule_log); no se aplica nada." }
        'pausado' { Write-Host 'Reglas de 03: PAUSADAS (freno o -Pausar). Solo se anota lo que harian. Para reactivarlas: scripts\reglas-modo.ps1 -Activar' }
        default {
            if ($ajuste -eq 'simulacro') { Write-Host "Reglas de 03: activas (el simulacro termino el $hasta)." }
            else { Write-Host 'Reglas de 03: activas (50 correos con acciones por ejecucion; freno de 300 acciones en 24 h o 50 % de un lote).' }
        }
    }
}

function Show-Informe {
    # El separador va en el SQL: un -F " | " en la linea de sh -c pierde las comillas en PowerShell 5.1 (#754).
    Invoke-Sql @"
\pset fieldsep ' | '
\echo '== Correos por regla, cuenta y modo (ultimos $Dias dias)'
SELECT coalesce(l.rule, '(sin regla)') AS regla, l.account AS cuenta, l.mode AS modo, count(*) AS correos,
       count(*) FILTER (WHERE jsonb_array_length(l.actions) > 0) AS con_acciones,
       coalesce(sum(jsonb_array_length(l.actions)), 0) AS acciones,
       min(l.created_at)::date AS desde, max(l.created_at)::date AS hasta
  FROM mail.rule_log l
 WHERE l.created_at > now() - make_interval(days => $Dias)
 GROUP BY 1, 2, 3 ORDER BY 1, 2, 3;
\echo '== Dominios de remitente por regla (los 5 con mas correos)'
SELECT regla, dominio, correos FROM (
    SELECT coalesce(l.rule, '(sin regla)') AS regla, coalesce(nullif(split_part(e.from_addr, '@', 2), ''), '(vacio)') AS dominio,
           count(*) AS correos, row_number() OVER (PARTITION BY l.rule ORDER BY count(*) DESC) AS n
      FROM mail.rule_log l JOIN mail.emails e ON e.id = l.email_id
     WHERE l.created_at > now() - make_interval(days => $Dias)
     GROUP BY l.rule, 2) t
 WHERE n <= 5 ORDER BY regla, correos DESC;
\echo '== Freno: cuentas con mas de 300 acciones en un dia y reglas con acciones en mas del 50 % de un lote de mas de 20'
SELECT 'cuenta' AS tipo, account AS que, dia::text AS cuando, acciones AS n FROM (
    SELECT l.account, l.created_at::date AS dia, sum(jsonb_array_length(l.actions)) AS acciones
      FROM mail.rule_log l WHERE l.created_at > now() - make_interval(days => $Dias) GROUP BY 1, 2) c
 WHERE acciones > 300
UNION ALL
SELECT 'lote', coalesce(l.rule, '(sin regla)'), l.batch, count(*)
  FROM mail.rule_log l
 WHERE l.created_at > now() - make_interval(days => $Dias) AND l.batch_size > 20 AND jsonb_array_length(l.actions) > 0
 GROUP BY l.rule, l.batch, l.batch_size HAVING count(*) * 2 > l.batch_size;
"@ '-A' | Write-Host
}

function Invoke-ReglasModo {
    if ("$(Invoke-Sql "SELECT to_regclass('mail.rule_log') IS NOT NULL AND to_regprocedure('mail.rules_mode()') IS NOT NULL;")".Trim() -ne 't') {
        throw 'Falta la migracion 025-simulacro-reglas: aplicala antes con scripts\migrate.ps1.'
    }
    if ($Simulacro) {
        $fin = if ($Hasta) { [datetime]$Hasta } else { (Get-Date).AddDays($Dias) }
        if ($fin -le (Get-Date)) { throw "El fin del simulacro ($fin) ya paso." }
        Set-Ajuste 'rules_simulation_until' $fin.ToString('yyyy-MM-ddTHH:mm:sszzz', [Globalization.CultureInfo]::InvariantCulture)
        Set-Ajuste 'rules_mode' 'simulacro'
    }
    if ($Pausar) { Set-Ajuste 'rules_mode' 'pausado' }
    if ($Activar) {
        if ("$(Invoke-Sql 'SELECT mail.rules_mode();')".Trim() -eq 'activo') {
            Write-Host 'Las reglas ya estaban activas.'
        } elseif (Confirm-Activar) {
            Set-Ajuste 'rules_mode' 'activo'
        } else {
            Write-Host 'Sin confirmar: no se cambia nada.'
        }
    }
    Show-Estado
    if ($Informe) { Show-Informe }
}

# Al cargarlo con punto (". .\scripts\reglas-modo.ps1") solo define las funciones: lo usan las pruebas.
if ($MyInvocation.InvocationName -ne '.') { Invoke-ReglasModo }
