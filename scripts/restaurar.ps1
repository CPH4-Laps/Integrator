<#
.SYNOPSIS
  Restauracion guiada de una copia de backups\ (#866). Nunca restaura sin que escribas RESTAURAR.

.DESCRIPTION
  1. Lista las copias de backups\ (.sql y .dump de backup.ps1, migrate.ps1 y copia-diaria.ps1) con su fecha, tamano,
     si tienen .sha256 y si tienen tar de adjuntos. Eliges una por su numero (o la das con -Path).
  2. Verifica la integridad: sha256 frente a su .sha256 (si no lo tiene, lo avisa y muestra el calculado), que el .sql
     no sea UTF-16 ni tenga BOM y termine con "PostgreSQL database dump complete", o que el .dump empiece por PGDMP; y
     el tar de adjuntos frente a su .sha256. Si algo no cuadra, no restaura.
  3. Recuerda que las credenciales de n8n de la copia solo se descifran con el .env que tenga la misma
     N8N_ENCRYPTION_KEY que cuando se hizo (comprueba solo que .env existe; nunca lo lee).
  4. Pide escribir RESTAURAR (en mayusculas). Cualquier otra respuesta cancela. No hay opcion para saltarselo.
  5. Antes de restaurar guarda una copia del estado actual (backup.ps1, ...-antes-de-restaurar.dump), salvo con
     -SinCopiaPrevia.
  6. Restaura la base con scripts\restore.ps1 (en una base temporal; si falla, la actual queda intacta; para y arranca
     n8n). Con -ConAdjuntos y si la copia tiene tar, devuelve tambien los binarios de adjuntos a /home/node/.n8n-files
     (los nombres son el sha256 del contenido: no pisa nada distinto) y, si tiene tar de cuarentena (unscannable, #988),
     tambien esos, extraidos solo dentro del contenedor n8n: nunca en Windows.
  Se pierde todo lo posterior a la copia, tambien lo que haya hecho n8n. Las copias de backup.ps1 no llevan el
  historial de ejecuciones de n8n (#885): tras restaurar, n8n arranca sin ejecuciones guardadas.

.PARAMETER Path
  Copia que restaurar (si no, se elige de la lista).

.PARAMETER ConAdjuntos
  Devuelve tambien los binarios de adjuntos del tar de la copia.

.PARAMETER SinCopiaPrevia
  No guarda antes una copia del estado actual.
#>
param(
    [string]$Path,
    [switch]$ConAdjuntos,
    [switch]$SinCopiaPrevia
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$dir = Join-Path $root 'backups'

function Get-Sha256([string]$ruta) { (Get-FileHash -Algorithm SHA256 -Path $ruta).Hash.ToLowerInvariant() }

function Test-Sha256File([string]$ruta) {
    $f = "$ruta.sha256"
    $calculado = Get-Sha256 $ruta
    if (-not (Test-Path $f)) {
        Write-Host "  AVISO: $([IO.Path]::GetFileName($ruta)) no tiene .sha256; sha256 calculado: $calculado" -ForegroundColor Yellow
        return $true
    }
    $esperado = (([IO.File]::ReadAllText($f)).Trim() -split '\s+')[0].ToLowerInvariant()
    if ($esperado -ne $calculado) {
        Write-Host "  ERROR: el sha256 de $([IO.Path]::GetFileName($ruta)) no coincide con su .sha256 ($calculado frente a $esperado)." -ForegroundColor Red
        return $false
    }
    Write-Host "  sha256 correcto: $calculado"
    return $true
}

function Read-Bytes([string]$ruta, [long]$desde, [int]$n) {
    $fs = [IO.File]::OpenRead($ruta)
    try {
        if ($desde -lt 0) { $n = [int][Math]::Min([long]$n, $fs.Length); [void]$fs.Seek(-$n, [IO.SeekOrigin]::End) }
        $b = New-Object byte[] $n
        $leidos = $fs.Read($b, 0, $n)
        $r = New-Object byte[] ([Math]::Max($leidos, 5))
        [Array]::Copy($b, $r, $leidos)
        return , $r
    } finally { $fs.Close() }
}

if (-not $Path) {
    $copias = @(Get-ChildItem $dir -File -ErrorAction SilentlyContinue |
                Where-Object { $_.Name -match '^mailhub-\d{8}-\d{6}.*\.(sql|dump)$' } |
                Sort-Object { $_.Name.Substring(8, 15) } -Descending)
    if (-not $copias.Count) { throw "No hay copias en $dir." }
    Write-Host 'Copias disponibles (la mas reciente primero):'
    for ($i = 0; $i -lt $copias.Count; $i++) {
        $c = $copias[$i]
        $tar = Join-Path $dir ("mailhub-{0}-diaria-adjuntos.tar" -f $c.Name.Substring(8, 15))
        Write-Host ("  [{0}] {1}  {2:N0} MB  {3}{4}" -f ($i + 1), $c.Name, ($c.Length / 1MB),
                    $(if (Test-Path "$($c.FullName).sha256") { 'con .sha256' } else { 'sin .sha256' }),
                    $(if (Test-Path $tar) { ', con adjuntos' } else { '' }))
    }
    $n = Read-Host 'Numero de la copia que quieres restaurar (Enter para cancelar)'
    $k = 0
    if (-not [int]::TryParse($n, [ref]$k) -or $k -lt 1 -or $k -gt $copias.Count) { Write-Host 'Cancelado.'; return }
    $Path = $copias[$k - 1].FullName
}
$Path = [IO.Path]::GetFullPath($Path)
if (-not (Test-Path $Path -PathType Leaf)) { throw "No existe $Path" }
$nombre = [IO.Path]::GetFileName($Path)
$ext = [IO.Path]::GetExtension($Path).ToLowerInvariant()
if ($ext -notin '.sql', '.dump') { throw "Extension no admitida en $Path (usa .sql o .dump)" }

Write-Host "`nVerificando $nombre ..."
$ok = Test-Sha256File $Path
$cabeza = Read-Bytes $Path 0 5
if ($ext -eq '.sql') {
    if (($cabeza[0] -eq 0xFF -and $cabeza[1] -eq 0xFE) -or ($cabeza[0] -eq 0xFE -and $cabeza[1] -eq 0xFF) -or
        ($cabeza[0] -eq 0xEF -and $cabeza[1] -eq 0xBB)) {
        Write-Host '  ERROR: la copia esta en UTF-16 o empieza por BOM (#165).' -ForegroundColor Red; $ok = $false
    }
    $cola = [Text.Encoding]::ASCII.GetString((Read-Bytes $Path -1 512))
    if ($cola -notmatch 'PostgreSQL database dump complete') {
        Write-Host '  ERROR: el volcado no termina con "PostgreSQL database dump complete" (esta cortado).' -ForegroundColor Red; $ok = $false
    } else { Write-Host '  final del volcado correcto' }
} elseif ([Text.Encoding]::ASCII.GetString($cabeza) -ne 'PGDMP') {
    Write-Host '  ERROR: no es una copia en formato custom de pg_dump.' -ForegroundColor Red; $ok = $false
}
$tar = $null
$tarCuarentena = $null
if ($nombre -match '^mailhub-(\d{8}-\d{6})') {
    $candidato = Join-Path $dir ("mailhub-{0}-diaria-adjuntos.tar" -f $Matches[1])
    if (Test-Path $candidato) { $tar = $candidato }
    $candidato = Join-Path $dir ("mailhub-{0}-diaria-cuarentena.tar" -f $Matches[1])
    if (Test-Path $candidato) { $tarCuarentena = $candidato }
}
if ($ConAdjuntos) {
    if (-not $tar) { Write-Host '  ERROR: esta copia no tiene tar de adjuntos (-ConAdjuntos).' -ForegroundColor Red; $ok = $false }
    else { Write-Host "Verificando $([IO.Path]::GetFileName($tar)) ..."; if (-not (Test-Sha256File $tar)) { $ok = $false } }
    if ($tarCuarentena) {
        Write-Host "Verificando $([IO.Path]::GetFileName($tarCuarentena)) ..."
        if (-not (Test-Sha256File $tarCuarentena)) { $ok = $false }
    }
}
if (-not $ok) { throw 'La copia no ha pasado la verificacion de integridad: no se restaura nada.' }

Write-Host ''
Write-Host 'IMPORTANTE:' -ForegroundColor Yellow
Write-Host '  - Se sustituye la base entera (correo unificado y n8n) por la de la copia: se pierde todo lo posterior.'
Write-Host '  - El historial de ejecuciones de n8n (48 h) no esta en las copias: n8n arrancara sin ejecuciones guardadas.'
Write-Host '  - Las credenciales de n8n de la copia solo funcionan con el .env que tenga la MISMA N8N_ENCRYPTION_KEY que'
Write-Host '    cuando se hizo la copia. Sin ella habra que volver a conectar todas las credenciales.'
if (-not (Test-Path (Join-Path $root '.env'))) {
    Write-Host '  - No hay .env en la raiz del repo: restaura antes tu copia de .env.' -ForegroundColor Red
}
if (-not $SinCopiaPrevia) { Write-Host '  - Antes se guardara una copia del estado actual (...-antes-de-restaurar.dump).' }
if ($ConAdjuntos) { Write-Host '  - Tambien se devolveran los binarios de adjuntos del tar.' }
$respuesta = Read-Host "`nPara restaurar $nombre escribe RESTAURAR (cualquier otra cosa cancela)"
if ($respuesta -cne 'RESTAURAR') { Write-Host 'Cancelado: no se ha tocado nada.'; return }

Push-Location $root
try {
    if (-not $SinCopiaPrevia) {
        $previa = Join-Path $dir ("mailhub-{0}-antes-de-restaurar.dump" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
        & (Join-Path $PSScriptRoot 'backup.ps1') -Path $previa
        [IO.File]::WriteAllText("$previa.sha256", "$(Get-Sha256 $previa)  $([IO.Path]::GetFileName($previa))`n", (New-Object Text.UTF8Encoding $false))
    }
    & (Join-Path $PSScriptRoot 'restore.ps1') -Path $Path -Force
    if ($ConAdjuntos -and $tar) {
        foreach ($t in @($tar, $tarCuarentena | Where-Object { $_ })) {
            $remoto = "/tmp/mailhub-restaurar-$([guid]::NewGuid().ToString('N').Substring(0, 12)).tar"
            $ErrorActionPreference = 'Continue'
            & docker compose cp $t "n8n:$remoto" 2>&1 | Out-Host
            if ($LASTEXITCODE -ne 0) { throw "No se pudo copiar $([IO.Path]::GetFileName($t)) al contenedor n8n." }
            & docker compose exec -T n8n tar -xf $remoto -C /home/node/.n8n-files 2>&1 | Out-Host
            $codigo = $LASTEXITCODE
            & docker compose exec -T n8n rm -f $remoto 2>&1 | Out-Null
            $ErrorActionPreference = 'Stop'
            if ($codigo -ne 0) { throw "No se pudieron extraer los binarios de $([IO.Path]::GetFileName($t))." }
        }
        Write-Host $(if ($tarCuarentena) { 'Binarios de adjuntos devueltos, tambien los de cuarentena (unscannable).' } else { 'Binarios de adjuntos devueltos.' })
    }
    Write-Host "Restauracion terminada: $nombre"
} finally {
    Pop-Location
}
