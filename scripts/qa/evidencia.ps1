<#
.SYNOPSIS
    Genera una evidencia de QA en PNG (y opcionalmente TXT) en evidencias/<Issue>/.

.DESCRIPTION
    Ejecuta un comando (o recibe su salida por la tuberia o desde un archivo), enmascara
    secretos y direcciones de correo que no sean de dominios de ejemplo, construye un HTML
    monoespaciado con un encabezado (comando, fecha, rama, commit, codigo de salida) y lo
    convierte a PNG con Microsoft Edge headless.

    Nombre: evidencias/<Issue>/<AAAAMMDD-HHMM>-<NN>-<descripcion>.png
    Convencion completa: evidencias/README.md
    Patrones enmascarados: scripts/qa/enmascarar.ps1 (pruebas en tests/qa/probar-enmascarado.ps1).

.PARAMETER Comando
    Codigo de PowerShell que se EJECUTA tal cual. Nunca lo construyas con texto no confiable
    (asuntos, cuerpos o adjuntos de correo, salidas de modelos): pasa esas salidas por la
    tuberia o con -Archivo.

.EXAMPLE
    .\scripts\qa\evidencia.ps1 -Issue 4 -Paso 1 -Descripcion "validate-workflows" -Comando "node scripts/validate-workflows.js" -GuardarTxt

.EXAMPLE
    docker compose exec -T ollama ollama ps | .\scripts\qa\evidencia.ps1 -Issue 23 -Paso 2 -Descripcion "ollama-ps" -Titulo "docker compose exec ollama ollama ps"
#>
[CmdletBinding(DefaultParameterSetName = 'Entrada')]
param(
    [Parameter(Mandatory = $true)][ValidateRange(1, 999999)][int]$Issue,
    [ValidateRange(1, 99)][int]$Paso = 1,
    [Parameter(Mandatory = $true)][string]$Descripcion,
    [Parameter(ParameterSetName = 'Comando', Mandatory = $true)][string]$Comando,
    [Parameter(ParameterSetName = 'Archivo', Mandatory = $true)][string]$Archivo,
    [Parameter(ParameterSetName = 'Entrada', ValueFromPipeline = $true)][AllowEmptyString()][AllowNull()][object]$Entrada,
    [string]$Titulo,
    [ValidateSet('oscuro', 'claro')][string]$Tema = 'oscuro',
    [ValidateRange(600, 3000)][int]$Ancho = 1200,
    [switch]$GuardarTxt,
    [string]$Edge
)

begin {
    Set-StrictMode -Version 2.0
    $recibido = New-Object System.Collections.Generic.List[string]
}

process {
    if ($PSCmdlet.ParameterSetName -eq 'Entrada' -and $null -ne $Entrada) {
        $recibido.Add(($Entrada | Out-String -Width 500).TrimEnd("`r", "`n"))
    }
}

end {
    $ErrorActionPreference = 'Stop'
    $utf8 = New-Object System.Text.UTF8Encoding $false
    $raiz = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path

    function Get-Slug([string]$texto) {
        $s = $texto.Normalize([Text.NormalizationForm]::FormD)
        $s = -join ($s.ToCharArray() | Where-Object {
                [Globalization.CharUnicodeInfo]::GetUnicodeCategory($_) -ne [Globalization.UnicodeCategory]::NonSpacingMark })
        $s = ($s.ToLowerInvariant() -replace '[^a-z0-9]+', '-').Trim('-')
        if (-not $s) { throw 'La descripcion debe contener letras o numeros.' }
        if ($s.Length -gt 60) { $s = $s.Substring(0, 60).TrimEnd('-') }
        return $s
    }

    . (Join-Path $PSScriptRoot 'enmascarar.ps1')

    function Get-Git([string[]]$gitArgs) {
        try {
            $r = & git -C $raiz @gitArgs 2>$null
            if ($LASTEXITCODE -eq 0 -and $r) { return ([string]$r).Trim() }
        } catch { }
        return '(desconocido)'
    }

    function Find-Edge {
        if ($Edge) {
            if (Test-Path -LiteralPath $Edge) { return $Edge }
            throw "No existe el ejecutable de Edge indicado: $Edge"
        }
        $candidatos = @(
            (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe'),
            (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe'),
            (Join-Path $env:LOCALAPPDATA 'Microsoft\Edge\Application\msedge.exe')
        )
        foreach ($c in $candidatos) { if ($c -and (Test-Path -LiteralPath $c)) { return $c } }
        $cmd = Get-Command msedge -ErrorAction SilentlyContinue
        if ($cmd) { return $cmd.Source }
        throw 'No se encontro Microsoft Edge (msedge.exe). Indica la ruta con -Edge.'
    }

    # --- 1. Obtener la salida ---------------------------------------------------------
    $codigo = $null
    switch ($PSCmdlet.ParameterSetName) {
        'Comando' {
            $encAnterior = $null
            try { $encAnterior = [Console]::OutputEncoding; [Console]::OutputEncoding = $utf8 } catch { }
            $ErrorActionPreference = 'Continue'
            $global:LASTEXITCODE = 0
            $erroresPs = 0
            try {
                $bloque = [scriptblock]::Create($Comando) # nosemgrep: mailhub.ps-invoke-expression -- ejecuta a proposito el comando que pasa el operador de QA en -Comando; no recibe datos de correo
                $salida = & $bloque 2>&1 | ForEach-Object {
                    if ($_ -is [System.Management.Automation.ErrorRecord]) {
                        # El stderr de un comando nativo tambien llega como ErrorRecord; solo cuentan los de cmdlets.
                        if ($_.FullyQualifiedErrorId -notlike 'NativeCommandError*') { $erroresPs++ }
                        $_.Exception.Message
                    } else { $_ }
                } | Out-String -Width 500
                $codigo = $global:LASTEXITCODE
                if ($codigo -eq 0 -and $erroresPs -gt 0) { $codigo = 1 }
            } catch {
                $salida = "ERROR al ejecutar el comando: $($_.Exception.Message)"
                $codigo = 1
            } finally {
                $ErrorActionPreference = 'Stop'
                if ($encAnterior) { try { [Console]::OutputEncoding = $encAnterior } catch { } }
            }
            if (-not $Titulo) { $Titulo = $Comando }
        }
        'Archivo' {
            $salida = [IO.File]::ReadAllText((Resolve-Path -LiteralPath $Archivo).Path, $utf8)
            if (-not $Titulo) { $Titulo = "Contenido de $(Split-Path -Leaf $Archivo)" }
        }
        default {
            if ($recibido.Count -eq 0) { throw 'No se recibio salida: usa -Comando, -Archivo o la tuberia.' }
            $salida = ($recibido -join "`n")
            if (-not $Titulo) { $Titulo = 'Salida recibida por la tuberia' }
        }
    }

    $salida = (($salida -replace "`r`n", "`n") -replace "`t", '    ').TrimEnd("`n", ' ')
    if (-not $salida) { $salida = '(sin salida)' }
    $salida = Hide-Sensitive $salida
    $Titulo = Hide-Sensitive $Titulo

    # --- 2. Metadatos y rutas ---------------------------------------------------------
    $ahora = Get-Date
    $rama = Get-Git @('rev-parse', '--abbrev-ref', 'HEAD')
    $commit = Get-Git @('rev-parse', '--short', 'HEAD')
    $sucio = Get-Git @('status', '--porcelain', '--untracked-files=no')
    $estadoArbol = if ($sucio -and $sucio -ne '(desconocido)') { ' (con cambios sin commitear)' } else { '' }

    $dir = Join-Path $raiz (Join-Path 'evidencias' $Issue)
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }
    $base = '{0}-{1:D2}-{2}' -f $ahora.ToString('yyyyMMdd-HHmm'), $Paso, (Get-Slug $Descripcion)
    $png = Join-Path $dir "$base.png"
    $txt = Join-Path $dir "$base.txt"

    # --- 3. HTML ----------------------------------------------------------------------
    $colores = if ($Tema -eq 'oscuro') {
        @{ bg = '#0d1117'; fg = '#e6edf3'; hd = '#161b22'; bd = '#30363d'; ac = '#58a6ff'; mu = '#8b949e'; ok = '#3fb950'; ko = '#f85149' }
    } else {
        @{ bg = '#ffffff'; fg = '#1f2328'; hd = '#f6f8fa'; bd = '#d0d7de'; ac = '#0969da'; mu = '#57606a'; ok = '#1a7f37'; ko = '#cf222e' }
    }
    $enc = { param($s) [System.Net.WebUtility]::HtmlEncode([string]$s) }
    $lineas = $salida -split "`n"
    $html_lineas = foreach ($l in $lineas) {
        $clase = ''
        if ($l -match '(?i)\b(error|errores|fail|failed|falla|fatal|denied|invalid)\b') { $clase = ' class="ko"' }
        elseif ($l -match '(?i)^\s*(ok|pass|passed|pasa)\b') { $clase = ' class="ok"' }
        '<span{0}>{1}</span>' -f $clase, (& $enc $l)
    }
    $textoCodigo = if ($null -ne $codigo) {
        $c = if ($codigo -eq 0) { 'ok' } else { 'ko' }
        '<span class="{0}">codigo de salida {1}</span>' -f $c, $codigo
    } else { '' }

    $fuente = 14
    $altoLinea = 20
    $columnas = [math]::Max(40, [math]::Floor(($Ancho - 64) / ($fuente * 0.6)))
    $filas = 0
    foreach ($l in $lineas) { $filas += [math]::Max(1, [math]::Ceiling($l.Length / $columnas)) }
    $altoTitulo = [math]::Max(1, [math]::Ceiling($Titulo.Length / [math]::Floor(($Ancho - 64) / 9.5))) * 26
    $altoNecesario = 130 + $altoTitulo + [math]::Ceiling($filas * $altoLinea * 1.03) + 40
    $alto = [int][math]::Min(16000, $altoNecesario)
    if ($altoNecesario -gt 16000) {
        $donde = if ($GuardarTxt) { 'en el .txt' } else { 'solo si repites con -GuardarTxt' }
        Write-Warning "La salida ($filas lineas) no cabe en 16000 px: el PNG queda cortado. La salida completa esta $donde."
    }

    $css = @"
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body { background: $($colores.bg); color: $($colores.fg); }
body { font-family: Consolas, 'Cascadia Mono', 'Courier New', monospace; font-size: ${fuente}px; padding: 16px; }
header { background: $($colores.hd); border: 1px solid $($colores.bd); border-radius: 6px; padding: 12px 16px; margin-bottom: 12px; }
h1 { font-size: 18px; color: $($colores.ac); line-height: 26px; word-break: break-all; white-space: pre-wrap; }
h1::before { content: '$ '; color: $($colores.mu); }
.meta { color: $($colores.mu); margin-top: 6px; line-height: 20px; }
.meta b { color: $($colores.fg); font-weight: normal; }
pre { font-family: inherit; line-height: ${altoLinea}px; white-space: pre-wrap; word-break: break-all; padding: 4px 16px; }
pre span { display: block; min-height: ${altoLinea}px; }
.ok { color: $($colores.ok); }
.ko { color: $($colores.ko); }
footer { color: $($colores.mu); font-size: 12px; margin-top: 10px; padding: 0 16px; }
"@

    $html = @"
<!DOCTYPE html>
<html lang="es"><head><meta charset="utf-8"><title>Evidencia $Issue-$Paso</title><style>$css</style></head>
<body>
<header>
<h1>$(& $enc $Titulo)</h1>
<div class="meta">Issue <b>#$Issue</b> &middot; paso <b>$('{0:D2}' -f $Paso)</b> &middot; <b>$(& $enc $ahora.ToString('yyyy-MM-dd HH:mm:ss zzz'))</b> &middot; rama <b>$(& $enc $rama)</b> &middot; commit <b>$(& $enc $commit)</b>$(& $enc $estadoArbol) $textoCodigo</div>
</header>
<pre>$($html_lineas -join '')</pre>
<footer>mailhub QA &middot; solo datos fake &middot; secretos y correos fuera de example.* enmascarados &middot; evidencias/$Issue/$base.png</footer>
</body></html>
"@

    $tmpHtml = Join-Path $env:TEMP ("mailhub-evidencia-{0}.html" -f [guid]::NewGuid().ToString('N'))
    [IO.File]::WriteAllText($tmpHtml, $html, $utf8)

    # --- 4. PNG con Edge headless -----------------------------------------------------
    $perfil = $null
    try {
        $edgeExe = Find-Edge
        $perfil = Join-Path $env:TEMP ('mailhub-evidencia-edge-{0}' -f [guid]::NewGuid().ToString('N'))
        if (Test-Path -LiteralPath $png) { Remove-Item -LiteralPath $png -Force }
        $uri = ([Uri]$tmpHtml).AbsoluteUri
        $argumentos = @(
            '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run',
            '--no-default-browser-check', '--disable-extensions', '--mute-audio',
            '--force-device-scale-factor=1', "--user-data-dir=`"$perfil`"",
            "--window-size=$Ancho,$alto", "--screenshot=`"$png`"", "`"$uri`""
        )
        # Start-Process -Wait esperaria tambien al crashpad-handler de Edge, que no termina solo.
        $info = New-Object System.Diagnostics.ProcessStartInfo
        $info.FileName = $edgeExe
        $info.Arguments = $argumentos -join ' '
        $info.UseShellExecute = $false
        $info.CreateNoWindow = $true
        $proc = [System.Diagnostics.Process]::Start($info)
        [void]$proc.WaitForExit(30000)
        $limite = (Get-Date).AddSeconds(10)
        while (-not (Test-Path -LiteralPath $png) -and (Get-Date) -lt $limite) { Start-Sleep -Milliseconds 250 }
        if (-not (Test-Path -LiteralPath $png) -or (Get-Item -LiteralPath $png).Length -eq 0) {
            throw "Edge no genero la captura (codigo $(if ($proc.HasExited) { $proc.ExitCode } else { 'sin terminar' }))."
        }
    } finally {
        Remove-Item -LiteralPath $tmpHtml -Force -ErrorAction SilentlyContinue
        if ($perfil) {
            Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" -ErrorAction SilentlyContinue |
                Where-Object { $_.CommandLine -like "*$perfil*" } |
                ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
            for ($i = 0; $i -lt 10 -and (Test-Path -LiteralPath $perfil); $i++) {
                Remove-Item -LiteralPath $perfil -Recurse -Force -ErrorAction SilentlyContinue
                if (Test-Path -LiteralPath $perfil) { Start-Sleep -Milliseconds 300 }
            }
        }
    }

    if ($GuardarTxt) {
        $cabecera = @(
            "# Evidencia issue #$Issue paso $('{0:D2}' -f $Paso)",
            "# Comando: $Titulo",
            "# Fecha: $($ahora.ToString('yyyy-MM-dd HH:mm:ss zzz'))",
            "# Rama: $rama  Commit: $commit$estadoArbol",
            $(if ($null -ne $codigo) { "# Codigo de salida: $codigo" }),
            '# Secretos y correos fuera de example.* enmascarados.',
            ''
        ) | Where-Object { $null -ne $_ }
        [IO.File]::WriteAllText($txt, (($cabecera + $salida) -join "`n") + "`n", $utf8)
    }

    $kb = [math]::Round((Get-Item -LiteralPath $png).Length / 1KB)
    if ($kb -gt 500) { Write-Warning "La captura ocupa $kb KB (> 500 KB): considera dividir la salida o reducir -Ancho." }

    $relPng = "evidencias/$Issue/$base.png"
    $refEnlace = if ($rama -and $rama -ne '(desconocido)' -and $rama -ne 'HEAD') { $rama } else { $commit }
    Write-Host "Evidencia: $relPng ($kb KB). Revisa la imagen antes de commitearla." -ForegroundColor Green
    [pscustomobject]@{
        Png    = $png
        Txt    = $(if ($GuardarTxt) { $txt } else { $null })
        Codigo = $codigo
        Enlace = "https://github.com/CPH4-Laps/Integrator/blob/$refEnlace/$relPng`?raw=true"
    }
}
