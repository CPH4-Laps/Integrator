<#
.SYNOPSIS
  Prepara, arranca, abre o para el panel local de mailhub (#811, servicio "panel" de docker compose).

.DESCRIPTION
  -Preparar  Anade a .env PANEL_TOKEN y PANEL_DB_PASSWORD si faltan (aleatorios, sin mostrarlos) y pone esa clave y el
             LOGIN al rol mail_panel (migracion 037; antes: scripts\migrate.ps1). La clave va por stdin a psql dentro
             del contenedor de Postgres: nunca por la linea de comandos. Se puede repetir.
  -Arrancar  Construye la imagen si hace falta y levanta SOLO el panel (docker compose --profile panel up -d --no-deps
             --build panel): no reinicia ni recrea postgres, n8n ni ningun otro servicio. Espera a que responda.
  -Abrir     Abre http://127.0.0.1:<PANEL_HOST_PORT> en el navegador con la clave en el fragmento (#clave=...), que el
             navegador no envia al servidor; el panel la guarda en la pestana y la quita de la barra de direcciones.
  -Parar     Para el contenedor del panel (docker compose --profile panel stop panel). Los datos no cambian.
  -RotarClave Genera un PANEL_TOKEN nuevo, lo guarda en .env y lo copia al portapapeles sin mostrarlo, y recrea SOLO el
             panel para que lo use (docker compose --profile panel up -d --no-deps panel). La clave anterior deja de
             valer: guarda la nueva en tu gestor de contrasenas y vuelve a entrar en el panel (#915).
  Sin parametros muestra si el panel responde.

.EXAMPLE
  .\scripts\panel.ps1 -Preparar -Arrancar -Abrir

.EXAMPLE
  .\scripts\panel.ps1 -RotarClave
#>
param(
    [switch]$Preparar,
    [switch]$Arrancar,
    [switch]$Abrir,
    [switch]$Parar,
    [switch]$RotarClave
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$envFile = Join-Path $root '.env'
if ($Parar -and ($Arrancar -or $Abrir -or $RotarClave)) { throw 'Usa -Parar solo.' }
if (-not (Test-Path $envFile)) { throw 'Falta .env. Ejecuta primero: .\scripts\new-env.ps1' }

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
function Set-ClavesPanel {
    $texto = [IO.File]::ReadAllText($envFile)
    $cambiadas = @()
    foreach ($k in 'PANEL_TOKEN', 'PANEL_DB_PASSWORD') {
        $patron = "(?m)^[ \t]*$k=[ \t]*\r?$"
        if ($texto -match "(?m)^[ \t]*$k=[ \t]*[^\s]") { continue }
        if ($texto -match $patron) {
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
    } else {
        Write-Host 'PANEL_TOKEN y PANEL_DB_PASSWORD ya estaban en .env.'
    }
}

# Sustituye PANEL_TOKEN por uno nuevo sin tocar el resto del archivo; el valor solo va al portapapeles.
function Set-NuevaClavePanel {
    $texto = [IO.File]::ReadAllText($envFile)
    $nueva = New-Secret
    if ($texto -match '(?m)^[ \t]*PANEL_TOKEN=') {
        $texto = [regex]::Replace($texto, '(?m)^[ \t]*PANEL_TOKEN=[^\r\n]*', "PANEL_TOKEN=$nueva")
    } else {
        if ($texto.Length -and -not $texto.EndsWith("`n")) { $texto += [Environment]::NewLine }
        $texto += "PANEL_TOKEN=$nueva" + [Environment]::NewLine
    }
    [IO.File]::WriteAllText($envFile, $texto, (New-Object Text.UTF8Encoding $false))
    Set-Clipboard -Value $nueva
    Write-Host 'PANEL_TOKEN nuevo guardado en .env y copiado al portapapeles (no se muestra). La clave anterior ya no vale.'
}

function Set-RolPanel([string]$Clave) {
    if ($Clave -notmatch '^[0-9a-f]{32,128}$') { throw 'PANEL_DB_PASSWORD debe ser hexadecimal (32-128). Vaciala en .env y repite -Preparar.' }
    $psql = 'psql -X -q -At -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
    $hay = "SELECT count(*) FROM pg_roles WHERE rolname = 'mail_panel';" | & docker compose exec -T postgres sh -c $psql
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo consultar Postgres (esta arrancado el stack?).' }
    if ("$hay".Trim() -ne '1') { throw 'Falta el rol mail_panel: aplica antes la migracion 037 con .\scripts\migrate.ps1' }
    "ALTER ROLE mail_panel LOGIN PASSWORD '$Clave';" | & docker compose exec -T postgres sh -c $psql | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo poner la clave al rol mail_panel.' }
    Write-Host 'Rol mail_panel con LOGIN y la clave de PANEL_DB_PASSWORD.'
}

function Test-Panel([int]$Puerto) {
    try { (Invoke-WebRequest "http://127.0.0.1:$Puerto/" -UseBasicParsing -TimeoutSec 5).StatusCode -eq 200 } catch { $false }
}

Push-Location $root
try {
    if ($Preparar) {
        Set-ClavesPanel
        Set-RolPanel (Read-Env)['PANEL_DB_PASSWORD']
    }
    $cfg = Read-Env
    $puerto = if ($cfg['PANEL_HOST_PORT']) { [int]$cfg['PANEL_HOST_PORT'] } else { 5680 }
    if ($Parar) {
        Invoke-Docker compose --profile panel stop panel
        Write-Host 'Panel parado.'
        return
    }
    if ($RotarClave) {
        Set-NuevaClavePanel
        $cfg = Read-Env
        if (-not $Arrancar) {
            Invoke-Docker compose --profile panel up -d --no-deps panel
            $limite = (Get-Date).AddMinutes(2)
            do { Start-Sleep -Seconds 2; $ok = Test-Panel $puerto } until ($ok -or (Get-Date) -gt $limite)
            if (-not $ok) { throw 'El panel no responde. Revisa: docker compose --profile panel logs panel' }
        }
    }
    if ($Arrancar) {
        if (-not $cfg['PANEL_TOKEN'] -or -not $cfg['PANEL_DB_PASSWORD']) { throw 'Faltan las claves del panel: ejecuta antes .\scripts\panel.ps1 -Preparar' }
        Invoke-Docker compose --profile panel up -d --no-deps --build panel
        $limite = (Get-Date).AddMinutes(2)
        do { Start-Sleep -Seconds 2; $ok = Test-Panel $puerto } until ($ok -or (Get-Date) -gt $limite)
        if (-not $ok) { throw 'El panel no responde. Revisa: docker compose --profile panel logs panel' }
    }
    if (Test-Panel $puerto) { Write-Host "Panel en marcha: http://127.0.0.1:$puerto" }
    else { Write-Host "El panel no responde en http://127.0.0.1:$puerto (arrancalo con -Arrancar)." }
    if ($Abrir) {
        if ($cfg['PANEL_TOKEN'] -notmatch '^[A-Za-z0-9_-]{32,256}$') { throw 'PANEL_TOKEN vacio o no valido en .env: ejecuta -Preparar.' }
        Start-Process "http://127.0.0.1:$puerto/#clave=$($cfg['PANEL_TOKEN'])"
    }
} finally {
    Pop-Location
}
