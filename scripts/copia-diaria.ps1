<#
.SYNOPSIS
  Copia de seguridad diaria verificada de la base y de los binarios de adjuntos, conservando solo las ultimas (#866).

.DESCRIPTION
  La lanza el Programador de tareas de Windows (scripts\programar-copia-diaria.ps1, 02:30 hora de Bogota). Pasos:
    1. scripts\backup.ps1 a backups\mailhub-<fecha>-diaria.dump (pg_dump -Fc, comprimido): compara el sha256 del
       contenedor con el local y comprueba el volcado con pg_restore -l y leyendolo entero, sin restaurar nada. No
       lleva las filas del historial de ejecuciones de n8n (48 h, #885): al restaurar, n8n arranca sin ejecuciones.
    2. tar de los binarios de adjuntos (/home/node/.n8n-files del contenedor n8n) a
       backups\mailhub-<fecha>-diaria-adjuntos.tar, con el mismo control de sha256. No incluye los binarios de adjuntos
       infected, blocked ni unscannable (no se copian archivos potencialmente peligrosos al disco de Windows).
       Los unscannable (cifrados o por encima de los limites de ClamAV: sin analizar) van tal cual, en cuarentena, en
       backups\mailhub-<fecha>-diaria-cuarentena.tar (#988), con el mismo control de sha256 y solo si hay alguno. Ese
       tar no se abre nunca en Windows: scripts\restaurar.ps1 -ConAdjuntos lo extrae solo dentro del contenedor n8n.
    3. Escribe <archivo>.sha256 (formato sha256sum) junto a cada uno: scripts\restaurar.ps1 lo comprueba.
    4. Solo si todo lo anterior ha ido bien, borra las copias antiguas de backups\ (las .sql y .dump de backup.ps1,
       migrate.ps1 o esta tarea, con su .sha256 y sus tar de adjuntos y de cuarentena) y deja las -Conservar mas recientes.
    5. Anota el resultado en obs.copias (invariantes copia_ultima_buena_h y copia_ultima_fallida, alerta de Grafana
       "Invariantes en FALLO") y una linea en backups\copia-diaria.log.
  Si algo falla no borra ninguna copia anterior, borra lo que haya dejado a medias, escribe backups\COPIA-FALLIDA.txt
  (hora y error tecnico), lo anota en obs.copias si la base responde y sale con 1 (ultimo resultado de la tarea).
  Nunca lee .env ni muestra secretos. Para restaurar las credenciales de n8n de una copia hace falta el .env con la
  misma N8N_ENCRYPTION_KEY: guarda una copia de .env fuera del equipo.

.PARAMETER Conservar
  Cuantas copias deja en backups\ (por defecto 2, la regla del usuario).
#>
param(
    [ValidateRange(1, 30)][int]$Conservar = 2
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$dir = Join-Path $root 'backups'
$log = Join-Path $dir 'copia-diaria.log'
$marca = Join-Path $dir 'COPIA-FALLIDA.txt'
$candado = Join-Path $dir '.copia-diaria.lock'
$utf8 = New-Object Text.UTF8Encoding $false
$inicio = Get-Date
$stamp = $inicio.ToString('yyyyMMdd-HHmmss')
$sql = Join-Path $dir "mailhub-$stamp-diaria.dump"
$tar = Join-Path $dir "mailhub-$stamp-diaria-adjuntos.tar"
$tarCuarentena = Join-Path $dir "mailhub-$stamp-diaria-cuarentena.tar"
$tag = [guid]::NewGuid().ToString('N').Substring(0, 12)
$tmpLocal = [IO.Path]::GetTempPath()

function Write-Log([string]$texto) {
    $linea = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $texto
    Write-Host $linea
    [IO.File]::AppendAllText($log, $linea + "`r`n", $utf8)
}

# Solo ASCII y sin la ruta del repo (lleva el nombre del usuario de Windows): va a obs.copias y al log.
function Format-Error([string]$texto) {
    $t = $texto.Replace($root, '<repo>').Replace($env:USERPROFILE, '<usuario>')
    $t = [regex]::Replace($t, '[^A-Za-z0-9 .,:;_()<>/=+-]', ' ')
    $t = [regex]::Replace($t, '\s+', ' ').Trim()
    if ($t.Length -gt 300) { $t = $t.Substring(0, 300) }
    return $t
}

# docker escribe su progreso en stderr: con 'Stop', PowerShell 5.1 lo convertiria en error (#229). Solo cuenta el codigo.
function Invoke-Docker {
    $ErrorActionPreference = 'Continue'
    $salida = & docker @args 2>&1 | ForEach-Object {
        if ($_ -is [Management.Automation.ErrorRecord]) { Write-Host $_.Exception.Message } else { $_ }
    }
    if ($LASTEXITCODE -ne 0) { throw "Fallo: docker $($args[0..2] -join ' ')" }
    return $salida
}

function Invoke-DockerCleanup {
    try { Invoke-Docker @args | Out-Null } catch { }
}

function Get-Sha256([string]$ruta) { (Get-FileHash -Algorithm SHA256 -Path $ruta).Hash.ToLowerInvariant() }

function Write-Sha256File([string]$ruta, [string]$hash) {
    [IO.File]::WriteAllText("$ruta.sha256", "$hash  $([IO.Path]::GetFileName($ruta))`n", $utf8)
}

# Ejecuta un SQL como superusuario dentro del contenedor. SQL y script de shell (LF) van por docker cp: ni el SQL ni
# las variables del contenedor pasan por la linea de comandos.
function Invoke-SqlFile([string]$texto) {
    $local = Join-Path $tmpLocal "mailhub-copia-$tag.sql"
    $localSh = Join-Path $tmpLocal "mailhub-copia-$tag-psql.sh"
    $remoto = "/tmp/mailhub-copia-$tag.sql"
    $remotoSh = "/tmp/mailhub-copia-$tag-psql.sh"
    try {
        [IO.File]::WriteAllText($local, $texto, $utf8)
        [IO.File]::WriteAllText($localSh, "set -eu`npsql -X -q -At -v ON_ERROR_STOP=1 -U `"`$POSTGRES_USER`" -d `"`$POSTGRES_DB`" -f `"`$1`"`n", $utf8)
        Invoke-Docker compose cp $local "postgres:$remoto" | Out-Null
        Invoke-Docker compose cp $localSh "postgres:$remotoSh" | Out-Null
        Invoke-Docker compose exec -T postgres sh $remotoSh $remoto
    } finally {
        Remove-Item $local, $localSh -ErrorAction SilentlyContinue
        Invoke-DockerCleanup compose exec -T postgres rm -f $remoto $remotoSh
    }
}

function Register-Copia([bool]$ok, [string]$archivo, $bytes, [string]$hash, $adjBytes, [string]$mensaje) {
    $v = @(
        $(if ($ok) { 'true' } else { 'false' }),
        $(if ($archivo) { "'$archivo'" } else { 'NULL' }),
        $(if ($null -ne $bytes) { [string][long]$bytes } else { 'NULL' }),
        $(if ($hash) { "'$hash'" } else { 'NULL' }),
        $(if ($null -ne $adjBytes) { [string][long]$adjBytes } else { 'NULL' }),
        [string][int]((Get-Date) - $inicio).TotalSeconds,
        $(if ($mensaje) { "'" + $mensaje.Replace("'", ' ') + "'" } else { 'NULL' })
    ) -join ', '
    $texto = "INSERT INTO obs.copias (ok, archivo, bytes, sha256, adjuntos_bytes, duracion_s, error) VALUES ($v);`n" +
             "DELETE FROM obs.copias WHERE id NOT IN (SELECT id FROM obs.copias ORDER BY id DESC LIMIT 400);`n"
    try { Invoke-SqlFile $texto | Out-Null } catch { Write-Log "AVISO no se pudo anotar en obs.copias: $(Format-Error $_.Exception.Message)" }
}

if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }
Push-Location $root
$tengoCandado = $false
$codigo = 1
try {
    # Una sola copia a la vez: el candado guarda el PID; uno de un proceso que ya no existe se reclama.
    if (Test-Path $candado) {
        $pidAnterior = 0
        [void][int]::TryParse(([IO.File]::ReadAllText($candado)).Trim(), [ref]$pidAnterior)
        if ($pidAnterior -gt 0 -and (Get-Process -Id $pidAnterior -ErrorAction SilentlyContinue)) {
            throw "Ya hay una copia diaria en curso (PID $pidAnterior)."
        }
    }
    [IO.File]::WriteAllText($candado, [string]$PID, $utf8)
    $tengoCandado = $true
    Write-Log "Inicio de la copia diaria $stamp"

    # Espacio: la copia anterior mas grande y 1 GB de margen.
    $previas = @(Get-ChildItem $dir -File | Where-Object { $_.Name -match '^mailhub-\d{8}-\d{6}.*\.(sql|dump)$' })
    $necesario = 1GB + ($previas | Measure-Object -Property Length -Maximum).Maximum
    $libre = (Get-PSDrive -Name ([IO.Path]::GetPathRoot($dir).Substring(0, 1))).Free
    if ($libre -lt $necesario) { throw ("Espacio libre insuficiente: {0:N0} MB libres, hacen falta {1:N0} MB." -f ($libre / 1MB), ($necesario / 1MB)) }

    # 1. Base (correo y n8n, sin las filas de ejecuciones). backup.ps1 ya compara el sha256 y comprueba el volcado.
    & (Join-Path $PSScriptRoot 'backup.ps1') -Path $sql | Out-Host
    if (-not (Test-Path $sql)) { throw 'backup.ps1 no dejo la copia de la base.' }
    $hashSql = Get-Sha256 $sql
    Write-Sha256File $sql $hashSql
    $bytesSql = (Get-Item $sql).Length

    # 2. Binarios de adjuntos, sin los infected, blocked ni unscannable; los unscannable, aparte y en cuarentena.
    $excluir = @(Invoke-SqlFile ("SELECT DISTINCT './' || storage_path FROM mail.attachments " +
                                 "WHERE storage_path IS NOT NULL AND status IN ('infected', 'blocked', 'unscannable') ORDER BY 1;`n"))
    $cuarentena = @(Invoke-SqlFile ("SELECT './' || storage_path FROM mail.attachments WHERE storage_path IS NOT NULL AND status = 'unscannable' " +
                                    "EXCEPT SELECT './' || storage_path FROM mail.attachments " +
                                    "WHERE storage_path IS NOT NULL AND status IN ('infected', 'blocked') ORDER BY 1;`n"))
    $exclLocal = Join-Path $tmpLocal "mailhub-copia-$tag.excl"
    $cuarLocal = Join-Path $tmpLocal "mailhub-copia-$tag.cuar"
    $shLocal = Join-Path $tmpLocal "mailhub-copia-$tag.sh"
    $remotoTar = "/tmp/mailhub-copia-$tag.tar"
    $remotoCuar = "/tmp/mailhub-copia-$tag-cuarentena.tar"
    # $3 = incluir: solo los archivos de la lista y, si no hay ninguno, ni tar ni hash ("vacio").
    $sh = @'
set -eu
cd /home/node/.n8n-files
if [ "${3:-}" = incluir ]; then
  find . -type f | sort | grep -x -F -f "$2" > "$1.lista" || true
  if [ ! -s "$1.lista" ]; then rm -f "$1.lista"; echo vacio; exit 0; fi
else
  find . -type f | sort | grep -v -x -F -f "$2" > "$1.lista" || true
fi
tar -cf "$1" -T "$1.lista"
rm -f "$1.lista"
sha256sum "$1" | cut -d ' ' -f 1
'@
    $hashCuarRemoto = 'vacio'
    try {
        [IO.File]::WriteAllText($exclLocal, (($excluir | Where-Object { $_ -match '^\./[A-Za-z0-9._/-]+$' }) -join "`n") + "`n", $utf8)
        [IO.File]::WriteAllText($cuarLocal, (($cuarentena | Where-Object { $_ -match '^\./[A-Za-z0-9._/-]+$' }) -join "`n") + "`n", $utf8)
        [IO.File]::WriteAllText($shLocal, $sh.Replace("`r`n", "`n"), $utf8)
        Invoke-Docker compose cp $exclLocal "n8n:/tmp/mailhub-copia-$tag.excl" | Out-Null
        Invoke-Docker compose cp $cuarLocal "n8n:/tmp/mailhub-copia-$tag.cuar" | Out-Null
        Invoke-Docker compose cp $shLocal "n8n:/tmp/mailhub-copia-$tag.sh" | Out-Null
        $hashRemoto = "$(Invoke-Docker compose exec -T n8n sh "/tmp/mailhub-copia-$tag.sh" $remotoTar "/tmp/mailhub-copia-$tag.excl")".Trim()
        Invoke-Docker compose cp "n8n:$remotoTar" $tar | Out-Null
        $hashCuarRemoto = "$(Invoke-Docker compose exec -T n8n sh "/tmp/mailhub-copia-$tag.sh" $remotoCuar "/tmp/mailhub-copia-$tag.cuar" incluir)".Trim()
        if ($hashCuarRemoto -ne 'vacio') { Invoke-Docker compose cp "n8n:$remotoCuar" $tarCuarentena | Out-Null }
    } finally {
        Remove-Item $exclLocal, $cuarLocal, $shLocal -ErrorAction SilentlyContinue
        # docker compose cp deja los archivos como root: el usuario node no los puede borrar.
        Invoke-DockerCleanup compose exec -T -u root n8n rm -f $remotoTar $remotoCuar "/tmp/mailhub-copia-$tag.sh" "/tmp/mailhub-copia-$tag.excl" "/tmp/mailhub-copia-$tag.cuar"
    }
    $hashTar = Get-Sha256 $tar
    if ($hashTar -ne $hashRemoto) { throw "El tar de adjuntos no coincide con el del contenedor (sha256 $hashTar frente a $hashRemoto)." }
    Write-Sha256File $tar $hashTar
    $bytesTar = (Get-Item $tar).Length
    $bytesCuar = 0
    if ($hashCuarRemoto -ne 'vacio') {
        $hashCuar = Get-Sha256 $tarCuarentena
        if ($hashCuar -ne $hashCuarRemoto) { throw "El tar de cuarentena no coincide con el del contenedor (sha256 $hashCuar frente a $hashCuarRemoto)." }
        Write-Sha256File $tarCuarentena $hashCuar
        $bytesCuar = (Get-Item $tarCuarentena).Length
    }

    # 3. Retencion: solo con la copia nueva verificada. Las copias se ordenan por la fecha de su nombre.
    $copias = @(Get-ChildItem $dir -File | Where-Object { $_.Name -match '^mailhub-(\d{8}-\d{6}).*\.(sql|dump)$' } |
                Sort-Object { $_.Name.Substring(8, 15) }, Name -Descending)
    $quedan = @($copias | Select-Object -First $Conservar)
    $sellos = @($quedan | ForEach-Object { $_.Name.Substring(8, 15) })
    foreach ($c in @($copias | Select-Object -Skip $Conservar)) {
        Remove-Item $c.FullName, "$($c.FullName).sha256" -ErrorAction SilentlyContinue
        Write-Log "Borrada la copia antigua $($c.Name)"
    }
    foreach ($t in @(Get-ChildItem $dir -File | Where-Object { $_.Name -match '^mailhub-(\d{8}-\d{6})-diaria-(adjuntos|cuarentena)\.tar(\.sha256)?$' })) {
        if ($sellos -notcontains $t.Name.Substring(8, 15)) { Remove-Item $t.FullName -ErrorAction SilentlyContinue }
    }

    Register-Copia $true ([IO.Path]::GetFileName($sql)) $bytesSql $hashSql $bytesTar $null
    Remove-Item $marca -ErrorAction SilentlyContinue
    Write-Log ("OK {0} ({1:N0} bytes, sha256 {2}); adjuntos {3:N0} bytes; cuarentena {4:N0} bytes; quedan: {5}" -f
               [IO.Path]::GetFileName($sql), $bytesSql, $hashSql, $bytesTar, $bytesCuar, (($quedan | ForEach-Object { $_.Name }) -join ', '))
    $codigo = 0
} catch {
    $err = Format-Error $_.Exception.Message
    foreach ($f in $sql, "$sql.sha256", $tar, "$tar.sha256", $tarCuarentena, "$tarCuarentena.sha256") {
        if ($f -and (Test-Path $f) -and $tengoCandado) { Remove-Item $f -ErrorAction SilentlyContinue }
    }
    try { Write-Log "FALLO $err" } catch { }
    try { [IO.File]::WriteAllText($marca, ('{0} La copia diaria ha fallado: {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $err) + "`r`n", $utf8) } catch { }
    if ($tengoCandado) { Register-Copia $false $null $null $null $null $err }
} finally {
    if ($tengoCandado) { Remove-Item $candado -ErrorAction SilentlyContinue }
    if ((Test-Path $log) -and (Get-Item $log).Length -gt 1MB) {
        $lineas = [IO.File]::ReadAllLines($log)
        [IO.File]::WriteAllLines($log, [string[]]($lineas | Select-Object -Last 2000), $utf8)
    }
    Pop-Location
}
exit $codigo
