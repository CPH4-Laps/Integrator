<#
.SYNOPSIS
  Invariantes de solo lectura de los elementos asincronos de mailhub contra el stack real (#822): reservas dobles,
  leases y reservas caducados, acciones atascadas, D35 y M365, tope de etiquetas y freno, antivirus, huerfanos,
  duplicados, historico, colas que no bajan y disparadores de n8n parados.

.DESCRIPTION
  Ejecuta sql/invariantes.sql por stdin dentro del contenedor de Postgres del proyecto compose (mailhub por defecto)
  con el usuario del contenedor, en una sesion de solo lectura (PGOPTIONS y SET default_transaction_read_only = on,
  transaccion READ ONLY que se deshace). mail_reader no lee las colas ni las tablas de n8n. Si la sesion no fuera de
  solo lectura, el SQL no consulta nada y el script sale con 3. No escribe en la base ni lee contenido de correos:
  solo numeros, nombres fijos de invariante, #id de cuenta e id de workflow. Ninguna credencial pasa por la linea de
  comandos.

  Las colas con tendencia (etiquetas por encolar, historico pendiente, embeddings pendientes) se comparan con la
  ejecucion anterior guardada en %TEMP%: si la anterior tiene al menos -MinutosEstancado minutos (y menos de 24 h) y la
  cola no ha bajado, salen en AVISO. Una instantanea mas reciente que -MinutosEstancado se conserva como referencia.
  Con -SinInstantanea no se lee ni se escribe nada fuera de la consola.

  Codigo de salida: 0 todo OK, 1 algun AVISO, 2 algun FALLO, 3 no se pudo ejecutar. Umbrales: docs/invariantes.md.

.PARAMETER Json
  Salida JSON (filas y resumen) para el vigilante o el panel.

.PARAMETER SinInstantanea
  No compara con la ejecucion anterior ni guarda esta.

.PARAMETER MinutosEstancado
  Minutos minimos entre dos ejecuciones para decidir que una cola no baja (1 a 1440; por defecto 10).

.PARAMETER Instantanea
  Archivo de la instantanea (por defecto %TEMP%\mailhub-invariantes-<proyecto>.json). Para pruebas.

.PARAMETER Proyecto
  Proyecto de docker compose cuyo servicio postgres se usa (por defecto mailhub, el stack real).

.PARAMETER Container
  Nombre o id de un contenedor de Postgres concreto, en lugar del servicio postgres de -Proyecto.
#>
param(
    [switch]$Json,
    [switch]$SinInstantanea,
    [ValidateRange(1, 1440)][int]$MinutosEstancado = 10,
    [string]$Instantanea,
    [ValidatePattern('^[a-z0-9][a-z0-9_-]*$')][string]$Proyecto = 'mailhub',
    [string]$Container
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

function Salir-Error([string]$texto) {
    if ($Json) {
        Write-Output (@{ codigo = 3; error = $texto } | ConvertTo-Json -Compress)
    } else {
        Write-Host "verificar-invariantes: $texto" -ForegroundColor Red
    }
    exit 3
}

$sqlPath = Join-Path $root 'sql\invariantes.sql'
if (-not (Test-Path $sqlPath)) { Salir-Error "falta $sqlPath" }
$sql = [IO.File]::ReadAllText($sqlPath, [Text.Encoding]::UTF8)
if ($sql -match '[^\x00-\x7F]') { Salir-Error 'sql/invariantes.sql debe ser solo ASCII (se pasa por stdin).' }

if (-not $Container) {
    # oneoff=False: los clientes de prueba (docker run de la misma imagen) heredan project y service de la imagen (#907).
    $ids = @(& docker ps -q --filter "label=com.docker.compose.project=$Proyecto" --filter 'label=com.docker.compose.service=postgres' --filter 'label=com.docker.compose.oneoff=False' 2>$null)
    if ($LASTEXITCODE -ne 0 -or $ids.Count -ne 1) { Salir-Error "no hay un contenedor postgres en marcha en el proyecto $Proyecto" }
    $Container = $ids[0]
}

# SQL por stdin; la sesion nace de solo lectura (PGOPTIONS) y el SQL lo repite y lo comprueba.
$psql = 'psql -X -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f -'
$reloj = [Diagnostics.Stopwatch]::StartNew()
$previous = [Console]::OutputEncoding
try {
    [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
    $out = $sql | & docker exec -i -e PGCLIENTENCODING=UTF8 -e 'PGOPTIONS=-c default_transaction_read_only=on' $Container sh -c $psql
    $code = $LASTEXITCODE
} finally {
    [Console]::OutputEncoding = $previous
}
$segundos = [Math]::Round($reloj.Elapsed.TotalSeconds, 1)
if ($code -ne 0) { Salir-Error "psql salio con $code" }

$filas = @()
foreach ($linea in @($out | Where-Object { $_ })) {
    $p = $linea -split '\|'
    # Solo se acepta la forma esperada: un valor que no sea un numero no se muestra nunca.
    if ($p.Count -ne 7 -or $p[0] -notmatch '^[a-z0-9]+$' -or $p[1] -notmatch '^[a-z0-9_]+( (#[0-9?]+|[A-Za-z0-9_]+))?$' -or
        $p[2] -notin 'alta', 'media' -or $p[3] -notmatch '^-?\d+$' -or $p[4] -notmatch '^[a-z0-9>=;]*$' -or
        $p[5] -notin 'OK', 'AVISO', 'FALLO' -or $p[6] -notin '0', '1') {
        Salir-Error 'el SQL devolvio una fila con una forma inesperada'
    }
    $filas += [pscustomobject]@{
        Area = $p[0]; Nombre = $p[1]; Severidad = $p[2]; Valor = [long]$p[3]; Umbral = $p[4]; Estado = $p[5]
        Tendencia = ($p[6] -eq '1'); Anterior = $null
    }
}
if (-not $filas.Count) { Salir-Error 'el SQL no devolvio ninguna fila' }
if ($filas[0].Nombre -ne 'sesion_escribible' -or $filas[0].Valor -ne 0) { Salir-Error 'la sesion no es de solo lectura: no se ha consultado nada' }

# Colas que no bajan: comparacion con la ejecucion anterior.
$ahora = Get-Date
$edadMin = $null
if (-not $SinInstantanea) {
    $ruta = if ($Instantanea) { $Instantanea } else { Join-Path ([IO.Path]::GetTempPath()) "mailhub-invariantes-$Proyecto.json" }
    $anterior = $null
    if (Test-Path $ruta) {
        try { $anterior = [IO.File]::ReadAllText($ruta) | ConvertFrom-Json } catch { $anterior = $null }
    }
    $guardar = $true
    if ($anterior -and $anterior.fecha) {
        $edadMin = [Math]::Floor(($ahora - [datetime]$anterior.fecha).TotalMinutes)
        if ($edadMin -ge 0 -and $edadMin -lt $MinutosEstancado) {
            $guardar = $false
        } elseif ($edadMin -ge $MinutosEstancado -and $edadMin -le 1440) {
            foreach ($f in $filas | Where-Object { $_.Tendencia }) {
                $prop = $anterior.valores.PSObject.Properties[$f.Nombre]
                if ($null -eq $prop) { continue }
                $f.Anterior = [long]$prop.Value
                if ($f.Valor -gt 0 -and $f.Valor -ge $f.Anterior) {
                    $f.Umbral = "baja en $edadMin min"
                    if ($f.Estado -eq 'OK') { $f.Estado = 'AVISO' }
                }
            }
        }
    }
    if ($guardar) {
        $valores = [ordered]@{}
        foreach ($f in $filas | Where-Object { $_.Tendencia }) { $valores[$f.Nombre] = $f.Valor }
        $tmp = "$ruta.tmp"
        [IO.File]::WriteAllText($tmp, (@{ fecha = $ahora.ToString('o'); valores = $valores } | ConvertTo-Json -Compress))
        Move-Item -LiteralPath $tmp -Destination $ruta -Force
    }
}

$fallos = @($filas | Where-Object { $_.Estado -eq 'FALLO' }).Count
$avisos = @($filas | Where-Object { $_.Estado -eq 'AVISO' }).Count
$salida = if ($fallos) { 2 } elseif ($avisos) { 1 } else { 0 }

if ($Json) {
    $doc = [ordered]@{
        generado = $ahora.ToString('o'); segundos = $segundos; codigo = $salida
        resumen = [ordered]@{ OK = $filas.Count - $fallos - $avisos; AVISO = $avisos; FALLO = $fallos }
        instantanea_min = $edadMin
        filas = @($filas | ForEach-Object {
            [ordered]@{ area = $_.Area; nombre = $_.Nombre; severidad = $_.Severidad; valor = $_.Valor; umbral = $_.Umbral
                        estado = $_.Estado; tendencia = $_.Tendencia; anterior = $_.Anterior }
        })
    }
    Write-Output ($doc | ConvertTo-Json -Depth 4)
} else {
    $colores = @{ 'OK' = 'Green'; 'AVISO' = 'Yellow'; 'FALLO' = 'Red' }
    $ancho = ($filas | ForEach-Object { $_.Nombre.Length } | Measure-Object -Maximum).Maximum
    Write-Host ("mailhub: invariantes de solo lectura, proyecto {0}, {1} ({2} s)" -f $Proyecto, $ahora.ToString('yyyy-MM-dd HH:mm'), $segundos)
    $area = ''
    foreach ($f in $filas) {
        if ($f.Area -ne $area) { Write-Host ''; Write-Host $f.Area; $area = $f.Area }
        $extra = if ($null -ne $f.Anterior) { " (antes $($f.Anterior))" } else { '' }
        Write-Host ('  {0,-6}' -f $f.Estado) -ForegroundColor $colores[$f.Estado] -NoNewline
        Write-Host (' {0} {1,8}{2}   [{3}]' -f $f.Nombre.PadRight($ancho), $f.Valor, $extra, $f.Umbral)
    }
    Write-Host ''
    Write-Host ("Resumen: {0} OK, {1} AVISO, {2} FALLO. Que mirar en cada una: docs/invariantes.md." -f ($filas.Count - $fallos - $avisos), $avisos, $fallos)
}
exit $salida
