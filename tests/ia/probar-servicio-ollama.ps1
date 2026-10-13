# Servicio ollama (#334, #81): levanta ollama (con ollama-permisos) y postgres en un proyecto efimero
# mailhub-prueba-ollama-* con un .env fake y comprueba la imagen fijada, el endurecimiento, que corre sin root sobre un
# volumen creado por root, que solo esta en ollama_net (interna), que un contenedor en ollama_net (como n8n) le llega,
# que no llega a postgres ni a Internet y que scripts/descargar-modelo.ps1 abre y cierra la salida temporal.
# Con -Gpu copia qwen3-embedding:0.6b del volumen mailhub_ollama_data (solo lectura) y hace UNA peticion de
# embeddings pequena con keep_alive corto para ver la GPU sin root.
# Ollama detecta la GPU al arrancar: no lo lances si otro Ollama tiene un modelo cargado (el script lo comprueba).
# Todo lo anterior solo con -Levantar (o -Gpu). Por defecto (#611) no levanta ni toca ningun Ollama ni volumen:
# comprueba con docker compose config (.env fake) la imagen fijada, el endurecimiento, los limites y las redes.
# -Levantar se niega mientras exista ENTORNO-UNICO-ACTIVO.txt en la carpeta de turnos (un solo Ollama en la maquina).
# Uso: .\tests\ia\probar-servicio-ollama.ps1 [-Levantar] [-Gpu] [-Salida evidencias\<N>\<archivo>.txt]
param([string]$Salida, [switch]$Gpu, [switch]$Levantar)
$ErrorActionPreference = 'Continue'
if ($Salida) { $Salida = [IO.Path]::GetFullPath((Join-Path (Get-Location) $Salida)) }
Set-Location (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))
if ($Gpu) { $Levantar = $true }
$IMG = 'ollama/ollama:0.40.3@sha256:adca95a12c2b386a8f9a995e7fa0600e187e3323b5e5522f5a6c3b1ec73eff99'
$N8N = 'docker.n8n.io/n8nio/n8n:2.42.6'
$EMB = 'qwen3-embedding:0.6b'
$p = 'mailhub-prueba-ollama-' + (-join ((48..57) + (97..102) | Get-Random -Count 6 | ForEach-Object { [char]$_ }))
$envFake = [IO.Path]::GetTempFileName()
$copiar = [IO.Path]::GetTempFileName()
$u8 = New-Object Text.UTF8Encoding($false)
[IO.File]::WriteAllText($envFake, ("POSTGRES_USER=mailhub`nPOSTGRES_PASSWORD=fake-334-pg`nPOSTGRES_DB=mailhub`n" +
    "MAIL_APP_PASSWORD=fake-334-app`nMAIL_READER_PASSWORD=fake-334-reader`nPOSTGRES_HOST_PORT=0`n"), $u8)
$log = New-Object System.Collections.Generic.List[string]
function L([string]$s) { $log.Add($s); Write-Host $s }
function Ok($cond) { if ($cond) { 'ok  ' } else { 'FALLO' } }
function C { & docker compose -p $p --env-file $envFake --profile ai @args 2>&1 | Where-Object { "$_" -notmatch 'variable is not set|already exists but was not created' } }
function Una([object]$s) { ("$s".Trim() -replace '\s+', ' ') }
function Terminar {
    $fallos = @($log | Where-Object { $_ -like 'FALLO*' }).Count
    L ''; L ("Resultado: {0}" -f $(if ($fallos -eq 0) { 'ok' } else { "$fallos fallos" }))
    Remove-Item $envFake, $copiar -ErrorAction SilentlyContinue
    if ($Salida) { [IO.File]::WriteAllText($Salida, ($log -join "`n") + "`n", $u8) }
    exit $(if ($fallos -eq 0) { 0 } else { 1 })
}
$turnos = if ($env:MAILHUB_TURNOS_DIR) { $env:MAILHUB_TURNOS_DIR } else { 'C:\Code\Davi\turnos-prueba' }
$unico = Join-Path $turnos 'ENTORNO-UNICO-ACTIVO.txt'

if (-not $Levantar) {
    L '# Servicio ollama (#334, #81) sin levantar nada: definicion en docker-compose.yml (docker compose config, .env fake)'
    L ''
    $antes = @(docker ps -aq --filter 'name=mailhub-prueba-ollama-') | Where-Object { $_ }
    $vAntes = @(docker volume ls -q --filter 'name=mailhub-prueba-ollama-') | Where-Object { $_ }
    $cfg = & docker compose -p $p --env-file $envFake --profile '*' config --format json 2>$null | Out-String | ConvertFrom-Json
    $s = $cfg.services.ollama
    $perm = $cfg.services.'ollama-permisos'
    L ("{0}    imagen fijada por version y digest, sin latest, la misma en ollama-permisos: {1}" -f (Ok ($s.image -eq $IMG -and $s.image -notmatch 'latest' -and $perm.image -eq $IMG)), $s.image)
    $okc = $s.user -eq '1000:1000' -and $s.read_only -eq $true -and @($s.cap_drop) -contains 'ALL' -and @($s.security_opt) -contains 'no-new-privileges:true' -and
        $s.pids_limit -eq 256 -and "$($s.mem_limit)" -eq '6442450944' -and "$($s.memswap_limit)" -eq '6442450944' -and -not $s.ports
    L ("{0}    user={1}, read_only={2}, cap_drop={3}, security_opt={4}, pids_limit={5}, mem_limit={6}, puertos={7}" -f (Ok $okc),
        $s.user, $s.read_only, (@($s.cap_drop) -join ','), (@($s.security_opt) -join ','), $s.pids_limit, $s.mem_limit, @($s.ports | Where-Object { $_ }).Count)
    $dep = $s.depends_on.'ollama-permisos'.condition
    L ("{0}    ollama-permisos: sin red (network_mode={1}), read_only={2}; ollama espera a que termine ({3})" -f (Ok ($perm.network_mode -eq 'none' -and $perm.read_only -eq $true -and $dep -eq 'service_completed_successfully')), $perm.network_mode, $perm.read_only, $dep)
    $redesOllama = @($s.networks | Get-Member -MemberType NoteProperty | ForEach-Object { $_.Name }) -join ','
    L ("{0}    redes de ollama: {1}; ollama_net internal={2}" -f (Ok ($redesOllama -eq 'ollama_net' -and $cfg.networks.ollama_net.internal -eq $true)), $redesOllama, $cfg.networks.ollama_net.internal)
    $conOllama = @($cfg.services.PSObject.Properties | Where-Object { $_.Value.networks -and ($_.Value.networks | Get-Member -Name ollama_net) } | ForEach-Object { $_.Name } | Sort-Object) -join ','
    $pgRedes = @($cfg.services.postgres.networks | Get-Member -MemberType NoteProperty | ForEach-Object { $_.Name }) -join ','
    L ("{0}    servicios en ollama_net segun el compose: {1} (postgres solo en {2})" -f (Ok ($conOllama -eq 'n8n,ollama' -and $pgRedes -notmatch 'ollama_net')), $conOllama, $pgRedes)
    $ev = $s.environment
    L ("{0}    sin nube y un modelo a la vez: OLLAMA_NO_CLOUD={1}, OLLAMA_MAX_LOADED_MODELS={2}, OLLAMA_NUM_PARALLEL={3}, OLLAMA_KEEP_ALIVE={4}" -f (Ok ($ev.OLLAMA_NO_CLOUD -eq '1' -and $ev.OLLAMA_MAX_LOADED_MODELS -eq '1' -and $ev.OLLAMA_NUM_PARALLEL -eq '1')), $ev.OLLAMA_NO_CLOUD, $ev.OLLAMA_MAX_LOADED_MODELS, $ev.OLLAMA_NUM_PARALLEL, $ev.OLLAMA_KEEP_ALIVE)
    $nuevos = @(@(docker ps -aq --filter 'name=mailhub-prueba-ollama-') | Where-Object { $_ -and $antes -notcontains $_ }) +
        @(@(docker volume ls -q --filter 'name=mailhub-prueba-ollama-') | Where-Object { $_ -and $vAntes -notcontains $_ })
    L ("{0}    sin contenedores ni volumenes nuevos: no se levanta ningun Ollama ni se monta mailhub_ollama_data ({1})" -f (Ok ($nuevos.Count -eq 0)), $(if ($nuevos) { $nuevos -join ' ' } else { 'ninguno' }))
    L 'info    imagen en ejecucion, propietario del volumen, red real y GPU solo con -Levantar (prohibido con el entorno unico activo)'
    Terminar
}
if (Test-Path $unico) {
    L "FALLO    -Levantar (o -Gpu) no se permite con el entorno de pruebas unico activo ($unico): solo puede haber un Ollama. Ejecuta la prueba sin -Levantar."
    Terminar
}
L "# Servicio ollama (#334, #81) en un proyecto efimero $p (ollama + postgres, .env fake)$(if ($Gpu) { ', con GPU' })"
L ''
try {
    # Ningun otro Ollama con un modelo cargado: dos Ollama compiten por los 6 GB de VRAM.
    $otros = docker ps --format '{{.Names}} {{.Image}}' | Where-Object { $_ -match ' ollama/ollama' } | ForEach-Object { ($_ -split ' ')[0] }
    foreach ($o in $otros) {
        $ps = docker exec $o ollama ps 2>&1 | Select-Object -Skip 1 | Where-Object { "$_".Trim() }
        if ($ps) { throw "El Ollama $o tiene un modelo cargado ($(Una $ps)): espera a que lo libere." }
    }
    $g = & .\scripts\gpu-estado.ps1 -Etiqueta antes; L "info    $g"
    if ($LASTEXITCODE -eq 2) { throw 'VRAM o temperatura por encima del umbral antes de empezar.' }

    # Todos los perfiles, para ver tambien tika y el antivirus al comprobar quien comparte red con ollama.
    $cfg = & docker compose -p $p --env-file $envFake --profile '*' config --format json 2>$null | Out-String | ConvertFrom-Json
    $im = $cfg.services.ollama.image
    L ("{0}    imagen fijada por version y digest, sin latest: {1}" -f (Ok ($im -eq $IMG -and $im -notmatch 'latest' -and $cfg.services.'ollama-permisos'.image -eq $IMG)), $im)

    # Volumen como el real: creado y escrito por root (claves y, con -Gpu, el modelo de embeddings).
    $vol = "${p}_ollama_data"
    docker volume create --label "com.docker.compose.project=$p" --label 'com.docker.compose.volume=ollama_data' $vol | Out-Null
    docker run -d --name "$p-root" --network none -v "${vol}:/root/.ollama" $IMG | Out-Null
    Start-Sleep 4; docker rm -f "$p-root" | Out-Null
    if ($Gpu) {
        $sh = @'
set -e
cd /src/models
for f in $(find manifests manifests-v2 -path '*qwen3-embedding/0.6b' \( -type f -o -type l \)); do mkdir -p "/dst/models/$(dirname "$f")"; cp -L "$f" "/dst/models/$f"; done
mkdir -p /dst/models/blobs /dst/models/metadata
for i in 1 2; do
  for d in $(cat $(find /dst/models/manifests /dst/models/manifests-v2 -type f) $(find /dst/models/blobs -type f -size -100k) 2>/dev/null | grep -o 'sha256:[0-9a-f]\{64\}' | sort -u); do
    h=${d#sha256:}; [ -f "blobs/sha256-$h" ] && [ ! -f "/dst/models/blobs/sha256-$h" ] && cp "blobs/sha256-$h" /dst/models/blobs/
    [ -f "metadata/sha256-$h.json" ] && cp "metadata/sha256-$h.json" /dst/models/metadata/
  done
done
du -sh /dst/models
'@
        [IO.File]::WriteAllText($copiar, ($sh -replace "`r", ''), $u8)
        $du = docker run --rm --network none -v mailhub_ollama_data:/src:ro -v "${vol}:/dst" -v "${copiar}:/copiar.sh:ro" --entrypoint bash $IMG /copiar.sh 2>&1
        L "info    $EMB copiado de mailhub_ollama_data (solo lectura) al volumen efimero como root: $(Una $du)"
    }
    $antes = docker run --rm --network none -v "${vol}:/d:ro" --entrypoint stat $IMG -c '%u' /d/id_ed25519 /d/models 2>&1
    L "info    propietario antes (id_ed25519, models): $(Una $antes)"

    C up -d postgres ollama | Out-Null
    $c = "$p-ollama-1"; $t0 = Get-Date
    do { Start-Sleep 2; docker exec $c ollama list *> $null } until ($LASTEXITCODE -eq 0 -or ((Get-Date) - $t0).TotalSeconds -gt 90)
    L ("{0}    ollama responde (ollama list) en {1:N0} s" -f (Ok ($LASTEXITCODE -eq 0)), ((Get-Date) - $t0).TotalSeconds)
    $perm = docker inspect -f '{{.State.Status}} {{.State.ExitCode}}' "$p-ollama-permisos-1"
    L ("{0}    ollama-permisos termino: {1}" -f (Ok ($perm -eq 'exited 0')), $perm)
    $desp = docker exec $c stat -c '%u' /home/ubuntu/.ollama/id_ed25519 /home/ubuntu/.ollama/models 2>&1
    L ("{0}    propietario despues (id_ed25519, models): {1}" -f (Ok ((Una $desp) -eq '1000 1000')), (Una $desp))

    $i = docker inspect -f '{{.Config.User}}|{{.HostConfig.ReadonlyRootfs}}|{{.HostConfig.CapDrop}}|{{.HostConfig.SecurityOpt}}|{{.HostConfig.PidsLimit}}|{{.HostConfig.Memory}}|{{json .HostConfig.PortBindings}}|{{.Config.Image}}' $c
    $f = $i -split '\|'
    $okc = $f[0] -eq '1000:1000' -and $f[1] -eq 'true' -and $f[2] -eq '[ALL]' -and $f[3] -match 'no-new-privileges:true' -and $f[4] -eq '256' -and $f[5] -eq '6442450944' -and $f[6] -in '{}', 'null'
    L ("{0}    user={1}, read_only={2}, CapDrop={3}, SecurityOpt={4}, PidsLimit={5}, Memory={6}, puertos={7}" -f (Ok $okc), $f[0], $f[1], $f[2], $f[3], $f[4], $f[5], $f[6])
    # Sin comillas dobles dentro: PowerShell 5.1 las quita al pasar el argumento a docker.
    $idp = docker exec $c sh -c 'id -u; grep -E ^CapEff /proc/1/status; grep -E ^NoNewPrivs /proc/1/status; touch /prueba 2>&1; echo x > /tmp/x && echo tmp-ok; mkdir -p $CUDA_CACHE_PATH && touch $CUDA_CACHE_PATH/.w && echo cuda-cache-ok' 2>&1
    L ("{0}    dentro: {1}" -f (Ok ((Una $idp) -match '^1000 CapEff:\s*0+ NoNewPrivs:\s*1 .*Read-only file system tmp-ok cuda-cache-ok$')), (Una $idp))

    $redes = (docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' $c).Trim()
    $interna = docker network inspect -f '{{.Internal}}' "${p}_ollama_net"
    L ("{0}    redes de ollama: {1}; ${p}_ollama_net internal={2}" -f (Ok ($redes -eq "${p}_ollama_net" -and $interna -eq 'true')), $redes, $interna)
    $n8nRedes = ($cfg.services.n8n.networks | Get-Member -MemberType NoteProperty).Name -join ','
    $conOllama = @($cfg.services.PSObject.Properties | Where-Object { $_.Value.networks -and ($_.Value.networks | Get-Member -Name ollama_net) } | ForEach-Object { $_.Name }) -join ','
    L ("{0}    servicios en ollama_net segun el compose: {1} (n8n: {2})" -f (Ok ($conOllama -eq 'n8n,ollama' -or $conOllama -eq 'ollama,n8n')), $conOllama, $n8nRedes)

    $js = "fetch('http://ollama:11434/api/version').then(r=>r.text()).then(t=>console.log(t),e=>{console.log('ERR '+e.cause?.code);process.exit(1)})"
    $v = docker run --rm --network "${p}_ollama_net" --entrypoint node $N8N -e $js 2>&1
    L ("{0}    otro contenedor en ollama_net (como n8n) llega a http://ollama:11434/api/version: {1}" -f (Ok ("$v" -match '0\.40\.3')), (Una $v))

    $pgIp = docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$p-postgres-1"
    foreach ($dest in 'postgres', $pgIp) {
        $r = docker exec $c bash -c "timeout 5 bash -c 'exec 3<>/dev/tcp/$dest/5432' && echo CONECTA" 2>&1
        L ("{0}    ollama no llega a postgres: tcp {1}:5432 falla ({2})" -f (Ok ("$r" -notmatch 'CONECTA')), $dest, (Una $r))
    }
    function SinSalida([string]$etq) {
        foreach ($dest in 'ollama.com/443', '1.1.1.1/80') {
            $r = docker exec $c bash -c "timeout 5 bash -c 'exec 3<>/dev/tcp/$dest' && echo CONECTA" 2>&1
            L ("{0}    sin salida a Internet {1}: tcp {2} falla ({3})" -f (Ok ("$r" -notmatch 'CONECTA')), $etq, ($dest -replace '/', ':'), (Una $r))
        }
    }
    SinSalida 'desde ollama'
    $r = docker exec $c ollama pull mailhub-no-existe-334 2>&1 | Select-Object -Last 1
    L ("{0}    ollama pull sin salida falla por red: {1}" -f (Ok ("$r" -match 'dial|lookup|network|unreachable')), (Una $r))

    # Salida temporal: el modelo no existe, asi que no se descarga nada; el error del registro prueba que hubo salida.
    $d = & powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\descargar-modelo.ps1 -Modelo mailhub-no-existe-334 -Contenedor $c 2>&1 |
        ForEach-Object { "$_" -replace '\x1b\[[0-9;?]*[A-Za-z]', '' }
    $dTxt = Una ($d -join ' ')
    L ("{0}    descargar-modelo.ps1 con salida temporal llega al registro (el modelo no existe): {1}" -f (Ok ($dTxt -match 'file does not exist' -and $dTxt -notmatch 'lookup|unreachable')), (($d | Where-Object { $_ -match 'Salida temporal|^ollama pull|Error:' } | ForEach-Object { $_.Trim() }) -join ' / '))
    $redes2 = (docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' $c).Trim()
    docker network inspect "${p}_ollama_descarga" *> $null; $redBorrada = $LASTEXITCODE -ne 0
    L ("{0}    tras la descarga: redes de ollama {1}; red temporal borrada={2}" -f (Ok ($redes2 -eq "${p}_ollama_net" -and $redBorrada)), $redes2, $redBorrada)
    SinSalida 'tras cerrar la salida temporal'

    $smi = docker exec $c nvidia-smi --query-gpu=name,memory.total --format=csv,noheader 2>&1
    L ("{0}    nvidia-smi dentro de ollama (UID 1000): {1}" -f (Ok ("$smi" -match 'NVIDIA|RTX')), (Una $smi))
    $gpuLog = docker logs $c 2>&1 | Where-Object { "$_" -match 'inference compute' } | Select-Object -Last 1
    L ("{0}    ollama detecta la GPU sin root: {1}" -f (Ok ("$gpuLog" -match 'library=CUDA')), (Una ("$gpuLog" -replace '^.*msg="inference compute" ', '')))

    if ($Gpu) {
        $js = "fetch('http://ollama:11434/api/embed',{method:'POST',body:JSON.stringify({model:'$EMB',input:'Factura FAKE-334 de proveedor.example.test por 120.000 COP',keep_alive:'15s'})}).then(r=>r.json()).then(j=>console.log(JSON.stringify({dims:j.embeddings?.[0]?.length,total_ms:Math.round(j.total_duration/1e6),load_ms:Math.round(j.load_duration/1e6),error:j.error})),e=>{console.log('ERR '+e);process.exit(1)})"
        $e = docker run --rm --network "${p}_ollama_net" --entrypoint node $N8N -e $js 2>&1
        $ps = docker exec $c ollama ps 2>&1 | Select-Object -Skip 1
        $st = docker stats --no-stream --format 'mem={{.MemUsage}} pids={{.PIDs}}' $c
        $g = & .\scripts\gpu-estado.ps1 -Etiqueta 'con el modelo'
        L ("{0}    UNA peticion /api/embed con {1} desde ollama_net: {2}" -f (Ok ("$e" -match '"dims":1024')), $EMB, (Una $e))
        L ("{0}    ollama ps: {1}" -f (Ok ("$ps" -match '100% GPU')), (Una $ps))
        L "info    con el modelo cargado: $st"
        L "info    $g"
        if ($LASTEXITCODE -eq 2) { L 'FALLO    umbral de VRAM o temperatura superado' }
        $t0 = Get-Date
        do { Start-Sleep 3; $ps = docker exec $c ollama ps 2>&1 | Select-Object -Skip 1 | Where-Object { "$_".Trim() } } until (-not $ps -or ((Get-Date) - $t0).TotalSeconds -gt 60)
        L ("{0}    el modelo se descarga de la VRAM tras keep_alive (15 s): {1:N0} s" -f (Ok (-not $ps)), ((Get-Date) - $t0).TotalSeconds)
    } else {
        L "info    reposo: $(docker stats --no-stream --format 'mem={{.MemUsage}} pids={{.PIDs}}' $c)"
    }
} catch {
    L "FALLO    $($_.Exception.Message)"
} finally {
    C down --remove-orphans --timeout 10 | Out-Null
    docker rm -f "$p-root" *> $null
    docker network rm "${p}_ollama_descarga" *> $null
    foreach ($vol in docker volume ls -q --filter "label=com.docker.compose.project=$p") { docker volume rm $vol | Out-Null }
    $quedan = @(docker ps -aq --filter "name=$p") + @(docker network ls -q --filter "name=$p") + @(docker volume ls -q --filter "name=$p") | Where-Object { $_ }
    L ("{0}    limpieza: sin contenedores, redes ni volumenes de {1}" -f (Ok (-not $quedan)), $p)
    $g = & .\scripts\gpu-estado.ps1 -Etiqueta despues; L "info    $g"
    $fallos = @($log | Where-Object { $_ -like 'FALLO*' }).Count
    L ''; L ("Resultado: {0}" -f $(if ($fallos -eq 0) { 'ok' } else { "$fallos fallos" }))
    Remove-Item $envFake, $copiar -ErrorAction SilentlyContinue
    if ($Salida) { [IO.File]::WriteAllText($Salida, ($log -join "`n") + "`n", $u8) }
}
