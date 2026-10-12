<#
.SYNOPSIS
    Prueba Hide-Sensitive (scripts/qa/enmascarar.ps1) con valores inventados.

.DESCRIPTION
    Cada caso positivo debe quedar exactamente como su salida esperada (el secreto
    sustituido por [SECRETO-OCULTO] y el resto intacto) y cada caso negativo sin cambios.
    Los tokens con formato de proveedor se construyen concatenando trozos para que el
    archivo no contenga literales que parezcan secretos. La salida solo muestra el texto
    ya enmascarado. Ademas mide entradas patologicas de 20 000 caracteres contra un tiempo
    maximo, para detectar retroceso catastrofico. Devuelve 1 si algun caso falla.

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
. (Join-Path $PSScriptRoot 'referencia\enmascarar-3bcd90b.ps1')
Set-Item function:Hide-Referencia (Get-Item function:Hide-Sensitive).ScriptBlock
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
# Limite documentado en docs/qa/estrategia-pruebas.md, seccion 10: fija la salida actual.
function L([string]$nombre, [string]$entrada, [string]$esperado) {
    [pscustomobject]@{ Tipo = 'L'; Nombre = $nombre; Entrada = $entrada; Esperado = $esperado }
}
$enieMin = [string][char]0xF1
$enieMay = [string][char]0xD1
$eAguda = [string][char]0xE9
$nbsp = [string][char]0xA0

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
    (N '--password al final de linea' "--password`nsiguiente"),
    # Casos limite de la validacion independiente del PR 233 (#256), en su orden
    (P 'QA01 Comillas simples y resto' "password='Fake uno' resto" "password='$O' resto"),
    (P 'QA02 JSON con espacio antes de :' '{"client_secret" : "Fake dos"}' "{`"client_secret`" : `"$O`"}"),
    (P 'QA03 Varias claves en una linea' 'PGPASSWORD=Fake3a POSTGRES_PASSWORD=Fake3b refresh_token=Fake3c ok' "PGPASSWORD=$O POSTGRES_PASSWORD=$O refresh_token=$O ok"),
    (P 'QA04 Dos URI en una linea' 'postgres://u1:Fake4a@h1 postgres://u2:Fake4b@h2' "postgres://u1:$O@h1 postgres://u2:$O@h2"),
    (P 'QA05 Dos Bearer en una linea' 'Bearer Fake.5a y Bearer Fake.5b' "Bearer $O y Bearer $O"),
    (P 'QA06 Clave con tabulador' "password:`tFake6 fin" "password:`t$O fin"),
    (P 'QA07 Authorization Bearer y otra linea' "Authorization: Bearer Fake.7`nSiguiente intacta" "Authorization: Bearer $O`nSiguiente intacta"),
    (N 'QA08 Clave vacia no se come la linea' "password: `nfilas: 40"),
    (N 'QA09 Rutas y SQL de la guia' 'SELECT e.account, count(DISTINCT e.id) FROM mail.emails e LEFT JOIN LATERAL unnest(e.tags) t ON true GROUP BY 1;'),
    (N 'QA10 Subdominio de example.test' 'soporte@sub.example.test'),
    (N 'QA11 Cuentas demo del 90' 'demo@gmail.com demo@outlook.com'),
    (L 'QA12 Sin comillas con espacios (YAML)' 'POSTGRES_PASSWORD: Fake12 pg con espacios' "POSTGRES_PASSWORD: $O pg con espacios"),
    (L 'QA13 docker inspect Env con espacios' '"Env": ["POSTGRES_PASSWORD=Fake13 pg uno"]' "`"Env`": [`"POSTGRES_PASSWORD=$O pg uno`"]"),
    (L 'QA14 Cadena .NET con espacio' 'Host=postgres;Username=mail_app;Password=Fake Pass 21;' "Host=postgres;Username=mail_app;Password=$O Pass 21;"),
    (L 'QA15 dedupe_key se oculta de mas' 'dedupe_key: gmail-fake-15' "dedupe_key: $O"),
    (P 'QA16 demo@gmail con sufijo de dominio' 'demo@gmail.com.invalid' $C),
    (P 'QA17 demo@outlook con sufijo de dominio' 'demo@outlook.com.invalid' $C),
    (P 'QA18 Dominio que empieza por example.com.' 'alguien@example.com.invalid' $C),
    (P 'QA19 URI con / en la clave sin codificar' 'postgres://u:Fake/Cl19@h:5432/db' "postgres://u:$O@h:5432/db"),
    (P 'QA20 URI con @ en la clave sin codificar' 'postgres://u:Fake@Cl20@h:5432/db' "postgres://u:$O@h:5432/db"),
    (P 'QA21 Comilla de apertura sin cierre' 'password="FakeSinCierre24' "password=`"$O"),
    (P 'QA22 Comilla escapada en JSON' '{"client_secret":"Fake\"Esc25"}' "{`"client_secret`":`"$O`"}"),
    (P 'QA23 Valor sin comillas con coma' 'PGPASSWORD=Fake,Coma22 psql' "PGPASSWORD=$O psql"),
    (P 'QA24 Valor sin comillas con punto y coma' 'PGPASSWORD=Fake;Pyc23 psql' "PGPASSWORD=$O psql"),
    (P 'QA25 Clave en castellano contrasena con enie' "contrase${enieMin}a=FakeEs15" "contrase${enieMin}a=$O"),
    # Casos propios de #256
    (N 'demo@gmail.com con punto final' 'Escribe a demo@gmail.com.'),
    (N 'demo@outlook.com con coma' 'Escribe a demo@outlook.com, gracias'),
    (N 'example.test con punto final' 'Contacto: fake@sub.example.test.'),
    (P 'demo@ en subdominio de gmail' 'demo@mail.gmail.com' $C),
    (P 'example.org con sufijo' 'x@example.org.invalid' $C),
    (P 'example.test con guion detras' 'x@example.test-real.invalid' $C),
    (N 'URL con puerto y @ en la consulta' 'http://localhost:5678/rest/users?email=fake@example.test'),
    (P 'URI con @ en la ruta' 'https://u:FakeNpm1@registry.example.test/@scope/pkg' "https://u:$O@registry.example.test/@scope/pkg"),
    (P 'URI dentro de JSON con otro @' '{"a":"postgres://u:Fake2@h","b":"x@example.test"}' "{`"a`":`"postgres://u:$O@h`",`"b`":`"x@example.test`"}"),
    (P 'URI con / y @ en la clave' 'postgresql://mail_app:Fa/ke@Cl+3=@postgres:5432/mailhub' "postgresql://mail_app:$O@postgres:5432/mailhub"),
    (P 'Cadena .NET con punto y coma' 'Host=postgres;Username=mail_app;Password=FakeNet1;Database=mailhub' "Host=postgres;Username=mail_app;Password=$O;Database=mailhub"),
    (P 'YAML en linea con coma' '{password: FakeY1, user: x}' "{password: $O, user: x}"),
    (P 'JSON sin comillas en el valor' '{"expires_in":3599,"token":Fake9,"x":1}' "{`"expires_in`":3599,`"token`":$O,`"x`":1}"),
    (P 'Comilla simple sin cierre' "token='FakeAbierta1 resto" "token='$O"),
    (P 'Comilla sin cierre no salta de linea' "password=`"FakeAb2`nsiguiente" "password=`"$O`nsiguiente"),
    (P 'JSON con barra invertida al final' '{"password":"Fake\\","x":1}' "{`"password`":`"$O`",`"x`":1}"),
    (P 'CONTRASENA en mayusculas' "MI_CONTRASE${enieMay}A=FakeEs2" "MI_CONTRASE${enieMay}A=$O"),
    (P 'contrasena sin tilde' 'contrasena=FakeEs3' "contrasena=$O"),
    (P 'contrasena como clave JSON' "{`"contrase${enieMin}a`": `"Fake es 4`"}" "{`"contrase${enieMin}a`": `"$O`"}"),
    (L 'contrasena: sin comillas no se oculta' "contrase${enieMin}a: FakeEs5" "contrase${enieMin}a: FakeEs5"),
    (L 'Clave de URI con forma de puerto' 'postgres://u:123/abc@h' 'postgres://u:123/abc@h'),
    (L 'Valor cortado antes de otra clave' 'PGPASSWORD=Fake;Modo=x' "PGPASSWORD=$O;Modo=x"),
    (N 'clave en prosa' 'Dato clave: el resumen por cuenta'),
    (N 'contrasena en prosa' "La contrase${enieMin}a no se registra"),
    (N 'contrasena: en prosa de la guia' "PDF o ZIP con contrase${enieMin}a: nunca se intenta abrir"),
    (N 'JSON de workflow sin secretos' '{"authentication": "oAuth2", "options": {}, "url": "http://ollama:11434/api/chat"}'),
    (N 'Ruta de Windows' 'C:\Code\Davi\Integrator\evidencias\139\x.txt'),
    # Revalidacion independiente de #256
    (P 'U14 URI con comilla simple en la clave' "postgres://u:Fa'ke39@h/db" "postgres://u:$O@h/db"),
    (L 'U13 URI con @ y / en la clave' 'postgres://u:Fa@ke/x38@h/db' "postgres://u:$O@ke/x38@h/db"),
    (P 'V13 Valor sin comillas con &' 'POSTGRES_PASSWORD=Fake&Amp47' "POSTGRES_PASSWORD=$O"),
    (P 'V14 Valor sin comillas con comilla interior' 'password=Fa"ke48' "password=$O"),
    # Casos propios de la revalidacion
    (P 'URI entre comillas simples' "'postgres://u:FakeQ1@h/db'" "'postgres://u:$O@h/db'"),
    (P 'URI con credenciales y correo en la ruta' 'https://u:FakeP1@n8n.example.test/rest/users/fake@example.test' "https://u:$O@n8n.example.test/rest/users/fake@example.test"),
    (P 'access_token seguido de otro parametro' 'GET /me?access_token=Fake&Amp2&state=xyz' "GET /me?access_token=$O&state=xyz"),
    (P 'Variable entre comillas dobles en un comando' 'echo "PGPASSWORD=FakeEcho1" psql' "echo `"PGPASSWORD=$O`" psql"),
    (P 'Env compacto de docker inspect' '["POSTGRES_PASSWORD=FakeEnv1","POSTGRES_USER=mail_app"]' "[`"POSTGRES_PASSWORD=$O`",`"POSTGRES_USER=mail_app`"]"),
    (P 'Valor dentro de un objeto JSON' '{"env":"PASSWORD=FakeObj1"}' "{`"env`":`"PASSWORD=$O`"}"),
    (P 'Comilla simple interior' "token=Fa'ke49 fin" "token=$O fin"),
    (P 'Comilla tras [ en codigo PowerShell' "password = `$cfg['MAIL_APP_PASSWORD']; ssl = 'disable'" "password = $O'MAIL_APP_PASSWORD']; ssl = 'disable'"),
    (P 'Clave de URI de 256 caracteres' ('postgres://u:' + ('F' * 256) + '@h/db') "postgres://u:$O@h/db"),
    (L 'Clave de URI de 257 caracteres no se oculta' ('postgres://u:' + ('F' * 257) + '@h/db') ('postgres://u:' + ('F' * 257) + '@h/db')),
    # Segunda revalidacion de #256
    (P 'W03 URI con comilla doble en la clave' 'postgres://u:Fa"ke63@h/db' "postgres://u:$O@h/db"),
    (P 'W04 URI con \" en la clave dentro de JSON' '{"url":"postgres://u:Fa\"ke65@h/db"}' "{`"url`":`"postgres://u:$O@h/db`"}"),
    (P 'W05 URI con < en la clave' 'postgres://u:Fa<ke64@h/db' "postgres://u:$O@h/db"),
    (P 'URI entre comillas dobles' '"postgres://u:FakeD1@h/db"' "`"postgres://u:$O@h/db`""),
    (P 'URI con @ final sin host valido' 'postgres://u:FakeH1@h@' "postgres://u:$O@h@"),
    (N 'URL con puerto entre comillas y correo detras' '{"url":"http://localhost:5678","mail":"a@example.test"}'),
    (P 'Q13 Comilla escapada en valor sin comillas' '"PGPASSWORD=Fa\"ke60 psql"' "`"PGPASSWORD=$O psql`""),
    (L 'Q10 Comilla interior con simbolo detras' 'password=Fa"-ke51' "password=$O`"-ke51"),
    (L 'Q11 Comilla interior con simbolo delante' 'password=!"Fake52' "password=$O`"Fake52"),
    (L 'Q12 Dos comillas simples interiores' "password=Fa''ke53" "password=$O''ke53"),
    (P 'URI con cifras y comilla en la clave' 'postgres://u:12"ab@h/db' "postgres://u:$O@h/db"),
    (L 'URI sin @ seguida de un correo en JSON' '{"url":"http://u:x","b":"c@example.test"}' "{`"url`":`"http://u:$O@example.test`"}"),
    (L 'K11 x-access-token en una URI' 'https://x-access-token:FakeTok1@git.example.test/r.git' "https://x-access-token:$O"),
    # #288: clave y valor en JSON escapado (una ejecucion de n8n guardada como cadena, un jsonBody)
    (P 'B01 password en JSON escapado' '{"a":"{\"password\":\"Fake24\"}"}' ('{"a":"{\"password\":\"' + $O + '\"}"}')),
    (P 'B02 client_secret en JSON escapado' '"{\"client_secret\":\"Fake25\",\"user\":\"u\"}"' ('"{\"client_secret\":\"' + $O + '\",\"user\":\"u\"}"')),
    (P 'B03 authorization Basic en JSON escapado' '{"h":"{\"authorization\":\"Basic RmFrZTI2\"}"}' ('{"h":"{\"authorization\":\"Basic ' + $O + '\"}"}')),
    (P 'B04 x-n8n-api-key en JSON escapado' '{"h":"{\"x-n8n-api-key\":\"Fake27abc\"}"}' ('{"h":"{\"x-n8n-api-key\":\"' + $O + '\"}"}')),
    (P 'JSON escapado dos veces' '{"a":"{\"b\":\"{\\\"password\\\":\\\"Fake28\\\"}\"}"}' ('{"a":"{\"b\":\"{\\\"password\\\":\\\"' + $O + '\\\"}\"}"}')),
    (P 'JSON escapado con espacios en el valor' '{"a":"{\"client_secret\":\"Fake con espacios 30\"}"}' ('{"a":"{\"client_secret\":\"' + $O + '\"}"}')),
    (P 'JSON escapado con comilla escapada en el valor' '{"a":"{\"password\":\"Fa\\\"ke31\"}"}' ('{"a":"{\"password\":\"' + $O + '\"}"}')),
    (P 'JSON escapado sin comilla de cierre' '"{\"password\":\"Fake32' ('"{\"password\":\"' + $O)),
    (P 'Authorization Bearer en JSON escapado dos veces' '{"a":"{\\\"Authorization\\\":\\\"Bearer Fake.33\\\"}"}' ('{"a":"{\\\"Authorization\\\":\\\"Bearer ' + $O + '\\\"}"}')),
    (P 'contrasena como clave en JSON escapado' ('{\"contrase' + $enieMin + 'a\":\"Fake es 34\"}') ('{\"contrase' + $enieMin + 'a\":\"' + $O + '\"}')),
    (P 'refresh_token y otro campo en JSON escapado' '{"b":"{\"refresh_token\":\"Fake35\",\"expires_in\":3599}"}' ('{"b":"{\"refresh_token\":\"' + $O + '\",\"expires_in\":3599}"}')),
    (N 'JSON escapado sin secretos' '{"a":"{\"tokens_por_resumen\":897,\"password_policy\":\"strict\",\"url\":\"http://ollama:11434/api/chat\"}"}'),
    (N 'Authorization en prosa dentro de JSON escapado' '{"a":"{\"nota\":\"La cabecera Authorization no se registra\"}"}'),
    # #288: comilla interior junto a una letra no ASCII y espacio no separable en una URI
    (P 'B06 Comilla interior tras una letra no ASCII' "PGPASSWORD=X${eAguda}'Fake psql" "PGPASSWORD=$O psql"),
    (P 'Comilla interior antes de una letra no ASCII' "password=Fa`"${eAguda}ke36 fin" "password=$O fin"),
    (L 'B05 URI con espacio no separable en la clave' "postgres://u:Fa${nbsp}ke7@h/db" "postgres://u:Fa${nbsp}ke7@h/db")
)

# Prueba diferencial con 3bcd90b (tests/qa/referencia): cada caracter ASCII imprimible dentro
# de la clave de una URI, suelta, en JSON escapado y detras de una cifra (por la regla del
# puerto). Si la referencia ocultaba algo, la version actual debe ocultar la clave entera.
$diferencial = foreach ($codigo in 0x20..0x7E) {
    $ch = [string][char]$codigo
    if ($ch -eq '"') { $json = '\"' } elseif ($ch -eq '\') { $json = '\\' } else { $json = $ch }
    [pscustomobject]@{ Car = $ch; Forma = 'suelta'; Entrada = "postgres://u:Fa${ch}ke@h/db"; Oculta = "postgres://u:$O@h/db" }
    [pscustomobject]@{ Car = $ch; Forma = 'JSON'; Entrada = "{`"url`":`"postgres://u:Fa${json}ke@h/db`"}"; Oculta = "{`"url`":`"postgres://u:$O@h/db`"}" }
    [pscustomobject]@{ Car = $ch; Forma = 'tras cifra'; Entrada = "postgres://u:12${ch}ke@h/db"; Oculta = "postgres://u:$O@h/db" }
}

# Entradas patologicas de 20 000 caracteres: cada una debe tardar menos de $maxMs.
# Con cuantificadores sin acotar, 'p://', 'a.' o 'a-' repetidos tardaban de 3 a 10 s.
$maxMs = 1000
$n = 20000
$patologicas = [ordered]@{
    "'p://' repetido"     = ('p://' * ($n / 4))
    "'p://u:' repetido"   = ('p://u:' * ($n / 6))
    "'a.' repetido"       = ('a.' * ($n / 2))
    "'a-' repetido"       = ('a-' * ($n / 2))
    "'a@' repetido"       = ('a@' * ($n / 2))
    "URI con 'p@' repetido" = ('postgres://u:' + ('p@' * ($n / 2)))
    "'token=a,' repetido" = ('token=a,' * ($n / 8))
    'Comilla escapada repetida' = ('password="' + ('\"' * ($n / 2)))
    "'x@example.' repetido" = ('x@example.' * ($n / 10))
    "'a' repetido"        = ('a' * $n)
    'Valor escapado sin cierre' = ('password\":\"' + ('\\\"' * ($n / 4)))
    "'\`"password\`":' repetido" = ('\"password\":' * ($n / 13))
}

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
$lim = @($casos | Where-Object { $_.Tipo -eq 'L' }).Count
''
'Resultado: {0} casos ({1} positivos, {2} negativos, {3} limites documentados), {4} fallos.' -f $casos.Count, $pos, $neg, $lim, $fallos

''
"Rendimiento: $($patologicas.Count) entradas de unos $n caracteres, maximo $maxMs ms cada una"
$fallosTiempo = 0
foreach ($k in $patologicas.Keys) {
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $null = Hide-Sensitive $patologicas[$k]
    $sw.Stop()
    $ms = $sw.ElapsedMilliseconds
    if ($ms -lt $maxMs) { $estado = 'ok   ' } else { $estado = 'FALLO'; $fallosTiempo++ }
    '{0} {1,-28} {2,6} car. {3,6} ms' -f $estado, $k, $patologicas[$k].Length, $ms
}
'Rendimiento: {0} entradas, {1} fallos.' -f $patologicas.Count, $fallosTiempo
$fallos += $fallosTiempo

''
"Diferencial con 3bcd90b: $(@($diferencial).Count) entradas (caracteres 0x20 a 0x7E, suelta, en JSON y tras cifra)"
$regresiones = 0
$refOculta = 0
$actOculta = 0
$sinOcultar = @()
foreach ($d in $diferencial) {
    $r = Hide-Referencia $d.Entrada
    $a = Hide-Sensitive $d.Entrada
    if ($r -ceq $d.Oculta) { $refOculta++ }
    if ($a -ceq $d.Oculta) { $actOculta++ } else { $sinOcultar += "'{0}' {1}" -f $d.Car, $d.Forma }
    # Si la referencia oculto algo, la version actual debe ocultar la clave entera.
    if ($r -cne $d.Entrada -and $a -cne $d.Oculta) {
        $regresiones++
        "FALLO diferencial '{0}' {1} | actual: {2} | referencia: {3}" -f $d.Car, $d.Forma, $a, $r
    }
}
'Diferencial: clave entera oculta con 3bcd90b en {0}, con la version actual en {1}; regresiones: {2}.' -f $refOculta, $actOculta, $regresiones
'Diferencial: sin ocultar entera con la version actual: {0}' -f ($sinOcultar -join ', ')
$fallos += $regresiones

if ($Tuberia) {
    ''
    "Prueba por tuberia: evidencia.ps1 -Issue $Issue -Paso $Paso -GuardarTxt"
    $r = $casos | ForEach-Object { $_.Entrada } |
        & (Join-Path $raiz 'scripts\qa\evidencia.ps1') -Issue $Issue -Paso $Paso -Descripcion 'enmascarado-por-tuberia' `
            -Titulo 'entradas fake de tests/qa/probar-enmascarado.ps1 por la tuberia' -GuardarTxt
    $txt = [IO.File]::ReadAllText($r.Txt, (New-Object System.Text.UTF8Encoding $false))
    $fallosTuberia = 0
    foreach ($c in $casos) {
        # evidencia.ps1 sustituye cada tabulador por cuatro espacios.
        if (-not $txt.Contains(($c.Esperado -replace "`t", '    '))) {
            $fallosTuberia++
            "FALLO tuberia: falta la salida esperada de '$($c.Nombre)'"
        }
        if ($c.Esperado -cne $c.Entrada -and $txt.Contains($c.Entrada)) {
            $fallosTuberia++
            "FALLO tuberia: la entrada de '$($c.Nombre)' sigue sin enmascarar"
        }
    }
    'Tuberia: {0} salidas esperadas comprobadas en {1}, {2} fallos.' -f $casos.Count, (Split-Path -Leaf $r.Txt), $fallosTuberia
    $fallos += $fallosTuberia
}

if ($fallos -gt 0) { exit 1 }
exit 0
