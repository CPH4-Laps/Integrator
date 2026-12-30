# mailhub-brain v1

API HTTP local de **solo lectura** para que third-brain lea mailhub. Distinta del panel (`5680`) y del MCP (`5678`).

- Base: `http://127.0.0.1:5690`
- Prefijo `/v1`, JSON UTF-8, fechas ISO 8601 UTC
- Auth: `Authorization: Bearer` (token fuera de git)
- Cuerpos apagados por defecto (`body_enabled=false`)
- Borrado apagado: `/v1/delete-candidates` siempre `executable: false`
- Rol Postgres `mail_brain` (migracion 069): solo `EXECUTE` de funciones `brain.*`

Arranque (PowerShell 5.1), desde la raiz del repo, **despues** de aplicar la 069:

```powershell
.\scripts\brain.ps1 -Preparar
.\scripts\brain.ps1 -Arrancar
.\scripts\brain.ps1 -Parar
```

`-Preparar` escribe `C:\Code\Davi\mailhub-brain\config.json` (token y clave de BD). No subas ese archivo a git.

Contrato OpenAPI (sin token): [`openapi/mailhub-brain-v1.yaml`](../openapi/mailhub-brain-v1.yaml).

El servicio no reinicia n8n, el panel ni Postgres. No importa workflows ni aplica la migracion 068.
