#!/usr/bin/env node
// Prueba de la migración 028 (#769): etiquetas mailhub/<etiqueta> de las reglas en Gmail, en una base de
// tests/sql/base-prueba.js (por defecto, el Postgres compartido de mailhub-pruebas) con todas las migraciones y datos
// fake example.test. Hace de 04: llama a mail.enqueue_gmail_labels, reserva con claim_actions y cierra con
// finish_action como lo haría «Resultado» con las respuestas de Gmail simuladas:
//   1. con las reglas en pausa o simulacro no encola nada;
//   2. sin ids: primero sync_labels, luego create_label (la padre «mailhub» primero), y solo entonces add_labels;
//   3. una acción add_labels por correo con solo etiquetas mailhub/ de la lista (nada de 'reenviado' ni 'historico'),
//      sin archivar, marcar leído ni reenviar; idempotente; si cambian las etiquetas locales, solo las que faltan;
//   4. de los más recientes a los más antiguos y dentro del tope de etiquetas de la 029 (#773, gmail_labels_daily_cap;
//      aquí 140 y luego 260): history_step sigue avanzando y el freno no salta;
//   5. «Invalid label»: olvida el id, vuelve a sincronizar o crear y reencola tras agotar los reintentos;
//   6. sync_labels guarda solo las etiquetas mailhub (nunca las del usuario) y olvida las que ya no están;
//   7. Outlook y m365 no reciben nada; permisos de mail_app y mail_reader; deshacer y volver a aplicar.
// Nunca toca el stack real.
// Uso: scripts\turno-prueba.ps1 -- node tests/sql/probar-etiquetas-gmail.js [--efimero]
'use strict';

const fs = require('fs');
const path = require('path');
const P = require('./base-prueba');

const RAIZ = path.resolve(__dirname, '..', '..');
const CTA = 'fake.etiquetas769@example.test';
const OUTLOOK = 'fake.outlook769@example.test';
const M365 = 'fake.m365-769@example.test';
let fallos = 0;

function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  console.log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}
const lit = (o) => `$j$${JSON.stringify(o)}$j$`;

(async () => {
  console.log('\n## Base de prueba con todas las migraciones');
  const pg = await P.prepararBase('etiquetas-769', { migraciones: 'todas', log: (x) => console.log(`      ${x}`) });
  const n = (sql) => Number(pg.valor(sql));
  // Llamadas seguidas: sin la espera entre pasadas de la 048.
  pg.valor(`INSERT INTO mail.settings (key, value) VALUES ('gmail_labels_min_interval_s', '0') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;`);
  const encolar = (limite = 20) => JSON.parse(pg.valor(`SELECT mail.enqueue_gmail_labels(${limite});`, 'mail_app'));
  const modo = (valor, hasta) => pg.valor(`INSERT INTO mail.settings (key, value) VALUES ('rules_mode', '${valor}') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
${hasta ? `INSERT INTO mail.settings (key, value) VALUES ('rules_simulation_until', '${hasta}') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;` : ''}`);
  let seq = 0;
  const correo = (cuenta, tags, { provider = 'gmail', kind = 'personal', horas = 0 } = {}) => {
    seq++;
    const id = n(`SELECT email_id FROM mail.upsert_email(${lit({ provider, account: cuenta, account_kind: kind, message_id: `f769${seq.toString(16).padStart(8, '0')}`,
      subject: `Asunto fake 769 ${seq}`, from_addr: `avisos${seq}@tienda769.example.test`, body_text: 'cuerpo fake', has_attachments: false,
      received_at: new Date(Date.now() - horas * 3600000).toISOString() })}::jsonb);`, 'mail_app');
    pg.valor(`SELECT mail.apply_rules_guarded(${lit({ email_id: id, rule: 'fake-769', tags, notifications: [], actions: [] })}::jsonb);`, 'mail_app');
    return id;
  };
  // Lo que haría 04 con las respuestas de Gmail: ids fake de etiquetas y, opcionalmente, un error por acción.
  const gmail = new Map([['Label_user1', 'Personal fake'], ['INBOX', 'INBOX']]);
  let proximo = 100;
  const ejecutar = ({ error } = {}) => {
    const reservadas = pg.filas('SELECT id, provider, account, action, payload FROM mail.claim_actions(50)', 'mail_app');
    for (const a of reservadas) {
      let r;
      const fallo = error?.(a);
      if (fallo) r = { id: a.id, ok: false, error: fallo, result: null };
      else if (a.action === 'sync_labels') {
        const labels = [...gmail].filter(([, name]) => /^mailhub(\/[a-z0-9-]{1,40})?$/.test(name)).map(([id, name]) => ({ id, name }));
        r = { id: a.id, ok: true, result: { status: 200, id: null, labels } };
      } else if (a.action === 'create_label') {
        if ([...gmail.values()].includes(a.payload.name)) r = { id: a.id, ok: false, error: 'HTTP 409: Label name exists or conflicts', result: null };
        else {
          const id = `Label_${proximo++}`;
          gmail.set(id, a.payload.name);
          r = { id: a.id, ok: true, result: { status: 200, id, labels: [{ id, name: a.payload.name }] } };
        }
      } else if (a.action === 'add_labels') {
        const malo = (a.payload.labelIds || []).find((x) => !gmail.has(x));
        r = malo ? { id: a.id, ok: false, error: `HTTP 400: {"error":{"code":400,"message":"Invalid label: ${malo}"}}`, result: null }
          : { id: a.id, ok: true, result: { status: 200, id: 'msg' } };
      } else r = { id: a.id, ok: true, result: { status: 200, id: null } };
      pg.valor(`SELECT mail.finish_action(${lit(r)}::jsonb);`, 'mail_app');
    }
    return reservadas;
  };
  const acciones = (extra = '') => pg.filas(`SELECT a.id, a.email_id, a.action, a.payload, a.status, a.source, a.rule FROM mail.actions a WHERE a.account = '${CTA}' ${extra} ORDER BY a.id`);
  const mapa = () => Object.fromEntries(pg.filas(`SELECT name, label_id FROM mail.gmail_labels WHERE account = '${CTA}'`).map((x) => [x.name, x.label_id]));

  try {
    console.log('\n## Archivos del repo');
    const mig = fs.readFileSync(path.join(RAIZ, 'sql', 'migrations', '028-etiquetas-gmail.sql'), 'utf8');
    ok(!/\b(archive|trash|forward|mark_read)\b/.test(mig.split('\n').filter((l) => !l.trim().startsWith('--') && /INSERT INTO mail\.actions/.test(l)).join('\n')),
      'la 028 solo inserta add_labels, sync_labels y create_label');
    const w04 = JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', '04-ejecutor-acciones.json'), 'utf8'));
    const w00 = JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', '00-mailhub-gmail-completo.json'), 'utf8'));
    for (const [w, pre, http] of [[w04, '', 'HTTP: tu.cuenta@gmail.com'], [w00, '04 · ', '04 · HTTP: Gmail']]) {
      const leer = w.nodes.find((x) => x.name === `${http} (leer)`);
      ok(leer?.parameters.method === 'GET' && !leer.parameters.sendBody && leer.parameters.nodeCredentialType === 'gmailOAuth2',
        `${w.name}: «${http} (leer)» es un GET sin cuerpo con la credencial de Gmail`);
      const si = w.connections[`${pre}¿Leer de Gmail?`]?.main;
      ok(si?.[0]?.[0]?.node === `${http} (leer)` && si?.[1]?.[0]?.node === http, `${w.name}: «¿Leer de Gmail?» separa los GET del resto`);
      const enc = w.nodes.find((x) => x.name === `${pre}Encolar etiquetas`);
      ok(/SELECT mail\.enqueue_gmail_labels\(20\)/.test(enc?.parameters.query ?? '') && enc.credentials.postgres.id === 'mailhubPgApp0001',
        `${w.name}: «Encolar etiquetas» llama a enqueue_gmail_labels(20) con mail_app`);
    }
    const entrada = w00.connections['04 · Entrada'].main[0].map((c) => c.node);
    ok(JSON.stringify(entrada) === JSON.stringify(['04 · Reservar acciones', '04 · Encolar etiquetas']), '00: 04 reserva primero y encola después', JSON.stringify(entrada));
    ok(w00.connections['04 · Encolar etiquetas']?.main?.[1]?.[0]?.node === 'Fallos de los tramos', '00: un fallo de «Encolar etiquetas» va a «Fallos de los tramos»');
    const construir = w04.nodes.find((x) => x.name === 'Construir petición').parameters.jsCode;
    ok(/case 'sync_labels':\n\s+return \{ method: 'GET', url: `\$\{GMAIL\}\/labels` \};/.test(construir)
      && /MAILHUB\.test\(p\.name/.test(construir), 'Construir petición: sync_labels es GET /labels y create_label solo con nombres mailhub');
    const resultado = w04.nodes.find((x) => x.name === 'Resultado').parameters.jsCode;
    ok(/MAILHUB\.test/.test(resultado) && /labels: etiquetas\(req\.action, res\.body\)/.test(resultado), 'Resultado: solo guarda las etiquetas mailhub');

    console.log('\n## Modos de las reglas');
    const e1 = correo(CTA, ['promocion', 'candidato-papelera'], { horas: 5 });
    modo('pausado');
    let r = encolar();
    ok(r.encoladas === 0 && r.motivo === 'reglas_pausado', 'pausado: no encola', JSON.stringify(r));
    modo('simulacro', new Date(Date.now() + 86400000).toISOString().replace(/\.\d{3}Z$/, 'Z'));
    r = encolar();
    ok(r.encoladas === 0 && r.motivo === 'reglas_simulacro', 'simulacro: no encola', JSON.stringify(r));
    modo('activo');
    ok(acciones().length === 0, 'sin acciones mientras no está activo');

    console.log('\n## Sin ids: sincronizar, crear y etiquetar');
    r = encolar();
    ok(r.encoladas === 1 && r.cuentas[0].motivo === 'leyendo_etiquetas' && acciones().map((a) => a.action).join() === 'sync_labels',
      'primero sync_labels', JSON.stringify(r));
    r = encolar();
    ok(r.encoladas === 0 && r.cuentas[0].motivo === 'esperando_etiquetas', 'con sync_labels en cola espera', JSON.stringify(r));
    ejecutar();
    ok(Object.keys(mapa()).length === 0, 'sync_labels no guarda las etiquetas del usuario', JSON.stringify(mapa()));
    r = encolar();
    const creadas = acciones("AND a.action = 'create_label'").map((a) => a.payload.name);
    ok(JSON.stringify(creadas) === JSON.stringify(['mailhub', 'mailhub/candidato-papelera', 'mailhub/promocion']),
      'después create_label de la padre y de las que faltan, la padre primero', JSON.stringify(creadas));
    ejecutar();
    ok(Object.keys(mapa()).length === 3, 'ids guardados de las 3 etiquetas creadas', JSON.stringify(mapa()));
    r = encolar();
    let add = acciones("AND a.action = 'add_labels'");
    ok(r.encoladas === 1 && add.length === 1 && add[0].email_id === e1 && add[0].rule === 'mailhub-etiquetas' && add[0].source === 'rule'
      && JSON.stringify(add[0].payload.labelNames) === JSON.stringify(['mailhub/candidato-papelera', 'mailhub/promocion'])
      && JSON.stringify(add[0].payload.labelIds) === JSON.stringify([mapa()['mailhub/candidato-papelera'], mapa()['mailhub/promocion']]),
    'una acción add_labels con los dos ids, como acción de reglas', JSON.stringify(add));
    ejecutar();
    ok(acciones("AND a.action = 'add_labels' AND a.status = 'done'").length === 1, 'add_labels hecha');
    r = encolar();
    ok(r.encoladas === 0 && r.cuentas[0].motivo === 'al_dia', 'idempotente: al día, no encola nada más', JSON.stringify(r));

    console.log('\n## Solo las etiquetas de la lista');
    const e2 = correo(CTA, ['reenviado', 'historico', 'sin-lista'], { horas: 4 });
    r = encolar();
    ok(r.encoladas === 0 && acciones(`AND a.email_id = ${e2}`).length === 0, "'reenviado', 'historico' y otras: nada", JSON.stringify(r));
    pg.valor(`SELECT mail.apply_rule_result(${lit({ email_id: e1, tags: ['boletin'] })}::jsonb);`, 'mail_app');
    encolar();
    ejecutar();
    encolar();
    add = acciones(`AND a.email_id = ${e1} AND a.action = 'add_labels'`);
    ok(add.length === 2 && JSON.stringify(add[1].payload.labelNames) === JSON.stringify(['mailhub/boletin']),
      'etiqueta local nueva: solo se encola la que falta', JSON.stringify(add.map((a) => a.payload)));
    ejecutar();
    ok(n("SELECT count(*) FROM mail.actions WHERE action IN ('archive', 'mark_read', 'forward')") === 0, 'ninguna acción de archivar, marcar leído o reenviar');

    console.log('\n## Más recientes primero y presupuesto del freno');
    const viejo = correo(CTA, ['apps'], { horas: 100 });
    const nuevo = correo(CTA, ['apps'], { horas: 1 });
    encolar();
    ejecutar();
    encolar(1);
    add = acciones("AND a.action = 'add_labels' AND a.status = 'pending'");
    ok(add.length === 1 && add[0].email_id === nuevo, 'con límite 1, primero el más reciente', JSON.stringify(add.map((a) => a.email_id)));
    encolar();
    ok(acciones(`AND a.email_id = ${viejo} AND a.action = 'add_labels'`).length === 1, 'luego el más antiguo');
    ejecutar();
    pg.valor(`DO $do$
DECLARE v_id bigint;
BEGIN
  FOR i IN 1..320 LOOP
    SELECT email_id INTO v_id FROM mail.upsert_email(jsonb_build_object('provider', 'gmail', 'account', '${CTA}', 'account_kind', 'personal',
      'message_id', 'f769b' || lpad(i::text, 6, '0'), 'subject', 'Promo fake 769', 'from_addr', 'promo@tienda769.example.test',
      'body_text', 'cuerpo fake', 'has_attachments', false, 'received_at', (now() - make_interval(hours => 10 + i))::text));
    PERFORM mail.apply_rule_result(jsonb_build_object('email_id', v_id, 'tags', '["promocion"]'::jsonb));
  END LOOP;
END $do$;`, 'mail_app');
    pg.valor(`INSERT INTO mail.history_import (provider, account, state) VALUES ('gmail', '${CTA}', 'importando');`);
    // Desde la 029 (#773) el tope es el suyo (gmail_labels_daily_cap), también con el histórico en curso.
    const tope = (valor) => pg.valor(`UPDATE mail.settings SET value = '${valor}' WHERE key = 'gmail_labels_daily_cap';`);
    tope(140);
    for (let i = 0; i < 20; i++) encolar(50);
    const usadas = () => n(`SELECT count(*) FROM mail.actions WHERE account = '${CTA}' AND source = 'rule' AND created_at > now() - interval '24 hours'`);
    ok(usadas() === 140, `con el tope de etiquetas en 140, como mucho 140 acciones de etiquetas en 24 h (${usadas()})`);
    r = encolar();
    ok(r.encoladas === 0 && r.cuentas[0].motivo === 'tope_etiquetas_24h', 'luego espera (tope_etiquetas_24h)', JSON.stringify(r));
    const paso = JSON.parse(pg.valor(`SELECT mail.history_step(${lit({ provider: 'gmail', account: CTA, lote: 20, reserva: 40, acciones_por_correo: 3 })}::jsonb);`, 'mail_app'));
    ok(paso.accion !== 'esperar' || paso.motivo !== 'tope_24h', 'mail.history_step no espera por tope_24h', JSON.stringify(paso));
    pg.valor(`UPDATE mail.history_import SET state = 'terminado' WHERE account = '${CTA}';`);
    tope(260);
    for (let i = 0; i < 20; i++) encolar(50);
    ok(usadas() === 260, `con el tope en 260, como mucho 260 (${usadas()})`);
    ok(pg.valor('SELECT mail.rules_mode();') === 'activo' && n("SELECT count(*) FROM mail.notifications WHERE rule = 'freno_reglas'") === 0, 'el freno no ha saltado');
    const e3 = correo(CTA, ['factura']);
    const g = JSON.parse(pg.valor(`SELECT mail.apply_rules_guarded(${lit({ email_id: e3, rule: 'facturas', lote: 'l769', lote_total: 1, tags: ['factura'], notifications: [],
      actions: [{ action: 'add_labels', rule: 'facturas', payload: { labelIds: ['IMPORTANT'] } }] })}::jsonb);`, 'mail_app'));
    ok(g.modo === 'activo', 'las reglas de 03 siguen teniendo margen bajo el tope de 300', JSON.stringify(g));
    pg.valor(`UPDATE mail.actions SET created_at = created_at - interval '25 hours' WHERE account = '${CTA}';`);
    for (let i = 0; i < 80; i++) {
      const encoladas = encolar(50).encoladas;
      if (!ejecutar().length && !encoladas) break;
    }
    r = encolar();
    ok(r.cuentas[0].motivo === 'al_dia' && r.cuentas[0].pendientes === 0, 'pasadas 24 h termina con todos', JSON.stringify(r));
    const sinDuplicar = n(`SELECT count(*) FROM (SELECT a.email_id, x FROM mail.actions a, jsonb_array_elements_text(a.payload->'labelNames') x
      WHERE a.account = '${CTA}' AND a.rule = 'mailhub-etiquetas' AND a.action = 'add_labels' GROUP BY 1, 2 HAVING count(*) > 1) d`);
    ok(sinDuplicar === 0, 'ningún nombre encolado dos veces para el mismo correo');

    console.log('\n## Invalid label: el usuario borró la etiqueta en Gmail');
    const borrada = mapa()['mailhub/apps'];
    gmail.delete(borrada);
    const e4 = correo(CTA, ['apps']);
    encolar();
    for (let i = 0; i < 3; i++) {
      ejecutar();
      pg.valor(`UPDATE mail.actions SET updated_at = now() - interval '6 minutes' WHERE status = 'error';`);
    }
    ok(acciones(`AND a.email_id = ${e4} AND a.status = 'error'`).length === 1 && !mapa()['mailhub/apps'], 'falla con Invalid label y se olvida el id');
    pg.valor(`UPDATE mail.actions SET executed_at = now() - interval '31 minutes' WHERE action = 'sync_labels';`);
    for (let i = 0; i < 4; i++) { encolar(); ejecutar(); }
    ok(mapa()['mailhub/apps'] && mapa()['mailhub/apps'] !== borrada, 'la etiqueta se vuelve a crear con otro id', JSON.stringify(mapa()));
    ok(acciones(`AND a.email_id = ${e4} AND a.action = 'add_labels' AND a.status = 'done'`).length === 1, 'y el correo se reencola y queda etiquetado');

    console.log('\n## create_label con 409 y sync_labels que olvida');
    pg.valor(`DELETE FROM mail.gmail_labels WHERE account = '${CTA}' AND name = 'mailhub/boletin';`);
    correo(CTA, ['boletin']);
    pg.valor(`UPDATE mail.actions SET executed_at = now() - interval '31 minutes' WHERE action = 'sync_labels';`);
    encolar();
    ejecutar();
    ok(!!mapa()['mailhub/boletin'], 'sync_labels recupera el id de una etiqueta que ya existía en Gmail', JSON.stringify(mapa()));
    gmail.delete(mapa()['mailhub/boletin']);
    pg.valor(`INSERT INTO mail.actions (provider, account, action, payload, source, rule) VALUES ('gmail', '${CTA}', 'sync_labels', '{}', 'rule', 'mailhub-etiquetas');`);
    ejecutar();
    ok(!mapa()['mailhub/boletin'] && Object.keys(mapa()).length > 0 && Object.keys(mapa()).every((k) => [...gmail.values()].includes(k)),
      'sync_labels olvida las que ya no están en Gmail', JSON.stringify(mapa()));
    ok(pg.filas(`SELECT result FROM mail.actions WHERE account = '${CTA}' AND action = 'sync_labels'`).every((x) => !JSON.stringify(x).includes('Personal fake')),
      'el resultado guardado no tiene las etiquetas del usuario');
    // Aunque a finish_action le llegara la lista completa de Gmail, solo guarda ids de etiquetas mailhub.
    const sync = n(`INSERT INTO mail.actions (provider, account, action, payload, source, rule, status) VALUES ('gmail', '${CTA}', 'sync_labels', '{}', 'rule', 'mailhub-etiquetas', 'running') RETURNING id;`);
    pg.valor(`SELECT mail.finish_action(${lit({ id: sync, ok: true, result: { status: 200, labels: [...[...gmail].map(([id, name]) => ({ id, name })), { id: 'Label_x', name: 'mailhub/../otra' }] } })}::jsonb);`, 'mail_app');
    ok(Object.keys(mapa()).every((k) => /^mailhub(\/[a-z0-9-]+)?$/.test(k)) && !Object.values(mapa()).includes('Label_user1') && !Object.values(mapa()).includes('Label_x'),
      'finish_action ignora las etiquetas que no son mailhub', JSON.stringify(mapa()));

    console.log('\n## Outlook y m365');
    correo(OUTLOOK, ['promocion'], { provider: 'outlook' });
    correo(M365, ['promocion'], { provider: 'outlook', kind: 'm365' });
    encolar();
    ok(n(`SELECT count(*) FROM mail.actions WHERE account IN ('${OUTLOOK}', '${M365}')`) === 0, 'las cuentas de Outlook y m365 no reciben nada');

    console.log('\n## Permisos');
    let error = pg.psql(`SELECT mail.enqueue_gmail_labels(20);`, 'mail_reader');
    ok(error.status !== 0 && /permission denied/.test(error.err), 'mail_reader no ejecuta enqueue_gmail_labels', error.err);
    error = pg.psql('SELECT count(*) FROM mail.gmail_labels;', 'mail_reader');
    ok(error.status !== 0 && /permission denied/.test(error.err), 'mail_reader no lee mail.gmail_labels', error.err);
    error = pg.psql(`INSERT INTO mail.gmail_labels (account, name, label_id) VALUES ('${CTA}', 'Personal', 'Label_9');`, 'mail_app');
    ok(error.status !== 0 && /check/.test(error.err), 'mail.gmail_labels solo admite nombres mailhub', error.err);
    error = pg.psql(`INSERT INTO mail.actions (provider, account, action, source) VALUES ('gmail', '${CTA}', 'archive', 'rule');`, 'mail_app');
    ok(error.status !== 0 && /actions_check/.test(error.err), 'archive sigue necesitando un correo', error.err);

    console.log('\n## sql/deshacer/028 y volver a aplicar');
    const leer = (...p) => fs.readFileSync(path.join(RAIZ, 'sql', ...p), 'utf8');
    error = pg.psql(leer('deshacer', '028-etiquetas-gmail.sql'));
    const quedan = pg.valor(`SELECT concat_ws(' ', to_regclass('mail.gmail_labels')::text, to_regprocedure('mail.enqueue_gmail_labels(int)')::text,
      to_regprocedure('mail.gmail_labels_missing(text)')::text, (SELECT version FROM mail.schema_migrations WHERE version = '028-etiquetas-gmail'),
      (SELECT count(*)::text FROM mail.actions WHERE action IN ('sync_labels', 'create_label') HAVING count(*) > 0));`);
    ok(error.status === 0 && quedan === '', 'el deshacer quita tabla, funciones, acciones nuevas y la fila de schema_migrations', error.err || quedan);
    error = pg.psql(`BEGIN;\nINSERT INTO mail.schema_migrations (version) VALUES ('028-etiquetas-gmail');\n${mig}\n;COMMIT;\n`);
    ok(error.status === 0 && encolar().cuentas.length >= 1, 'la 028 se vuelve a aplicar', error.err);
    error = pg.psql(`BEGIN;\n${mig}\n;ROLLBACK;\n`);
    ok(error.status === 0, 'aplicarla otra vez no falla (idempotente)', error.err);
  } catch (e) {
    ok(false, e.message.split('\n')[0], e.stack);
  } finally {
    const { quedan } = await pg.retirar();
    ok(!quedan.length, 'sin restos (contenedor cliente, base y roles)', quedan.join(', '));
  }
  console.log(`\n${fallos ? `${fallos} FALLO(S)` : 'Todo correcto'}`);
  process.exitCode = fallos ? 1 : 0;
})();
