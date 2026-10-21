<#
.SYNOPSIS
  Conecta una cuenta Gmail mas a mailhub (#797): importa y publica su workflow (mhGmailCuenta00N) con su credencial y
  su direccion, y su historico arranca solo.

.DESCRIPTION
  Antes: la app de Google Cloud en produccion (o la cuenta nueva como usuario de prueba) y, en n8n
  (http://localhost:5678), una credencial "Gmail OAuth2" nueva conectada con la cuenta nueva (docs/guia-prueba-real.md).
  Este script:
    1. Pide la direccion por consola sin mostrarla (Read-Host -AsSecureString). Nunca la imprime ni la guarda en el
       repo: solo va a la copia importada en n8n (y a un temporal que se borra).
    2. Busca la credencial por su nombre (-Credencial) en la base de n8n: solo su id.
    3. Para si esa direccion ya esta en algun workflow de n8n (por ejemplo, la del 00 principal).
    4. Toma workflows\00-mailhub-gmail-cuenta.json, le pone id mhGmailCuenta00N (el primero libre desde 002), nombre,
       direccion y credencial, lo importa, lo publica y reinicia n8n.
  Lo comun (adjuntos, embeddings, IA, resumen) lo sigue haciendo el 00 principal para todas las cuentas. El historico de
  la cuenta nueva empieza en el siguiente "Historico - Cada 2 minutos" si las reglas estan activas
  (scripts\reglas-modo.ps1). Progreso: sql\conteos-colas.sql. Para parar: scripts\reglas-modo.ps1 -Pausar.
  Para actualizar despues ese workflow con la version del repo: scripts\actualizar-00.ps1 -Id mhGmailCuenta00N.

.PARAMETER Credencial
  Nombre exacto de la credencial Gmail OAuth2 de la cuenta nueva en n8n, por ejemplo 'Gmail account 2'.

.PARAMETER Numero
  Numero de la cuenta (2 a 99). Por defecto, el primero libre.

.PARAMETER WhatIf
  En seco: comprueba la credencial, el id libre y la plantilla y prepara el workflow con una direccion de prueba, pero
  no pide la direccion ni importa, publica o reinicia nada.

  Si no hay ninguna credencial Gmail OAuth2 con ese nombre, lista las que hay (solo su nombre) y deja elegir una.

.EXAMPLE
  .\scripts\agregar-cuenta-gmail.ps1 -Credencial 'Gmail account 2' -WhatIf
  .\scripts\agregar-cuenta-gmail.ps1 -Credencial 'Gmail account 2'
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [Parameter(Mandatory = $true)][ValidatePattern('^[A-Za-z0-9 ._()-]{1,80}$')][string]$Credencial,
    [ValidateRange(2, 99)][int]$Numero
)

$ErrorActionPreference = 'Stop'
# -WhatIf lo maneja el script ($seco): los cmdlets de dentro si borran los temporales.
$seco = [bool]$WhatIfPreference
$WhatIfPreference = $false
$root = Split-Path -Parent $PSScriptRoot
$plantilla = Join-Path $root 'workflows\00-mailhub-gmail-cuenta.json'
if (-not (Test-Path -LiteralPath $plantilla -PathType Leaf)) { throw 'No existe workflows\00-mailhub-gmail-cuenta.json.' }

function Invoke-Docker([string[]]$Cmd) {
    $ErrorActionPreference = 'Continue'
    Push-Location $root
    try { $out = & docker @Cmd 2>&1 } finally { Pop-Location }
    # Solo stdout: los avisos de docker compose (stderr) no se mezclan con lo que devuelve psql.
    [pscustomobject]@{ Code = $LASTEXITCODE; Out = @($out | Where-Object { $_ -isnot [Management.Automation.ErrorRecord] } | ForEach-Object { "$_" }) }
}
$tag = [guid]::NewGuid().ToString('N').Substring(0, 10)
$temporales = New-Object System.Collections.Generic.List[string]
function Invoke-SqlN8n([string]$Sql) {
    $local = Join-Path ([IO.Path]::GetTempPath()) "mailhub-cta-$tag-$($temporales.Count).sql"
    [IO.File]::WriteAllText($local, $Sql, (New-Object Text.UTF8Encoding $false))
    $temporales.Add($local)
    $r = Invoke-Docker @('compose', 'cp', $local, "postgres:/tmp/mailhub-cta-$tag.sql")
    if ($r.Code -ne 0) { throw 'No se pudo copiar la consulta al contenedor de Postgres.' }
    try {
        $r = Invoke-Docker @('compose', 'exec', '-T', 'postgres', 'sh', '-c',
            "psql -X -At -v ON_ERROR_STOP=1 -U `$POSTGRES_USER -d `$POSTGRES_DB -f /tmp/mailhub-cta-$tag.sql")
    } finally {
        Invoke-Docker @('compose', 'exec', '-T', 'postgres', 'rm', '-f', "/tmp/mailhub-cta-$tag.sql") | Out-Null
        Remove-Item -LiteralPath $local -ErrorAction SilentlyContinue
    }
    if ($r.Code -ne 0) { throw 'Fallo una consulta a la base (sin detalles para no mostrar datos).' }
    @($r.Out | Where-Object { $_ -ne '' })
}

# Credencial: por su nombre exacto; si no la hay, se listan las Gmail OAuth2 de n8n (solo el nombre) para elegir una.
$nombres = @(Invoke-SqlN8n "SELECT name FROM public.credentials_entity WHERE type = 'gmailOAuth2' ORDER BY name;")
if (($nombres | Where-Object { $_ -ceq $Credencial }).Count -ne 1) {
    if (-not $nombres.Count) { throw 'No hay ninguna credencial Gmail OAuth2 en n8n. Creala primero (docs/guia-prueba-real.md, Mas cuentas Gmail).' }
    Write-Host "No hay una credencial Gmail OAuth2 llamada '$Credencial'. Las que hay en n8n:"
    for ($i = 0; $i -lt $nombres.Count; $i++) { Write-Host ("  {0}. {1}" -f ($i + 1), $nombres[$i]) }
    try { $eleccion = Read-Host 'Numero de la credencial de la cuenta nueva (Enter para cancelar)' }
    catch { throw 'Consola no interactiva: vuelve a ejecutarlo con -Credencial ''<uno de esos nombres>''. No se ha tocado nada.' }
    if ($eleccion -notmatch '^[0-9]{1,3}$' -or [int]$eleccion -lt 1 -or [int]$eleccion -gt $nombres.Count) { throw 'Cancelado. No se ha tocado nada.' }
    $Credencial = $nombres[[int]$eleccion - 1]
}
if ($Credencial -notmatch '^[A-Za-z0-9 ._()-]{1,80}$') { throw 'El nombre de esa credencial tiene caracteres no admitidos: renombrala en n8n (letras, numeros, espacios, . _ ( ) -).' }

if ($seco) {
    # En seco no se pide la direccion: una de prueba solo para comprobar que la plantilla se prepara bien.
    $cuenta = 'cuenta.nueva@seco.invalid'
} else {
$segura = Read-Host -AsSecureString 'Direccion de la cuenta Gmail nueva (no se muestra)'
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($segura)
try { $cuenta = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr).Trim().ToLowerInvariant() }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
if ($cuenta -notmatch '^[a-z0-9._%+-]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,}$') { throw 'La direccion no es valida. No se ha tocado nada.' }
if ($cuenta -match '@(.+\.)?(test|example|invalid|localhost)$|@(.+\.)?example\.(com|net|org)$' -or
    @('tu.cuenta@gmail.com', 'tu@outlook.com', 'tu@empresa.com') -contains $cuenta) {
    throw 'Esa direccion es de ejemplo. No se ha tocado nada.'
}
}

$credId = @(Invoke-SqlN8n "SELECT id FROM public.credentials_entity WHERE name = '$($Credencial.Replace("'", "''"))' AND type = 'gmailOAuth2';")
if ($credId.Count -ne 1) {
    throw "Hay $($credId.Count) credenciales Gmail OAuth2 con el nombre '$Credencial' en n8n (se esperaba 1). Renombra las repetidas en n8n."
}
if (-not $seco) {
    $enUso = @(Invoke-SqlN8n "SELECT id FROM public.workflow_entity WHERE lower(nodes::text) LIKE '%' || '$cuenta' || '%';")
    if ($enUso.Count) { throw "Esa direccion ya esta en los workflows $($enUso -join ', '). No se ha tocado nada." }
}
$usados = @(Invoke-SqlN8n "SELECT id FROM public.workflow_entity WHERE id LIKE 'mhGmailCuenta%';")
if (-not $Numero) {
    $Numero = 2
    while ($usados -contains ('mhGmailCuenta{0:D3}' -f $Numero)) { $Numero++ }
} elseif ($usados -contains ('mhGmailCuenta{0:D3}' -f $Numero)) {
    throw "Ya existe mhGmailCuenta$('{0:D3}' -f $Numero). Para actualizarlo: scripts\actualizar-00.ps1 -Id mhGmailCuenta$('{0:D3}' -f $Numero)"
}
$id = 'mhGmailCuenta{0:D3}' -f $Numero
$nombre = "00 Mailhub Gmail cuenta $Numero"

$cuentaTxt = Join-Path ([IO.Path]::GetTempPath()) "mailhub-cta-$tag.txt"
$parcheado = Join-Path ([IO.Path]::GetTempPath()) "mailhub-cta-$tag.json"
$remoto = "/tmp/mailhub-cta-$tag.json"
try {
    [IO.File]::WriteAllText($cuentaTxt, $cuenta, (New-Object Text.UTF8Encoding $false))
    $extra = if ($seco) { @('--seco', '1') } else { @() }
    & node (Join-Path $PSScriptRoot 'parchear-workflow-gmail.js') --nuevo $plantilla --salida $parcheado --cuenta-archivo $cuentaTxt `
        --credencial-id $credId[0] --credencial-nombre $Credencial --id $id --nombre $nombre @extra
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo preparar el workflow. No se ha tocado n8n.' }
    Remove-Item -LiteralPath $cuentaTxt -ErrorAction SilentlyContinue
    if ($seco) {
        Write-Host "EN SECO: todo listo para crear $nombre ($id) con la credencial '$Credencial'. No se ha importado, publicado ni reiniciado nada."
        Write-Host "Para conectarla de verdad: .\scripts\agregar-cuenta-gmail.ps1 -Credencial '$Credencial'"
        return
    }
    $r = Invoke-Docker @('compose', 'cp', $parcheado, "n8n:$remoto")
    if ($r.Code -ne 0) { throw 'No se pudo copiar el workflow al contenedor de n8n.' }
    $r = Invoke-Docker @('compose', 'exec', '-T', 'n8n', 'n8n', 'import:workflow', "--input=$remoto")
    if ($r.Code -ne 0) { throw "Fallo la importacion de $id." }
    $r = Invoke-Docker @('compose', 'exec', '-T', 'n8n', 'n8n', 'publish:workflow', "--id=$id")
    if ($r.Code -ne 0) { throw "$id importado pero NO publicado: publicalo desde la UI de n8n." }
    Write-Host "$nombre ($id) importado y publicado con la credencial '$Credencial'."
} finally {
    Invoke-Docker @('compose', 'exec', '-T', '-u', 'root', 'n8n', 'rm', '-f', $remoto) | Out-Null
    Remove-Item -LiteralPath $cuentaTxt, $parcheado -ErrorAction SilentlyContinue
    foreach ($t in $temporales) { Remove-Item -LiteralPath $t -ErrorAction SilentlyContinue }
    $cuenta = $null
}

Write-Host 'Reiniciando n8n para que el trigger y los schedules nuevos arranquen...'
$r = Invoke-Docker @('compose', 'restart', 'n8n')
if ($r.Code -ne 0) { throw 'Fallo el reinicio de n8n: docker compose restart n8n' }
$salud = "fetch('http://localhost:5678/healthz').then(r=>process.exit(r.status===200?0:1)).catch(()=>process.exit(1))"
$limite = (Get-Date).AddMinutes(3)
do {
    Start-Sleep -Seconds 3
    $h = Invoke-Docker @('compose', 'exec', '-T', 'n8n', 'node', '-e', $salud)
} until ($h.Code -eq 0 -or (Get-Date) -gt $limite)
if ($h.Code -ne 0) { throw 'n8n no respondio en 3 minutos tras el reinicio. Revisa: docker compose logs n8n' }
Write-Host "Listo. El historico de la cuenta $Numero empieza en unos 2 minutos (si las reglas estan activas)."
Write-Host 'Progreso (solo numeros), en dos comandos:'
Write-Host '  docker compose cp sql\conteos-colas.sql postgres:/tmp/conteos-colas.sql'
Write-Host '  docker compose exec -T postgres sh -c ''psql -X -q -At -U $POSTGRES_USER -d $POSTGRES_DB -f /tmp/conteos-colas.sql'''
Write-Host 'Para parar todo: .\scripts\reglas-modo.ps1 -Pausar'
