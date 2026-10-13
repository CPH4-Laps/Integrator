<#
.SYNOPSIS
  Espera un turno de prueba, ejecuta el comando y libera el turno (#396).

.DESCRIPTION
  Como mucho 3 pruebas con n8n a la vez en toda la maquina: candados C:\Code\Davi\turnos-prueba\slot-1..3.txt con el
  agente, el PID y la hora (tests/lib/turnos.js). Con max-turnos.txt en esa carpeta puede haber turnos extra
  (slot-4...), que solo se dan con memoria libre en la VM de Docker y sin OOM recientes (#587). Mientras dura el turno, un vigilante renueva la hora del
  candado cada minuto (#588): solo se reclama si su PID murio o si el latido lleva 10 minutos parado, nunca por lo que
  dure la prueba. Uno escrito a mano, o de un turnos.js anterior sin latido, caduca a los 45 minutos. Funciona tambien con la salida redirigida (2>&1, *>).
  Sirve para envolver las pruebas actuales sin cambiarlas. El turno se libera aunque el comando falle o se
  interrumpa con Ctrl+C, y el script devuelve el codigo de salida del comando. Si el comando pide turno por su
  cuenta (tests/lib/entorno-compartido.js), reutiliza este en lugar de pedir otro.

.PARAMETER Agente
  Nombre que figura en el candado (por defecto, MAILHUB_AGENTE o usuario-PID).

.PARAMETER Estado
  Solo muestra los turnos ocupados y libres.

.EXAMPLE
  .\scripts\turno-prueba.ps1 -Agente desarrollador-6 -- node tests\tika\probar-10.js --semilla mailhub-prueba-firmas

.EXAMPLE
  .\scripts\turno-prueba.ps1 -Estado
#>
# Sin bloque param: con -File, PowerShell 5.1 tomaria "--" y las opciones del comando (-e, --semilla) como
# parametros del script. Se leen a mano: -Agente y -Estado al principio, "--" opcional y despues el comando.
$ErrorActionPreference = 'Stop'
$turnos = Join-Path (Split-Path -Parent $PSScriptRoot) 'tests\lib\turnos.js'
$Agente = $null
$Estado = $false
$i = 0
while ($i -lt $args.Count) {
    $a = [string]$args[$i]
    if ($a -eq '-Agente' -and $i + 1 -lt $args.Count) { $Agente = [string]$args[$i + 1]; $i += 2 }
    elseif ($a -eq '-Estado') { $Estado = $true; $i++ }
    elseif ($a -eq '--') { $i++; break }
    else { break }
}
$Comando = @()
if ($i -lt $args.Count) { $Comando = @($args[$i..($args.Count - 1)] | ForEach-Object { [string]$_ }) }

if ($Estado) {
    $ErrorActionPreference = 'Continue'
    & node $turnos estado
    exit $LASTEXITCODE
}
if (-not $Comando -or $Comando.Count -eq 0) {
    Write-Host 'Uso: .\scripts\turno-prueba.ps1 [-Agente <nombre>] -- <comando> [argumentos...]'
    exit 2
}

$nodeArgs = @($turnos, 'ejecutar')
if ($Agente) { $nodeArgs += @('--agente', $Agente) }
$nodeArgs += '--'
$nodeArgs += $Comando
# turnos.js toma el turno, ejecuta el comando y libera el turno en su propio finally (tambien con Ctrl+C). Con la salida
# redirigida (2>&1, *>, consola de un agente), PowerShell 5.1 convierte cada linea de stderr de node en un error: con
# 'Stop' abortaria el script en la primera ("turno: slot-1.txt tras ...") sin ejecutar el comando.
$codigo = 1
try {
    $ErrorActionPreference = 'Continue'
    & node @nodeArgs
    $codigo = $LASTEXITCODE
} finally {
    $ErrorActionPreference = 'Stop'
}
exit $codigo
