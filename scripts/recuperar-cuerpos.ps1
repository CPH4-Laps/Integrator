<#
.SYNOPSIS
  Recupera de Gmail el cuerpo completo de los correos de una cuenta que se guardaron recortados al tope antiguo de
  20000 caracteres de Normalizar (#904) o sin texto visible porque el text/plain venia vacio y el contenido estaba
  solo en el HTML (#974). Necesita la migracion 050 (y la 062 para los sin texto).

.DESCRIPTION
  1. Anota los correos de Gmail en el tope (mail.body_recovery_mark) y, con la 062, los que no tienen texto visible
     (mail.body_recovery_mark_sin_texto). Es idempotente.
  2. Exporta de n8n el 00 de la cuenta (-Id) y prepara con scripts/recuperar-cuerpos.js un workflow de una sola vez
     con su direccion y su credencial de Gmail y el mismo nodo Normalizar de workflows/02 (no imprime ninguna de las
     dos). Lo importa sin publicar con el id mhRC + el final del -Id.
  3. Lo ejecuta con "n8n execute" (otro proceso dentro del contenedor: n8n y Postgres no se reinician) lote a lote:
     cada ejecucion reserva como mucho -Lote correos, pregunta a Gmail si existen, pide el mensaje (3 intentos con 5 s
     de espera; un 429 o 5xx que persiste queda en error y se reintenta pasados 2^intentos minutos, como mucho 5
     veces) y guarda solo body_text si el texto nuevo es mas largo; luego borra los trozos del cuerpo para que 12 los
     rehaga. Un 404 o 410 queda no_encontrado y el correo local no cambia.
  Solo imprime conteos por estado: nunca cuerpos, asuntos ni direcciones. La salida de "n8n execute" se descarta.

.PARAMETER Id
  Id en n8n del 00 de la cuenta (mhGmailCompleto0, mhGmailCuenta002...).

.PARAMETER Lote
  Correos por ejecucion (1 a 50; por defecto 25).

.PARAMETER MaxMinutos
  Tiempo maximo (por defecto 120). Si solo quedan errores pasajeros esperando su reintento, espera hasta este limite.

.EXAMPLE
  .\scripts\recuperar-cuerpos.ps1 -Id mhGmailCuenta004
#>
param(
    [Parameter(Mandatory = $true)][ValidatePattern('^mhGmail[A-Za-z0-9]{9}$')][string]$Id,
    [ValidateRange(1, 50)][int]$Lote = 25,
    [ValidateRange(1, 600)][int]$MaxMinutos = 120
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$wid = 'mhRC' + $Id.Substring(4)

function Invoke-Docker([string[]]$Cmd) {
    $ErrorActionPreference = 'Continue'
    Push-Location $root
    try { $out = & docker @Cmd 2>&1 } finally { Pop-Location }
    [pscustomobject]@{ Code = $LASTEXITCODE; Out = ("$($out -join ' ')").Trim() }
}

# Sin los contenedores de una sola vez (docker compose run) que llevan las mismas etiquetas.
$ids = @(& docker ps -q --filter 'label=com.docker.compose.project=mailhub' --filter 'label=com.docker.compose.service=postgres' --filter 'label=com.docker.compose.oneoff=False' 2>$null)
if ($LASTEXITCODE -ne 0 -or $ids.Count -ne 1) { throw 'No hay un contenedor postgres en marcha en el proyecto mailhub.' }
$pg = $ids[0]

# SQL solo ASCII por stdin, como el usuario del contenedor; devuelve las filas sin cabecera.
function Invoke-Sql([string]$Sql) {
    if ($Sql -match '[^\x00-\x7F]') { throw 'El SQL debe ser ASCII.' }
    $ErrorActionPreference = 'Continue'
    $out = $Sql | & docker exec -i $pg sh -c 'psql -X -q -At -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f -' 2>&1
    if ($LASTEXITCODE -ne 0) { throw "psql fallo ($LASTEXITCODE)." }
    # La coma evita que PowerShell desenrolle un resultado de una sola fila en un texto.
    ,@($out | Where-Object { $_ -ne '' })
}

if ((Invoke-Sql "SELECT to_regclass('mail.body_recovery') IS NOT NULL;")[0] -ne 't') {
    throw 'Falta la migracion 050 (mail.body_recovery): aplicala con scripts\migrate.ps1.'
}
$anotados = (Invoke-Sql 'SELECT mail.body_recovery_mark();')[0]
Write-Host "Anotados ahora en el tope: $anotados (los ya anotados no cambian)."
$conMotivo = (Invoke-Sql "SELECT to_regprocedure('mail.body_recovery_mark_sin_texto()') IS NOT NULL;")[0] -eq 't'
if ($conMotivo) {
    $anotados = (Invoke-Sql 'SELECT mail.body_recovery_mark_sin_texto();')[0]
    Write-Host "Anotados ahora sin texto visible: $anotados."
} else {
    Write-Warning 'Sin la migracion 062 solo se recuperan los correos del tope (no los guardados sin texto, #974).'
}

$tag = [guid]::NewGuid().ToString('N').Substring(0, 10)
$exportado = Join-Path ([IO.Path]::GetTempPath()) "mailhub-rc-exp-$tag.json"
$preparado = Join-Path ([IO.Path]::GetTempPath()) "mailhub-rc-imp-$tag.json"
$cuentaTmp = Join-Path ([IO.Path]::GetTempPath()) "mailhub-rc-cta-$tag.txt"
$remoto = "/tmp/mailhub-rc-$tag.json"
try {
    $r = Invoke-Docker @('compose', 'exec', '-T', 'n8n', 'n8n', 'export:workflow', "--id=$Id", "--output=$remoto")
    if ($r.Code -ne 0) { throw "No se pudo exportar $Id de n8n (existe?). No se ha tocado nada." }
    $r = Invoke-Docker @('compose', 'cp', "n8n:$remoto", $exportado)
    if ($r.Code -ne 0) { throw 'No se pudo copiar el exportado desde el contenedor.' }
    Invoke-Docker @('compose', 'exec', '-T', '-u', 'root', 'n8n', 'rm', '-f', $remoto) | Out-Null

    & node (Join-Path $PSScriptRoot 'recuperar-cuerpos.js') --actual $exportado --salida $preparado --id $wid --lote $Lote --cuenta-salida $cuentaTmp
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo preparar el workflow de recuperacion. No se ha tocado n8n.' }
    # La cuenta solo se usa aqui para contar por su #id; nunca se imprime.
    $cuenta = [IO.File]::ReadAllText($cuentaTmp).Trim()
    Remove-Item -LiteralPath $cuentaTmp -ErrorAction SilentlyContinue
    if ($cuenta -notmatch '^[a-z0-9._%+-]+@[a-z0-9.-]+$') { throw 'La cuenta del 00 no tiene un formato esperado.' }
    $cuentaId = (Invoke-Sql "SELECT id FROM mail.accounts WHERE provider = 'gmail' AND address = '$cuenta';")[0]
    $cuenta = $null
    if ($cuentaId -notmatch '^[0-9]+$') { throw 'La cuenta del 00 no esta registrada en mail.accounts.' }

    $r = Invoke-Docker @('compose', 'cp', $preparado, "n8n:$remoto")
    if ($r.Code -ne 0) { throw 'No se pudo copiar el workflow al contenedor.' }
    $r = Invoke-Docker @('compose', 'exec', '-T', 'n8n', 'n8n', 'import:workflow', "--input=$remoto")
    if ($r.Code -ne 0) { throw "Fallo la importacion de $wid." }
    Write-Host "Cuenta #${cuentaId}: workflow $wid importado (sin publicar)."
} finally {
    Invoke-Docker @('compose', 'exec', '-T', '-u', 'root', 'n8n', 'rm', '-f', $remoto) | Out-Null
    Remove-Item -LiteralPath $exportado, $preparado, $cuentaTmp -ErrorAction SilentlyContinue
}

$filtro = "FROM mail.body_recovery r JOIN mail.emails e ON e.id = r.email_id JOIN mail.accounts a ON a.provider = e.provider AND a.address = e.account WHERE a.id = $cuentaId"
$sqlConteo = "SELECT count(*) FILTER (WHERE r.status = 'recuperado'), count(*) FILTER (WHERE r.status = 'sin_cambio'), count(*) FILTER (WHERE r.status = 'no_encontrado'), count(*) FILTER (WHERE r.status = 'error'), count(*) FILTER (WHERE r.status = 'fallido'), count(*) FILTER (WHERE r.status IN ('pendiente', 'en_curso')), count(*) FILTER (WHERE r.attempts < 5 AND (r.status = 'pendiente' OR (r.status = 'error' AND r.updated_at < now() - make_interval(mins => (2 ^ r.attempts)::int)) OR (r.status = 'en_curso' AND r.updated_at < now() - interval '15 minutes'))), count(*) FILTER (WHERE r.status = 'error' AND r.attempts < 5) $filtro;"
function Get-Conteo {
    $p = (Invoke-Sql $sqlConteo)[0] -split '\|'
    [pscustomobject]@{ recuperado = [int]$p[0]; sin_cambio = [int]$p[1]; no_encontrado = [int]$p[2]; error = [int]$p[3];
        fallido = [int]$p[4]; pendiente = [int]$p[5]; listos = [int]$p[6]; reintentables = [int]$p[7] }
}

$limite = (Get-Date).AddMinutes($MaxMinutos)
$fallosSeguidos = 0
$n = 0
while ((Get-Date) -lt $limite) {
    $c = Get-Conteo
    if ($c.listos -eq 0) {
        if ($c.reintentables -eq 0) { break }
        Start-Sleep -Seconds 60
        continue
    }
    $n++
    # Otro puerto para el task runner del proceso CLI: el del servidor n8n (5679) esta ocupado.
    $r = Invoke-Docker @('compose', 'exec', '-T', '-e', 'N8N_RUNNERS_BROKER_PORT=5691', 'n8n', 'n8n', 'execute', "--id=$wid", '--rawOutput')
    $r = $r.Code
    $d = Get-Conteo
    Write-Host ("Lote {0} (salida {1}): recuperados {2}, sin cambio {3}, no encontrados {4}, error {5}, fallidos {6}, quedan {7}" -f `
        $n, $r, $d.recuperado, $d.sin_cambio, $d.no_encontrado, $d.error, $d.fallido, $d.pendiente)
    if ($r -ne 0) { $fallosSeguidos++ } else { $fallosSeguidos = 0 }
    if ($fallosSeguidos -ge 3) { Write-Warning 'Tres ejecuciones seguidas con error: se para. Revisa Executions del workflow en n8n.'; break }
    Start-Sleep -Seconds 2
}

$f = Get-Conteo
Write-Host ("Cuenta #{0}: recuperados {1}, sin cambio {2}, no encontrados (404/410) {3}, error pasajero {4}, fallidos {5}, sin terminar {6}" -f `
    $cuentaId, $f.recuperado, $f.sin_cambio, $f.no_encontrado, $f.error, $f.fallido, $f.pendiente)
if ($conMotivo) {
    foreach ($fila in (Invoke-Sql "SELECT r.motivo || ': ' || string_agg(r.status || ' ' || r.n, ', ' ORDER BY r.status) FROM (SELECT r.motivo, r.status, count(*) AS n $filtro GROUP BY 1, 2) r GROUP BY r.motivo ORDER BY r.motivo;")) {
        Write-Host "  $fila"
    }
}
if ($f.pendiente -gt 0 -or $f.reintentables -gt 0) { Write-Warning 'Quedan correos sin terminar: vuelve a ejecutar el script mas tarde (es idempotente).' }
