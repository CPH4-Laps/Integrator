#!/usr/bin/env node
// Prueba de #659 (D35): mailhub nunca reenvía por su cuenta; reenviar es una decisión del usuario. Bases de
// tests/sql/base-prueba.js (por defecto, el entorno de pruebas compartido), solo con datos fake example.test:
//   1. Orden real del stack: base con 001-013, 015-019, 021 y 022 y reenvíos en cola; scripts/migrate.ps1 aplica la 023
//      (ajuste off, la cola se cierra con una sola alerta, el resto queda igual), es idempotente y tiene deshacer.
//   2. claim_actions con el ajuste off (también con un 03 antiguo que encola forward): ningún forward sale, se cierra sin
//      reintentos con una alerta por correo aunque 04 reclame varias veces o a la vez; activarlos no envía los cerrados;
//      con on, el forward respeta C6, imágenes inline, el modo estricto y la política M365.
//   3. Solo el superusuario cambia el ajuste: mail_app, mail_reader, mail_ai, mail_av y PUBLIC no pueden; 05, 06 y 07 no
//      lo tocan; scripts/reenvios.ps1 consulta sin parámetros y pide confirmación interactiva para -Activar.
//   4. scripts/diagnostico.ps1: fila "Reenvios automaticos" OK con off y AVISO con on.
//   5. n8n con turno: 90 con el valor por defecto termina sin ninguna fila forward; 03 no encola forward aunque una regla
//      tenga forward_to; con un 03 antiguo, 04 corre dos veces y no envía nada; activados, 03 encola (nunca en m365).
// Uso: scripts\turno-prueba.ps1 -- node tests/sql/probar-reenvios-desactivados.js [--sin-n8n]
'use strict';

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const P = require('./base-prueba');
const R = require('../lib/reenvios');

const RAIZ = path.resolve(__dirname, '..', '..');
const SIN_N8N = process.argv.includes('--sin-n8n');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-prueba-659-'));
const D35 = '023-reenvios-desactivados';
const STACK = fs.readdirSync(path.join(RAIZ, 'sql', 'migrations')).filter((f) => /^\d{3}-.*\.sql$/.test(f) && f < '023').sort();
const ORDEN_STACK = '001,002,003,004,005,006,007,008,009,010,011,012,013,015,016,017,018,019,021,022';
const CUERPO = 'CUERPO-FAKE-659 que nunca debe aparecer en una alerta';
const CTA = { gmail: 'fake.gmail659@example.test', outlook: 'fake.outlook659@example.test', m365: 'fake.m365659@example.test' };
const ID = { w02: 'mhNormalizarGua2', w03: 'mhReglasCorreo03', w08: 'mhAdjGuardar0008', w90: 'mhPruebaSinCta90',
  arnes: 'mhPrueba659Arnes', w04: 'mhPrueba04D35xxx' };
let fallos = 0;

function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  console.log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle !== undefined && detalle !== '' ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}
const log = (x) => console.log(`      ${x}`);
const lit = (o) => `$j$${JSON.stringify(o)}$j$`;
const repo = (archivo) => JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', archivo), 'utf8'));
const leerSql = (...partes) => fs.readFileSync(path.join(RAIZ, 'sql', ...partes), 'utf8').replace(/^\uFEFF/, '');

function powershell(args, { input } = {}) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', ...args],
    { encoding: 'utf8', timeout: 600000, windowsHide: true, input: input ?? '' });
  return { status: r.status, out: `${r.stdout || ''}${r.stderr || ''}`.trim() };
}
const script = (nombre, ...args) => powershell(['-File', path.join(RAIZ, 'scripts', nombre), ...args]);

function utilidades(pg) {
  const v = (q, rol) => pg.valor(q, rol);
  let n = 0;
  const correo = (cuenta, provider, kind, o = {}) => {
    n++;
    return Number(v(`SELECT email_id FROM mail.upsert_email(${lit({ provider, account: cuenta, account_kind: kind, message_id: `d35-${n}`,
      subject: `Extracto fake ${n}`, from_addr: 'alertas@banco.example.test', body_text: CUERPO, has_attachments: false,
      received_at: new Date(Date.now() - 3600000).toISOString(), ...o })}::jsonb);`, 'mail_app'));
  };
  const FWD = (k = 1) => Array.from({ length: k }, (_, i) => ({ action: 'forward', payload: { to: [`contabilidad${i + 1}@example.test`] }, rule: 'reenvio-659' }));
  const encolar = (id, acciones) => v(`SELECT mail.apply_rule_result(jsonb_build_object('email_id', ${id}, 'actions', ${lit(acciones)}::jsonb));`, 'mail_app');
  const estado = (id, accion = 'forward') => v(`SELECT coalesce(string_agg(status || '/' || attempts || '/' || coalesce(last_error, '-'), ' | ' ORDER BY id), '')
    FROM mail.actions WHERE email_id = ${id} AND action = '${accion}';`);
  const ids = (id, accion = 'forward') => v(`SELECT coalesce(string_agg(id::text, ',' ORDER BY id), '') FROM mail.actions
    WHERE email_id = ${id} AND action = '${accion}';`).split(',').filter(Boolean).map(Number);
  // Reclama como 04 y deja lo reclamado otra vez en pending: cada comprobación ve la misma cola.
  const reclamar = () => {
    const r = v("SELECT coalesce(string_agg(id::text, ',' ORDER BY id), '') FROM mail.claim_actions(100);", 'mail_app').split(',').filter(Boolean).map(Number);
    if (r.length) v(`UPDATE mail.actions SET status = 'pending', attempts = 0 WHERE id IN (${r.join(',')});`);
    return r;
  };
  const alertas = (id, regla) => Number(v(`SELECT count(*) FROM mail.notifications WHERE email_id = ${id} AND rule = '${regla}';`));
  const ajuste = () => v("SELECT coalesce((SELECT value FROM mail.settings WHERE key = 'forwards_enabled'), '(sin fila)');");
  const cerrado = (id, k = 1) => estado(id) === Array(k).fill(`error/99/${R.MOTIVO}`).join(' | ');
  return { v, correo, FWD, encolar, estado, ids, reclamar, alertas, ajuste, cerrado };
}

// claim_actions de mail_app en paralelo (dos 04 a la vez).
function claimEnParalelo(pg) {
  return new Promise((resolve) => {
    const p = spawn('docker', ['exec', '-i', '-e', 'PGCLIENTENCODING=UTF8', pg.contenedor, 'psql', '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-f', '-']);
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (status) => resolve({ ok: status === 0, out: out.trim(), err: err.trim() }));
    p.stdin.end(`SET ROLE ${pg.rolDe('mail_app')};\nSELECT count(*) FROM mail.claim_actions(100);\n`);
  });
}

function diagnostico(pg) {
  const r = script('diagnostico.ps1', '-Container', pg.contenedor, '-Plano');
  const fila = r.out.split(/\r?\n/).map((l) => l.split('|')).find((c) => c.length === 5 && c[0] === 'Ajustes' && c[1] === 'Reenvios automaticos');
  return { ...r, fila: fila ? { valor: fila[2], estado: fila[3], ver: fila[4] } : null };
}

// Lanza scripts/reenvios.ps1 -Activar como si el usuario respondiera en su consola: carga el script con dot-source y
// sustituye Test-Interactivo y Read-Host.
function activarConfirmando(pg, respuesta) {
  const ruta = path.join(RAIZ, 'scripts', 'reenvios.ps1').replace(/'/g, "''");
  return powershell(['-Command', `& { . '${ruta}' -Container '${pg.contenedor}'; function Test-Interactivo { $true }; `
    + `function Read-Host { param($Prompt) '${respuesta}' }; $Activar = $true; Invoke-Reenvios }`]);
}

// --- 1. Migración 023 en el orden real del stack -------------------------------------------------------------------
async function migracion(a, u) {
  console.log('\n## 1. Migracion 023 sobre una base con el orden real del stack');
  ok(STACK.map((f) => f.slice(0, 3)).join(',') === ORDEN_STACK, `antes de la 023: ${STACK.map((f) => f.slice(0, 3)).join(', ')}`);
  ok(u.ajuste() === '(sin fila)', 'sin la 023 no hay ajuste forwards_enabled');

  const e = {
    pend: u.correo(CTA.gmail, 'gmail', 'personal'),
    reint: u.correo(CTA.outlook, 'outlook', 'personal'),
    hecho: u.correo(CTA.gmail, 'gmail', 'personal'),
    av: u.correo(CTA.gmail, 'gmail', 'personal'),
    curso: u.correo(CTA.outlook, 'outlook', 'personal'),
    m365: u.correo(CTA.m365, 'outlook', 'm365'),
  };
  u.encolar(e.pend, [...u.FWD(2), { action: 'mark_read', rule: 'leido-659' }]);
  for (const k of ['reint', 'hecho', 'av', 'curso']) u.encolar(e[k], u.FWD());
  u.encolar(e.m365, [{ action: 'mark_read', rule: 'leido-659' }]);
  u.v(`UPDATE mail.actions SET status = 'error', attempts = 1, last_error = 'HTTP 503 fake' WHERE email_id = ${e.reint} AND action = 'forward';
    UPDATE mail.actions SET status = 'done', attempts = 1 WHERE email_id = ${e.hecho} AND action = 'forward';
    UPDATE mail.actions SET status = 'error', attempts = 99, last_error = 'bloqueado por antivirus' WHERE email_id = ${e.av} AND action = 'forward';
    UPDATE mail.actions SET status = 'running', attempts = 1, updated_at = now() WHERE email_id = ${e.curso} AND action = 'forward';`);
  const alertasAntes = u.v('SELECT count(*) FROM mail.notifications;');

  const copias = path.join(TMP, 'copias');
  fs.mkdirSync(copias);
  const m = script('migrate.ps1', '-Container', a.contenedor, '-BackupDir', copias);
  ok(m.status === 0 && /Aplicada 023-reenvios-desactivados/.test(m.out) && (m.out.match(/Aplicada /g) || []).length === 1,
    'scripts/migrate.ps1 aplica solo la 023 sobre 001-013, 015-019, 021 y 022', m.out);
  ok(fs.readdirSync(copias).length > 0, `copia previa de migrate.ps1 en una carpeta temporal (${fs.readdirSync(copias).join(', ')})`);
  ok(u.ajuste() === 'off', `forwards_enabled = ${u.ajuste()} por defecto`);
  ok(u.cerrado(e.pend, 2) && u.cerrado(e.reint), 'los forward pendientes y los que esperaban reintento quedan en error/99 con el motivo D35',
    `${u.estado(e.pend)} || ${u.estado(e.reint)}`);
  ok(u.estado(e.hecho) === 'done/1/-' && u.estado(e.av) === 'error/99/bloqueado por antivirus' && u.estado(e.curso) === 'running/1/-',
    'los forward ya enviados, ya bloqueados por otro motivo o en curso no cambian', `${u.estado(e.hecho)} || ${u.estado(e.av)} || ${u.estado(e.curso)}`);
  ok(u.estado(e.pend, 'mark_read') === 'pending/0/-' && u.estado(e.m365, 'mark_read') === 'pending/0/-', 'las demás acciones siguen pendientes');
  const cancel = a.filas("SELECT message FROM mail.notifications WHERE rule = 'reenvios_cancelados'");
  ok(cancel.length === 1 && /: 3 reenvío\(s\) que estaban en cola se han cerrado sin enviar/.test(cancel[0].message)
    && !/Extracto fake|CUERPO|contabilidad/.test(cancel[0].message),
  'una sola alerta reenvios_cancelados con cuántos son (3), sin asunto, cuerpo ni destinatarios', JSON.stringify(cancel));
  ok(Number(u.v('SELECT count(*) FROM mail.notifications;')) === Number(alertasAntes) + 1, 'la migración no crea más alertas que esa');

  console.log('\n## 1b. Idempotencia, CHECK y deshacer');
  const huella = () => u.v(`SELECT md5(string_agg(x::text, ',' ORDER BY x::text)) FROM (SELECT id, status, attempts, last_error FROM mail.actions
    UNION ALL SELECT id, 'n', 0, message FROM mail.notifications UNION ALL SELECT 0, key, 0, value FROM mail.settings) x;`);
  const h = huella();
  u.v(`BEGIN;\n${leerSql('migrations', `${D35}.sql`)}\n;COMMIT;`);
  ok(huella() === h, 'volver a ejecutar el SQL de la 023 no cambia acciones, alertas ni ajustes');
  const m2 = script('migrate.ps1', '-Container', a.contenedor, '-NoBackup');
  ok(m2.status === 0 && !/Aplicada /.test(m2.out), 'migrate.ps1 otra vez: ninguna migración pendiente', m2.out);
  const chk = a.psql("UPDATE mail.settings SET value = 'quizas' WHERE key = 'forwards_enabled';");
  ok(chk.status !== 0 && /settings_forwards_enabled_check/.test(chk.err), 'el ajuste solo admite on u off (CHECK)', chk.err || chk.out);
  return e;
}

function deshacer(a, u) {
  console.log('\n## 1c. sql/deshacer/023 y volver a aplicar');
  u.v(leerSql('deshacer', `${D35}.sql`));
  const quedan = u.v(`SELECT concat_ws(' ', CASE WHEN to_regprocedure('mail.forwards_disabled_reason()') IS NOT NULL THEN 'funcion' END,
    CASE WHEN EXISTS (SELECT 1 FROM mail.settings WHERE key = 'forwards_enabled') THEN 'ajuste' END,
    CASE WHEN EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'settings_forwards_enabled_check') THEN 'check' END,
    CASE WHEN EXISTS (SELECT 1 FROM mail.schema_migrations WHERE version = '${D35}') THEN 'registro' END,
    CASE WHEN pg_get_functiondef('mail.claim_actions(int)'::regprocedure) LIKE '%forwards_enabled%' THEN 'claim' END);`);
  ok(quedan === '', 'el deshacer quita la función, el ajuste, el CHECK, el registro y deja claim_actions como en la 021', quedan);
  ok(u.v("SELECT pg_get_functiondef('mail.claim_actions(int)'::regprocedure) LIKE '%inline_bloqueado%';") === 't', 'claim_actions conserva el bloqueo inline de la 021');
  const m = script('migrate.ps1', '-Container', a.contenedor, '-NoBackup');
  ok(m.status === 0 && /Aplicada 023-reenvios-desactivados/.test(m.out) && u.ajuste() === 'off', 'migrate.ps1 la vuelve a aplicar: off otra vez', m.out);
}

// --- 2. claim_actions ---------------------------------------------------------------------------------------------
async function claim(a, u, e) {
  console.log('\n## 2. claim_actions con los reenvios desactivados');
  const r1 = u.reclamar();
  const marcas = [...u.ids(e.pend, 'mark_read'), ...u.ids(e.m365, 'mark_read')];
  ok(marcas.every((x) => r1.includes(x)) && !r1.some((x) => u.v(`SELECT action FROM mail.actions WHERE id = ${x};`) === 'forward'),
    `devuelve las demás acciones (${marcas.join(', ')}) y ningún forward`, r1.join(','));

  // Un 03 antiguo (o una regla configurada en la interfaz) sigue encolando forward: la base los frena.
  const viejo = u.correo(CTA.gmail, 'gmail', 'personal');
  const viejo2 = u.correo(CTA.outlook, 'outlook', 'personal');
  u.encolar(viejo, u.FWD(2));
  u.encolar(viejo2, u.FWD());
  const r = [u.reclamar(), u.reclamar(), u.reclamar()];
  ok(r.every((x) => !x.some((id) => [...u.ids(viejo), ...u.ids(viejo2)].includes(id))), 'tres reclamaciones seguidas (04 corriendo varias veces): ningún forward sale');
  ok(u.cerrado(viejo, 2) && u.cerrado(viejo2), 'los forward encolados con el ajuste off quedan en error/99 sin reintentos y con el motivo D35',
    `${u.estado(viejo)} || ${u.estado(viejo2)}`);
  const al = a.filas(`SELECT email_id, message FROM mail.notifications WHERE rule = 'reenvios_desactivados' AND email_id IN (${viejo}, ${viejo2}) ORDER BY email_id`);
  ok(al.length === 2 && al.every((x) => /^Reenvío NO enviado: "Extracto fake \d+" coincide con una regla que reenvía, pero los reenvíos automáticos están desactivados \(D35\)/.test(x.message)
    && !/CUERPO|contabilidad/.test(x.message)), 'una sola alerta reenvios_desactivados por correo (aunque tenga dos forward), sin cuerpo ni destinatarios',
  JSON.stringify(al));

  u.v(`UPDATE mail.actions SET updated_at = now() - interval '20 minutes' WHERE email_id = ${e.curso} AND action = 'forward';`);
  u.reclamar();
  ok(u.cerrado(e.curso) && u.alertas(e.curso, 'reenvios_desactivados') === 1, 'un forward en curso abandonado (>15 min) se cierra igual, con su alerta', u.estado(e.curso));

  u.v(`UPDATE mail.actions SET status = 'pending', attempts = 0, last_error = NULL WHERE email_id = ${viejo} AND action = 'forward';`);
  u.reclamar();
  ok(u.cerrado(viejo, 2) && u.alertas(viejo, 'reenvios_desactivados') === 1, 'si alguien lo devuelve a pending, se vuelve a cerrar sin otra alerta', u.estado(viejo));

  const conc = u.correo(CTA.gmail, 'gmail', 'personal');
  u.encolar(conc, u.FWD(3));
  const par = await Promise.all([claimEnParalelo(a), claimEnParalelo(a), claimEnParalelo(a)]);
  ok(par.every((x) => x.ok) && u.cerrado(conc, 3) && u.alertas(conc, 'reenvios_desactivados') === 1,
    'tres claim_actions a la vez: los 3 forward cerrados y una sola alerta', `${par.map((x) => x.err || x.out).join(' / ')} || ${u.estado(conc)}`);

  u.v("DELETE FROM mail.settings WHERE key = 'forwards_enabled';");
  const sinFila = u.correo(CTA.gmail, 'gmail', 'personal');
  u.encolar(sinFila, u.FWD());
  const r0 = u.reclamar();
  ok(!r0.includes(u.ids(sinFila)[0]) && u.cerrado(sinFila), 'sin la fila forwards_enabled se trata como off (fail-closed)', u.estado(sinFila));
  u.v(R.DESACTIVAR);

  console.log('\n## 2b. Activar despues no envia los cerrados');
  const cerrados = a.filas(`SELECT id FROM mail.actions WHERE action = 'forward' AND last_error = '${R.MOTIVO}'`).map((x) => Number(x.id));
  u.v(R.ACTIVAR);
  const r2 = u.reclamar();
  ok(cerrados.length === 11 && !r2.some((x) => cerrados.includes(x)), `con on, ninguno de los ${cerrados.length} forward cerrados por D35 se reclama`, r2.join(','));
  ok(a.filas(`SELECT id FROM mail.actions WHERE id IN (${cerrados.join(',')}) AND (status <> 'error' OR attempts < 99)`).length === 0, 'y siguen en error/99');

  console.log('\n## 2c. Con on: retenciones y politica M365');
  const libre = u.correo(CTA.gmail, 'gmail', 'personal');
  const c6 = u.correo(CTA.gmail, 'gmail', 'personal', { has_attachments: true });
  const inline = u.correo(CTA.outlook, 'outlook', 'personal');
  for (const id of [libre, c6, inline]) u.encolar(id, u.FWD());
  u.v(`SELECT mail.register_attachments(jsonb_build_object('email_id', ${c6}, 'parts', 1, 'attachments', ${lit([{ part_index: 0,
    filename: 'factura-fake.pdf', declared_mime: 'application/pdf', detected_mime: 'application/pdf', size_bytes: 1234, sha256: 'c'.repeat(64),
    storage_path: 'c'.repeat(64) }])}::jsonb));`, 'mail_app');
  u.v(`SELECT mail.register_attachments(jsonb_build_object('email_id', ${inline}, 'parts', 0, 'inline_missing', 1, 'attachments', '[]'::jsonb));`, 'mail_app');
  const r3 = u.reclamar();
  ok(u.ids(libre).every((x) => r3.includes(x)), 'el forward de un correo sin adjuntos se reclama', r3.join(','));
  ok(!r3.includes(u.ids(c6)[0]) && !r3.includes(u.ids(inline)[0]), 'retenidos: adjunto sin veredicto del antivirus (C6) e imágenes inline sin obtener', r3.join(','));
  u.v("UPDATE mail.settings SET value = 'on' WHERE key = 'attachments_pipeline';");
  const estricto = u.correo(CTA.gmail, 'gmail', 'personal', { has_attachments: true });
  u.encolar(estricto, u.FWD());
  const r4 = u.reclamar();
  ok(!r4.includes(u.ids(estricto)[0]) && u.ids(libre).every((x) => r4.includes(x)), 'modo estricto: un correo con adjuntos sin registrar retiene su forward', r4.join(','));
  u.v("UPDATE mail.settings SET value = 'off' WHERE key = 'attachments_pipeline';");
  const m365 = u.correo(CTA.m365, 'outlook', 'm365');
  const pm = a.psql(`SELECT mail.apply_rule_result(jsonb_build_object('email_id', ${m365}, 'actions', ${lit(u.FWD())}::jsonb));`, 'mail_app');
  ok(u.ids(m365).length === 0 || /política M365/.test(u.estado(m365)), 'm365 nunca reenvía (009 intacta): el forward no se encola o queda bloqueado',
    `${pm.err || pm.out} || ${u.estado(m365)}`);
  const triggers = u.v(`SELECT string_agg(tgname, ',' ORDER BY tgname) FROM pg_trigger WHERE NOT tgisinternal AND tgenabled = 'O'
    AND tgname IN ('actions_m365_guard', 'accounts_kind_guard', 'accounts_kind_changed', 'actions_m365_close');`);
  ok(triggers.includes('actions_m365_guard'), `triggers de la política M365 activos: ${triggers}`);
  u.v(R.DESACTIVAR);
  u.reclamar();
  ok(u.cerrado(libre), 'al desactivar otra vez, el forward que estaba en cola se cierra con el motivo D35', u.estado(libre));
}

// --- 3. Permisos, workflows y scripts/reenvios.ps1 ----------------------------------------------------------------
function permisos(a, u) {
  console.log('\n## 3. Solo el usuario cambia el ajuste');
  for (const rol of ['mail_app', 'mail_reader']) {
    for (const q of ["UPDATE mail.settings SET value = 'on' WHERE key = 'forwards_enabled';",
      "INSERT INTO mail.settings (key, value) VALUES ('forwards_enabled', 'on') ON CONFLICT (key) DO UPDATE SET value = 'on';",
      "DELETE FROM mail.settings WHERE key = 'forwards_enabled';"]) {
      const r = a.psql(q, rol);
      ok(r.status !== 0 && /permission denied/.test(r.err), `${rol}: ${q.split(' ')[0]} sobre mail.settings denegado`, r.err || r.out);
    }
  }
  const roles = ['public', 'mail_app', 'mail_reader', 'mail_ai', 'mail_av', a.rolDe('mail_app'), a.rolDe('mail_reader')];
  const escriben = u.v(`SELECT coalesce(string_agg(r || ':' || p, ', '), '') FROM unnest(ARRAY[${roles.map((x) => `'${x}'`).join(',')}]) r,
    unnest(ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p
    WHERE (r = 'public' OR EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r)) AND has_table_privilege(r, 'mail.settings', p);`);
  ok(escriben === '', `ningún rol de la aplicación escribe mail.settings (${roles.join(', ')})`, escriben);
  ok(u.ajuste() === 'off', 'el ajuste sigue off');
  for (const pre of ['05', '06', '07', '15']) {
    const f = fs.readdirSync(path.join(RAIZ, 'workflows')).find((x) => x.startsWith(`${pre}-`));
    if (!f) { console.log(`      (workflow ${pre} no existe en esta rama)`); continue; }
    const t = fs.readFileSync(path.join(RAIZ, 'workflows', f), 'utf8');
    ok(!/mail\.settings|forwards_enabled/.test(t), `${f} no lee ni escribe mail.settings ni forwards_enabled`);
  }
  const w03 = repo('03-reglas.json');
  const fwd = w03.nodes.find((x) => x.name === 'Acciones: reenvio-ejemplo').parameters.assignments.assignments.find((x) => x.name === 'forward_to');
  ok(fwd.value === '={{ [] }}', 'reenvio-ejemplo con forward_to vacío');
  ok(/e\.account_kind === 'personal' && e\.forwards_enabled === true/.test(w03.nodes.find((x) => x.name === 'Construir acciones').parameters.jsCode)
    && /forwards_enabled/.test(w03.nodes.find((x) => x.name === 'Cargar correo').parameters.query), '03 lee forwards_enabled y solo encola forward con on');
  ok(w03.nodes.some((x) => x.type === 'n8n-nodes-base.stickyNote' && /D35/.test(x.parameters.content) && /reenvio-ejemplo/.test(x.parameters.content)),
    'la nota de 03 explica D35 y por qué reenvio-ejemplo ya no reenvía');

  console.log('\n## 3b. scripts/reenvios.ps1');
  let r = script('reenvios.ps1', '-Container', a.contenedor);
  ok(r.status === 0 && /Reenvios automaticos: desactivados/.test(r.out) && u.ajuste() === 'off', 'sin parámetros solo consulta', r.out);
  r = powershell(['-File', path.join(RAIZ, 'scripts', 'reenvios.ps1'), '-Container', a.contenedor, '-Activar'], { input: 'ACTIVAR\r\n' });
  ok(r.status !== 0 && /consola interactiva/.test(r.out) && u.ajuste() === 'off', '-Activar con la entrada redirigida (un agente, un workflow) falla sin cambiar nada', r.out);
  r = script('reenvios.ps1', '-Container', a.contenedor, '-Activar', '-Desactivar');
  ok(r.status !== 0 && u.ajuste() === 'off', '-Activar y -Desactivar a la vez: error', r.out);
  r = activarConfirmando(a, 'activar');
  ok(/Sin confirmar/.test(r.out) && u.ajuste() === 'off', 'confirmación distinta de ACTIVAR (en minúsculas): no cambia', r.out);
  r = activarConfirmando(a, 'ACTIVAR');
  ok(r.status === 0 && /Reenvios automaticos: ACTIVADOS/.test(r.out) && u.ajuste() === 'on', 'escribiendo ACTIVAR en la consola: activados', r.out);
  const d = diagnostico(a);
  ok(d.fila && d.fila.estado === 'AVISO' && /^activados por el usuario/.test(d.fila.valor), `diagnostico.ps1 con on: ${d.fila ? `${d.fila.estado} ${d.fila.valor}` : 'sin fila'}`, d.out);
  r = script('reenvios.ps1', '-Container', a.contenedor, '-Desactivar');
  ok(r.status === 0 && /desactivados/.test(r.out) && u.ajuste() === 'off', '-Desactivar vuelve a off sin preguntar', r.out);
  const d2 = diagnostico(a);
  ok(d2.fila && d2.fila.estado === 'OK' && /^desactivados \(D35\)/.test(d2.fila.valor), `diagnostico.ps1 con off: ${d2.fila ? `${d2.fila.estado} ${d2.fila.valor}` : 'sin fila'}`, d2.out);
  ok(!/Extracto fake|CUERPO|fake\.(gmail|outlook|m365)659|contabilidad/.test(d.out + d2.out), 'el diagnóstico no muestra asuntos, cuerpos, cuentas ni destinatarios');
}

// --- 5. n8n ---------------------------------------------------------------------------------------------------------
const ahora = Date.now();
const gmail = (cuenta, n) => ({ _account: cuenta, _provider: 'gmail', _account_kind: 'personal', id: `d35-gmail-${n}`, threadId: `d35-hilo-${n}`,
  labelIds: ['INBOX', 'UNREAD'], subject: `Extracto de octubre ${n}`, from: 'Banco <alertas@banco.example.test>', to: cuenta,
  date: new Date(ahora - n * 60000).toISOString(), text: CUERPO, messageId: `<d35-${n}@banco.example.test>` });
const outlook = (cuenta, kind, n) => ({ _account: cuenta, _provider: 'outlook', _account_kind: kind, id: `AAMk-d35-${n}`,
  internetMessageId: `<d35-${n}@banco.example.test>`, conversationId: `d35-conv-${n}`, subject: `Extracto de octubre ${n}`,
  bodyPreview: 'Extracto fake', body: { contentType: 'text', content: CUERPO }, from: { emailAddress: { name: 'Banco', address: 'alertas@banco.example.test' } },
  toRecipients: [{ emailAddress: { name: 'Fake', address: cuenta } }], receivedDateTime: new Date(ahora - n * 60000).toISOString(),
  isRead: false, hasAttachments: false, categories: [] });
// 90 con otros correos y sin el paso que desactiva las cuentas demo.
function arnes(correos) {
  const w = repo('90-prueba-sin-cuentas.json');
  w.id = ID.arnes;
  w.name = 'zz Prueba reenvios desactivados (#659)';
  w.nodes = w.nodes.filter((n) => n.name !== 'Desactivar cuentas demo');
  w.nodes.find((n) => n.name === 'Correos de ejemplo').parameters.jsCode = `return ${JSON.stringify(correos)}.map((json) => ({ json }));`;
  delete w.connections['Normalizar y guardar'];
  return w;
}
// 04 sin el disparador programado (se lanza con n8n execute).
function w04() {
  const w = repo('04-ejecutor-acciones.json');
  w.id = ID.w04;
  w.name = 'zz Prueba 04 reenvios desactivados (#659)';
  w.nodes = w.nodes.filter((n) => !['n8n-nodes-base.scheduleTrigger', 'n8n-nodes-base.stickyNote'].includes(n.type));
  delete w.connections['Cada minuto'];
  return w;
}

async function conN8n() {
  console.log('\n## 5. n8n: 90, 03 y 04');
  const b = await P.prepararBase('reenvios-659-n8n', { migraciones: 'todas', log });
  let n = null;
  try {
    const u = utilidades(b);
    ok(b.migraciones.includes(`${D35}.sql`) && u.ajuste() === 'off', `base con todas las migraciones (${b.migraciones.length}, la 023 incluida): forwards_enabled off`);
    n = await P.arrancarN8n(b, { agente: 'probar-reenvios-desactivados', log,
      workflows: ['02-normalizar-y-guardar.json', '03-reglas.json', '08-guardar-adjuntos.json', '90-prueba-sin-cuentas.json', w04()],
      publicar: [ID.w02, ID.w03, ID.w08] });
    const publicar03 = async (w) => {
      await n.importarWorkflow(w);
      const x = await n.exec(['n8n', 'publish:workflow', `--id=${ID.w03}`], { tiempo: 120000 });
      if (x.status !== 0) throw new Error(`publish 03: ${x.err || x.out}`);
    };
    const correr = async (id) => {
      const x = await n.ejecutarWorkflow(id);
      if (x.error) throw new Error(`${id}: ${x.error}`);
      return x;
    };
    const forwards = () => Number(u.v("SELECT count(*) FROM mail.actions WHERE action = 'forward';"));

    let x = await correr(ID.w90);
    const demo = b.filas(`SELECT e.account || ' | ' || e.subject || ' | ' || array_to_string(e.tags, ',') || ' | '
      || coalesce(string_agg(a.action, ',' ORDER BY a.id), '') AS f
      FROM mail.emails e LEFT JOIN mail.actions a ON a.email_id = e.id WHERE e.account LIKE 'demo.%' GROUP BY e.id ORDER BY e.id`).map((f) => f.f);
    ok(forwards() === 0, `90 con el valor por defecto: 0 filas forward (${(x.ms / 1000).toFixed(1)} s)`);
    demo.forEach((f) => log(f));
    const fila = (re) => demo.find((f) => re.test(f)) || '';
    ok(/\| [^|]*reenviado[^|]* \| $/.test(fila(/^demo\.gmail@example\.test \| Extracto/)) && /reenviado/.test(fila(/^demo\.m365@example\.test/))
      && /\| \S+$/.test(fila(/Factura #123/)) && /mark_read/.test(fila(/Novedades/)),
    'las demás acciones y etiquetas de 90 siguen (factura y boletín con sus acciones); reenvio-ejemplo etiqueta reenviado sin forward', demo.join('\n'));
    ok(Number(u.v("SELECT count(*) FROM mail.notifications n JOIN mail.emails e ON e.id = n.email_id WHERE n.rule = 'reenvio-ejemplo' AND e.account LIKE 'demo.%';")) === 2,
      'reenvio-ejemplo sigue alertando (demo.gmail y demo.m365)');

    await publicar03(R.reglasConReenvio(repo('03-reglas.json')));
    await n.importarWorkflow(arnes([gmail(CTA.gmail, 1), outlook(CTA.outlook, 'personal', 2)]));
    await correr(ID.arnes);
    ok(forwards() === 0 && Number(u.v(`SELECT count(*) FROM mail.emails WHERE account IN ('${CTA.gmail}', '${CTA.outlook}') AND 'reenviado' = ANY (tags);`)) === 2,
      '03 con una regla con forward_to y el ajuste off: no encola forward (sí etiqueta)');

    await publicar03(R.reglasAntiguas(repo('03-reglas.json')));
    await n.importarWorkflow(arnes([gmail(CTA.gmail, 3), outlook(CTA.outlook, 'personal', 4)]));
    await correr(ID.arnes);
    const viejos = b.filas("SELECT id, email_id FROM mail.actions WHERE action = 'forward' AND status = 'pending'");
    ok(viejos.length === 2, `03 antiguo (sin la comprobación del ajuste): encola ${viejos.length} forward`);
    const x1 = await correr(ID.w04);
    const x2 = await correr(ID.w04);
    const http = [...Object.keys(x1.runData), ...Object.keys(x2.runData)].filter((k) => /^HTTP:|Sin nodo HTTP/.test(k));
    ok(http.length === 0, '04 dos veces: ningún nodo HTTP ni "Sin nodo HTTP" se ejecuta', http.join(', '));
    ok(viejos.every((f) => u.cerrado(f.email_id) && u.alertas(f.email_id, 'reenvios_desactivados') === 1),
      'los forward del 03 antiguo quedan en error/99 con el motivo D35 y una sola alerta por correo',
      viejos.map((f) => `${u.estado(f.email_id)} alertas ${u.alertas(f.email_id, 'reenvios_desactivados')}`).join(' || '));

    u.v(R.ACTIVAR);
    await publicar03(R.reglasConReenvio(repo('03-reglas.json')));
    await n.importarWorkflow(arnes([gmail(CTA.gmail, 5), outlook(CTA.m365, 'm365', 6)]));
    await correr(ID.arnes);
    const nuevos = b.filas(`SELECT e.account, a.status FROM mail.actions a JOIN mail.emails e ON e.id = a.email_id
      WHERE a.action = 'forward' AND (a.status = 'pending' OR e.account = '${CTA.m365}')`);
    ok(nuevos.length === 1 && nuevos[0].account === CTA.gmail && nuevos[0].status === 'pending',
      'con on, 03 encola el forward de la cuenta personal y ninguno de la m365', JSON.stringify(nuevos));
    const r = u.reclamar();
    ok(!viejos.some((f) => u.ids(f.email_id).some((id) => r.includes(id))), 'los cerrados mientras estaba off no se reclaman al activar');
    u.v(R.DESACTIVAR);
  } finally {
    if (n) ok(await n.parar(), 'n8n de la prueba retirado');
    const q = await b.retirar();
    ok(q.quedan.length === 0, `base ${b.base} retirada`, q.quedan.join(', '));
  }
}

async function main() {
  console.log(`# Prueba de #659 (D35, reenvios desactivados): modo ${P.MODO}`);
  const a = await P.prepararBase('reenvios-659-stack', { migraciones: STACK, log });
  try {
    const u = utilidades(a);
    const e = await migracion(a, u);
    await claim(a, u, e);
    permisos(a, u);
    deshacer(a, u);
  } catch (err) {
    ok(false, `parte SQL: ${err.message.split('\n')[0]}`, err.stack);
  } finally {
    const q = await a.retirar();
    ok(q.quedan.length === 0, `base ${a.base} retirada`, q.quedan.join(', '));
  }
  if (!SIN_N8N) {
    try { await conN8n(); } catch (err) { ok(false, `parte n8n: ${err.message.split('\n')[0]}`, err.stack); }
  }
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\n${fallos ? `FALLOS: ${fallos}` : 'TODO OK'}: reenvios automaticos desactivados por defecto (D35, #659)`);
  process.exit(fallos ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
