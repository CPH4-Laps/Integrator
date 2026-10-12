<#
.SYNOPSIS
    Hide-Sensitive: enmascara secretos y direcciones de correo que no son de ejemplo.

.DESCRIPTION
    Lo carga scripts/qa/evidencia.ps1 antes de generar cada evidencia y lo prueba
    tests/qa/probar-enmascarado.ps1. Los secretos se sustituyen por [SECRETO-OCULTO]
    (conservando la clave, el usuario de una URI y las comillas) y los correos fuera de
    example.test/com/org/net y de demo@gmail.com/demo@outlook.com por [correo-oculto].
    Es una red de seguridad: la evidencia se revisa igualmente antes de commitearla.
#>

function Hide-Sensitive([string]$t) {
    if (-not $t) { return $t }
    $o = '[SECRETO-OCULTO]'
    $conComillas = {
        param($m)
        $v = $m.Groups[2].Value
        $q = ''
        $cierre = ''
        $apertura = [regex]::Match($v, '^\\{0,3}["'']')
        if ($apertura.Success) {
            $q = $apertura.Value
            if ($v.Length -gt $q.Length -and $v.EndsWith($q)) { $cierre = $q }
        }
        $m.Groups[1].Value + $q + '[SECRETO-OCULTO]' + $cierre
    }
    # Por orden: comillas escapadas de JSON dentro de una cadena (\"x\" o \\\"x\\\", hasta la misma
    # comilla escapada sin otra \ delante; sin cierre, hasta el final de la linea), comillas dobles
    # (admite \"), comillas simples, sin comillas y comilla sin cierre hasta el final de la linea.
    # Sin comillas, el valor sigue tras , ; o & salvo que empiece otra clave (Host=h;Password=x,
    # ?access_token=x&state=y) y tras una comilla interior entre letras (tambien no ASCII) o cifras
    # (Fa"ke, Xe'Fake) o escapada (Fa\"ke), no tras una que cierre algo ("PGPASSWORD=x",
    # ["A=x","B=y"]) ni en codigo como $cfg['X'].
    $valor = '((?<bs>\\{1,3})"[^\r\n]*?(?<!\\)\k<bs>"|\\{1,3}"[^\r\n]*|"(?:[^"\\\r\n]|\\.)*"|''[^''\r\n]*''|[^\s"'',;&]+(?:(?:[,;&](?![A-Za-z_][\w.\-]*[ \t]*[:=])|(?<=[\p{L}\p{N}\\])["''](?=[\p{L}\p{N}]))[^\s"'',;&]+)*|"[^\r\n]*|''[^\r\n]*)'

    $t = [regex]::Replace($t, '-----BEGIN [A-Z ]+-----[\s\S]*?(-----END [A-Z ]+-----|\z)', $o)
    $t = [regex]::Replace($t, 'AIza[0-9A-Za-z_\-]{20,}', $o)
    $t = [regex]::Replace($t, '\bsk-[0-9A-Za-z_\-]{16,}', $o)
    $t = [regex]::Replace($t, '\bgh[pousr]_[0-9A-Za-z]{20,}', $o)
    $t = [regex]::Replace($t, '\bgithub_pat_[0-9A-Za-z_]{20,}', $o)
    $t = [regex]::Replace($t, '\bxox[abposr]-[0-9A-Za-z\-]{10,}', $o)
    $t = [regex]::Replace($t, '\b(?:AKIA|ASIA)[0-9A-Z]{16}\b', $o)
    $t = [regex]::Replace($t, '\bya29\.[0-9A-Za-z_\-]{20,}', $o)
    $t = [regex]::Replace($t, '\b1//0[0-9A-Za-z_\-]{20,}', $o)
    $t = [regex]::Replace($t, '\beyJ[0-9A-Za-z_\-]{10,}\.[0-9A-Za-z_\-]{10,}\.[0-9A-Za-z_\-]+', $o)

    # Contrasena dentro de una URI (postgresql://usuario:clave@host): se conserva el usuario.
    # La clave admite cualquier caracter salvo espacios (/ @ comillas \" < >...): llega hasta la
    # primera @ seguida de un host que termina en / ? # espacio, comilla, < > o fin. Si no hay
    # ninguna, se usa la regla anterior (todo lo que no sea / ? # @ hasta una @), asi que nunca
    # oculta menos que ella. Si tras "usuario:" hay 1 a 5 cifras y / ? # espacio, fin o una
    # comilla, < o > no seguida de letra o cifra, es un puerto (http://localhost:5678/x?correo=a@b,
    # "http://localhost:5678","mail":"a@b") y no se toca; u:12"ab@h si se oculta. Los
    # cuantificadores acotados evitan el retroceso cuadratico con entradas como 'p://' repetido.
    $t = [regex]::Replace($t,
        '(?i)(\b[a-z][a-z0-9+.\-]{0,31}://[^\s:/?#@]{0,256}:)(?!\d{1,5}(?:[/?#\s]|$|["''<>](?![A-Za-z0-9])))(?:\S{1,256}?(?=@[^\s/?#@"''<>]{1,255}(?:[/?#\s"''<>]|$))|[^\s/?#@]{1,256}(?=@))',
        ('$1' + $o))
    # Cabecera Authorization con cualquier esquema (Basic, Bearer, Digest, token...), tambien en
    # JSON escapado (\"authorization\":\"Basic x\"): el valor no se come la \ de la comilla de cierre.
    $t = [regex]::Replace($t,
        '(?i)(\b(?:proxy-)?authorization(?:\\{0,3}["''])?[ \t]*[:=][ \t]*(?:\\{0,3}["''])?(?:[a-z][a-z0-9_\-]*[ \t]+)?)(?:[^\s"'',;\\]|\\(?!\\*["'']))+',
        ('$1' + $o))
    # Bearer suelto; exige un digito o un simbolo para no ocultar prosa ("Bearer authentication").
    $t = [regex]::Replace($t,
        '(?i)(\bbearer[ \t]+)(?=[A-Za-z0-9._~+/=\-]*[0-9._~+/=\-])[A-Za-z0-9._~+/=\-]{6,}',
        ('$1' + $o))
    # curl -u usuario:clave
    $t = [regex]::Replace($t, '(?i)((?:^|\s)(?:-u|--user|--proxy-user)[ \t]+["'']?[^\s:"'']*:)[^\s"'']+', ('$1' + $o))
    # Opciones de linea de comandos con el valor separado por espacio (--password clave).
    $t = [regex]::Replace($t,
        ('(?i)((?:^|\s)--?(?:password|passwd|pass|token|secret|client[-_]secret|api[-_]?key|access[-_]token|refresh[-_]token|encryption[-_]key)[ \t]+)(?!-)' + $valor),
        $conComillas)
    # clave=valor, clave: valor y "clave": "valor" (PGPASSWORD, *_PASSWORD, *_KEY, *_TOKEN, *SECRET...).
    # Un valor entre comillas se oculta completo aunque tenga espacios. Los separadores son
    # [ \t] y no \s para que una clave vacia no oculte la primera palabra de la linea siguiente.
    # Tras la clave se admite su comilla de cierre escapada en JSON dentro de una cadena (\" o \\\").
    $claves = '[a-z0-9_]*(?:password|passwd|passphrase|secret)|[a-z0-9_]*_(?:key|token|pwd)|(?:[a-z0-9]+-){0,8}api-key|api_?key|token|access_token|refresh_token|id_token|auth_token|client_secret|n8n_encryption_key|private_key'
    $t = [regex]::Replace($t, ('(?i)(\b(?:' + $claves + ')(?:\\{0,3}["''])?[ \t]*[:=][ \t]*)' + $valor), $conComillas)
    # contrasena (con o sin enie): solo con = o con la clave entre comillas, porque
    # "contrasena: nunca se abre" es prosa habitual en las guias.
    $t = [regex]::Replace($t,
        ('(?i)(\b[a-z0-9_]*contrase(?:\u00f1|n)a[ \t]*=[ \t]*|["'']contrase(?:\u00f1|n)a\\{0,3}["''][ \t]*:[ \t]*)' + $valor),
        $conComillas)
    $t = [regex]::Replace($t, '(?im)(\b(?:set-)?cookie[ \t]*:[ \t]*)[^\r\n]+', ('$1' + $o))

    # Las excepciones exigen que el dominio termine ahi (se admite un punto final de frase):
    # demo@gmail.com.invalid o fake@example.com.invalid se ocultan.
    $t = [regex]::Replace($t,
        '(?i)(?<![A-Z0-9._%+\-])(?!demo@(?:gmail|outlook)\.com(?!\.?[A-Z0-9\-]))[A-Z0-9._%+\-]+@(?!(?:[A-Z0-9\-]+\.)*example\.(?:test|com|org|net)(?!\.?[A-Z0-9\-]))[A-Z0-9\-]+(?:\.[A-Z0-9\-]+)*\.[A-Z]{2,}\b',
        '[correo-oculto]')
    return $t
}
