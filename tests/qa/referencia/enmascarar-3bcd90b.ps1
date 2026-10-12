# Copia literal de scripts/qa/enmascarar.ps1 en el commit 3bcd90b, anterior a #256. La carga
# tests/qa/probar-enmascarado.ps1 como referencia de la prueba diferencial: no la modifiques.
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
        if ($v.Length -ge 2 -and ($v[0] -eq '"' -or $v[0] -eq "'") -and $v[$v.Length - 1] -eq $v[0]) { $q = [string]$v[0] }
        $m.Groups[1].Value + $q + '[SECRETO-OCULTO]' + $q
    }
    $valor = '("[^"\r\n]*"|''[^''\r\n]*''|[^\s"'',;&]+)'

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
    $t = [regex]::Replace($t, '(?i)(\b[a-z][a-z0-9+.\-]*://[^\s:/?#@]*:)[^\s/?#@]+(?=@)', ('$1' + $o))
    # Cabecera Authorization con cualquier esquema (Basic, Bearer, Digest, token...).
    $t = [regex]::Replace($t,
        '(?i)(\b(?:proxy-)?authorization["'']?[ \t]*[:=][ \t]*["'']?(?:[a-z][a-z0-9_\-]*[ \t]+)?)[^\s"'',;]+',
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
    $claves = '[a-z0-9_]*(?:password|passwd|passphrase|secret)|[a-z0-9_]*_(?:key|token|pwd)|(?:[a-z0-9]+-)*api-key|api_?key|token|access_token|refresh_token|id_token|auth_token|client_secret|n8n_encryption_key|private_key'
    $t = [regex]::Replace($t, ('(?i)(\b(?:' + $claves + ')["'']?[ \t]*[:=][ \t]*)' + $valor), $conComillas)
    $t = [regex]::Replace($t, '(?im)(\b(?:set-)?cookie[ \t]*:[ \t]*)[^\r\n]+', ('$1' + $o))

    $t = [regex]::Replace($t,
        '(?i)(?<![A-Z0-9._%+\-])(?!demo@(?:gmail|outlook)\.com\b)[A-Z0-9._%+\-]+@(?!(?:[A-Z0-9\-]+\.)*example\.(?:test|com|org|net)\b)[A-Z0-9\-]+(?:\.[A-Z0-9\-]+)*\.[A-Z]{2,}\b',
        '[correo-oculto]')
    return $t
}
