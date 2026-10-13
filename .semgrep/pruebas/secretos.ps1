# Pruebas de .semgrep/mailhub/secretos.yml para PowerShell (semgrep --test; no se ejecuta). Valores inventados.
# ruleid: mailhub.credencial-en-powershell
$password = "Kq7vL2mpX9wR4z"
# ruleid: mailhub.credencial-en-powershell
$seguro = ConvertTo-SecureString "Kq7vL2mpX9wR4z" -AsPlainText -Force
# ok: mailhub.credencial-en-powershell
$password = $env:POSTGRES_PASSWORD
# ok: mailhub.credencial-en-powershell
$password = "prueba-fake-123"
