<#
.SYNOPSIS
    Prueba Hide-Sensitive (scripts/qa/enmascarar.ps1) con valores inventados.

.DESCRIPTION
    Cada caso positivo debe quedar exactamente como su salida esperada (el secreto
    sustituido por [SECRETO-OCULTO] y el resto intacto) y cada caso negativo sin cambios.
    Los tokens con formato de proveedor se construyen concatenando trozos para que el
    archivo no contenga literales que parezcan secretos. La salida solo muestra el texto
    ya enmascarado. Devuelve 1 si algun caso falla.

    Con -Tuberia, ademas pasa todas las entradas por la tuberia de scripts/qa/evidencia.ps1
    (-Issue indicado, -GuardarTxt) y comprueba en el .txt generado que cada salida esperada
    esta y que ninguna entrada positiva sobrevive.

.EXAMPLE
    .\tests\qa\probar-enmascarado.ps1

.EXAMPLE
    .\tests\qa\probar-enmascarado.ps1 -Tuberia -Issue 139 -Paso 2

.EXAMPLE
    .\tests\qa\probar-enmascarado.ps1 -Enmascarador $env:TEMP\enmascarar-anterior.ps1
#>
param(
    [switch]$Tuberia,
    [int]$Issue = 139,
    [int]$Paso = 2,
    # Otro archivo que defina Hide-Sensitive, para comparar con una version anterior.
    [string]$Enmascarador
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
$raiz = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
if (-not $Enmascarador) { $Enmascarador = Join-Path $raiz 'scripts\qa\enmascarar.ps1' }
. $Enmascarador

$O = '[SECRETO-OCULTO]'
$C = '[correo-oculto]'
$aiza = 'AI' + 'za' + ('FakeKey0' * 4) + 'abc'
$sk = 'sk' + '-' + ('fake0' * 5)
$ghp = 'gh' + 'p_' + ('F4ke' * 9)
$pat = 'github' + '_pat_' + ('11FAKE0' * 4)
$slack = 'xo' + 'xb-' + '000-fake-0000-fake'
$aws = 'AK' + 'IA' + 'FAKE0FAKE0FAKE00'
$ya29 = 'ya' + '29.' + ('fake-0' * 5)
$g1 = '1/' + '/0' + ('fakeRefresh' * 3)
$jwt = 'ey' + 'J' + 'hbGciOiJIUzI1NiJ9.' + 'eyJzdWIiOiJmYWtlIn0.' + 'ZmFrZWZpcm1h'
$pem = ('-----BEGIN ' + 'PRIVATE KEY-----') + "`n" + 'RkFLRSBGQUtFIEZBS0U=' + "`n" + ('-----END ' + 'PRIVATE KEY-----')

function P([string]$nombre, [string]$entrada, [string]$esperado) {
    [pscustomobject]@{ Tipo = '+'; Nombre = $nombre; Entrada = $entrada; Esperado = $esperado }
}
function N([string]$nombre, [string]$entrada) {
    [pscustomobject]@{ Tipo = '-'; Nombre = $nombre; Entrada = $entrada; Esperado = $entrada }
}

$casos = @(
    # Huecos de #139
    (P 'PGPASSWORD en variable de entorno' 'PGPASSWORD=Fake-Clave-123 psql -U mail_reader' "PGPASSWORD=$O psql -U mail_reader"),
    (P 'PGPASSWORD con comillas y espacios' "docker exec -e PGPASSWORD='fake clave 1' mailhub-postgres-1" "docker exec -e PGPASSWORD='$O' mailhub-postgres-1"),
    (P 'URI postgresql con usuario y clave' 'postgresql://mail_app:FakeClave123@postgres:5432/mailhub' "postgresql://mail_app:$O@postgres:5432/mailhub"),
    (P 'URI postgres corta' 'postgres://u:p@h' "postgres://u:$O@h"),
    (P 'URI sin usuario' 'redis://:FakeRedis99@cache:6379/0' "redis://:$O@cache:6379/0"),
    (P 'URI https con clave' 'git clone https://fake.user:FakeClave99@git.example.test/repo.git' "git clone https://fake.user:$O@git.example.test/repo.git"),
    (P 'Authorization Basic' 'Authorization: Basic ZmFrZTpmYWtl' "Authorization: Basic $O"),
    (P 'Authorization Basic en JSON' '{"Authorization": "Basic ZmFrZTpmYWtl"}' "{`"Authorization`": `"Basic $O`"}"),
    (P 'Authorization con otro esquema' 'authorization=Digest FakeDigest1' "authorization=Digest $O"),
    (P 'Authorization sin esquema' 'Proxy-Authorization: FakeOpaque9' "Proxy-Authorization: $O"),
    (P 'Bearer suelto' 'curl -H Bearer fake.tok3n.x https://n8n.example.test' "curl -H Bearer $O https://n8n.example.test"),
    (P 'client_secret entre comillas con espacios' 'client_secret = "abc def ghi"' "client_secret = `"$O`""),
    (P 'refresh_token en JSON' '{"refresh_token": "fake-refresh-1", "expires_in": 3599}' "{`"refresh_token`": `"$O`", `"expires_in`": 3599}"),
    (P 'refresh_token en parametro de URL' 'POST /token?refresh_token=FakeRefresh1&grant_type=refresh_token' "POST /token?refresh_token=$O&grant_type=refresh_token"),
    (P 'access_token en parametro de URL' 'GET /me?access_token=FakeAccess1' "GET /me?access_token=$O"),
    (P 'N8N_ENCRYPTION_KEY con comillas' 'N8N_ENCRYPTION_KEY="fake key con espacios"' "N8N_ENCRYPTION_KEY=`"$O`""),
    (P 'Cabecera X-N8N-API-KEY' 'X-N8N-API-KEY: fakeApiKey123' "X-N8N-API-KEY: $O"),
    (P 'Opcion --password con espacio' 'n8n user-management:reset --password FakeClave7' "n8n user-management:reset --password $O"),
    (P 'Opcion --token entre comillas' 'gh auth login --token "fake token"' "gh auth login --token `"$O`""),
    (P 'curl -u usuario:clave' 'curl -u fake.user:FakeClave1 https://n8n.example.test' "curl -u fake.user:$O https://n8n.example.test"),
    (P 'Variable *_PWD' 'MYSQL_PWD=fake1' "MYSQL_PWD=$O"),
    (P 'Variable *PASSPHRASE' 'GPG_PASSPHRASE: fake-frase-1' "GPG_PASSPHRASE: $O"),
    (P 'Cookie de sesion' 'Set-Cookie: n8n-auth=FakeCookie123; Path=/; HttpOnly' "Set-Cookie: $O"),
    (P 'Token fine-grained de GitHub' "GH_VALOR $pat" "GH_VALOR $O"),
    (P 'Token de Slack' "valor $slack" "valor $O"),
    (P 'Clave de acceso de AWS' "valor $aws fin" "valor $O fin"),
    (P 'Access token de Google' "valor $ya29" "valor $O"),
    (P 'Refresh token de Google' "valor $g1" "valor $O"),
    (P 'demo@ con dominio real' 'demo@empresa-real.es' $C),
    # Regresion de los patrones que ya existian
    (P 'Clave de Google AI' "GEMINI $aiza" "GEMINI $O"),
    (P 'Clave sk-' "valor $sk" "valor $O"),
    (P 'Token de GitHub' "valor $ghp" "valor $O"),
    (P 'JWT' "valor $jwt" "valor $O"),
    (P 'Clave privada PEM' "clave $pem fin" "clave $O fin"),
    (P 'password: en YAML' 'password: fakepg' "password: $O"),
    (P 'POSTGRES_PASSWORD' 'POSTGRES_PASSWORD=fakepg' "POSTGRES_PASSWORD=$O"),
    (P 'Correo de dominio real' 'De: persona@empresa-real.es' "De: $C"),
    # Negativos: no debe cambiar nada
    (N 'PWD es el directorio actual' 'PWD=/home/node'),
    (N 'max_tokens y tokens por resumen' 'max_tokens=512 tokens_por_resumen: 897 eval rate: 25.1 tokens/s'),
    (N 'token_count' 'token_count=120'),
    (N 'password_policy' 'password_policy: strict'),
    (N 'secret_scanning' 'secret_scanning: enabled'),
    (N 'Bearer en prosa' 'Bearer authentication is required'),
    (N 'Authorization en prosa' 'La cabecera Authorization no se registra'),
    (N 'URL sin credenciales' 'http://localhost:5678/rest/workflows?limit=10'),
    (N 'host y puerto' 'postgres:5432 ollama:11434'),
    (N 'Correo de example.test' 'fake.cliente@example.test'),
    (N 'Cuenta demo del workflow 90' 'demo@gmail.com demo@outlook.com'),
    (N 'Hash sha256' 'sha256:3f7a9c2e1b0d4f6a8c5e7b9d1f3a5c7e9b1d3f5a7c9e1b3d5f7a9c1e3b5d7f9a'),
    (N 'Conteos' 'filas: 40, cuentas: 4, adjuntos: 0'),
    (N 'Opcion --pass-through' 'docker run --pass-through x'),
    (N 'Texto en castellano' 'contrasena incorrecta para mail_reader (codigo 28P01)'),
    (N 'Ya enmascarado' "password=$O Authorization: Basic $O"),
    # Varias lineas: ningun patron puede saltar a la linea siguiente
    (P 'Authorization sin esquema y otra linea' "Proxy-Authorization: FakeOpaque9`nsiguiente linea" "Proxy-Authorization: $O`nsiguiente linea"),
    (N 'Clave vacia y otra linea' "password:`nfilas: 40"),
    (N 'Authorization vacia y otra linea' "Authorization:`nBasic texto"),
    (N 'Bearer al final de linea' "Bearer`nabc123def"),
    (N '--password al final de linea' "--password`nsiguiente")
)

$fallos = 0
$i = 0
foreach ($c in $casos) {
    $i++
    $obtenido = Hide-Sensitive $c.Entrada
    if ($obtenido -ceq $c.Esperado) {
        '{0} [{1}] {2,2}. {3} | {4}' -f 'ok   ', $c.Tipo, $i, $c.Nombre, ($obtenido -replace "`n", ' \n ')
    } else {
        $fallos++
        '{0} [{1}] {2,2}. {3} | esperado: {4} | obtenido: {5}' -f 'FALLO', $c.Tipo, $i, $c.Nombre, $c.Esperado, $obtenido
    }
}
$pos = @($casos | Where-Object { $_.Tipo -eq '+' }).Count
$neg = @($casos | Where-Object { $_.Tipo -eq '-' }).Count
''
'Resultado: {0} casos ({1} positivos, {2} negativos), {3} fallos.' -f $casos.Count, $pos, $neg, $fallos

if ($Tuberia) {
    ''
    "Prueba por tuberia: evidencia.ps1 -Issue $Issue -Paso $Paso -GuardarTxt"
    $r = $casos | ForEach-Object { $_.Entrada } |
        & (Join-Path $raiz 'scripts\qa\evidencia.ps1') -Issue $Issue -Paso $Paso -Descripcion 'enmascarado-por-tuberia' `
            -Titulo 'entradas fake de tests/qa/probar-enmascarado.ps1 por la tuberia' -GuardarTxt
    $txt = [IO.File]::ReadAllText($r.Txt, (New-Object System.Text.UTF8Encoding $false))
    $fallosTuberia = 0
    foreach ($c in $casos) {
        if (-not $txt.Contains($c.Esperado)) {
            $fallosTuberia++
            "FALLO tuberia: falta la salida esperada de '$($c.Nombre)'"
        }
        if ($c.Tipo -eq '+' -and $txt.Contains($c.Entrada)) {
            $fallosTuberia++
            "FALLO tuberia: la entrada de '$($c.Nombre)' sigue sin enmascarar"
        }
    }
    'Tuberia: {0} salidas esperadas comprobadas en {1}, {2} fallos.' -f $casos.Count, (Split-Path -Leaf $r.Txt), $fallosTuberia
    $fallos += $fallosTuberia
}

if ($fallos -gt 0) { exit 1 }
exit 0
