<#
.SYNOPSIS
    Prueba que las comprobaciones de final de volcado de backup.ps1 y restaurar.ps1 funcionan con archivos de mas de
    2 GiB (#885).

.DESCRIPTION
    Crea en %TEMP% un archivo disperso de 2,2 GiB (ceros) que termina con la marca de pg_dump y evalua sobre el:
      - la linea de backup.ps1 que calcula cuantos bytes leer del final (sacada del propio script con el AST) y, para
        comparar, la de antes de #885, que debe fallar;
      - la funcion Read-Bytes de restaurar.ps1 (tambien sacada del script), leyendo el principio y el final.
    No toca Docker, ni la base, ni backups\. Borra el archivo al terminar. Devuelve 1 si algun caso falla.

.EXAMPLE
    .\tests\qa\probar-copia-mas-de-2gib.ps1
#>
$ErrorActionPreference = 'Stop'
$raiz = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$archivo = Join-Path ([IO.Path]::GetTempPath()) ("mailhub-prueba-885-{0}.sql" -f [guid]::NewGuid().ToString('N').Substring(0, 8))
$marca = "--`n-- PostgreSQL database dump complete`n--`n`n"
$fallos = 0

function Test-Caso([bool]$ok, [string]$texto, [string]$detalle) {
    if ($ok) { Write-Host "ok    $texto" } else { $script:fallos++; Write-Host "FALLO $texto $detalle" }
}

function Get-Ast([string]$script) {
    $errores = $null
    $ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $raiz $script), [ref]$null, [ref]$errores)
    if ($errores) { throw "No se pudo analizar ${script}: $($errores[0].Message)" }
    return $ast
}

try {
    $fs = [IO.File]::Create($archivo)
    $fs.Close()
    & fsutil sparse setflag $archivo | Out-Null
    $disperso = $LASTEXITCODE -eq 0
    $fs = [IO.File]::OpenWrite($archivo)
    try {
        $fs.SetLength(2.2 * 1GB)
        [void]$fs.Seek(0, [IO.SeekOrigin]::End)
        $b = [Text.Encoding]::ASCII.GetBytes($marca)
        $fs.Write($b, 0, $b.Length)
    } finally { $fs.Close() }
    $largo = (Get-Item $archivo).Length
    Write-Host ("Archivo de prueba: {0:N0} bytes{1}" -f $largo, $(if ($disperso) { ', disperso' } else { '' }))
    Test-Caso ($largo -gt [int]::MaxValue) 'el archivo pasa de 2 GiB (Int32.MaxValue)'

    # backup.ps1: la asignacion de $n con [Math]::Min dentro del bloque que lee el final del volcado.
    $asignacion = (Get-Ast 'scripts\backup.ps1').FindAll({
        param($a) $a -is [Management.Automation.Language.AssignmentStatementAst] -and
                  $a.Left.Extent.Text -eq '$n' -and $a.Right.Extent.Text -match 'Math\]::Min' }, $true) | Select-Object -First 1
    Test-Caso ($null -ne $asignacion) "backup.ps1 tiene la linea del final del volcado: $($asignacion.Extent.Text)"
    foreach ($caso in @(
            @{ Nombre = 'backup.ps1 (actual)'; Codigo = $asignacion.Extent.Text; Debe = $true },
            @{ Nombre = 'linea de antes de #885'; Codigo = '$n = [int][Math]::Min(512, $fs.Length)'; Debe = $false })) {
        $fs = [IO.File]::OpenRead($archivo)
        try {
            $n = $null; $err = ''
            try {
                . ([scriptblock]::Create($caso.Codigo))
                [void]$fs.Seek(-$n, [IO.SeekOrigin]::End)
                $cola = New-Object byte[] $n
                [void]$fs.Read($cola, 0, $n)
                $vale = [Text.Encoding]::ASCII.GetString($cola) -match 'PostgreSQL database dump complete'
            } catch { $vale = $false; $err = $_.Exception.GetType().Name }
        } finally { $fs.Close() }
        if ($caso.Debe) { Test-Caso ($vale -and $n -eq 512) "$($caso.Nombre): lee los ultimos $n bytes y encuentra la marca de fin" $err }
        else { Test-Caso (-not $vale -and $err) "$($caso.Nombre): reproducido, falla con $err" }
    }

    # restaurar.ps1: la funcion Read-Bytes tal cual.
    $funcion = (Get-Ast 'scripts\restaurar.ps1').FindAll({
        param($a) $a -is [Management.Automation.Language.FunctionDefinitionAst] -and $a.Name -eq 'Read-Bytes' }, $true) | Select-Object -First 1
    Test-Caso ($null -ne $funcion) 'restaurar.ps1 tiene la funcion Read-Bytes'
    . ([scriptblock]::Create($funcion.Extent.Text))
    $err = ''
    try {
        $cola = [Text.Encoding]::ASCII.GetString((Read-Bytes $archivo -1 512))
        $cabeza = Read-Bytes $archivo 0 5
    } catch { $err = "$($_.Exception.GetType().Name): $($_.Exception.Message)" }
    Test-Caso (-not $err -and $cola -match 'PostgreSQL database dump complete') 'restaurar.ps1 Read-Bytes lee el final y encuentra la marca de fin' $err
    Test-Caso (-not $err -and $cabeza.Length -eq 5 -and $cabeza[0] -eq 0) 'restaurar.ps1 Read-Bytes lee los 5 primeros bytes' $err
} finally {
    Remove-Item $archivo -ErrorAction SilentlyContinue
    Test-Caso (-not (Test-Path $archivo)) 'archivo de prueba borrado'
}
Write-Host "`nResultado: $(if ($fallos) { "$fallos fallos" } else { 'ok' })"
exit $(if ($fallos) { 1 } else { 0 })
