# Servicio tika (#61). Por defecto (#611) no levanta nada: comprueba la definicion de tika en docker-compose.yml
# (docker compose config con un .env vacio) y, sin pararlo ni cambiarlo, el Tika compartido de mailhub-pruebas.
# Con -Levantar levanta solo tika en un proyecto efimero mailhub-prueba-tika-* (sin el .env real) y comprueba el
# endurecimiento, que no publica puertos, que se llega por ai_net y que no tiene salida a Internet. -Levantar se niega
# mientras exista ENTORNO-UNICO-ACTIVO.txt en la carpeta de turnos (un solo Tika en la maquina).
# Uso: .\tests\tika\probar-servicio.ps1 [-Levantar] [-Salida evidencias\<N>\<archivo>.txt]
param([string]$Salida, [switch]$Levantar)
$ErrorActionPreference = 'Continue'
if ($Salida) { $Salida = [IO.Path]::GetFullPath((Join-Path (Get-Location) $Salida)) }
Set-Location (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))
$envVacio = [IO.Path]::GetTempFileName()
$p = 'mailhub-prueba-tika-' + (-join ((48..57) + (97..102) | Get-Random -Count 6 | ForEach-Object { [char]$_ }))
$log = New-Object System.Collections.Generic.List[string]
function L([string]$s) { $log.Add($s); Write-Host $s }
function C { & docker compose -p $p --env-file $envVacio --profile tika @args 2>&1 | Where-Object { "$_" -notmatch 'variable is not set' } }
function Ok($cond) { if ($cond) { 'ok  ' } else { 'FALLO' } }
function Terminar {
    $fallos = @($log | Where-Object { $_ -like 'FALLO*' }).Count
    L ''; L ("Resultado: {0}" -f $(if ($fallos -eq 0) { 'ok' } else { "$fallos fallos" }))
    Remove-Item $envVacio -ErrorAction SilentlyContinue
    if ($Salida) { [IO.File]::WriteAllText($Salida, ($log -join "`n") + "`n", (New-Object Text.UTF8Encoding($false))) }
    exit $(if ($fallos -eq 0) { 0 } else { 1 })
}
$turnos = if ($env:MAILHUB_TURNOS_DIR) { $env:MAILHUB_TURNOS_DIR } else { 'C:\Code\Davi\turnos-prueba' }
$unico = Join-Path $turnos 'ENTORNO-UNICO-ACTIVO.txt'

if (-not $Levantar) {
    $IMG = 'apache/tika:3.3.1.0-full'
    $T = 'mailhub-pruebas-tika-1'
    $RED = 'mailhub-pruebas-net'
    L "# Servicio tika (#61) sin levantar nada: definicion en docker-compose.yml y Tika compartido $T"
    L ''
    $antes = @(docker ps -aq --filter 'name=mailhub-prueba-tika-') + @(docker ps -aq --filter 'name=mailhub-pruebas-t-') | Where-Object { $_ }
    $cfg = & docker compose -p $p --env-file $envVacio --profile tika config --format json 2>$null | Out-String | ConvertFrom-Json
    $s = $cfg.services.tika
    $redesCfg = @($s.networks | Get-Member -MemberType NoteProperty | ForEach-Object { $_.Name })
    L ("{0}    compose: imagen {1}" -f (Ok ($s.image -eq $IMG)), $s.image)
    $okc = $s.read_only -eq $true -and @($s.cap_drop) -contains 'ALL' -and @($s.security_opt) -contains 'no-new-privileges:true' -and
        "$($s.mem_limit)" -eq '2684354560' -and "$($s.memswap_limit)" -eq '2684354560' -and $s.pids_limit -eq 200 -and
        @($s.tmpfs) -contains '/tmp:size=256m' -and -not $s.ports -and -not $s.volumes -and $s.healthcheck
    L ("{0}    compose: read_only={1}, cap_drop={2}, security_opt={3}, mem_limit={4}, pids_limit={5}, tmpfs={6}, puertos={7}, volumenes={8}" -f (Ok $okc),
        $s.read_only, (@($s.cap_drop) -join ','), (@($s.security_opt) -join ','), $s.mem_limit, $s.pids_limit, (@($s.tmpfs) -join ','), @($s.ports | Where-Object { $_ }).Count, @($s.volumes | Where-Object { $_ }).Count)
    L ("{0}    compose: tika solo en ai_net y ai_net internal={1}" -f (Ok (($redesCfg -join ',') -eq 'ai_net' -and $cfg.networks.ai_net.internal -eq $true)), $cfg.networks.ai_net.internal)
    $conTika = @($cfg.services.PSObject.Properties | Where-Object { $_.Value.networks -and ($_.Value.networks | Get-Member -Name ai_net) } | ForEach-Object { $_.Name } | Sort-Object) -join ','
    L ("info    servicios en ai_net segun el compose: {0}" -f $conTika)

    $h = docker inspect -f '{{.State.Health.Status}}' $T 2>$null
    if (-not $h) {
        L "FALLO    no existe $T (levanta el entorno de pruebas compartido: docker-compose.pruebas.yml)"
        Terminar
    }
    L ("{0}    Tika compartido {1}: healthcheck {2}" -f (Ok ($h -eq 'healthy')), $T, $h)
    $estado = docker inspect -f '{{.RestartCount}} {{.State.StartedAt}}' $T
    $i = docker inspect -f '{{.HostConfig.ReadonlyRootfs}}|{{.HostConfig.CapDrop}}|{{.HostConfig.SecurityOpt}}|{{.HostConfig.Memory}}|{{.HostConfig.PidsLimit}}|{{.Config.User}}|{{json .HostConfig.PortBindings}}|{{len .Mounts}}|{{.Config.Image}}' $T
    $f = $i -split '\|'
    $okc = $f[0] -eq 'true' -and $f[1] -match 'ALL' -and $f[2] -match 'no-new-privileges' -and $f[3] -eq '2684354560' -and $f[4] -eq '200' -and $f[6] -in '{}', 'null' -and $f[7] -eq '0' -and $f[8] -eq $IMG
    L ("{0}    Tika compartido: read_only={1}, cap_drop={2}, security_opt={3}, mem_limit={4}, pids_limit={5}, user={6}, puertos={7}, montajes={8}, imagen={9}" -f (Ok $okc), $f[0], $f[1], $f[2], $f[3], $f[4], $f[5], $f[6], $f[7], $f[8])
    $pub = docker port $T 2>&1
    L ("{0}    docker port: sin puertos publicados ({1})" -f (Ok (-not $pub)), $(if ($pub) { $pub -join ' ' } else { 'vacio' }))
    $redes = (docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' $T).Trim()
    $interna = docker network inspect -f '{{.Internal}}' $RED
    L ("{0}    redes del Tika compartido: {1}; {2} internal={3}" -f (Ok ($redes -eq $RED -and $interna -eq 'true')), $redes, $RED, $interna)
    $v = docker run --rm --name "$p-cliente" --label 'mailhub.pruebas=prueba' --network $RED --cap-drop ALL --security-opt no-new-privileges:true --entrypoint wget $IMG -q -T 10 -O - http://tika:9998/version 2>&1
    L ("{0}    otro contenedor en {1} (como el n8n de una prueba) llega a http://tika:9998/version: {2}" -f (Ok ("$v" -match 'Apache Tika 3.3.1')), $RED, "$v")
    foreach ($u in 'https://example.com/', 'http://1.1.1.1/') {
        $e = docker exec $T wget -q -T 8 -t 1 -O /dev/null $u 2>&1; $code = $LASTEXITCODE
        L ("{0}    sin salida a Internet desde el Tika compartido: wget {1} falla (exit {2}: {3})" -f (Ok ($code -ne 0)), $u, $code, ("$e".Trim() -replace '\s+', ' '))
    }
    L "info    memoria del Tika compartido: $(docker stats --no-stream --format '{{.MemUsage}}' $T)"
    $h2 = docker inspect -f '{{.State.Health.Status}}' $T
    $estado2 = docker inspect -f '{{.RestartCount}} {{.State.StartedAt}}' $T
    L ("{0}    el Tika compartido sigue sano y sin reiniciar al terminar: {1}, reinicios y arranque {2}" -f (Ok ($h2 -eq 'healthy' -and $estado2 -eq $estado)), $h2, $estado2)
    $despues = @(docker ps -aq --filter 'name=mailhub-prueba-tika-') + @(docker ps -aq --filter 'name=mailhub-pruebas-t-') | Where-Object { $_ }
    $nuevos = @($despues | Where-Object { $antes -notcontains $_ })
    L ("{0}    limpieza: ningun contenedor nuevo de la prueba ({1})" -f (Ok ($nuevos.Count -eq 0)), $(if ($nuevos) { $nuevos -join ' ' } else { 'ninguno' }))
    Terminar
}
if (Test-Path $unico) {
    L "FALLO    -Levantar no se permite con el entorno de pruebas unico activo ($unico): solo puede haber un Tika. Ejecuta la prueba sin -Levantar."
    Terminar
}
L "# Servicio tika (#61) en un proyecto efimero $p (solo tika, sin el .env real)"
L ''
try {
    C up -d tika | Out-Null
    $c = "$p-tika-1"; $t0 = Get-Date
    do { Start-Sleep 2; $h = docker inspect -f '{{.State.Health.Status}}' $c 2>$null } until ($h -eq 'healthy' -or ((Get-Date) - $t0).TotalSeconds -gt 120)
    L ("{0}    healthcheck: {1} en {2:N0} s" -f $(if ($h -eq 'healthy') { 'ok  ' } else { 'FALLO' }), $h, ((Get-Date) - $t0).TotalSeconds)
    $i = docker inspect -f '{{.HostConfig.ReadonlyRootfs}}|{{.HostConfig.CapDrop}}|{{.HostConfig.SecurityOpt}}|{{.HostConfig.Memory}}|{{.HostConfig.PidsLimit}}|{{.Config.User}}|{{json .HostConfig.PortBindings}}|{{len .Mounts}}' $c
    $f = $i -split '\|'
    $okc = $f[0] -eq 'true' -and $f[1] -match 'ALL' -and $f[2] -match 'no-new-privileges' -and $f[3] -eq '2684354560' -and $f[6] -in '{}', 'null' -and $f[7] -eq '0'
    L ("{0}    read_only={1}, cap_drop={2}, security_opt={3}, mem_limit={4}, pids_limit={5}, user={6}, puertos={7}, montajes={8}" -f $(if ($okc) { 'ok  ' } else { 'FALLO' }), $f[0], $f[1], $f[2], $f[3], $f[4], $f[5], $f[6], $f[7])
    $pub = docker port $c 2>&1
    L ("{0}    docker port: sin puertos publicados ({1})" -f $(if (-not $pub) { 'ok  ' } else { 'FALLO' }), $(if ($pub) { $pub -join ' ' } else { 'vacio' }))
    $redes = docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' $c
    $interna = docker network inspect -f '{{.Internal}}' "${p}_ai_net"
    L ("{0}    redes de tika: {1}; ${p}_ai_net internal={2}" -f $(if ($redes.Trim() -eq "${p}_ai_net" -and $interna -eq 'true') { 'ok  ' } else { 'FALLO' }), $redes.Trim(), $interna)
    $v = docker run --rm --network "${p}_ai_net" --entrypoint wget apache/tika:3.3.1.0-full -q -T 10 -O - http://tika:9998/version 2>&1
    L ("{0}    otro contenedor en ai_net (como n8n) llega a http://tika:9998/version: {1}" -f $(if ("$v" -match 'Apache Tika 3.3.1') { 'ok  ' } else { 'FALLO' }), "$v")
    foreach ($u in 'https://example.com/', 'http://1.1.1.1/') {
        $e = docker exec $c wget -q -T 8 -t 1 -O /dev/null $u 2>&1; $code = $LASTEXITCODE
        L ("{0}    sin salida a Internet desde tika: wget {1} falla (exit {2}: {3})" -f $(if ($code -ne 0) { 'ok  ' } else { 'FALLO' }), $u, $code, ("$e".Trim() -replace '\s+', ' '))
    }
    $m = docker stats --no-stream --format '{{.MemUsage}}' $c
    L "info    memoria en reposo: $m"
} finally {
    C down --remove-orphans --timeout 10 | Out-Null
    foreach ($vol in docker volume ls -q --filter "label=com.docker.compose.project=$p") { docker volume rm $vol | Out-Null }
    $quedan = @(docker ps -aq --filter "name=$p") + @(docker network ls -q --filter "name=$p") + @(docker volume ls -q --filter "name=$p") | Where-Object { $_ }
    L ("{0}    limpieza: sin contenedores, redes ni volumenes de {1}" -f $(if (-not $quedan) { 'ok  ' } else { 'FALLO' }), $p)
    $fallos = @($log | Where-Object { $_ -like 'FALLO*' }).Count
    L ''; L ("Resultado: {0}" -f $(if ($fallos -eq 0) { 'ok' } else { "$fallos fallos" }))
    Remove-Item $envVacio -ErrorAction SilentlyContinue
    if ($Salida) { [IO.File]::WriteAllText($Salida, ($log -join "`n") + "`n", (New-Object Text.UTF8Encoding($false))) }
}
