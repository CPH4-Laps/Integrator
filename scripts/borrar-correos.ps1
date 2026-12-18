<#
.SYNOPSIS
  Consulta o propone candidatos a papelera (#997). El borrado esta desactivado y no se ejecuta.

.DESCRIPTION
  Migracion 068: delete_mode=off, delete_execution_lock=on, delete_enabled=false por cuenta.
  Sin parametros solo consulta. -Proponer -Seco lista candidatos sin insertar. -Proponer inserta
  filas locales en estado propuesto (no toca el buzon). -Ejecutar aborta siempre: no llama a
  Gmail ni a Graph y no pasa ningun candidato a ejecutado.
  No uses este script contra el stack real mientras el MVP este congelado.

.PARAMETER Proponer
  Propone candidatos. Sin -Seco inserta filas locales propuesto.

.PARAMETER Seco
  Con -Proponer, no inserta.

.PARAMETER Ejecutar
  Intenta ejecutar. En esta entrega siempre aborta.

.PARAMETER CandidateId
  Id de mail.delete_candidates para -Ejecutar.

.PARAMETER Container
  Contenedor de Postgres (docker exec) en lugar del servicio postgres de docker compose.
#>
param(
    [switch]$Proponer,
    [switch]$Seco,
    [switch]$Ejecutar,
    [long]$CandidateId,
    [string]$Container
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if ($Ejecutar -and $Proponer) { throw 'Usa -Proponer o -Ejecutar, no los dos.' }
if ($Seco -and -not $Proponer) { throw '-Seco solo vale con -Proponer.' }
if ($Ejecutar -and -not $CandidateId) { throw 'Falta -CandidateId para -Ejecutar.' }

function Invoke-Sql([string]$Sql) {
    $psql = 'psql -X -q -At -v ON_ERROR_STOP=1 -U $POSTGRES_USER -d $POSTGRES_DB'
    if ($Container) {
        $out = $Sql | & docker exec -i $Container sh -c $psql
    } else {
        Push-Location $root
        try { $out = $Sql | & docker compose exec -T postgres sh -c $psql } finally { Pop-Location }
    }
    if ($LASTEXITCODE -ne 0) { throw "Fallo psql: $out" }
    return $out
}

if ($Ejecutar) {
    $r = Invoke-Sql "SELECT mail.delete_execute($CandidateId);"
    Write-Host "BORRADO NO EJECUTADO: $r"
    exit 2
}

$estado = Invoke-Sql "SELECT mail.delete_estado();"
Write-Host "estado: $estado"
if (-not $Proponer) { exit 0 }

$dry = if ($Seco) { 'true' } else { 'false' }
$rows = Invoke-Sql "SELECT email_id, provider, account_id, from_domain, dry_run, candidate_id FROM mail.delete_propose(50, $dry);"
if (-not $rows) { Write-Host 'sin candidatos'; exit 0 }
foreach ($l in $rows) { Write-Host $l }
Write-Host $(if ($Seco) { 'modo seco: no se inserto nada y no se toco ningun buzon' } else { 'candidatos locales en propuesto; BORRADO NO EJECUTADO' })
