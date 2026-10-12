#!/usr/bin/env node
// Prueba de ida y vuelta de scripts/backup.ps1 y scripts/restore.ps1 (#165) en un Postgres efímero
// (docker run --rm, sin red) con sql/init.sql y datos fake example.test con acentos, ñ, emojis y comillas.
// Reproduce también el fallo anterior ("pg_dump ... >" en Windows PowerShell 5.1). No toca el stack.
// Uso (Windows, Docker Desktop): node tests/sql/probar-backup.js
'use strict';

const { spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const RAIZ = path.resolve(__dirname, '..', '..');
const IMAGEN = 'postgres:17-alpine';
const NOMBRE = `mailhub-prueba-backup-${crypto.randomBytes(4).toString('hex')}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-prueba-backup-'));
let fallos = 0;

// Texto difícil: acentos, ñ, emojis de 4 bytes, «comillas», "dobles", 'simples', barra, tabulador, salto de línea y CJK.
const TEXTO = 'Ñandú pidió «información» — café ☕ y 🦜🇨🇴, "dobles" y \'simples\', barra \\ tab\tsalto\nde línea, 日本語 ç ü ß';
const TROZO = 'Ñandú pidió «información» — café ☕ y 🦜🇨🇴';

const dormir = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const hex = (buf, n) => [...buf.subarray(0, n)].map((b) => b.toString(16).padStart(2, '0')).join(' ');

function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  console.log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}

const docker = (args, opciones = {}) => spawnSync('docker', args, { encoding: 'utf8', ...opciones });

function psql(sql, rol) {
  const r = spawnSync('docker', ['exec', '-i', NOMBRE, 'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'n8n', '-d', 'n8n', '-At', '-f', '-'],
    { input: (rol ? `SET ROLE ${rol};\n` : '') + sql });
  return { status: r.status, out: r.stdout, err: r.stderr.toString('utf8') };
}

function valor(sql, rol) {
  const r = psql(sql, rol);
  if (r.status !== 0) throw new Error(`SQL falló: ${sql}\n${r.err}`);
  return r.out.toString('utf8').trim();
}

function ps(script, ...args) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
    path.join(RAIZ, 'scripts', script), '-Container', NOMBRE, ...args], { encoding: 'utf8' });
  return { status: r.status, out: `${r.stdout || ''}${r.stderr || ''}`.trim() };
}

// docker rm -f sin -v deja el volumen anónimo de /var/lib/postgresql/data (#284): se anotan los volúmenes del
// contenedor, se borra con -v y se quita lo que quede (si el autoborrado de --rm gana la carrera).
function retirar(nombre) {
  const montajes = (docker(['inspect', '-f', '{{range .Mounts}}{{.Type}}={{.Name}} {{end}}', nombre]).stdout || '').trim().split(/\s+/);
  const vols = montajes.filter((m) => m.startsWith('volume=')).map((m) => m.slice('volume='.length)).filter(Boolean);
  docker(['rm', '-f', '-v', nombre]);
  for (const v of vols) if (docker(['volume', 'inspect', v]).status === 0) docker(['volume', 'rm', '-f', v]);
  const quedan = [...(docker(['ps', '-aq', '--filter', `name=^${nombre}$`]).stdout || '').trim().split(/\s+/).filter(Boolean),
    ...vols.filter((v) => docker(['volume', 'inspect', v]).status === 0)];
  return { vols, quedan };
}

function arrancar() {
  const r = docker(['run', '-d', '--rm', '--name', NOMBRE, '--network', 'none',
    '-e', 'POSTGRES_USER=n8n', '-e', 'POSTGRES_PASSWORD=prueba-no-secreta', '-e', 'POSTGRES_DB=n8n',
    '-e', 'MAIL_APP_PASSWORD=prueba-no-secreta-app', '-e', 'MAIL_READER_PASSWORD=prueba-no-secreta-reader',
    '-v', `${path.join(RAIZ, 'sql', 'init.sql')}:/docker-entrypoint-initdb.d/10-init.sql:ro`, IMAGEN]);
  if (r.status !== 0) throw new Error(`docker run falló: ${r.stderr}`);
  const limite = Date.now() + 90000;
  while (Date.now() < limite) {
    const logs = docker(['logs', NOMBRE]);
    if (/PostgreSQL init process complete/.test(`${logs.stdout}${logs.stderr}`) && psql('SELECT 1;').status === 0) return;
    dormir(1000);
  }
  throw new Error('Postgres efímero no arrancó en 90 s');
}

const correo = (mid, cuenta, proveedor, extra) => `SELECT mail.upsert_email($j$${JSON.stringify({
  provider: proveedor, account: cuenta, account_kind: 'personal', message_id: mid, received_at: '2026-10-01T10:00:00Z', ...extra })}$j$::jsonb);`;

const SEMILLA = [
  correo('bk-1', 'fake.gmail@example.test', 'gmail', { subject: TEXTO, from_name: 'Señora Muñoz «Proveedora»', from_addr: 'facturación@proveedor.example.test', body_text: `${TEXTO}\n${TEXTO}` }),
  correo('bk-2', 'fake.outlook@example.test', 'outlook', { subject: 'Reunión 🗓️ mañana: «presupuesto» 2.500 €', from_name: 'José Íñiguez', from_addr: 'jose@empresa.example.test', body_text: 'Línea 1\r\nLínea 2 — fin ✅' }),
  correo('bk-3', 'fake.m365@example.test', 'outlook', { account_kind: 'm365', subject: 'Boletín nº 7', from_name: 'Ñoño', from_addr: 'boletin@noticias.example.test', body_text: 'Sin acentos raros' }),
  `SELECT mail.apply_rule_result(jsonb_build_object('email_id', (SELECT id FROM mail.emails WHERE message_id = 'bk-1'),
     'tags', '["factura", "señal"]'::jsonb, 'notifications', $j$[{"rule": "facturas", "message": "Factura de Señora Muñoz: ${TROZO}"}]$j$::jsonb,
     'actions', $j$[{"action": "add_labels", "payload": {"labelIds": ["Label_Año"]}, "rule": "facturas"}]$j$::jsonb));`,
].join('\n');
const DIGEST = `INSERT INTO mail.digests (period_start, period_end, emails, summary) VALUES ('2026-10-01', '2026-10-02', 3, $j$Resumen: ${TEXTO}$j$);`;

// Instantánea en bytes de todas las tablas de mail (salida cruda de psql, sin decodificar).
const INSTANTANEA = ['accounts', 'emails', 'notifications', 'actions', 'digests']
  .map((t) => `SELECT '${t}', coalesce(json_agg(x ORDER BY x.id), '[]') FROM mail.${t} x;`).join('\n');
const instantanea = () => {
  const r = psql(INSTANTANEA);
  if (r.status !== 0) throw new Error(r.err);
  return r.out;
};
const hexAsunto = () => valor("SELECT encode(convert_to(subject, 'UTF8'), 'hex') FROM mail.emails WHERE message_id = 'bk-1';");
const sinTemporal = () => valor("SELECT count(*) FROM pg_database WHERE datname = 'n8n_restaurando';") === '0';
const tmpLimpio = () => !/mailhub-/.test(docker(['exec', NOMBRE, 'ls', '/tmp']).stdout);
const estropear = () => valor(`DELETE FROM mail.emails WHERE message_id = 'bk-2';
  UPDATE mail.emails SET subject = 'cambiado' WHERE message_id = 'bk-1';
  ${correo('bk-9', 'fake.gmail@example.test', 'gmail', { subject: 'posterior a la copia' })}`);

function main() {
  console.log(`Postgres efímero ${IMAGEN} (${NOMBRE}, --network none) con sql/init.sql`);
  arrancar();
  valor(SEMILLA, 'mail_app');
  valor(DIGEST);
  const original = instantanea();
  const hexEsperado = Buffer.from(TEXTO, 'utf8').toString('hex');
  ok(hexAsunto() === hexEsperado, `datos fake cargados; el asunto de bk-1 en la base es exactamente el texto de prueba (${Buffer.byteLength(TEXTO)} bytes UTF-8)`);
  console.log(`      instantánea: ${original.length} bytes, sha256 ${sha256(original)}`);

  console.log('\n## Antes (#165): "pg_dump ... > archivo" en Windows PowerShell 5.1');
  const viejo = path.join(TMP, 'viejo.sql');
  const pv = spawnSync('powershell.exe', ['-NoProfile', '-Command', `docker exec ${NOMBRE} pg_dump -U n8n n8n > '${viejo}'`], { encoding: 'utf8' });
  const bv = fs.readFileSync(viejo);
  const tv = bv.toString('utf16le');
  console.log(`      primeros bytes: ${hex(bv, 8)}; ${bv.length} bytes`);
  ok(pv.status === 0 && bv[0] === 0xff && bv[1] === 0xfe, 'reproducido: el archivo sale en UTF-16 LE con BOM');
  ok(!tv.includes(TROZO) && /├|┬|ÔÇ/.test(tv), `reproducido: los acentos quedan corruptos (p. ej. "${(tv.match(/[^\n]*Se├▒ora[^\n]{0,20}/) || ['?'])[0].slice(0, 60)}")`);
  const rv = ps('restore.ps1', '-Path', viejo, '-Force');
  ok(rv.status !== 0 && /UTF-16/.test(rv.out) && Buffer.compare(instantanea(), original) === 0, 'restore.ps1 rechaza esa copia UTF-16 y no toca la base', rv.out);
  const bom = path.join(TMP, 'con-bom.sql');
  fs.writeFileSync(bom, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('-- copia editada\n')]));
  const rb = ps('restore.ps1', '-Path', bom, '-Force');
  ok(rb.status !== 0 && /BOM/.test(rb.out), 'restore.ps1 rechaza un .sql con BOM', rb.out);

  for (const ext of ['sql', 'dump']) {
    console.log(`\n## Ida y vuelta en .${ext}`);
    const copia = path.join(TMP, `copia.${ext}`);
    let r = ps('backup.ps1', '-Path', copia);
    console.log(r.out.split(/\r?\n/).map((l) => `      > ${l}`).join('\n').split(TMP).join('%TEMP%\\...'));
    ok(r.status === 0 && fs.existsSync(copia), 'backup.ps1 crea la copia', r.out);
    const b = fs.readFileSync(copia);
    ok(r.out.replace(/\s+/g, '').includes(sha256(b)), `el sha256 que informa backup.ps1 es el del archivo en Windows (${sha256(b).slice(0, 16)}...): bytes idénticos a los del contenedor`);
    if (ext === 'sql') {
      console.log(`      primeros bytes: ${hex(b, 8)}; ${b.length} bytes`);
      ok(!(b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) && !(b[0] === 0xff && b[1] === 0xfe) && !b.includes(0), 'UTF-8 sin BOM (ni BOM UTF-8 ni UTF-16, ningún byte 00)');
      let valido = true;
      try { new TextDecoder('utf-8', { fatal: true }).decode(b); } catch { valido = false; }
      ok(valido, 'UTF-8 válido en todo el archivo');
      ok(b.includes(Buffer.from(TROZO, 'utf8')) && b.includes(Buffer.from('Señora Muñoz «Proveedora»', 'utf8')) && b.includes(Buffer.from('Reunión 🗓️ mañana', 'utf8')),
        'el archivo contiene los textos con sus bytes UTF-8 exactos (acentos, ñ, emojis, «comillas»)');
      ok(!/├|┬|ÔÇ|�/.test(b.toString('utf8')), 'sin mojibake');
    } else {
      ok(b.subarray(0, 5).toString() === 'PGDMP', `formato custom de pg_dump (cabecera ${b.subarray(0, 5).toString()})`);
    }
    r = ps('backup.ps1', '-Path', copia);
    ok(r.status !== 0 && /Ya existe/.test(r.out) && Buffer.compare(fs.readFileSync(copia), b) === 0, 'no sobrescribe una copia existente', r.out);

    estropear();
    ok(Buffer.compare(instantanea(), original) !== 0, 'cambios posteriores a la copia: se borra bk-2, se cambia un asunto y llega bk-9');
    r = ps('restore.ps1', '-Path', copia, '-Force');
    ok(r.status === 0 && /Restaurada/.test(r.out), 'restore.ps1 restaura', r.out);
    const despues = instantanea();
    ok(Buffer.compare(despues, original) === 0, `comparación byte a byte de todas las tablas de mail: idénticas (${despues.length} bytes, sha256 ${sha256(despues).slice(0, 16)}...)`);
    ok(hexAsunto() === hexEsperado, 'el asunto de bk-1 vuelve a tener exactamente los mismos bytes UTF-8');
    ok(sinTemporal() && tmpLimpio(), 'no quedan la base temporal n8n_restaurando ni archivos en /tmp del contenedor');
    ok(valor("SELECT count(*) FROM mail.search_emails('{\"q\":\"Ñandú\"}');", 'mail_reader') === '1', 'permisos restaurados: mail_reader busca «Ñandú» con search_emails');
    const ins = psql("INSERT INTO mail.digests (period_start, period_end, emails, summary) VALUES (now(), now(), 0, 'x');", 'mail_reader');
    ok(ins.status !== 0 && /permission denied/.test(ins.err), 'y sigue sin poder escribir');
  }

  console.log('\n## Copia dañada');
  const rota = path.join(TMP, 'rota.sql');
  const completa = fs.readFileSync(path.join(TMP, 'copia.sql'));
  fs.writeFileSync(rota, Buffer.concat([completa.subarray(0, Math.floor(completa.length / 2)), Buffer.from('\nESTO NO ES SQL;\n')]));
  estropear();
  const antes = instantanea();
  const rr = ps('restore.ps1', '-Path', rota, '-Force');
  ok(rr.status !== 0 && /no se ha tocado/.test(rr.out), 'una copia truncada falla', rr.out);
  ok(Buffer.compare(instantanea(), antes) === 0 && sinTemporal() && tmpLimpio(), 'la base actual queda intacta y se limpia la temporal');
}

try {
  main();
} catch (error) {
  fallos++;
  console.log(`FALLO ${error.message}`);
} finally {
  const r = retirar(NOMBRE);
  ok(r.quedan.length === 0 && r.vols.length === 1, `sin contenedor ni volúmenes de la prueba (${r.vols.length} volumen anónimo borrado)`,
    `quedan: ${r.quedan.join(', ')}; volúmenes: ${r.vols.join(', ')}`);
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\nResultado: ${fallos === 0 ? 'ok' : `${fallos} fallos`}`);
  process.exitCode = fallos ? 1 : 0;
}
