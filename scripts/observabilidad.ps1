<#
.SYNOPSIS
  Prepara, arranca, abre, comprueba o para la observabilidad local de mailhub (Grafana, Loki, Alloy y el proxy de
  solo lectura de Docker: perfil "obs" de docker compose). docs/observabilidad.md.

.DESCRIPTION
  -Preparar     Anade a .env GRAFANA_ADMIN_PASSWORD, GRAFANA_SECRET_KEY y GRAFANA_DB_PASSWORD si faltan (aleatorias,
                sin mostrarlas) y pone GRAFANA_DB_PASSWORD y el LOGIN al rol mail_grafana (migracion 041; antes:
                scripts\migrate.ps1). La clave va por stdin a psql dentro del contenedor de Postgres. Se puede repetir.
  -Arrancar     Levanta SOLO docker-socket-proxy, loki, alloy y grafana (docker compose --profile obs up -d --no-deps):
                no reinicia ni recrea postgres, n8n ni ningun otro servicio. Espera a que Grafana y Loki respondan.
  -Abrir        Abre http://127.0.0.1:<GRAFANA_HOST_PORT> (usuario admin; la clave es GRAFANA_ADMIN_PASSWORD de .env).
  -CopiarClave  Copia la clave de admin al portapapeles sin mostrarla.
  -Comprobar    Solo numeros: lineas por servicio en Loki en los ultimos 15 min, lineas con un patron de correo o token
                sin redactar en las ultimas 24 h y conexiones de Grafana hacia IP publicas (las dos deben ser 0).
                Nunca muestra lineas de log.
  -Parar        Para los cuatro contenedores (docker compose --profile obs stop ...). Los datos no cambian.
  Sin parametros muestra el estado de los contenedores, de Grafana y de Loki.

.EXAMPLE
  .\scripts\observabilidad.ps1 -Preparar -Arrancar -Abrir
#>
param(
    [switch]$Preparar,
    [switch]$Arrancar,
    [switch]$Abrir,
    [switch]$CopiarClave,
    [switch]$Comprobar,
    [switch]$Parar
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$envFile = Join-Path $root '.env'
$servicios = @('docker-socket-proxy', 'loki', 'alloy', 'grafana')
# Misma expresion que la alerta de fuga (observabilidad/grafana/provisioning/alerting/reglas.yaml) y que los
# stage.replace de observabilidad/alloy/config.alloy.
$patronFuga = '(?i:[a-z0-9!#$%&''*+/=?^_{|}~.-]+(@|%40)[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,})|ya29\.[0-9A-Za-z._-]+|1//0[0-9A-Za-z_-]{20,}|eyJ[0-9A-Za-z_-]{8,}\.[0-9A-Za-z_-]{8,}\.[0-9A-Za-z_-]{8,}|(?i:bearer\s+[a-z0-9._~+/=-]{8,})|(?i:(refresh_token|access_token|id_token|client_secret)"?\s*[:=]\s*"?[^"<&\s,;}])|\b(Subject|From|To|Cc|Bcc|Reply-To):[ \t]*[^<\s]'

if ($Parar -and ($Arrancar -or $Abrir -or $Preparar)) { throw 'Usa -Parar solo.' }
if (-not (Test-Path $envFile)) { throw 'Falta .env. Ejecuta primero: .\scripts\new-env.ps1' }

# docker compose escribe su progreso en stderr: se muestra y solo cuenta $LASTEXITCODE (#229).
function Invoke-Docker {
    $ErrorActionPreference = 'Continue'
    & docker @args 2>&1 | ForEach-Object {
        if ($_ -is [Management.Automation.ErrorRecord]) { Write-Host $_.Exception.Message } else { $_ }
    }
    if ($LASTEXITCODE -ne 0) { throw "Fallo: docker $($args -join ' ')" }
}

function Read-Env {
    $cfg = @{}
    foreach ($l in [IO.File]::ReadAllLines($envFile)) {
        if ($l -match '^\s*([A-Z0-9_]+)=(.*)$') { $cfg[$Matches[1]] = $Matches[2].Trim() }
    }
    $cfg
}

function New-Secret([int]$bytes = 32) {
    $buffer = New-Object byte[] $bytes
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($buffer)
    -join ($buffer | ForEach-Object { $_.ToString('x2') })
}

# Rellena las claves que falten (vacias o ausentes) sin tocar el resto del archivo ni mostrar ningun valor.
function Set-ClavesGrafana {
    $texto = [IO.File]::ReadAllText($envFile)
    $cambiadas = @()
    foreach ($k in 'GRAFANA_ADMIN_PASSWORD', 'GRAFANA_SECRET_KEY', 'GRAFANA_DB_PASSWORD') {
        if ($texto -match "(?m)^[ \t]*$k=[ \t]*[^\s]") { continue }
        if ($texto -match "(?m)^[ \t]*$k=[ \t]*\r?$") {
            $texto = [regex]::Replace($texto, "(?m)^[ \t]*$k=[ \t]*(?=\r?$)", "$k=$(New-Secret)")
        } else {
            if ($texto.Length -and -not $texto.EndsWith("`n")) { $texto += [Environment]::NewLine }
            $texto += "$k=$(New-Secret)" + [Environment]::NewLine
        }
        $cambiadas += $k
    }
    if ($cambiadas.Count) {
        [IO.File]::WriteAllText($envFile, $texto, (New-Object Text.UTF8Encoding $false))
        Write-Host "Anadidas a .env (sin mostrarlas): $($cambiadas -join ', ')"
        if ($cambiadas -contains 'GRAFANA_ADMIN_PASSWORD') {
            Write-Host 'Si el volumen grafana_data ya existia, Grafana conserva la clave de admin anterior: docs/observabilidad.md.'
        }
    } else {
        Write-Host 'Las claves de Grafana ya estaban en .env.'
    }
}

function Set-RolGrafana([string]$Clave) {
    if ($Clave -notmatch '^[0-9a-f]{32,128}$') { throw 'GRAFANA_DB_PASSWORD debe ser hexadecimal (32-128). Vaciala en .env y repite -Preparar.' }
    $psql = 'psql -X -q -At -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
    $hay = "SELECT count(*) FROM pg_roles WHERE rolname = 'mail_grafana';" | & docker compose exec -T postgres sh -c $psql
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo consultar Postgres (esta arrancado el stack?).' }
    if ("$hay".Trim() -ne '1') { throw 'Falta el rol mail_grafana: aplica antes la migracion 041 con .\scripts\migrate.ps1' }
    "ALTER ROLE mail_grafana LOGIN PASSWORD '$Clave';" | & docker compose exec -T postgres sh -c $psql | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo poner la clave al rol mail_grafana.' }
    Write-Host 'Rol mail_grafana con LOGIN y la clave de GRAFANA_DB_PASSWORD.'
}

function Test-Grafana([int]$Puerto) {
    try { (Invoke-WebRequest "http://127.0.0.1:$Puerto/api/health" -UseBasicParsing -TimeoutSec 5).StatusCode -eq 200 } catch { $false }
}

# Loki no publica puertos: se le pregunta desde el contenedor de Grafana.
function Invoke-Loki([string]$Ruta) {
    $ErrorActionPreference = 'Continue'
    $out = & docker compose --profile obs exec -T grafana wget -q -T 20 -O - "http://loki:3100$Ruta" 2>$null
    if ($LASTEXITCODE -ne 0) { return $null }
    ($out -join "`n")
}

function Test-Loki { (Invoke-Loki '/ready') -match '^ready' }

# Conexiones TCP de Grafana establecidas o abriendose (SYN_SENT) hacia una IP que no es privada ni local.
function Get-ConexionesPublicasGrafana {
    $ErrorActionPreference = 'Continue'
    $lineas = @(& docker compose --profile obs exec -T grafana cat /proc/net/tcp /proc/net/tcp6 2>$null)
    if ($LASTEXITCODE -ne 0) { return $null }
    $n = 0
    foreach ($l in $lineas) {
        $c = "$l".Trim() -split '\s+'
        if ($c.Count -lt 4 -or $c[3] -notin '01', '02') { continue }
        $hex = ($c[2] -split ':')[0]
        if ($hex.Length -eq 32) {
            if ($hex.Substring(0, 24) -ne '0000000000000000FFFF0000') {
                if ($hex -ne '00000000000000000000000001000000' -and $hex.Substring(0, 2) -notin 'FC', 'FD', 'FE') { $n++ }
                continue
            }
            $hex = $hex.Substring(24)
        }
        $b = for ($i = 6; $i -ge 0; $i -= 2) { [Convert]::ToInt32($hex.Substring($i, 2), 16) }
        $privada = $b[0] -in 0, 10, 127 -or ($b[0] -eq 172 -and $b[1] -ge 16 -and $b[1] -le 31) -or
                   ($b[0] -eq 192 -and $b[1] -eq 168) -or ($b[0] -eq 169 -and $b[1] -eq 254)
        if (-not $privada) { $n++ }
    }
    $n
}

function Get-ConteoLoki([string]$Consulta) {
    $json = Invoke-Loki ('/loki/api/v1/query?query=' + [uri]::EscapeDataString($Consulta))
    if (-not $json) { throw 'Loki no responde (arranca con -Arrancar).' }
    $doc = $json | ConvertFrom-Json
    if ($doc.status -ne 'success') { throw 'Loki rechazo la consulta.' }
    @($doc.data.result)
}

Push-Location $root
try {
    if ($Preparar) {
        Set-ClavesGrafana
        Set-RolGrafana (Read-Env)['GRAFANA_DB_PASSWORD']
    }
    $cfg = Read-Env
    $puerto = if ($cfg['GRAFANA_HOST_PORT']) { [int]$cfg['GRAFANA_HOST_PORT'] } else { 3001 }
    if ($Parar) {
        Invoke-Docker compose --profile obs stop grafana alloy docker-socket-proxy loki
        Write-Host 'Observabilidad parada.'
        return
    }
    if ($Arrancar) {
        foreach ($k in 'GRAFANA_ADMIN_PASSWORD', 'GRAFANA_SECRET_KEY', 'GRAFANA_DB_PASSWORD') {
            if (-not $cfg[$k]) { throw "Falta $k en .env: ejecuta antes .\scripts\observabilidad.ps1 -Preparar" }
        }
        Invoke-Docker compose --profile obs up -d --no-deps @servicios
        $limite = (Get-Date).AddMinutes(3)
        do { Start-Sleep -Seconds 3; $ok = (Test-Grafana $puerto) -and (Test-Loki) } until ($ok -or (Get-Date) -gt $limite)
        if (-not $ok) { throw 'Grafana o Loki no responden. Revisa: docker compose --profile obs ps' }
    }

    $estado = @{}
    $ErrorActionPreference = 'Continue'
    foreach ($l in @(& docker compose --profile obs ps --all --format '{{.Service}}|{{.State}}|{{.Health}}' 2>$null)) {
        $p = "$l" -split '\|'
        if ($p.Count -ge 2) { $estado[$p[0]] = (($p[1..($p.Count - 1)] | Where-Object { $_ }) -join ', ') }
    }
    $ErrorActionPreference = 'Stop'
    foreach ($s in $servicios) {
        $e = if ($estado[$s]) { $estado[$s] } else { 'sin crear' }
        Write-Host ('  {0,-20} {1}' -f $s, $e)
    }
    $grafanaOk = Test-Grafana $puerto
    if ($grafanaOk) { Write-Host "Grafana en marcha: http://127.0.0.1:$puerto (usuario admin, clave GRAFANA_ADMIN_PASSWORD de .env)" }
    else { Write-Host "Grafana no responde en http://127.0.0.1:$puerto (arrancala con -Arrancar)." }
    if ($estado['grafana'] -match 'running') {
        if (Test-Loki) { Write-Host 'Loki: ready.' } else { Write-Host 'Loki: no responde.' }
    }

    if ($Comprobar) {
        Write-Host ''
        Write-Host 'Lineas por servicio en Loki (ultimos 15 min):'
        $filas = Get-ConteoLoki 'sum by (servicio) (count_over_time({proyecto="mailhub"}[15m]))'
        foreach ($r in ($filas | Sort-Object { $_.metric.servicio })) {
            Write-Host ('  {0,-20} {1,8}' -f $r.metric.servicio, [long][double]$r.value[1])
        }
        if (-not $filas.Count) { Write-Host '  (ninguna)' }
        $fuga = Get-ConteoLoki ("sum(count_over_time({proyecto=""mailhub""} |~ ``$patronFuga`` [24h]))")
        $n = if ($fuga.Count) { [long][double]$fuga[0].value[1] } else { 0 }
        Write-Host "Lineas con correo, token o cabecera sin redactar (24 h): $n"
        $ext = Get-ConexionesPublicasGrafana
        Write-Host "Conexiones de Grafana abiertas hacia IP publicas: $(if ($null -eq $ext) { 'no se pudo medir' } else { $ext })"
        if ($n -gt 0) { Write-Host 'FUGA: revisa docs/observabilidad.md, "Si salta la alerta de fuga".' -ForegroundColor Red; exit 2 }
        if ($ext -gt 0) { Write-Host 'Grafana tiene conexiones hacia Internet: revisa su configuracion (docs/observabilidad.md).' -ForegroundColor Red; exit 2 }
    }

    if ($CopiarClave) {
        if (-not $cfg['GRAFANA_ADMIN_PASSWORD']) { throw 'Falta GRAFANA_ADMIN_PASSWORD en .env: ejecuta -Preparar.' }
        Set-Clipboard -Value $cfg['GRAFANA_ADMIN_PASSWORD']
        Write-Host 'Clave de admin de Grafana copiada al portapapeles.'
    }
    if ($Abrir) { Start-Process "http://127.0.0.1:$puerto/" }
} finally {
    Pop-Location
}
