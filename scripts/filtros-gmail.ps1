<#
.SYNOPSIS
  Filtros nativos de Gmail con la taxonomia 01-10 (#798): genera el mailFilters.xml para importarlo en Gmail y, con
  -ViaApi, intenta crearlos por la API.

.DESCRIPTION
  Gmail etiqueta en el servidor al llegar, aunque mailhub este parado; mailhub sigue haciendo lo que un filtro no puede
  (IA local, 01 ACCION, Sin clasificar, correcciones). Solo criterios deterministas: categorias de Gmail, dominios
  publicos conocidos (mail.taxonomy_domains y bancos confirmados de config\reglas-correo.json) y dominios del buzon con
  al menos 3 correos y un 90 % de ellos con la misma etiqueta (nunca webmail personal ni el dominio de la cuenta).
  Cada filtro SOLO aplica una etiqueta: nunca archiva, marca leido, borra, reenvia, marca importante ni "nunca spam", y
  nunca pone 01 Urgente, Hoy ni Esta semana.

  El XML lleva dominios del buzon real: se escribe en C:\Code\Davi\informes-mailhub\ (fuera de git) y por pantalla
  solo sale el numero de filtros por etiqueta.

  -ViaApi: crea los filtros con users.settings.filters.create desde 04 (accion create_filter). La credencial Gmail
  OAuth2 de n8n no suele tener el scope gmail.settings.basic: se prueba con UN filtro y, si Gmail responde 403, para y
  explica que hacer (docs/guia-prueba-real.md). Si responde 200, encola el resto sin repetir los ya creados.

.PARAMETER Cuenta
  Id de la cuenta en mail.accounts (columna id; scripts\diagnostico.ps1 y sql\conteos-colas.sql la muestran como #id).

.PARAMETER Destino
  Carpeta del XML (por defecto C:\Code\Davi\informes-mailhub).

.PARAMETER ViaApi
  Ademas del XML, intenta crear los filtros por la API (ver arriba).

.EXAMPLE
  .\scripts\filtros-gmail.ps1 -Cuenta 9
#>
param(
    [Parameter(Mandatory = $true)][ValidateRange(1, 1000000)][int]$Cuenta,
    [string]$Destino = 'C:\Code\Davi\informes-mailhub',
    [switch]$ViaApi
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path -LiteralPath $Destino)) { New-Item -ItemType Directory -Path $Destino | Out-Null }
$xml = Join-Path $Destino ("filtros-gmail-{0}-{1}.xml" -f $Cuenta, (Get-Date -Format 'yyyyMMdd-HHmm'))

function Invoke-Docker([string[]]$Cmd) {
    $ErrorActionPreference = 'Continue'
    Push-Location $root
    try { $out = & docker @Cmd 2>&1 } finally { Pop-Location }
    # Solo stdout: los avisos de docker compose (stderr) no se mezclan con lo que devuelve psql.
    [pscustomobject]@{ Code = $LASTEXITCODE; Out = @($out | Where-Object { $_ -isnot [Management.Automation.ErrorRecord] } | ForEach-Object { "$_" }) }
}
$tag = [guid]::NewGuid().ToString('N').Substring(0, 10)
$tmp = [IO.Path]::GetTempPath()
$datos = Join-Path $tmp "mailhub-filtros-$tag.txt"
$json = Join-Path $tmp "mailhub-filtros-$tag.json"
$locales = New-Object System.Collections.Generic.List[string]
$locales.Add($datos); $locales.Add($json)
function Invoke-Psql([string]$Sql, [string]$Extra = '') {
    $local = Join-Path $tmp "mailhub-filtros-$tag-$($locales.Count).sql"
    [IO.File]::WriteAllText($local, $Sql, (New-Object Text.UTF8Encoding $false))
    $locales.Add($local)
    $r = Invoke-Docker @('compose', 'cp', $local, "postgres:/tmp/mailhub-filtros-$tag.sql")
    if ($r.Code -ne 0) { throw 'No se pudo copiar la consulta al contenedor de Postgres.' }
    $r = Invoke-Docker @('compose', 'exec', '-T', 'postgres', 'sh', '-c',
        "psql -X -q -At -v ON_ERROR_STOP=1 -U `$POSTGRES_USER -d `$POSTGRES_DB $Extra -f /tmp/mailhub-filtros-$tag.sql")
    if ($r.Code -ne 0) { throw 'Fallo una consulta a la base (sin detalles para no mostrar datos).' }
    @($r.Out | Where-Object { $_ -ne '' })
}

try {
    $sql = [IO.File]::ReadAllText((Join-Path $root 'sql\filtros-gmail.sql'), [Text.Encoding]::UTF8)
    Invoke-Psql $sql "-F '|' -v cuenta_id=$Cuenta -o /tmp/mailhub-filtros-$tag.txt" | Out-Null
    $r = Invoke-Docker @('compose', 'cp', "postgres:/tmp/mailhub-filtros-$tag.txt", $datos)
    if ($r.Code -ne 0) { throw 'No se pudo copiar el resultado desde el contenedor.' }
    if ((Get-Item -LiteralPath $datos).Length -eq 0) { throw "La cuenta #$Cuenta no existe o no es de Gmail." }

    & node (Join-Path $PSScriptRoot 'filtros-gmail.js') --datos $datos --xml $xml --json $json
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo generar el XML.' }
    [xml](Get-Content -LiteralPath $xml -Raw -Encoding UTF8) | Out-Null
    Write-Host "XML valido: $xml"
    Write-Host 'Importalo en Gmail: Configuracion > Ver todos los ajustes > Filtros y direcciones bloqueadas > Importar filtros (docs/guia-prueba-real.md).'
    if (-not $ViaApi) { return }

    $r = Invoke-Docker @('compose', 'cp', $json, "postgres:/tmp/mailhub-filtros-$tag.json")
    if ($r.Code -ne 0) { throw 'No se pudo copiar los filtros al contenedor.' }
    $insertar = @"
\set filtros ``cat /tmp/mailhub-filtros-$tag.json``
INSERT INTO mail.actions (provider, account, action, payload, source, rule)
SELECT 'gmail', a.address, 'create_filter',
       jsonb_build_object('query', f.v->>'query', 'labelName', f.v->>'etiqueta', 'labelId', g.label_id), 'rule', 'mailhub-etiquetas'
  FROM mail.accounts a
  CROSS JOIN LATERAL jsonb_array_elements(:'filtros'::jsonb) WITH ORDINALITY f (v, i)
  JOIN mail.gmail_labels g ON g.provider = a.provider AND g.account = a.address AND g.name = f.v->>'etiqueta'
 WHERE a.id = $Cuenta AND a.provider = 'gmail'
   AND NOT EXISTS (SELECT 1 FROM mail.actions x
                    WHERE x.provider = a.provider AND x.account = a.address AND x.action = 'create_filter'
                      AND x.payload->>'query' = f.v->>'query' AND x.payload->>'labelName' = f.v->>'etiqueta'
                      AND (x.status IN ('done', 'pending', 'running') OR (x.status = 'error' AND x.attempts < 3)))
 ORDER BY f.i
 LIMIT __LIMITE__
RETURNING id;
"@
    $sonda = @(Invoke-Psql ($insertar.Replace('__LIMITE__', '1')))
    if (-not $sonda.Count) {
        Write-Host 'Via API: no hay filtros nuevos que crear (o faltan las etiquetas en Gmail: espera a que mailhub las cree).'
        return
    }
    Write-Host "Via API: probando con un filtro (accion $($sonda[0])); 04 la ejecuta en el minuto siguiente..."
    $limite = (Get-Date).AddMinutes(6)
    do {
        Start-Sleep -Seconds 20
        $estado = @(Invoke-Psql "SELECT status || '|' || attempts || '|' || coalesce(left(regexp_replace(last_error, '[^\s@]+@[^\s@]+', '<direccion>', 'g'), 160), '') FROM mail.actions WHERE id = $($sonda[0]);")
        $partes = "$($estado[0])" -split '\|', 3
    } until ($partes[0] -eq 'done' -or ($partes[0] -eq 'error' -and ($partes[2] -match '403|insufficient|scope|permission' -or [int]$partes[1] -ge 3)) -or (Get-Date) -gt $limite)

    if ($partes[0] -eq 'done') {
        $resto = @(Invoke-Psql ($insertar.Replace('__LIMITE__', '500')))
        Write-Host "Via API posible: 1 filtro creado y $($resto.Count) encolados (04 los crea, 20 por minuto)."
    } elseif ($partes[2] -match '403|insufficient|scope|permission') {
        Invoke-Psql "UPDATE mail.actions SET status = 'error', attempts = 99, updated_at = now() WHERE id = $($sonda[0]);" | Out-Null
        Write-Warning 'Via API NO posible: Gmail respondio 403 (la credencial no tiene el scope gmail.settings.basic). Usa el XML.'
        Write-Host 'Para habilitarla: docs/guia-prueba-real.md, seccion de filtros nativos (credencial OAuth2 generica con ese scope).'
    } else {
        Write-Warning "Via API: la prueba no termino bien (estado $($partes[0])). Usa el XML. Detalle tecnico: $($partes[2])"
    }
} finally {
    Invoke-Docker @('compose', 'exec', '-T', 'postgres', 'sh', '-c', "rm -f /tmp/mailhub-filtros-$tag*") | Out-Null
    foreach ($l in $locales) { Remove-Item -LiteralPath $l -ErrorAction SilentlyContinue }
}
