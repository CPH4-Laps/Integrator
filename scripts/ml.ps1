<#
.SYNOPSIS
  Clasificador clasico entrenable y guia por parrafos en Python (#976, servicio "ml" de docker compose, perfil ml).

.DESCRIPTION
  Ejecuta una orden del paquete ml/mailhub_ml en un contenedor efimero (docker compose run --rm --no-deps): no queda
  nada corriendo al terminar. Todo es local: nada sale de la maquina. La salida son agregados (conteos y metricas):
  nunca asuntos, cuerpos, remitentes ni direcciones. Diseno y uso: docs/clasificador-ml.md.

  -Preparar   Anade ML_DB_PASSWORD a .env si falta (aleatoria, sin mostrarla) y pone esa clave y el LOGIN al rol
              mail_ml (migracion 063; antes: scripts\migrate.ps1). La clave va por stdin a psql: nunca por la linea de
              comandos. Se puede repetir.
  -Construir  Construye la imagen mailhub-ml (python:3.12-slim con dependencias fijadas por hash).
  -Pruebas    Construye la etapa de pruebas y ejecuta pytest con datos fake (sin red ni base de datos).

  Ordenes (argumentos tras -Orden o directamente):
    entrenar --tarea tax17|educativo|tema|todas [--objetivo 0.95] [--equilibrar 0.5] [--no-activar] [--salida metricas.json]
    actualizar --tarea ...                       incremental con lo nuevo desde la version activa
    evaluar --tarea ... [--version V]
    predecir --tarea ... --sombra [--alcance clasificados|sin-etiqueta|todos] [--limite N]
    importar-etiquetas <ruta.csv> [--tarea T]    columnas email_id, etiqueta (o etiqueta_correcta) y tarea opcional
    exportar-dudosos --tarea T [--n 50]          CSV en <ML_DIR>\intercambio (solo ids, etiqueta propuesta y confianza)
    modelos [--tarea T] | activar <version>
    guia --cuenta N [--tema magia] [--sin-llm]   (mejor con scripts\guia-clasica.ps1)
  Las rutas de --salida, --metricas e importar-etiquetas pueden ser del anfitrion: el script copia los archivos a la
  carpeta de intercambio y de vuelta.

  Candado de Ollama (solo guia sin --sin-llm): si C:\Code\Davi\ollama-en-uso.txt lo tiene otro proceso no cooperativo y
  esta vigente (< 45 min), espera; si lo tiene un proceso cooperativo (analizar-remitente, regla-960,
  evaluar-taxonomia, guia-clasica), no lo toca y se intercala con el; si no hay candado (o es de otro no cooperativo y
  esta caducado), lo toma y lo suelta al terminar. Ademas el contenedor cede ante los leases 13/16/17 y ante otro
  modelo cargado.

.PARAMETER EnvFile
  .env a usar (por defecto, el de la raiz del repo). Desde un worktree sin .env, el del checkout principal.

.EXAMPLE
  .\scripts\ml.ps1 -Preparar -Construir
  .\scripts\ml.ps1 entrenar --tarea todas
  .\scripts\ml.ps1 predecir --tarea tax17 --sombra
  .\scripts\ml.ps1 exportar-dudosos --tarea tax17 --n 40
  .\scripts\ml.ps1 importar-etiquetas C:\Users\yo\Desktop\dudosos-tax17-corregidos.csv
#>
[CmdletBinding(PositionalBinding = $false)]
param(
    [switch]$Preparar,
    [switch]$Construir,
    [switch]$Pruebas,
    [string]$EnvFile,
    [Parameter(ValueFromRemainingArguments = $true)][string[]]$Orden
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not $EnvFile) { $EnvFile = Join-Path $root '.env' }
$candado = 'C:\Code\Davi\ollama-en-uso.txt'

function Invoke-Docker {
    $ErrorActionPreference = 'Continue'
    & docker @args 2>&1 | ForEach-Object {
        if ($_ -is [Management.Automation.ErrorRecord]) { Write-Host $_.Exception.Message } else { $_ }
    }
    $script:codigo = $LASTEXITCODE
}

function Read-Env {
    $cfg = @{}
    foreach ($l in [IO.File]::ReadAllLines($EnvFile)) {
        if ($l -match '^\s*([A-Z0-9_]+)=(.*)$') { $cfg[$Matches[1]] = $Matches[2].Trim() }
    }
    $cfg
}

function New-Secret([int]$bytes = 32) {
    $buffer = New-Object byte[] $bytes
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($buffer)
    -join ($buffer | ForEach-Object { $_.ToString('x2') })
}

function Compose {
    $base = @('compose', '--project-name', 'mailhub', '--project-directory', $root, '-f', (Join-Path $root 'docker-compose.yml'), '--env-file', $EnvFile, '--profile', 'ml')
    Invoke-Docker @($base + $args)
}

function Set-ClaveMl {
    $texto = [IO.File]::ReadAllText($EnvFile)
    if ($texto -match '(?m)^[ \t]*ML_DB_PASSWORD=[ \t]*[^\s]') { Write-Host 'ML_DB_PASSWORD ya estaba en .env.'; return }
    if ($texto -match '(?m)^[ \t]*ML_DB_PASSWORD=[ \t]*\r?$') {
        $texto = [regex]::Replace($texto, '(?m)^[ \t]*ML_DB_PASSWORD=[ \t]*(?=\r?$)', "ML_DB_PASSWORD=$(New-Secret)")
    } else {
        if ($texto.Length -and -not $texto.EndsWith("`n")) { $texto += [Environment]::NewLine }
        $texto += "ML_DB_PASSWORD=$(New-Secret)" + [Environment]::NewLine
    }
    [IO.File]::WriteAllText($EnvFile, $texto, (New-Object Text.UTF8Encoding $false))
    Write-Host 'Anadida a .env (sin mostrarla): ML_DB_PASSWORD'
}

function Set-RolMl([string]$Clave) {
    if ($Clave -notmatch '^[0-9a-f]{32,128}$') { throw 'ML_DB_PASSWORD debe ser hexadecimal (32-128). Vaciala en .env y repite -Preparar.' }
    $psql = 'psql -X -q -At -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
    $dc = @('compose', '--project-name', 'mailhub', '--project-directory', $root, '-f', (Join-Path $root 'docker-compose.yml'), '--env-file', $EnvFile)
    $hay = "SELECT count(*) FROM pg_roles WHERE rolname = 'mail_ml';" | & docker @dc exec -T postgres sh -c $psql
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo consultar Postgres (esta arrancado el stack?).' }
    if ("$hay".Trim() -ne '1') { throw 'Falta el rol mail_ml: aplica antes la migracion 063 con .\scripts\migrate.ps1' }
    "ALTER ROLE mail_ml LOGIN PASSWORD '$Clave';" | & docker @dc exec -T postgres sh -c $psql | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo poner la clave al rol mail_ml.' }
    Write-Host 'Rol mail_ml con LOGIN y la clave de ML_DB_PASSWORD.'
}

# ---------------------------------------------------------------- candado de Ollama (misma convencion que los scripts)
function Test-Cooperativo([string]$t) { return $t -match 'analizar-remitente|regla-960|evaluar-taxonomia|guia-clasica' }
function Get-EstadoCandado {
    if (-not (Test-Path $candado)) { return 'libre' }
    try { $t = [IO.File]::ReadAllText($candado) } catch { return 'libre' }
    if ($t -match "pid=$PID ") { return 'propio' }
    if (Test-Cooperativo $t) { return 'cooperativo' }
    $edad = (Get-Date) - (Get-Item $candado).LastWriteTime
    if ($edad.TotalMinutes -ge 45) { return 'caducado' }
    return 'ocupado'
}
function Enter-Candado {
    $avisado = $false
    while ($true) {
        $e = Get-EstadoCandado
        if ($e -eq 'cooperativo') { Write-Host '[candado] lo tiene un proceso cooperativo: no se toca, se intercala con el.'; return $false }
        if ($e -eq 'libre' -or $e -eq 'caducado') {
            [IO.File]::WriteAllText($candado, "agente=desarrollador-ia guia-clasica #976 pid=$PID desde=$((Get-Date).ToUniversalTime().ToString('o'))`n")
            Write-Host '[candado] tomado.'
            return $true
        }
        if (-not $avisado) { Write-Host '[candado] lo tiene otra prueba: espero (miro cada 2 min).'; $avisado = $true }
        Start-Sleep -Seconds 120
    }
}
function Exit-Candado {
    try { if ((Test-Path $candado) -and ([IO.File]::ReadAllText($candado) -match "pid=$PID ")) { Remove-Item $candado -Force } } catch { }
}

# ---------------------------------------------------------------- argumentos con rutas del anfitrion
$cfgRuta = if (Test-Path $EnvFile) { Read-Env } else { @{} }
$mlDir = if ($cfgRuta['ML_DIR']) { $cfgRuta['ML_DIR'] } else { '../ml-mailhub' }
if (-not [IO.Path]::IsPathRooted($mlDir)) { $mlDir = [IO.Path]::GetFullPath((Join-Path $root $mlDir)) }
$intercambio = Join-Path $mlDir 'intercambio'
New-Item -ItemType Directory -Force -Path (Join-Path $mlDir 'modelos'), $intercambio | Out-Null

$prev = [Console]::OutputEncoding
try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch { }
$tomado = $false
try {
    if (-not (Test-Path $EnvFile)) { throw "Falta $EnvFile. Ejecuta primero: .\scripts\new-env.ps1 (o indica -EnvFile)." }
    if ($Preparar) {
        Set-ClaveMl
        Set-RolMl (Read-Env)['ML_DB_PASSWORD']
    }
    if ($Construir) {
        Compose build ml
        if ($script:codigo -ne 0) { throw 'No se pudo construir la imagen mailhub-ml.' }
        $tam = & docker image ls mailhub-ml:0.1.0 --format '{{.Size}}' 2>$null
        if ($tam) { Write-Host "Imagen mailhub-ml:0.1.0: $tam en disco (incluye la base python:3.12-slim)" }
    }
    if ($Pruebas) {
        Invoke-Docker build --target pruebas -t mailhub-ml-pruebas:0.1.0 (Join-Path $root 'ml')
        if ($script:codigo -ne 0) { throw 'No se pudo construir la etapa de pruebas.' }
        Invoke-Docker run --rm --network none --read-only --tmpfs /tmp:size=64m --memory 1g --cap-drop ALL `
            --security-opt no-new-privileges:true -v "$(Join-Path $root 'prompts'):/app/prompts:ro" mailhub-ml-pruebas:0.1.0
        if ($script:codigo -ne 0) { throw "pytest fallo ($script:codigo)" }
    }
    if (-not $Orden -or -not $Orden.Count) { return }

    $args2 = @($Orden)
    $copiarDe = @()
    for ($i = 0; $i -lt $args2.Count; $i++) {
        if ($args2[$i] -in '--salida', '--metricas' -and $i + 1 -lt $args2.Count) {
            $hostRuta = $args2[$i + 1]
            $leaf = Split-Path -Leaf $hostRuta
            if ($leaf -notmatch '^[A-Za-z0-9._-]{1,120}\.json$') { throw "$($args2[$i]): el nombre debe ser .json sin espacios" }
            if ((Split-Path -Parent $hostRuta)) { $copiarDe += , @((Join-Path $intercambio $leaf), $hostRuta) }
            $args2[$i + 1] = $leaf
        }
    }
    if ($args2[0] -eq 'importar-etiquetas' -and $args2.Count -ge 2) {
        $csv = $args2[1]
        if (Test-Path $csv) {
            $leaf = Split-Path -Leaf $csv
            if ($leaf -notmatch '^[A-Za-z0-9._ -]{1,120}\.csv$') { throw 'importar-etiquetas: el archivo debe ser .csv' }
            $leaf = $leaf -replace ' ', '_'
            if ([IO.Path]::GetFullPath($csv) -ne [IO.Path]::GetFullPath((Join-Path $intercambio $leaf))) { Copy-Item $csv (Join-Path $intercambio $leaf) -Force }
            $args2[1] = $leaf
        }
    }
    if ($args2[0] -eq 'guia' -and -not ($args2 -contains '--sin-llm')) {
        $tomado = Enter-Candado
        if ($tomado) {
            # Mientras dure la guia, el candado se refresca cada 5 min para que nadie lo de por caducado.
            $refresco = Start-Job -ArgumentList $candado, $PID -ScriptBlock {
                param($ruta, $miPid)
                while ($true) {
                    Start-Sleep -Seconds 300
                    try { if ([IO.File]::ReadAllText($ruta) -match "pid=$miPid ") { (Get-Item $ruta).LastWriteTime = Get-Date } else { break } } catch { break }
                }
            }
        }
    }

    Compose run --rm --no-deps -T ml @args2
    $codigoOrden = $script:codigo
    foreach ($par in $copiarDe) {
        if (Test-Path $par[0]) {
            New-Item -ItemType Directory -Force -Path (Split-Path -Parent $par[1]) | Out-Null
            Copy-Item $par[0] $par[1] -Force
            Write-Host "copiado: $($par[1])"
        }
    }
    if ($args2[0] -eq 'exportar-dudosos' -and $codigoOrden -eq 0) { Write-Host "Carpeta de intercambio: $intercambio" }
    if ($codigoOrden -ne 0) { throw "La orden $($args2[0]) salio con $codigoOrden" }
} finally {
    if ($refresco) { Stop-Job $refresco -ErrorAction SilentlyContinue; Remove-Job $refresco -Force -ErrorAction SilentlyContinue }
    if ($tomado) { Exit-Candado }
    try { [Console]::OutputEncoding = $prev } catch { }
}
