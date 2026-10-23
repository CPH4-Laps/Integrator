// Uso: node tests/qa/probar-invariantes.js [--stack]
// Prueba sql/invariantes.sql y scripts/verificar-invariantes.ps1 (#822). Sin argumentos es estatica, sin Docker ni base
// de datos: solo lectura (ninguna escritura, DDL, bloqueo ni metacomando de psql que escriba), solo funciones de mail
// declaradas STABLE o IMMUTABLE, ninguna columna de contenido en la consulta, edades nunca negativas y nombres fijos.
// Con --stack ademas ejecuta la suite contra el stack real (proyecto compose mailhub) sin datos fake y sin escribir:
// salida JSON solo con numeros y codigo de salida coherente, el corte cuando la sesion no es de solo lectura (esa rama
// no consulta nada) y la comparacion con la ejecucion anterior en una instantanea temporal propia.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const RAIZ = path.join(__dirname, '..', '..');
const SQL = fs.readFileSync(path.join(RAIZ, 'sql', 'invariantes.sql'), 'utf8');
const PS1 = fs.readFileSync(path.join(RAIZ, 'scripts', 'verificar-invariantes.ps1'), 'utf8');
let fallos = 0;
function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  console.log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}

const sinComentarios = SQL.split(/\r?\n/).map((l) => l.replace(/--.*$/, '')).join('\n');
const lineas = sinComentarios.split('\n');

console.log('## Solo lectura');
ok(!/[^\x00-\x7F]/.test(SQL) && !/[^\x00-\x7F]/.test(PS1), 'el SQL y el script son solo ASCII (van por stdin y PowerShell 5.1)');
ok(/^SET default_transaction_read_only = on;$/m.test(sinComentarios), 'la sesion se pone en solo lectura antes de la transaccion');
ok(/^BEGIN TRANSACTION READ ONLY;$/m.test(sinComentarios), 'la transaccion es READ ONLY');
ok(sinComentarios.trim().endsWith('ROLLBACK;'), 'termina con ROLLBACK');
ok(/current_setting\('transaction_read_only'\) = 'on' AS solo_lectura/.test(sinComentarios) && /\\if :solo_lectura/.test(sinComentarios),
  'solo consulta si la sesion es de solo lectura');
const prohibidas = sinComentarios.match(/\b(INSERT|UPDATE|DELETE|MERGE|TRUNCATE|CREATE|ALTER|DROP|GRANT|REVOKE|COPY|CALL|DO|LOCK|VACUUM|ANALYZE|REFRESH|COMMIT|NOTIFY|LISTEN|PREPARE|EXECUTE|nextval|setval|set_config|pg_advisory\w*|pg_terminate_backend|pg_cancel_backend|pg_sleep\w*|dblink\w*|lo_\w+)\b/gi) || [];
ok(prohibidas.length === 0, 'ninguna escritura, DDL, bloqueo, COMMIT ni funcion con efectos', prohibidas.join(', '));
ok(!/\bFOR\s+(UPDATE|SHARE|NO\s+KEY|KEY)\b/i.test(sinComentarios), 'ningun SELECT ... FOR UPDATE/SHARE');
const meta = (sinComentarios.match(/^\\\S+/gm) || []).filter((m) => !['\\set', '\\pset', '\\gset', '\\if', '\\else', '\\endif'].includes(m));
ok(meta.length === 0, 'solo metacomandos de psql inofensivos (set, pset, gset, if, else, endif)', meta.join(', '));

console.log('\n## Funciones');
const PERMITIDAS = ['attachments_incomplete', 'attachment_forwardable', 'gmail_labels_daily_cap', 'is_label_action', 'action_gone',
  'rule_actions_24h', 'embedding_pending', 'rules_mode', 'gmail_labels_missing', 'accion_reintentable', 'error_transitorio',
  'adjunto_error_reintentable'];
const usadas = [...new Set([...sinComentarios.matchAll(/\bmail\.(\w+)\s*\(/g)].map((m) => m[1]))];
ok(usadas.every((f) => PERMITIDAS.includes(f)), 'solo llama a funciones de mail de la lista de lectura', usadas.filter((f) => !PERMITIDAS.includes(f)).join(', '));
// La ultima definicion de cada una en las migraciones (por orden de archivo) tiene que ser STABLE o IMMUTABLE.
const migraciones = fs.readdirSync(path.join(RAIZ, 'sql', 'migrations')).filter((f) => f.endsWith('.sql')).sort()
  .map((f) => fs.readFileSync(path.join(RAIZ, 'sql', 'migrations', f), 'utf8'));
for (const f of usadas) {
  let volatilidad = null;
  for (const texto of migraciones) {
    const re = new RegExp(`CREATE (?:OR REPLACE )?FUNCTION mail\\.${f}\\s*\\(([\\s\\S]*?)\\$\\$`, 'g');
    for (const m of texto.matchAll(re)) {
      volatilidad = /\b(STABLE|IMMUTABLE)\b/.test(m[1]) ? m[1].match(/\b(STABLE|IMMUTABLE)\b/)[1] : 'VOLATILE';
    }
  }
  ok(volatilidad === 'STABLE' || volatilidad === 'IMMUTABLE', `mail.${f} es ${volatilidad ?? 'desconocida'} en su ultima migracion`);
}

console.log('\n## Sin contenido');
// Usos permitidos: se quitan y no puede quedar ninguno. Son filtros que solo cuentan filas, nunca salida.
const sinUsos = (texto, usos) => usos.reduce((t, re) => t.replace(re, ''), texto);
// status_reason es un codigo fijo del antivirus; labelNames solo se cruza con las etiquetas administradas.
const contenido = sinUsos(sinComentarios, [/mail\.adjunto_error_reintentable\(x\.status_reason\)/g,
  /jsonb_array_elements_text\(coalesce\(a\.payload->'labelNames', '\[\]'::jsonb\)\) n\s+WHERE n IN \(SELECT m\.name FROM mail\.gmail_managed_labels m\)/g])
  .match(/\b(subject|body_text|snippet|from_addr|from_name|to_addrs|cc_addrs|filename|extracted_text|raw|resumen|payload|result|execution_data|av_signature|content|status_reason|display_name|page_token|internet_message_id|thread_id|labels|tags|data)\b/gi) || [];
ok(contenido.length === 0, 'ninguna columna de contenido de correos, adjuntos, IA ni ejecuciones', contenido.join(', '));
// 'bloqueado%' es el prefijo fijo que escriben las listas blancas (050/051), no texto del proveedor.
const lastError = lineas.filter((l) => /last_error/.test(sinUsos(l, [/mail\.(action_gone|error_transitorio)\(a\.last_error\)/g,
  /coalesce\(a\.last_error, ''\) LIKE 'bloqueado%'/g])));
ok(lastError.length === 0, 'last_error solo como filtro de mail.action_gone, mail.error_transitorio o del prefijo bloqueado', lastError.join('\n'));
const direcciones = lineas.filter((l) => /address/.test(sinUsos(l, [/SELECT a\.id, a\.provider, a\.address, a\.kind, a\.enabled FROM mail\.accounts a/g,
  /c\.address = \w\.account|\w\.account = c\.address/g, /mail\.(gmail_labels_missing|rule_actions_24h|gmail_labels_daily_cap)\([^)]*c\.address\)/g,
  /GROUP BY c\.id, c\.address\s*$/g])));
ok(direcciones.length === 0, 'las direcciones solo en el CTE de cuentas, en uniones, como argumento y para agrupar por cuenta', direcciones.join('\n'));
const messageId = lineas.filter((l) => /message_id/.test(l));
ok(messageId.length === 1 && /GROUP BY e\.provider, e\.account, e\.message_id HAVING/.test(messageId[0]), 'message_id solo para agrupar duplicados', messageId.join('\n'));
const finales = sinComentarios.match(/^SELECT r\.area, r\.nombre, CASE WHEN r\.fallo IS NOT NULL THEN 'alta' ELSE 'media' END, r\.valor,$/gm) || [];
ok(finales.length === 2, 'las dos salidas devuelven solo area, nombre, severidad, valor, umbral, estado y tendencia');

console.log('\n## Nombres y edades');
const nombres = [...sinComentarios.matchAll(/SELECT \d+, '([a-z0-9]+)', '([^']+)'/g)].map((m) => m[2]);
ok(nombres.length >= 40, `hay ${nombres.length} invariantes con nombre fijo`);
ok(nombres.every((n) => /^[a-z0-9_]+( #| )?$/.test(n)), 'nombres en minusculas con, como mucho, el sufijo de cuenta o de workflow', nombres.filter((n) => !/^[a-z0-9_]+( #| )?$/.test(n)).join(', '));
ok(new Set(nombres).size === nombres.length, 'sin nombres repetidos');
// Regresion: now() es el inicio de la transaccion y una ejecucion de n8n que empieza despues daba -1 min.
const edades = lineas.filter((l) => /now\(\) -|- now\(\)/.test(l) && /extract\(epoch/.test(l));
ok(edades.length >= 10 && edades.every((l) => /greatest\(0,/.test(l)), `las ${edades.length} edades en minutos nunca son negativas`,
  edades.filter((l) => !/greatest\(0,/.test(l)).join('\n'));

console.log('\n## Script');
ok(/PGOPTIONS=-c default_transaction_read_only=on/.test(PS1), 'el script abre la sesion en solo lectura (PGOPTIONS)');
ok(/\$sql \| & docker exec -i/.test(PS1) && !/PGPASSWORD|-W\b|password/i.test(PS1), 'SQL por stdin y ninguna credencial en la linea de comandos');
ok(/\$p\[3\] -notmatch '\^-\?\\d\+\$'/.test(PS1), 'rechaza cualquier fila cuyo valor no sea un numero');
ok(/exit \$salida/.test(PS1) && /\$salida = if \(\$fallos\) \{ 2 \} elseif \(\$avisos\) \{ 1 \} else \{ 0 \}/.test(PS1), 'codigo de salida 0/1/2 y 3 si no se pudo ejecutar');

if (process.argv.includes('--stack')) {
  const ps = (args) => spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(RAIZ, 'scripts', 'verificar-invariantes.ps1'), ...args],
    { encoding: 'utf8', timeout: 120000 });

  console.log('\n## Stack real (solo lectura, sin datos fake)');
  const t0 = Date.now();
  let r = ps(['-Json', '-SinInstantanea']);
  const segundos = (Date.now() - t0) / 1000;
  let doc = null;
  try { doc = JSON.parse(r.stdout); } catch (e) { /* abajo */ }
  ok(doc && [0, 1, 2].includes(r.status) && doc.codigo === r.status, `JSON valido y codigo de salida ${r.status} igual al del resumen`, r.stderr || r.stdout.slice(0, 300));
  if (doc) {
    const n = doc.filas.length;
    ok(doc.resumen.OK + doc.resumen.AVISO + doc.resumen.FALLO === n, `resumen coherente con ${n} filas`);
    ok(doc.codigo === (doc.resumen.FALLO ? 2 : doc.resumen.AVISO ? 1 : 0), 'el codigo sale del peor estado');
    ok(doc.filas[0].nombre === 'sesion_escribible' && doc.filas[0].valor === 0, 'la sesion era de solo lectura');
    ok(doc.filas.every((f) => Number.isInteger(f.valor)), 'todos los valores son enteros');
    ok(!/@/.test(r.stdout), 'ninguna direccion en la salida');
    ok(segundos < 30, `termina en ${segundos.toFixed(1)} s (< 30 s)`);
  }

  // Sin solo lectura, la rama \else no consulta nada: solo devuelve su fila en FALLO.
  const sinGuarda = SQL.replace(/^SET default_transaction_read_only = on;\r?\n/m, '').replace(/^BEGIN TRANSACTION READ ONLY;/m, 'BEGIN;');
  const id = spawnSync('docker', ['ps', '-q', '--filter', 'label=com.docker.compose.project=mailhub', '--filter', 'label=com.docker.compose.service=postgres',
    '--filter', 'label=com.docker.compose.oneoff=False'],
    { encoding: 'utf8' }).stdout.trim();
  r = spawnSync('docker', ['exec', '-i', '-e', 'PGOPTIONS=-c default_transaction_read_only=off', id, 'sh', '-c',
    'psql -X -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f -'], { input: sinGuarda, encoding: 'utf8', timeout: 60000 });
  ok(r.status === 0 && r.stdout.trim() === 'sesion|sesion_escribible|alta|1|fallo>=1|FALLO|0',
    'una sesion que no es de solo lectura solo devuelve sesion_escribible en FALLO', r.stderr || r.stdout.slice(0, 300));

  // Instantanea propia: la primera ejecucion la crea; otra antes de -MinutosEstancado no la cambia; otra despues compara.
  const inst = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-invariantes-')), 'instantanea.json');
  r = ps(['-Json', '-MinutosEstancado', '1', '-Instantanea', inst]);
  const primera = fs.existsSync(inst) ? fs.readFileSync(inst, 'utf8') : '';
  ok(primera && JSON.parse(r.stdout).filas.every((f) => f.anterior === null), 'la primera ejecucion guarda la instantanea y no compara');
  r = ps(['-Json', '-MinutosEstancado', '1', '-Instantanea', inst]);
  ok(fs.readFileSync(inst, 'utf8') === primera && JSON.parse(r.stdout).filas.every((f) => f.anterior === null),
    'antes de -MinutosEstancado no compara y conserva la referencia');
  const base = JSON.parse(primera).valores;
  spawnSync(process.execPath, ['-e', 'setTimeout(() => {}, 62000)']);
  r = ps(['-Json', '-MinutosEstancado', '1', '-Instantanea', inst]);
  const filas = JSON.parse(r.stdout).filas.filter((f) => f.tendencia);
  ok(filas.length >= 3 && filas.every((f) => f.anterior === base[f.nombre]), `pasado 1 min compara las ${filas.length} colas con tendencia`);
  const malas = filas.filter((f) => (f.valor > 0 && f.valor >= f.anterior) !== (f.estado === 'AVISO'));
  ok(malas.length === 0, 'AVISO justo en las colas que no han bajado', malas.map((f) => `${f.nombre} ${f.anterior}->${f.valor} ${f.estado}`).join(', '));
  console.log(`      colas: ${filas.map((f) => `${f.nombre} ${f.anterior}->${f.valor} ${f.estado}`).join(', ')}`);
  fs.rmSync(path.dirname(inst), { recursive: true, force: true });
}

console.log(fallos ? `\n${fallos} FALLO(S)` : '\nTodo ok');
process.exit(fallos ? 1 : 0);
