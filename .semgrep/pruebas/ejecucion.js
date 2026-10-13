// Pruebas de .semgrep/mailhub/ejecucion.yml (semgrep --test). Datos fake.
const cp = require('child_process');
const { execSync } = require('child_process');
const vm = require('vm');
const fs = require('fs');

async function __nodoN8n() {
  // ruleid: mailhub.eval-datos-externos
  eval($json.formula);
  // ruleid: mailhub.eval-datos-externos
  const f = new Function('a', $json.cuerpo);
  // ruleid: mailhub.eval-datos-externos
  vm.runInNewContext($input.first().json.script, {});
  // ruleid: mailhub.eval-datos-externos
  setTimeout('alerta(' + $json.id + ')', 10);
  // ok: mailhub.eval-datos-externos
  eval('1 + 1');
  // ok: mailhub.eval-datos-externos
  setTimeout(() => f(), 10);
  const codigoDelRepo = fs.readFileSync('workflows/06-asistente-local-ollama.json', 'utf8');
  // ok: mailhub.eval-datos-externos
  new Function('$input', codigoDelRepo);
  const version = $json.version;
  // ok: mailhub.child-process-datos-externos
  const m = /ClamAV (\d+)/.exec(version);
  return [m];
}

function scripts() {
  const nombre = process.argv[2];
  // ruleid: mailhub.child-process-datos-externos
  cp.execSync(`docker exec ${nombre} psql -c "select 1"`);
  // ruleid: mailhub.child-process-datos-externos
  execSync('docker rm -f ' + nombre);
  // ruleid: mailhub.child-process-datos-externos
  cp.spawnSync('docker', ['exec', nombre], { shell: true });
  // ruleid: mailhub.child-process-datos-externos
  cp.execFileSync(nombre, ['--version']);
  // ok: mailhub.child-process-datos-externos
  cp.execFileSync('docker', ['exec', nombre, 'psql', '-c', 'select 1']);
  // ok: mailhub.child-process-datos-externos
  cp.execSync('docker ps');
  // ok: mailhub.child-process-datos-externos
  cp.execSync(`docker stop prueba-${Number(process.argv[3])}`);
}

module.exports = { scripts, __nodoN8n };
