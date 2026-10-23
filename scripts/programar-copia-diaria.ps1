<#
.SYNOPSIS
  Programa scripts\copia-diaria.ps1 en el Programador de tareas de Windows, cada dia a las 02:30 hora de Bogota (#866).

.DESCRIPTION
  Crea (o actualiza, es idempotente) la tarea "mailhub copia diaria" del usuario actual. La hora se da en hora de Bogota
  (America/Bogota, UTC-5 sin horario de verano) y se convierte a la hora local del equipo. La tarea:
    - se ejecuta solo con la sesion del usuario iniciada (Docker Desktop tambien la necesita) y sin pedir contrasena;
    - despierta el equipo si esta suspendido a esa hora (WakeToRun, #935); hace falta que Windows permita los
      temporizadores de reactivacion (Opciones de energia > Suspender > Permitir temporizadores de reactivacion);
    - si aun asi no corrio (apagado, o temporizadores desactivados), se ejecuta en cuanto se pueda (StartWhenAvailable);
    - nunca lanza dos copias a la vez y se corta a las 3 h.
  Sobre una tarea ya creada basta con: $t = Get-ScheduledTask -TaskName 'mailhub copia diaria';
  $t.Settings.WakeToRun = $true; $t.Settings.StartWhenAvailable = $true; Set-ScheduledTask -InputObject $t
  Su ultimo resultado (0 bien, 1 fallo) se ve en el Programador de tareas; el detalle, en backups\copia-diaria.log, y
  los fallos, en backups\COPIA-FALLIDA.txt y en los invariantes copia_* (Grafana, "Invariantes en FALLO").

.PARAMETER HoraBogota
  Hora de la copia en hora de Bogota, HH:mm (por defecto 02:30).

.PARAMETER Quitar
  Borra la tarea.

.PARAMETER Ejecutar
  Despues de programarla, la lanza una vez ahora (Start-ScheduledTask) para comprobarla.
#>
param(
    [ValidatePattern('^([01][0-9]|2[0-3]):[0-5][0-9]$')][string]$HoraBogota = '02:30',
    [switch]$Quitar,
    [switch]$Ejecutar
)

$ErrorActionPreference = 'Stop'
$nombre = 'mailhub copia diaria'
$root = Split-Path -Parent $PSScriptRoot

if ($Quitar) {
    if (Get-ScheduledTask -TaskName $nombre -ErrorAction SilentlyContinue) {
        Unregister-ScheduledTask -TaskName $nombre -Confirm:$false
        Write-Host "Tarea '$nombre' borrada."
    } else {
        Write-Host "No existe la tarea '$nombre'."
    }
    return
}

$bogota = [TimeZoneInfo]::FindSystemTimeZoneById('SA Pacific Standard Time')
$hoy = [DateTime]::SpecifyKind([DateTime]::Today, [DateTimeKind]::Unspecified)
$enBogota = $hoy.Add([TimeSpan]::Parse($HoraBogota))
$local = [TimeZoneInfo]::ConvertTime($enBogota, $bogota, [TimeZoneInfo]::Local)

$script = Join-Path $PSScriptRoot 'copia-diaria.ps1'
$accion = New-ScheduledTaskAction -Execute 'powershell.exe' -WorkingDirectory $root `
    -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$script`""
$disparador = New-ScheduledTaskTrigger -Daily -At $local
$ajustes = New-ScheduledTaskSettingsSet -WakeToRun -StartWhenAvailable -MultipleInstances IgnoreNew -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 3)
$principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
$descripcion = "Copia diaria verificada de mailhub (base y adjuntos) a las $HoraBogota de Bogota; conserva las 2 ultimas en backups\. #866"
Register-ScheduledTask -TaskName $nombre -Action $accion -Trigger $disparador -Settings $ajustes -Principal $principal `
    -Description $descripcion -Force | Out-Null

$t = Get-ScheduledTask -TaskName $nombre
$info = Get-ScheduledTaskInfo -TaskName $nombre
Write-Host ("Tarea '{0}' programada: cada dia a las {1} de Bogota ({2} hora local), estado {3}, proxima ejecucion {4}." -f
            $nombre, $HoraBogota, $local.ToString('HH:mm'), $t.State, $info.NextRunTime)
if ($Ejecutar) {
    Start-ScheduledTask -TaskName $nombre
    Write-Host 'Lanzada ahora: mira backups\copia-diaria.log y el ultimo resultado de la tarea.'
}
