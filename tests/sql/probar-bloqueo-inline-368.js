#!/usr/bin/env node
// Prueba de la migración 021 (#368) en el entorno de pruebas compartido (tests/lib/entorno-compartido.js): una base t_*
// propia con sql/init.sql y todas las migraciones, y otra sin la 021 para reproducir el fallo. Datos fake example.test y
// fechas simuladas (created_at de los forward). No toca el stack real ni arranca Postgres propio.
//   - Un forward retenido por imágenes inline sin obtener (inline_missing > 0) se bloquea a los
//     attachments_pipeline_timeout_min minutos (60 por defecto), con el modo estricto encendido y apagado, con una sola
//     alerta inline_bloqueado por correo; antes de ese tiempo sigue pendiente.
//   - Sin regresión: lo apto se reclama igual y el modo estricto bloquea lo incompleto como en la 005.
//   - m365 nunca reenvía; la migración se puede volver a ejecutar.
// Uso: scripts\turno-prueba.ps1 -- node tests/sql/probar-bloqueo-inline-368.js
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const E = require('../lib/entorno-compartido');

const RAIZ = path.resolve(__dirname, '..', '..');
const MIGRACION = '021-bloqueo-inline-sin-obtener';
const D35 = '023-reenvios-desactivados';
const REENVIOS = require('../lib/reenvios');
const OUTLOOK = 'fake.outlook@example.test';
const M365 = 'fake.m365@example.test';
const CUERPO = 'CUERPO-FAKE-368 que nunca debe aparecer en una alerta';
const FORWARD = (n = 1) => JSON.stringify(Array.from({ length: n }, (_, i) => ({ action: 'forward', payload: { to: [`contabilidad${i + 1}@example.test`] }, rule: `reenvio-${i + 1}` })));
let fallos = 0;

function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  console.log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}

const lit = (o) => `$j$${typeof o === 'string' ? o : JSON.stringify(o)}$j$`;
const consulta05 = (nombre) => JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', '05-servidor-mcp.json'), 'utf8'))
  .nodes.find((n) => n.name === nombre).parameters.query.trim().replace(/;$/, '');

// psql en paralelo dentro del contenedor compartido, para la prueba de concurrencia.
function psqlEnParalelo(db, texto, usuario) {
  return new Promise((resolve) => {
    const p = spawn('docker', ['exec', '-i', '-e', 'PGCLIENTENCODING=UTF8', E.contenedor('postgres'), 'psql', '-X', '-q', '-At',
      '-v', 'ON_ERROR_STOP=1', '-U', usuario, '-d', db.base]);
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (status) => resolve({ ok: status === 0, out: out.trim(), err: err.trim() }));
    p.stdin.end(texto);
  });
}

function utilidades(db) {
  const v = (q, rol) => db.valor(q, rol);
  const n = async (q, rol) => Number(await v(q, rol));
  const correo = async (mid, o = {}) => n(`SELECT email_id FROM mail.upsert_email(${lit({ provider: 'outlook', account: OUTLOOK, account_kind: 'personal',
    message_id: mid, subject: `Boletín fake ${mid}`, from_addr: 'boletin@tienda.example.test', body_text: CUERPO, has_attachments: false,
    received_at: new Date(Date.now() - 3 * 3600000).toISOString(), ...o })}::jsonb);`, 'mail_app');
  const reenviar = (id, cuantos = 1) => v(`SELECT mail.apply_rule_result(jsonb_build_object('email_id', ${id}, 'actions', ${lit(FORWARD(cuantos))}::jsonb));`, 'mail_app');
  const anunciar = (id, faltan, partes = 0) => v(`SELECT mail.register_attachments(jsonb_build_object('email_id', ${id}, 'parts', ${partes},
    'inline_missing', ${faltan}, 'attachments', '[]'::jsonb));`, 'mail_app');
  const forwards = async (id) => (await v(`SELECT string_agg(id::text, ',' ORDER BY id) FROM mail.actions WHERE email_id = ${id} AND action = 'forward';`)).split(',').filter(Boolean).map(Number);
  const envejecer = (id, minutos) => v(`UPDATE mail.actions SET created_at = now() - make_interval(mins => ${minutos}) WHERE email_id = ${id} AND action = 'forward';`);
  const estricto = (on) => v(`UPDATE mail.settings SET value = '${on ? 'on' : 'off'}' WHERE key = 'attachments_pipeline';`);
  const reclamar = async () => (await v('SELECT coalesce(string_agg(id::text, \',\' ORDER BY id), \'\') FROM mail.claim_actions(100);', 'mail_app')).split(',').filter(Boolean).map(Number);
  const estado = async (id) => v(`SELECT string_agg(status || '/' || attempts || '/' || coalesce(last_error, '-'), ' | ' ORDER BY id) FROM mail.actions WHERE email_id = ${id} AND action = 'forward';`);
  const alertas = (id, regla) => n(`SELECT count(*) FROM mail.notifications WHERE email_id = ${id} AND rule = '${regla}';`);
  // Adjunto registrado por 08 y con veredicto limpio de 09 (pending -> scanning -> finish_attachment clean).
  const adjuntoLimpio = async (id, sha) => {
    await v(`SELECT mail.register_attachments(jsonb_build_object('email_id', ${id}, 'parts', 1, 'attachments', ${lit([{ part_index: 0,
      filename: 'factura-fake.pdf', declared_mime: 'application/pdf', detected_mime: 'application/pdf', size_bytes: 1234, sha256: sha.repeat(64),
      storage_path: sha.repeat(64) }])}::jsonb));`, 'mail_app');
    const a = await n(`SELECT id FROM mail.attachments WHERE email_id = ${id};`);
    await v(`UPDATE mail.attachments SET status = 'scanning' WHERE id = ${a};`);
    await v(`SELECT mail.finish_attachment(${lit({ id: a, status: 'clean', av_engine: 'ClamAV prueba' })}::jsonb);`, 'mail_app');
  };
  return { v, n, correo, reenviar, anunciar, forwards, envejecer, estricto, reclamar, estado, alertas, adjuntoLimpio };
}

const BLOQUEADO = /^error\/99\/bloqueado: imágenes inline sin obtener de Outlook$/;

async function main(db, antes) {
  const u = utilidades(db);
  const { v, n } = u;

  ok((await v(`SELECT count(*) FROM mail.schema_migrations WHERE version = '${MIGRACION}';`)) === '1',
    `base ${db.base} con init.sql y ${db.migraciones.length} migraciones (${db.migraciones.map((m) => m.slice(0, 3)).join(', ')}), 021 registrada`);
  ok((await v("SELECT value FROM mail.settings WHERE key = 'attachments_pipeline_timeout_min';")) === '60', 'attachments_pipeline_timeout_min vale 60 por defecto');
  const privilegios = await v(`SELECT has_function_privilege('mail_app', f, 'EXECUTE') || ' ' || has_function_privilege('mail_reader', f, 'EXECUTE')
    || ' ' || has_function_privilege('public', f, 'EXECUTE') || ' ' || coalesce((SELECT has_function_privilege('mail_ai', f, 'EXECUTE')::text
       FROM pg_roles WHERE rolname = 'mail_ai'), 'sin mail_ai') FROM (SELECT 'mail.claim_actions(int)'::regprocedure AS f) x;`);
  ok(privilegios === 'true false false false', `claim_actions la siguen ejecutando solo mail_app (app reader public mail_ai: ${privilegios})`);

  // Escenarios: cada uno con su correo; los forward se envejecen simulando created_at.
  const esc = {};
  const nuevo = async (clave, { faltan = 0, partes = 0, minutos = 61, adjuntos = false, limpio = null, forwards = 1 } = {}) => {
    const id = await u.correo(`b368-${clave}`, { has_attachments: adjuntos });
    await u.reenviar(id, forwards);
    if (limpio) await u.adjuntoLimpio(id, limpio);
    if (faltan || partes) await u.anunciar(id, faltan, partes);
    await u.envejecer(id, minutos);
    esc[clave] = { id, fwd: await u.forwards(id) };
    return esc[clave];
  };

  for (const on of [false, true]) {
    const modo = on ? 'encendido' : 'apagado';
    const s = on ? 'on' : 'off';
    console.log(`\n## Modo estricto ${modo}`);
    await u.estricto(on);
    const a = await nuevo(`inl-61-${s}`, { faltan: 2 });
    const b = await nuevo(`inl-59-${s}`, { faltan: 1, minutos: 59 });
    const c = await nuevo(`limpio-61-${s}`, { adjuntos: true, limpio: on ? 'a' : 'b' });
    const d = await nuevo(`sin-adjuntos-61-${s}`);
    const f = await nuevo(`incompleto-61-${s}`, { adjuntos: true });
    const g = on ? await nuevo('inl-e-incompleto-61-on', { faltan: 1, partes: 1 }) : null;
    const h = await nuevo(`inl-dos-forward-61-${s}`, { faltan: 1, forwards: 2 });
    ok(await u.alertas(a.id, 'inline_sin_obtener') === 1 && await u.alertas(b.id, 'inline_sin_obtener') === 1,
      'antes de reclamar, cada correo con inline sin obtener tiene su alerta inline_sin_obtener de la 008');

    const r1 = await u.reclamar();
    const ea = await u.estado(a.id);
    ok(BLOQUEADO.test(ea) && !r1.includes(a.fwd[0]),
      `criterio 1: forward con inline_missing creado hace 61 min: no se reclama y queda error, attempts 99 y last_error de inline (${ea})`);
    ok(await u.alertas(a.id, 'inline_bloqueado') === 1 && await u.alertas(a.id, 'inline_sin_obtener') === 1,
      'criterio 2: una alerta inline_bloqueado, aparte de la inline_sin_obtener de la 008');
    const eb = await u.estado(b.id);
    ok(eb === 'pending/0/-' && !r1.includes(b.fwd[0]) && await u.alertas(b.id, 'inline_bloqueado') === 0,
      `criterio 3: el de hace 59 min sigue pending, no se reclama y no tiene alerta de bloqueo (${eb})`);
    ok(r1.includes(c.fwd[0]) && r1.includes(d.fwd[0]),
      'criterio 4: sin inline_missing, con su adjunto limpio o sin adjuntos, el forward de hace 61 min se reclama igual que antes', JSON.stringify(r1));
    const ef = await u.estado(f.id);
    if (on) {
      ok(/^error\/99\/bloqueado: adjuntos sin procesar \(modo estricto\)$/.test(ef) && await u.alertas(f.id, 'adjuntos_sin_procesar') === 1
        && await u.alertas(f.id, 'inline_bloqueado') === 0,
        `criterio 4: con adjuntos sin registrar, el modo estricto bloquea como en la 005, con su alerta adjuntos_sin_procesar y sin inline_bloqueado (${ef})`);
      const eg = await u.estado(g.id);
      ok(BLOQUEADO.test(eg) && await u.alertas(g.id, 'inline_bloqueado') === 1 && await u.alertas(g.id, 'adjuntos_sin_procesar') === 0,
        `inline sin obtener y además partes sin registrar: gana el bloqueo por inline, con una sola alerta (${eg})`);
    } else {
      ok(r1.includes(f.fwd[0]) && await u.alertas(f.id, 'adjuntos_sin_procesar') === 0,
        `criterio 4: con el modo estricto apagado, un correo con has_attachments sin filas se reclama como en la 004 (${ef})`);
    }
    const eh = await u.estado(h.id);
    ok(eh.split(' | ').length === 2 && eh.split(' | ').every((x) => BLOQUEADO.test(x)) && await u.alertas(h.id, 'inline_bloqueado') === 1,
      `dos forward del mismo correo: los dos bloqueados con una sola alerta (${eh})`);

    for (let i = 0; i < 3; i++) await u.reclamar();
    const repetidas = await n(`SELECT count(*) FROM (SELECT email_id FROM mail.notifications WHERE rule = 'inline_bloqueado' GROUP BY email_id HAVING count(*) > 1) x;`);
    ok(repetidas === 0 && await u.alertas(a.id, 'inline_bloqueado') === 1 && BLOQUEADO.test(await u.estado(a.id)) && (await u.estado(b.id)) === 'pending/0/-',
      'criterio 2: tres llamadas más a claim_actions: ninguna alerta repetida, el bloqueado sigue igual y el de 59 min sigue pending');
  }
  await u.estricto(false);

  console.log('\n## Alerta: sin cuerpo ni adjuntos y visible en alertas_recientes (05, como mail_reader)');
  const a = esc['inl-61-off'];
  const mensaje = await v(`SELECT message FROM mail.notifications WHERE email_id = ${a.id} AND rule = 'inline_bloqueado';`);
  ok(/^Reenvío BLOQUEADO: "Boletín fake b368-inl-61-off" tiene imágenes inline que no se pudieron obtener de Outlook y siguen sin escanear tras 60 min\./.test(mensaje)
    && !mensaje.includes('CUERPO-FAKE-368') && !/factura-fake|contabilidad/.test(mensaje), `mensaje con el asunto y sin cuerpo, adjuntos ni destinatarios: ${mensaje}`);
  const recientes = JSON.parse(await v(`SELECT coalesce(json_agg(x), '[]') FROM (${consulta05('alertas_recientes')}) x;`, 'mail_reader'));
  const visibles = recientes.filter((x) => x.rule === 'inline_bloqueado').map((x) => x.email_id);
  ok(visibles.includes(a.id) && visibles.includes(esc['inl-61-on'].id), `alertas_recientes las muestra (correos ${visibles.join(', ')})`);

  console.log('\n## Aviso horario de retenidos (#335)');
  const aviso = JSON.parse(await v('SELECT mail.alert_held_forwards(60, 24, 20);', 'mail_app'));
  ok(aviso.held === 0, `alert_held_forwards ya no cuenta los forward bloqueados (los de 59 min aún no tienen 60): ${JSON.stringify(aviso)}`);

  console.log('\n## Tiempo máximo configurable (attachments_pipeline_timeout_min)');
  await v("UPDATE mail.settings SET value = '30' WHERE key = 'attachments_pipeline_timeout_min';");
  const t31 = await nuevo('inl-31-ajuste-30', { faltan: 1, minutos: 31 });
  const t29 = await nuevo('inl-29-ajuste-30', { faltan: 1, minutos: 29 });
  await u.reclamar();
  const m31 = await v(`SELECT message FROM mail.notifications WHERE email_id = ${t31.id} AND rule = 'inline_bloqueado';`);
  ok(BLOQUEADO.test(await u.estado(t31.id)) && /tras 30 min/.test(m31) && (await u.estado(t29.id)) === 'pending/0/-',
    `con el ajuste a 30 min: el de 31 min se bloquea (${m31.slice(0, 60)}...) y el de 29 sigue pending`);
  await v("UPDATE mail.settings SET value = '60' WHERE key = 'attachments_pipeline_timeout_min';");

  console.log('\n## Concurrencia: dos claim_actions a la vez sobre el mismo correo');
  const cc = await nuevo('inl-concurrencia', { faltan: 1, forwards: 3 });
  const app = db.roles.mail_app.usuario;
  const lento = psqlEnParalelo(db, 'BEGIN;\nSELECT count(*) FROM mail.claim_actions(100);\nSELECT pg_sleep(2);\nCOMMIT;\n', app);
  await new Promise((r) => setTimeout(r, 700));
  const rapido = await psqlEnParalelo(db, 'SELECT count(*) FROM mail.claim_actions(100);', app);
  const rl = await lento;
  await u.reclamar();
  const ecc = await u.estado(cc.id);
  ok(rl.ok && rapido.ok && ecc.split(' | ').every((x) => BLOQUEADO.test(x)) && await u.alertas(cc.id, 'inline_bloqueado') === 1,
    `los tres forward bloqueados y una sola alerta (${ecc})`, `${rl.err} ${rapido.err}`);

  console.log('\n## Cuentas m365 (política de #333)');
  const m = await u.correo('b368-m365', { account: M365, account_kind: 'm365' });
  const intento = await db.sql(`SELECT mail.apply_rule_result(jsonb_build_object('email_id', ${m}, 'actions', ${lit(FORWARD(1))}::jsonb));`, 'mail_app');
  await u.anunciar(m, 1);
  await v(`SELECT mail.apply_rule_result(jsonb_build_object('email_id', ${m}, 'actions', '[{"action":"mark_read","rule":"leido"}]'::jsonb));`, 'mail_app');
  const directo = await db.sql(`INSERT INTO mail.actions (email_id, provider, account, action, payload, created_at)
    VALUES (${m}, 'outlook', '${M365}', 'forward', '{"to":["fuera@example.test"]}', now() - interval '2 hours');`);
  await v(`UPDATE mail.actions SET created_at = now() - interval '2 hours' WHERE email_id = ${m};`);
  const rm = await u.reclamar();
  const fm = await n(`SELECT count(*) FROM mail.actions WHERE account = '${M365}' AND action = 'forward';`);
  const leido = await n(`SELECT id FROM mail.actions WHERE email_id = ${m} AND action = 'mark_read';`);
  ok(fm === 0 && !directo.ok && /M365/.test(directo.err) && await u.alertas(m, 'inline_bloqueado') === 0,
    `ningún forward de m365, ni por apply_rule_result (${intento.ok ? 'lo ignora' : intento.err.split('\n')[0]}) ni con un INSERT directo (${directo.err.split('\n')[0].replace(/^psql:<stdin>:\d+: /, '')}), y sin alerta de bloqueo`);
  ok(rm.includes(leido), 'las demás acciones del correo m365 con inline sin obtener se reclaman como antes (mark_read)', JSON.stringify(rm));

  console.log('\n## La 021 se puede volver a ejecutar');
  const def = () => v("SELECT md5(prosrc) FROM pg_proc WHERE oid = 'mail.claim_actions(int)'::regprocedure;");
  const antesDef = await def();
  const totalAlertas = () => n("SELECT count(*) FROM mail.notifications WHERE rule IN ('inline_bloqueado', 'adjuntos_sin_procesar', 'inline_sin_obtener');");
  const antesAlertas = await totalAlertas();
  // La 023 (#659) redefine claim_actions sobre la de la 021: se vuelve a ejecutar detrás, como en el orden del stack.
  const cuerpo = [MIGRACION, D35].map((m) => fs.readFileSync(path.join(RAIZ, 'sql', 'migrations', `${m}.sql`), 'utf8')).join('\n');
  const r = await db.sql(`BEGIN;\n${cuerpo}\nCOMMIT;`);
  await u.reclamar();
  await u.reclamar();
  ok(r.ok && (await def()) === antesDef && (await totalAlertas()) === antesAlertas
    && (await v(`SELECT has_function_privilege('mail_app', 'mail.claim_actions(int)', 'EXECUTE') || ' ' || has_function_privilege('public', 'mail.claim_actions(int)', 'EXECUTE');`)) === 'true false',
    `segunda ejecución sin errores, con la misma función y permisos y sin alertas nuevas (${antesAlertas} alertas)`, r.err);

  console.log('\n## Reproducción del fallo en una base sin la 021');
  const w = utilidades(antes);
  for (const on of [false, true]) {
    await w.estricto(on);
    const id = await w.correo(`b368-antes-${on ? 'on' : 'off'}`);
    await w.reenviar(id);
    await w.anunciar(id, 2);
    await w.envejecer(id, 6 * 60);
    for (let i = 0; i < 2; i++) await w.reclamar();
    const e = await w.estado(id);
    ok(e === 'pending/0/-' && await w.alertas(id, 'inline_bloqueado') === 0,
      `sin la 021 y modo estricto ${on ? 'encendido' : 'apagado'}: el forward de hace 6 h seguía pending para siempre (${e})`);
  }
  const avisoAntes = JSON.parse(await antes.valor('SELECT mail.alert_held_forwards(60, 24, 20);', 'mail_app'));
  ok(avisoAntes.held === 2, `y el aviso horario lo seguía contando como retenido: ${JSON.stringify(avisoAntes)}`);
}

(async () => {
  const t = Date.now();
  let db = null;
  let antes = null;
  try {
    db = await E.crearBase('bloqueo-inline-368', { migraciones: 'todas', log: (x) => console.log(`      ${x}`) });
    // Esta prueba reenvía: activa los reenvíos (D35, #659) como haría el usuario con scripts/reenvios.ps1 -Activar.
    await db.valor(REENVIOS.ACTIVAR);
    // Sin la 021 ni la 023, que trae la claim_actions de la 021.
    antes = await E.crearBase('bloqueo-inline-368-antes', { migraciones: db.migraciones.filter((m) => !m.startsWith(MIGRACION) && !m.startsWith(D35)),
      log: (x) => console.log(`      ${x}`) });
    await main(db, antes);
  } catch (e) {
    fallos++;
    console.log(`FALLO ${e.stack || e.message}`);
  } finally {
    for (const b of [db, antes]) {
      if (!b) continue;
      const nombre = await E.borrarBase(b).catch((e) => { fallos++; console.log(`FALLO borrar ${b.base}: ${e.message}`); return null; });
      if (nombre) console.log(`      base ${nombre} borrada con sus roles`);
    }
    console.log(`\nResultado: ${fallos === 0 ? 'ok' : `${fallos} fallos`} (${((Date.now() - t) / 1000).toFixed(1)} s)`);
    process.exitCode = fallos ? 1 : 0;
  }
})();
