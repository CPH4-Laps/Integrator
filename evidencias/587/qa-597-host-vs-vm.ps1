param([string]$Raiz, [int]$Muestras = 6, [int]$Pausa = 10)
# QA #597: en el mismo instante, lo que decide turnos.js (MemAvailable de la VM de Docker) frente a la memoria del host
# Windows que respalda esa VM. Solo lectura: no toma turnos ni crea max-turnos.txt.
$ErrorActionPreference = 'Stop'
"# muestra | VM: MemAvailable (lo que usa turnos.js) / swap usado | host Windows: disponible / libre+cero / commit / paginas por s | vmmemWSL: working set / privada"
for ($i = 1; $i -le $Muestras; $i++) {
    $vm = (& node -e "const T=require(process.argv[1]);T.medirHolgura().then(h=>console.log(h.libreGib==null?'sin medida':h.libreGib.toFixed(1)+' GiB'))" (Join-Path $Raiz 'tests\lib\turnos.js'))
    $mi = docker exec mailhub-pruebas-postgres-1 cat /proc/meminfo
    $st = [double](($mi | Select-String '^SwapTotal:\s+(\d+)').Matches[0].Groups[1].Value); $sf = [double](($mi | Select-String '^SwapFree:\s+(\d+)').Matches[0].Groups[1].Value)
    $m = Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory
    $p = Get-Process vmmemWSL -ErrorAction SilentlyContinue
    "{0} | VM: {1} / swap {2:N1} GiB | host: {3:N1} GiB / {4:N1} GiB / {5:N1} de {6:N1} GiB / {7} | vmmemWSL: {8:N1} / {9:N1} GiB" -f $i, $vm, (($st - $sf) / 1MB), ($m.AvailableBytes / 1GB), ($m.FreeAndZeroPageListBytes / 1GB), ($m.CommittedBytes / 1GB), ($m.CommitLimit / 1GB), $m.PagesPerSec, ($p.WorkingSet64 / 1GB), ($p.PrivateMemorySize64 / 1GB)
    if ($i -lt $Muestras) { Start-Sleep $Pausa }
}
$tot = (Get-CimInstance Win32_OperatingSystem).TotalVisibleMemorySize / 1MB
"memoria del host: {0:N1} GiB; VM de Docker: MemTotal {1:N1} GiB ({2})" -f $tot, ([double]((docker exec mailhub-pruebas-postgres-1 cat /proc/meminfo | Select-String '^MemTotal:\s+(\d+)').Matches[0].Groups[1].Value) / 1MB), (docker info --format '{{.OperatingSystem}}, kernel {{.KernelVersion}}')
"os.freemem() de Node en Windows (memoria disponible del host): " + (node -e "console.log((require('os').freemem()/2**30).toFixed(1)+' GiB')")
