<#
.SYNOPSIS
  Publica 10 Extraer contenido de adjuntos (mhExtraerConte10) solo si Tika responde (#65).

.DESCRIPTION
  13 Orquestador de lotes llama a 10 despues de 09 y n8n 2.x solo deja llamar a sub-workflows publicados. Tika es
  opcional (perfil tika), asi que antes de publicar pregunta desde el contenedor de n8n a GET http://tika:9998/version.
    - Responde (HTTP 200 y "Apache Tika ..."): publica 10.
    - No responde: avisa de que 10 queda SIN PUBLICAR y termina sin error (bootstrap.ps1 sigue). Nunca lo
      despublica: si ya estaba publicado, sigue publicado (y con Tika caido 10 no reserva nada).
  Si tika existe pero aun esta arrancando, reintenta hasta -EsperaSeg segundos. Si el nombre no resuelve (perfil
  tika sin levantar), no espera.
  Lo llama publicar-workflows.ps1 (desde bootstrap.ps1 e importar-workflow.ps1) tras publicar el resto, antes de
  publicar-orquestador.ps1 y de reiniciar n8n.

.PARAMETER EsperaSeg
  Segundos maximos esperando a que tika responda (0 a 300; por defecto 60).

.PARAMETER Container
  Nombre de un contenedor de n8n (docker exec) en lugar del servicio n8n de docker compose. Para pruebas.
#>
param(
    [ValidateRange(0, 300)][int]$EsperaSeg = 60,
    [string]$Container
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$id = 'mhExtraerConte10'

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
$js = "require('dns').promises.lookup('tika')" +
    ".then(()=>fetch('http://tika:9998/version',{signal:AbortSignal.timeout(5000)}))" +
    ".then(r=>r.text().then(t=>{const v=String(t).trim();const ok=r.status===200&&/^Apache Tika/i.test(v);" +
    "console.log(ok?v.slice(0,100):'HTTP '+r.status);process.exit(ok?0:1)}))" +
    ".catch(e=>{const c=(typeof e.code==='string'&&e.code)||(e.cause&&e.cause.code)||e.name||'error';console.log(c);" +
    "process.exit(c==='ENOTFOUND'||c==='EAI_AGAIN'?2:1)})"

$deadline = (Get-Date).AddSeconds($EsperaSeg)
do {
    $r = Invoke-N8n @('node', '-e', $js)
    if ($r.Code -eq 0 -or $r.Code -eq 2) { break }
    if ((Get-Date) -lt $deadline) { Start-Sleep -Seconds 5 }
} while ((Get-Date) -lt $deadline)

if ($r.Code -ne 0) {
    Write-Warning (("10 Extraer contenido de adjuntos ($id) queda SIN PUBLICAR: tika no responde ({0}). " +
        "Levanta el perfil tika (docker compose --profile tika up -d), espera a que este healthy " +
        "y ejecuta scripts\publicar-extraccion.ps1; despues, docker compose restart n8n. " +
        "Hasta entonces, 13 anota el fallo de la fase 10 y sigue. Si 10 ya estaba publicado, sigue publicado.") -f $r.Out)
    return
}

$p = Invoke-N8n @('n8n', 'publish:workflow', "--id=$id")
if ($p.Code -ne 0) { throw "Fallo la publicacion de ${id}: $($p.Out)" }
Write-Host "10 Extraer contenido de adjuntos ($id) publicado: tika responde ($($r.Out))."
