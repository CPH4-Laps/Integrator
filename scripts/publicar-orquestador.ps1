<#
.SYNOPSIS
  Publica 13 Orquestador de lotes (mhOrquestaLote13) solo si clamav-rest responde (#65).

.DESCRIPTION
  Publicar 13 activa su schedule de 15 minutos, que llama a 09. Sin el perfil av levantado, 09 anotaria el
  antivirus caido en cada lote y crearia la alerta antivirus_no_disponible cada hora, asi que antes de publicar
  pregunta desde el contenedor de n8n a GET http://clamav-rest:8080/api/v1/version.
    - Responde (HTTP 200 y success true): publica 13.
    - No responde: avisa de que 13 queda SIN PUBLICAR y termina sin error (bootstrap.ps1 sigue). Nunca lo
      despublica: si ya estaba publicado, sigue publicado.
  Si clamav-rest existe pero aun esta arrancando, reintenta hasta -EsperaSeg segundos. Si el nombre no resuelve
  (perfil av sin levantar), no espera.
  Lo llama publicar-workflows.ps1 (desde bootstrap.ps1 e importar-workflow.ps1) tras publicar el resto, antes de
  reiniciar n8n. Si lo ejecutas a mano, reinicia n8n despues (docker compose restart n8n) para que el schedule arranque.

.PARAMETER EsperaSeg
  Segundos maximos esperando a que clamav-rest responda (0 a 300; por defecto 60).

.PARAMETER Container
  Nombre de un contenedor de n8n (docker exec) en lugar del servicio n8n de docker compose. Para pruebas.
#>
param(
    [ValidateRange(0, 300)][int]$EsperaSeg = 60,
    [string]$Container
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$id = 'mhOrquestaLote13'

function Invoke-N8n([string[]]$Cmd) {
    # Con Stop, PowerShell 5.1 convierte en error la primera linea de stderr del comando nativo.
    $ErrorActionPreference = 'Continue'
    if ($Container) {
        $out = & docker exec $Container @Cmd 2>&1
    } else {
        Push-Location $root
        try { $out = & docker compose exec -T n8n @Cmd 2>&1 } finally { Pop-Location }
    }
    [pscustomobject]@{ Code = $LASTEXITCODE; Out = ("$($out -join ' ')").Trim() }
}

# Sale con 0 si responde; con 2 si el nombre no resuelve (no tiene sentido esperar); con 1 en otro caso. El nombre se
# resuelve antes del fetch: si el DNS de Docker tarda en decir que no existe, el timeout del fetch no lo tapa.
$js = "require('dns').promises.lookup('clamav-rest')" +
    ".then(()=>fetch('http://clamav-rest:8080/api/v1/version',{signal:AbortSignal.timeout(5000)}))" +
    ".then(r=>r.json().then(j=>{const ok=r.status===200&&j&&j.success===true;" +
    "console.log(ok?String((j.data&&j.data.version)||'version desconocida').trim():'HTTP '+r.status);process.exit(ok?0:1)}))" +
    ".catch(e=>{const c=(typeof e.code==='string'&&e.code)||(e.cause&&e.cause.code)||e.name||'error';console.log(c);" +
    "process.exit(c==='ENOTFOUND'||c==='EAI_AGAIN'?2:1)})"

$deadline = (Get-Date).AddSeconds($EsperaSeg)
do {
    $r = Invoke-N8n @('node', '-e', $js)
    if ($r.Code -eq 0 -or $r.Code -eq 2) { break }
    if ((Get-Date) -lt $deadline) { Start-Sleep -Seconds 5 }
} while ((Get-Date) -lt $deadline)

if ($r.Code -ne 0) {
    Write-Warning (("13 Orquestador de lotes ($id) queda SIN PUBLICAR: clamav-rest no responde ({0}). " +
        "Levanta el perfil av (docker compose --profile av up -d), espera a que los tres servicios esten healthy " +
        "y ejecuta scripts\publicar-orquestador.ps1; despues, docker compose restart n8n. " +
        "Hasta entonces, 09 solo se ejecuta a mano. Si 13 ya estaba publicado, sigue publicado.") -f $r.Out)
    return
}

$p = Invoke-N8n @('n8n', 'publish:workflow', "--id=$id")
if ($p.Code -ne 0) { throw "Fallo la publicacion de ${id}: $($p.Out)" }
Write-Host "13 Orquestador de lotes ($id) publicado: clamav-rest responde ($($r.Out))."
