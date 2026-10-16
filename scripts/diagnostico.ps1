<#
.SYNOPSIS
  Diagnostico de solo lectura del estado de mailhub en un vistazo (#626): ingesta por cuenta, reglas, acciones,
  reenvios retenidos y bloqueados, reenvios automaticos (D35), adjuntos por estado, alertas recientes y ultimo lote
  del orquestador 13.

.DESCRIPTION
  Ejecuta sql/diagnostico.sql dentro del contenedor de Postgres en una transaccion READ ONLY con el rol mail_reader:
  no escribe nada, no necesita migraciones ni permisos nuevos y se puede usar con el stack en marcha. Antes lee, en
  otra transaccion READ ONLY, solo el ajuste forwards_enabled (mail_reader no puede leer mail.settings). Saca una fila
  por comprobacion con su estado y la consulta de docs/guia-prueba-real.md (seccion 4) que da el detalle:
    OK            todo bien
    AVISO         mira la consulta indicada (algo espera, falla o no ha corrido)
    FALLO         se ha roto una invariante (duplicados, reenvio de una cuenta m365, reenvio con adjuntos no aptos)
    NO INSTALADO  falta la migracion indicada: esa comprobacion no se hace
    INFO          dato informativo
  Nunca muestra asuntos, cuerpos, remitentes, nombres de archivo ni texto de alertas: solo conteos, estados, tiempos,
  nombres de regla o etiqueta y las cuentas como #id, proveedor, tipo y dominio.
  Despues, sql/diagnostico-n8n.sql (#755) revisa en las tablas de n8n, tambien en una transaccion READ ONLY y con el
  usuario de psql, el 00 Mailhub Gmail completo importado: credencial en Gmail y en 04 HTTP Gmail y si _account sigue
  siendo de ejemplo (AVISO), sin mostrar la direccion ni la credencial. Por ultimo, sql/diagnostico-historico.sql (#759)
  saca el progreso de la importacion del historico de Gmail (estado, espera, importados, pendientes, omitidos, ultimo
  error tecnico y acciones de reglas de la cuenta), solo conteos y tambien en una transaccion READ ONLY.
  Codigo de salida: 0 sin FALLO, 1 con algun FALLO, 2 si no se pudo ejecutar.
  La cabecera de la tabla muestra la version de mailhub del archivo VERSION (#665).

.PARAMETER Horas
  Ventana de "reciente" para correos ingeridos, acciones hechas, bloqueos y alertas (1 a 720; por defecto 24).

.PARAMETER Plano
  Salida sin formato, una linea por comprobacion: seccion|comprobacion|valor|estado|consulta.

.PARAMETER Container
  Nombre de un contenedor de Postgres (docker exec) en lugar del servicio postgres de docker compose. Para pruebas.
#>
param(
    [ValidateRange(1, 720)][int]$Horas = 24,
    [switch]$Plano,
    [string]$Container
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$sql = ''
foreach ($name in 'diagnostico.sql', 'diagnostico-n8n.sql', 'diagnostico-historico.sql') {
    $sqlPath = Join-Path $root "sql\$name"
    if (-not (Test-Path $sqlPath)) { Write-Error "Falta $sqlPath"; exit 2 }
    $text = [IO.File]::ReadAllText($sqlPath, [Text.Encoding]::UTF8)
    if ($text -match '[^\x00-\x7F]') { Write-Error "sql/$name debe ser solo ASCII (se pasa por stdin)."; exit 2 }
    $sql += $text + "`n"
}

# SQL por stdin y como el usuario del contenedor, que baja a mail_reader con SET LOCAL ROLE: ninguna credencial pasa
# por la linea de comandos.
$psql = "psql -X -q -v ON_ERROR_STOP=1 -v horas=$Horas -U `$POSTGRES_USER -d `$POSTGRES_DB -f -"
$previous = [Console]::OutputEncoding
try {
    [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
    if ($Container) {
        $out = $sql | & docker exec -i -e PGCLIENTENCODING=UTF8 $Container sh -c $psql
    } else {
        Push-Location $root
        try { $out = $sql | & docker compose exec -T -e PGCLIENTENCODING=UTF8 postgres sh -c $psql } finally { Pop-Location }
    }
    $code = $LASTEXITCODE
} finally {
    [Console]::OutputEncoding = $previous
}
if ($code -ne 0) { Write-Error "No se pudo ejecutar el diagnostico (psql salio con $code)."; exit 2 }

$rows = @($out | Where-Object { $_ -and $_.Contains('|') } | ForEach-Object {
    $p = $_ -split '\|', 5
    [pscustomobject]@{ Seccion = $p[0]; Comprobacion = $p[1]; Valor = $p[2]; Estado = $p[3]; Ver = $p[4] }
})
if (-not $rows.Count) { Write-Error 'El diagnostico no devolvio ninguna fila.'; exit 2 }
$fallos = @($rows | Where-Object { $_.Estado -eq 'FALLO' }).Count

if ($Plano) {
    foreach ($r in $rows) { Write-Output ('{0}|{1}|{2}|{3}|{4}' -f $r.Seccion, $r.Comprobacion, $r.Valor, $r.Estado, $r.Ver) }
} else {
    $colors = @{ 'OK' = 'Green'; 'AVISO' = 'Yellow'; 'FALLO' = 'Red'; 'NO INSTALADO' = 'DarkGray'; 'INFO' = 'Gray' }
    # Ancho de consola (#767): si la linea supera el ancho, el wrap del host parte "n8n|..." a mitad.
    # Usa WindowWidth (o 120) y acorta Valor; -Plano evita el problema.
    $consoleWidth = 120
    try {
        if ([Console]::WindowWidth -gt 40) { $consoleWidth = [Console]::WindowWidth }
    } catch { }
    $width = [Math]::Min(48, ($rows | ForEach-Object { $_.Comprobacion.Length } | Measure-Object -Maximum).Maximum)
    $versionPath = Join-Path $root 'VERSION'
    $version = if (Test-Path $versionPath) { [IO.File]::ReadAllText($versionPath).Trim() } else { 'sin VERSION' }
    Write-Host ("mailhub {0}: diagnostico de solo lectura (mail_reader), ventana de {1} h, {2}" -f $version, $Horas, (Get-Date -Format 'yyyy-MM-dd HH:mm'))
    $section = ''
    foreach ($r in $rows) {
        if ($r.Seccion -ne $section) { Write-Host ''; Write-Host $r.Seccion; $section = $r.Seccion }
        $color = $colors[$r.Estado]
        if (-not $color) { $color = 'White' }
        $prefijo = '  {0,-12} {1} ' -f $r.Estado, $r.Comprobacion.PadRight($width)
        $sufijo = '   [{0}]' -f $r.Ver
        $presupuesto = $consoleWidth - $prefijo.Length - $sufijo.Length
        $valor = $r.Valor
        if ($presupuesto -lt 8) { $presupuesto = 8 }
        if ($valor.Length -gt $presupuesto) { $valor = $valor.Substring(0, $presupuesto - 3) + '...' }
        Write-Host ('  {0,-12}' -f $r.Estado) -ForegroundColor $color -NoNewline
        Write-Host (' {0}{1}{2}' -f $r.Comprobacion.PadRight($width), $valor, $sufijo)
    }
    $summary = $rows | Group-Object Estado | Sort-Object Name | ForEach-Object { "$($_.Count) $($_.Name)" }
    Write-Host ''
    Write-Host ("Resumen: {0}. Detalle de cada consulta (I-1, R-4, F-2...): docs/guia-prueba-real.md, seccion 4." -f ($summary -join ', '))
}
if ($fallos) { exit 1 }
exit 0
