<#
.SYNOPSIS
  Conecta una cuenta Outlook.com o Microsoft 365 a mailhub (#893): importa y publica su workflow (mhOutlookCta000N)
  con su credencial, su direccion y su tipo, y su historico arranca solo.

.DESCRIPTION
  Antes: la app de Microsoft Entra y, en n8n (http://localhost:5678), una credencial "Microsoft Outlook OAuth2 API"
  conectada con la cuenta (docs/setup-oauth.md, seccion 2). Este script:
    1. Comprueba que la base tiene la migracion 049 (scripts\migrate.ps1) y busca la credencial por su nombre
       (-Credencial) en la base de n8n: solo su id.
    2. Pide la direccion por consola sin mostrarla (Read-Host -AsSecureString). Nunca la imprime ni la guarda en el
       repo: solo va a la copia importada en n8n (y a un temporal que se borra).
    3. Para si esa direccion ya esta en algun workflow de n8n.
    4. Toma workflows\00-mailhub-outlook-cuenta.json, le pone id mhOutlookCta000N (el primero libre desde 0001), nombre,
       direccion, tipo y credencial, lo importa, lo publica y reinicia n8n una vez.
  Lo comun (adjuntos, embeddings, IA, resumen) lo sigue haciendo el 00 principal de Gmail para todas las cuentas. El
  historico de la cuenta nueva empieza en el siguiente "Historico - Cada 2 minutos" si las reglas estan activas
  (scripts\reglas-modo.ps1). Para parar: scripts\reglas-modo.ps1 -Pausar.
  Para actualizar despues ese workflow con la version del repo: scripts\actualizar-00.ps1 -Id mhOutlookCta000N.

.PARAMETER Credencial
  Nombre exacto de la credencial Microsoft Outlook OAuth2 de la cuenta en n8n, por ejemplo 'Outlook account'.

.PARAMETER Tipo
  personal (Outlook.com, Hotmail, Live) o m365 (cuenta de trabajo o centro educativo). Sin el, personal solo si el
  dominio es de Outlook.com (outlook.*, hotmail.*, live.*, msn.com); cualquier otro, m365: nunca reenvia.

.PARAMETER Numero
  Numero de la cuenta (1 a 99). Por defecto, el primero libre.

.PARAMETER WhatIf
  En seco: comprueba la migracion, la credencial, el id libre y la plantilla y prepara el workflow con una direccion de
  prueba, pero no pide la direccion ni importa, publica o reinicia nada. Si la credencial aun no existe, lo dice y
  prepara el workflow igual para comprobar el resto.

.EXAMPLE
  .\scripts\agregar-cuenta-outlook.ps1 -Credencial 'Outlook account' -WhatIf
  .\scripts\agregar-cuenta-outlook.ps1 -Credencial 'Outlook account'
  .\scripts\agregar-cuenta-outlook.ps1 -Credencial 'M365 trabajo' -Tipo m365
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [Parameter(Mandatory = $true)][ValidatePattern('^[A-Za-z0-9 ._()-]{1,80}$')][string]$Credencial,
    [ValidateSet('personal', 'm365')][string]$Tipo,
    [ValidateRange(1, 99)][int]$Numero
)

$ErrorActionPreference = 'Stop'
# -WhatIf lo maneja el script ($seco): los cmdlets de dentro si borran los temporales.
$seco = [bool]$WhatIfPreference
$WhatIfPreference = $false
$root = Split-Path -Parent $PSScriptRoot
$plantilla = Join-Path $root 'workflows\00-mailhub-outlook-cuenta.json'
if (-not (Test-Path -LiteralPath $plantilla -PathType Leaf)) { throw 'No existe workflows\00-mailhub-outlook-cuenta.json.' }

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
    $local = Join-Path ([IO.Path]::GetTempPath()) "mailhub-olk-$tag-$($temporales.Count).sql"
    [IO.File]::WriteAllText($local, $Sql, (New-Object Text.UTF8Encoding $false))
    $temporales.Add($local)
    $r = Invoke-Docker @('compose', 'cp', $local, "postgres:/tmp/mailhub-olk-$tag.sql")
    if ($r.Code -ne 0) { throw 'No se pudo copiar la consulta al contenedor de Postgres.' }
    try {
        $r = Invoke-Docker @('compose', 'exec', '-T', 'postgres', 'sh', '-c',
            "psql -X -At -v ON_ERROR_STOP=1 -U `$POSTGRES_USER -d `$POSTGRES_DB -f /tmp/mailhub-olk-$tag.sql")
    } finally {
        Invoke-Docker @('compose', 'exec', '-T', 'postgres', 'rm', '-f', "/tmp/mailhub-olk-$tag.sql") | Out-Null
        Remove-Item -LiteralPath $local -ErrorAction SilentlyContinue
    }
    if ($r.Code -ne 0) { throw 'Fallo una consulta a la base (sin detalles para no mostrar datos).' }
    @($r.Out | Where-Object { $_ -ne '' })
}

# La plantilla usa mail.enqueue_outlook_categories y finish_action de 049, y la lista blanca de acciones, el
# inventario de carpetas y el historico con ids de Graph de 051 (#902): sin la 051 no se conecta ninguna cuenta.
$migrada = @(Invoke-SqlN8n "SELECT count(*) FROM mail.schema_migrations WHERE version IN ('049-outlook-todo-en-uno', '051-outlook-carpetas-intocables');")
if ($migrada[0] -ne '2') {
    if (-not $seco) { throw 'Faltan las migraciones 049 y 051 en la base: aplicalas antes con .\scripts\migrate.ps1 (tras .\scripts\backup.ps1). No se ha tocado nada.' }
    Write-Warning 'EN SECO: la base aun no tiene las migraciones 049 y 051; antes de conectar la cuenta hay que aplicarlas (.\scripts\migrate.ps1).'
}

# Credencial: por su nombre exacto; si no la hay, se listan las Microsoft Outlook OAuth2 de n8n (solo el nombre).
$nombres = @(Invoke-SqlN8n "SELECT name FROM public.credentials_entity WHERE type = 'microsoftOutlookOAuth2Api' ORDER BY name;")
$credId = $null
if (($nombres | Where-Object { $_ -ceq $Credencial }).Count -ne 1) {
    if (-not $nombres.Count) {
        if (-not $seco) { throw 'No hay ninguna credencial Microsoft Outlook OAuth2 en n8n. Creala primero (docs/setup-oauth.md, seccion 2).' }
        Write-Warning "EN SECO: aun no hay ninguna credencial Microsoft Outlook OAuth2 en n8n; se comprueba el resto con una de prueba."
        $credId = 'SecoSinCredencial'
    } else {
        Write-Host "No hay una credencial Microsoft Outlook OAuth2 llamada '$Credencial'. Las que hay en n8n:"
        for ($i = 0; $i -lt $nombres.Count; $i++) { Write-Host ("  {0}. {1}" -f ($i + 1), $nombres[$i]) }
        try { $eleccion = Read-Host 'Numero de la credencial de la cuenta (Enter para cancelar)' }
        catch { throw 'Consola no interactiva: vuelve a ejecutarlo con -Credencial ''<uno de esos nombres>''. No se ha tocado nada.' }
        if ($eleccion -notmatch '^[0-9]{1,3}$' -or [int]$eleccion -lt 1 -or [int]$eleccion -gt $nombres.Count) { throw 'Cancelado. No se ha tocado nada.' }
        $Credencial = $nombres[[int]$eleccion - 1]
    }
}
if ($Credencial -notmatch '^[A-Za-z0-9 ._()-]{1,80}$') { throw 'El nombre de esa credencial tiene caracteres no admitidos: renombrala en n8n (letras, numeros, espacios, . _ ( ) -).' }

if ($seco) {
    # En seco no se pide la direccion: una de prueba solo para comprobar que la plantilla se prepara bien.
    $cuenta = 'cuenta.nueva@seco.invalid'
    if (-not $Tipo) { $Tipo = 'personal' }
} else {
$segura = Read-Host -AsSecureString 'Direccion de la cuenta Outlook o Microsoft 365 (no se muestra)'
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($segura)
try { $cuenta = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr).Trim().ToLowerInvariant() }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
if ($cuenta -notmatch '^[a-z0-9._%+-]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,}$') { throw 'La direccion no es valida. No se ha tocado nada.' }
if ($cuenta -match '@(.+\.)?(test|example|invalid|localhost)$|@(.+\.)?example\.(com|net|org)$' -or
    @('tu.cuenta@gmail.com', 'tu@outlook.com', 'tu@empresa.com') -contains $cuenta) {
    throw 'Esa direccion es de ejemplo. No se ha tocado nada.'
}
if (-not $Tipo) {
    $Tipo = if ($cuenta -match '@(outlook|hotmail|live)\.[a-z.]{2,10}$|@(msn|passport)\.com$') { 'personal' } else { 'm365' }
    Write-Host "Tipo de cuenta: $Tipo (por el dominio; para otro, -Tipo personal o -Tipo m365)."
}
}

if (-not $credId) {
    $credId = @(Invoke-SqlN8n "SELECT id FROM public.credentials_entity WHERE name = '$($Credencial.Replace("'", "''"))' AND type = 'microsoftOutlookOAuth2Api';")
    if ($credId.Count -ne 1) {
        throw "Hay $($credId.Count) credenciales Microsoft Outlook OAuth2 con el nombre '$Credencial' en n8n (se esperaba 1). Renombra las repetidas en n8n."
    }
    $credId = $credId[0]
}
if (-not $seco) {
    $enUso = @(Invoke-SqlN8n "SELECT id FROM public.workflow_entity WHERE lower(nodes::text) LIKE '%' || '$($cuenta.Replace("'", "''"))' || '%';")
    if ($enUso.Count) { throw "Esa direccion ya esta en los workflows $($enUso -join ', '). No se ha tocado nada." }
}
$usados = @(Invoke-SqlN8n "SELECT id FROM public.workflow_entity WHERE id LIKE 'mhOutlookCta%';")
if (-not $Numero) {
    $Numero = 1
    while ($usados -contains ('mhOutlookCta{0:D4}' -f $Numero)) { $Numero++ }
} elseif ($usados -contains ('mhOutlookCta{0:D4}' -f $Numero)) {
    throw "Ya existe mhOutlookCta$('{0:D4}' -f $Numero). Para actualizarlo: scripts\actualizar-00.ps1 -Id mhOutlookCta$('{0:D4}' -f $Numero)"
}
$id = 'mhOutlookCta{0:D4}' -f $Numero
$nombre = "00 Mailhub Outlook cuenta $Numero"
$principal = @(Invoke-SqlN8n "SELECT active FROM public.workflow_entity WHERE id = 'mhGmailCompleto0';")
$avisoPrincipal = if ($principal.Count -ne 1 -or $principal[0] -ne 't') {
    'Aviso: el 00 principal (mhGmailCompleto0) no esta publicado; sin el no se procesan adjuntos, embeddings ni la IA de 16 y 17 de ninguna cuenta.'
}

$cuentaTxt = Join-Path ([IO.Path]::GetTempPath()) "mailhub-olk-$tag.txt"
$parcheado = Join-Path ([IO.Path]::GetTempPath()) "mailhub-olk-$tag.json"
$remoto = "/tmp/mailhub-olk-$tag.json"
try {
    [IO.File]::WriteAllText($cuentaTxt, $cuenta, (New-Object Text.UTF8Encoding $false))
    $extra = if ($seco) { @('--seco', '1') } else { @() }
    & node (Join-Path $PSScriptRoot 'parchear-workflow-outlook.js') --nuevo $plantilla --salida $parcheado --cuenta-archivo $cuentaTxt `
        --tipo $Tipo --credencial-id $credId --credencial-nombre $Credencial --id $id --nombre $nombre @extra
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo preparar el workflow. No se ha tocado n8n.' }
    Remove-Item -LiteralPath $cuentaTxt -ErrorAction SilentlyContinue
    if ($seco) {
        Write-Host "EN SECO: todo listo para crear $nombre ($id, $Tipo) con la credencial '$Credencial'. No se ha importado, publicado ni reiniciado nada."
        if ($avisoPrincipal) { Write-Host $avisoPrincipal }
        Write-Host "Para conectarla de verdad: .\scripts\agregar-cuenta-outlook.ps1 -Credencial '$Credencial'"
        return
    }
    $r = Invoke-Docker @('compose', 'cp', $parcheado, "n8n:$remoto")
    if ($r.Code -ne 0) { throw 'No se pudo copiar el workflow al contenedor de n8n.' }
    $r = Invoke-Docker @('compose', 'exec', '-T', 'n8n', 'n8n', 'import:workflow', "--input=$remoto")
    if ($r.Code -ne 0) { throw "Fallo la importacion de $id." }
    $r = Invoke-Docker @('compose', 'exec', '-T', 'n8n', 'n8n', 'publish:workflow', "--id=$id")
    if ($r.Code -ne 0) { throw "$id importado pero NO publicado: publicalo desde la UI de n8n." }
    Write-Host "$nombre ($id, $Tipo) importado y publicado con la credencial '$Credencial'."
} finally {
    if (-not $seco) { Invoke-Docker @('compose', 'exec', '-T', '-u', 'root', 'n8n', 'rm', '-f', $remoto) | Out-Null }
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
Write-Host "Listo. El historico de la cuenta Outlook $Numero empieza en unos 2 minutos (si las reglas estan activas): la Bandeja de entrada, 20 correos cada 2 min."
Write-Host 'Las categorias 01-10 con sus colores se crean en la cuenta en el primer minuto con las reglas activas, y los correos se categorizan dentro del tope de 3000 etiquetas en 24 h.'
Write-Host 'Carpetas: solo lectura. mailhub nunca mueve, archiva, copia, borra, reenvia, responde ni crea borradores, y nunca crea, renombra ni borra carpetas: solo pone o quita sus categorias 01-10 en la Bandeja de entrada.'
Write-Host 'Inventario de tus carpetas (solo nombres y totales) en unos 5 minutos. Para importar tambien las demas carpetas en solo lectura: .\scripts\outlook-carpetas.ps1 -Cuenta <id> -ImportarCarpetas on'
if ($Tipo -eq 'm365') {
    Write-Host 'Cuenta m365: politica de cumplimiento activa, su correo NUNCA se reenvia (docs/setup-oauth.md, 2.3).'
    Write-Host 'Si al conectar la credencial salio "Need admin approval", un administrador del tenant tiene que dar el consentimiento a la app (Entra > Enterprise applications > la app > Permissions > Grant admin consent).'
}
if ($avisoPrincipal) { Write-Host $avisoPrincipal }
Write-Host 'Progreso (solo numeros), en dos comandos:'
Write-Host '  docker compose cp sql\conteos-colas.sql postgres:/tmp/conteos-colas.sql'
Write-Host '  docker compose exec -T postgres sh -c ''psql -X -q -At -U $POSTGRES_USER -d $POSTGRES_DB -f /tmp/conteos-colas.sql'''
Write-Host 'Para parar todo: .\scripts\reglas-modo.ps1 -Pausar'
