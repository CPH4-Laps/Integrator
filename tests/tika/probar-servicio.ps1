# Servicio tika (#61): levanta solo tika en un proyecto efimero mailhub-prueba-tika-* (sin el .env real) y comprueba
# el endurecimiento, que no publica puertos, que se llega por ai_net y que no tiene salida a Internet.
# Uso: .\tests\tika\probar-servicio.ps1 [-Salida evidencias\<N>\<archivo>.txt]
param([string]$Salida)
$ErrorActionPreference = 'Continue'
if ($Salida) { $Salida = [IO.Path]::GetFullPath((Join-Path (Get-Location) $Salida)) }
Set-Location (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))
$envVacio = [IO.Path]::GetTempFileName()
$p = 'mailhub-prueba-tika-' + (-join ((48..57) + (97..102) | Get-Random -Count 6 | ForEach-Object { [char]$_ }))
$log = New-Object System.Collections.Generic.List[string]
function L([string]$s) { $log.Add($s); Write-Host $s }
function C { & docker compose -p $p --env-file $envVacio --profile tika @args 2>&1 | Where-Object { "$_" -notmatch 'variable is not set' } }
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
