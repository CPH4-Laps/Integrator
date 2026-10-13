<#
.SYNOPSIS
  Analisis estatico de seguridad (SAST) local con Semgrep, sin que nada salga del equipo (#668).

.DESCRIPTION
  Ejecuta Semgrep OSS en la imagen oficial fijada por digest (en Windows nativo no esta soportado) con:
    - --network none: el contenedor solo tiene la interfaz lo; si Semgrep intentara enviar algo, fallaria.
    - --metrics=off, --disable-version-check y --oss-only, SEMGREP_SEND_METRICS=off y SEMGREP_ENABLE_VERSION_CHECK=0.
    - Solo reglas locales (.semgrep/publicas y .semgrep/mailhub, juntas por .semgrep/combinar.py); nunca
      --config auto ni el registro, sin semgrep login ni SEMGREP_APP_TOKEN.
    - El repo montado en solo lectura; backups/ y .cursor/ tapados con un tmpfs vacio y los .env con un archivo
      vacio. Dentro, .semgrep/analizar.sh copia solo las carpetas que se analizan.
  Antes extrae el JavaScript de los nodos Code y el SQL con expresiones de los nodos Postgres
  (scripts/semgrep-extraer-nodos.js) a .semgrep-tmp/nodos, ignorada por git, y al final la borra.
  Los resultados quedan en .semgrep-tmp/salida (semgrep.json, semgrep-tests.json, semgrep.sarif y hallazgos.md) y
  el resumen lo imprime scripts/semgrep-informe.js, que devuelve 1 si hay hallazgos ERROR (alta o critica).

.PARAMETER Probar
  Prueba las reglas propias contra .semgrep/pruebas (.semgrep/pruebas/probar-reglas.py) en vez de analizar el repo.

.PARAMETER Salida
  Carpeta de resultados (por defecto .semgrep-tmp\salida dentro del repo).

.EXAMPLE
  .\scripts\semgrep.ps1
.EXAMPLE
  .\scripts\semgrep.ps1 -Probar
#>
param(
    [switch]$Probar,
    [string]$Salida
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$imagen = 'semgrep/semgrep:1.179.0@sha256:93963d9295a366f59e4850127b1550400ee7b388f04fe144e4a1f6325d96e01b'
$nodos = Join-Path $root '.semgrep-tmp\nodos'
if (-not $Salida) { $Salida = Join-Path $root '.semgrep-tmp\salida' }

& docker version --format '{{.Server.Version}}' *> $null
if ($LASTEXITCODE -ne 0) { throw 'Docker no responde. Arranca Docker Desktop y vuelve a intentarlo.' }
& docker image inspect $imagen *> $null
if ($LASTEXITCODE -ne 0) {
    Write-Output "Descargando $imagen (solo se descarga la imagen; no se envia nada)"
    & docker pull $imagen
    if ($LASTEXITCODE -ne 0) { throw "No se pudo descargar $imagen" }
}

$base = @('run', '--rm', '--network', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '-e', 'SEMGREP_SEND_METRICS=off', '-e', 'SEMGREP_ENABLE_VERSION_CHECK=0', '-e', 'GIT_DIR=/tmp/sin-git',
    '-v', "${root}:/repo:ro")
foreach ($carpeta in @('backups', '.cursor')) {
    if (Test-Path -LiteralPath (Join-Path $root $carpeta)) { $base += @('--mount', "type=tmpfs,destination=/repo/$carpeta") }
}
$vacio = $null
$envs = @(Get-ChildItem -LiteralPath $root -Force -File -Filter '.env*' | Where-Object { $_.Name -ne '.env.example' })
if ($envs.Count) {
    $vacio = [IO.Path]::GetTempFileName()
    foreach ($e in $envs) { $base += @('-v', "${vacio}:/repo/$($e.Name):ro") }
}

try {
    if ($Probar) {
        & docker @($base + @('--entrypoint', 'python3', $imagen, '/repo/.semgrep/pruebas/probar-reglas.py'))
        $resultado = $LASTEXITCODE
    } else {
        & node (Join-Path $root 'scripts\semgrep-extraer-nodos.js') $nodos
        if ($LASTEXITCODE -ne 0) { throw 'No se pudieron extraer los nodos de workflows/' }
        if (Test-Path -LiteralPath $Salida) { Remove-Item -LiteralPath $Salida -Recurse -Force }
        New-Item -ItemType Directory -Force -Path $Salida | Out-Null

        $inicio = Get-Date
        & docker @($base + @('-v', "${nodos}:/nodos-host:ro", '-v', "${Salida}:/salida",
                '--entrypoint', 'sh', $imagen, '/repo/.semgrep/analizar.sh'))
        $codigo = $LASTEXITCODE
        Write-Output ("Semgrep sin red (--network none) termino con codigo {0} en {1:N0} s" -f $codigo, ((Get-Date) - $inicio).TotalSeconds)
        if ($codigo -ne 0) { throw "Semgrep fallo con codigo $codigo" }

        $jsons = @(Get-ChildItem -LiteralPath $Salida -Filter 'semgrep*.json' | Sort-Object Name | ForEach-Object { $_.FullName })
        & node (Join-Path $root 'scripts\semgrep-informe.js') --mapa (Join-Path $nodos 'mapa.json') @jsons
        $resultado = $LASTEXITCODE
    }
} finally {
    if ($vacio) { Remove-Item -LiteralPath $vacio -Force -ErrorAction SilentlyContinue }
    if (Test-Path -LiteralPath $nodos) { Remove-Item -LiteralPath $nodos -Recurse -Force -ErrorAction SilentlyContinue }
}
exit $resultado
