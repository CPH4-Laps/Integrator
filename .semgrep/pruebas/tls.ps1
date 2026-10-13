# Pruebas de .semgrep/mailhub/tls.yml para PowerShell (semgrep --test; no se ejecuta).
# ruleid: mailhub.tls-sin-verificar-scripts
Invoke-RestMethod -Uri https://n8n.example.test -SkipCertificateCheck
# ruleid: mailhub.tls-sin-verificar-scripts
[System.Net.ServicePointManager]::ServerCertificateValidationCallback = { $true }
# ruleid: mailhub.tls-sin-verificar-scripts
curl.exe -k https://n8n.example.test/healthz
# ok: mailhub.tls-sin-verificar-scripts
Invoke-RestMethod -Uri https://n8n.example.test
