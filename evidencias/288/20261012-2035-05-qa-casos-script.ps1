param([Parameter(Mandatory = $true)][string]$Enmascarador)
# Casos propios de QA para #288. Solo ASCII en el archivo: los caracteres no ASCII se construyen con [char].
. $Enmascarador
[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
$O = '[SECRETO-OCULTO]'
$bs = [char]92; $q = [char]34
$e1 = "$bs$q"            # \"
$e2 = "$bs$bs$bs$q"      # \\\"
$nbsp = [char]0xA0; $eacute = [char]0xE9
$casos = @(
    # [nombre, entrada, secreto que NO debe quedar (o $null en negativos), texto que debe quedar intacto]
    @('fila 1 JSON escapado una vez', "{${q}a${q}:${q}{${e1}password${e1}:${e1}Fake24${e1}}${q}}", 'Fake24', $null),
    @('fila 2 client_secret con otro campo', "${q}{${e1}client_secret${e1}:${e1}Fake25${e1},${e1}user${e1}:${e1}u${e1}}${q}", 'Fake25', "${e1}user${e1}:${e1}u${e1}"),
    @('fila 3 authorization Basic', "{${q}h${q}:${q}{${e1}authorization${e1}:${e1}Basic RmFrZTI2${e1}}${q}}", 'RmFrZTI2', $null),
    @('fila 4 x-n8n-api-key', "{${q}h${q}:${q}{${e1}x-n8n-api-key${e1}:${e1}Fake27abc${e1}}${q}}", 'Fake27abc', $null),
    @('fila 6 comilla junto a letra no ASCII', "PGPASSWORD=X$eacute'Fake psql", 'Fake', ' psql'),
    @('doble escape password', "{${q}a${q}:${q}{${e2}password${e2}:${e2}FakeD1${e2}}${q}}", 'FakeD1', $null),
    @('doble escape client_secret', "${e1}{${e2}client_secret${e2}:${e2}FakeD2${e2}}${e1}", 'FakeD2', $null),
    @('espacio tras los dos puntos escapado', "{${e1}password${e1}: ${e1}FakeEsp3${e1}}", 'FakeEsp3', $null),
    @('MAIL_APP_PASSWORD en jsonBody', "${q}jsonBody${q}:${q}{${e1}MAIL_APP_PASSWORD${e1}:${e1}Fake con espacios 4${e1}}${q}", 'Fake con espacios 4', $null),
    @('X-N8N-API-KEY en mayusculas', "{${e1}X-N8N-API-KEY${e1}:${e1}FakeMay5${e1}}", 'FakeMay5', $null),
    @('Authorization Bearer escapado', "{${e1}Authorization${e1}:${e1}Bearer FakeTok6${e1}}", 'FakeTok6', $null),
    @('refresh_token en ejecucion n8n', "{${q}data${q}:${q}{${e1}refresh_token${e1}:${e1}1FakeRt7${e1},${e1}expires_in${e1}:3599}${q}}", '1FakeRt7', "${e1}expires_in${e1}:3599"),
    @('NEG JSON escapado sin secretos', "{${q}a${q}:${q}{${e1}subject${e1}:${e1}Factura 17${e1},${e1}from${e1}:${e1}ana@example.test${e1}}${q}}", $null, "${e1}subject${e1}:${e1}Factura 17${e1},${e1}from${e1}:${e1}ana@example.test${e1}"),
    @('NEG texto con la palabra password sin valor', 'La password se cambia en el portal (sin valor).', $null, 'La password se cambia en el portal (sin valor).'),
    @('NEG ruta Windows con barras', 'C:\Code\Davi\Integrator\scripts\qa\enmascarar.ps1', $null, 'C:\Code\Davi\Integrator\scripts\qa\enmascarar.ps1')
)
$fallos = 0
foreach ($c in $casos) {
    $sal = Hide-Sensitive $c[1]
    $ok = $true
    if ($c[2] -and $sal.Contains($c[2])) { $ok = $false }
    if ($c[2] -and -not $sal.Contains($O)) { $ok = $false }
    if ($c[3] -and -not $sal.Contains($c[3])) { $ok = $false }
    if (-not $c[2] -and $sal -ne $c[1]) { $ok = $false }
    if (-not $ok) { $fallos++ }
    $tag = if ($ok) { 'OK   ' } else { 'FALLO' }
    "$tag $($c[0])"
    "      entrada: $($c[1])"
    "      salida:  $sal"
}
# Fila 5: limite documentado (espacio no separable en la clave de una URI).
$u = "postgres://u:Fa${nbsp}ke7@h/db"
"INFO  fila 5 (limite [L], clave de URI con U+00A0): salida igual a la entrada = " + ((Hide-Sensitive $u) -ceq $u)
""
"Resultado: $($casos.Count) casos de QA, $fallos fallos."
if ($fallos) { exit 1 }
