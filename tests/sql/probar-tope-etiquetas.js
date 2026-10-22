#!/usr/bin/env node
// Prueba de la migración 029 (#773): las acciones de etiquetas mailhub/... (regla 'mailhub-etiquetas' de 028) tienen su
// propio tope y no cuentan para el freno de 300 en 24 h ni para el ritmo del histórico. En una base de
// tests/sql/base-prueba.js con todas las migraciones y datos fake example.test:
//   1. 299 acciones de etiquetas en 24 h no frenan una acción de 03 (CA1); 300 de otras reglas sí, y la regla del 50 %
//      sigue igual (CA2);
//   2. tope propio gmail_labels_daily_cap, también con el histórico en curso (CA3); history_step no espera (CA4);
//   3. 429/5xx: pausa de 10 min (backoff_api) y se reencola lo que agotó los intentos (CA5);
//   4. solo add_labels/sync_labels/create_label; Outlook y m365 nada (CA6); el tope solo lo cambia el superusuario;
//   5. deshacer y volver a aplicar.
// Nunca toca el stack real.
// Uso: scripts\turno-prueba.ps1 -- node tests/sql/probar-tope-etiquetas.js [--efimero]
'use strict';

const fs = require('fs');
const path = require('path');
const P = require('./base-prueba');

const RAIZ = path.resolve(__dirname, '..', '..');
const CTA = 'fake.tope773@example.test';
const OUTLOOK = 'fake.outlook773@example.test';
let fallos = 0;

function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  console.log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}
const lit = (o) => `$j$${JSON.stringify(o)}$j$`;

(async () => {
  console.log('\n## Base de prueba con todas las migraciones');
  const pg = await P.prepararBase('tope-773', { migraciones: 'todas', log: (x) => console.log(`      ${x}`) });
  const n = (sql) => Number(pg.valor(sql));
  // Llamadas seguidas: sin la espera entre pasadas de la 048.
  pg.valor(`INSERT INTO mail.settings (key, value) VALUES ('gmail_labels_min_interval_s', '0') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;`);
  const encolar = (limite = 50) => JSON.parse(pg.valor(`SELECT mail.enqueue_gmail_labels(${limite});`, 'mail_app'));
  let seq = 0;
  const correo = (cuenta, tags, { provider = 'gmail', horas = 0 } = {}) => {
    seq++;
    const id = n(`SELECT email_id FROM mail.upsert_email(${lit({ provider, account: cuenta, account_kind: 'personal', message_id: `f773${seq.toString(16).padStart(8, '0')}`,
      subject: `Asunto fake 773 ${seq}`, from_addr: `avisos${seq}@tienda773.example.test`, body_text: 'cuerpo fake', has_attachments: false,
      received_at: new Date(Date.now() - horas * 3600000).toISOString() })}::jsonb);`, 'mail_app');
    if (tags.length) pg.valor(`SELECT mail.apply_rule_result(${lit({ email_id: id, tags })}::jsonb);`, 'mail_app');
    return id;
  };
  const accionesEtiqueta = (k, horas = 1) => pg.valor(`INSERT INTO mail.actions (provider, account, email_id, action, payload, source, rule, status, created_at)
    SELECT 'gmail', '${CTA}', ${correo(CTA, [])}, 'add_labels', '{"labelIds":["Label_1"],"labelNames":["mailhub/promocion"]}', 'rule', 'mailhub-etiquetas', 'done',
           now() - make_interval(hours => ${horas}) FROM generate_series(1, ${k});`);
  const accionesOtras = (k) => pg.valor(`INSERT INTO mail.actions (provider, account, email_id, action, payload, source, rule, status)
    SELECT 'gmail', '${CTA}', ${correo(CTA, [])}, 'add_labels', '{"labelIds":["IMPORTANT"]}', 'rule', 'facturas', 'done' FROM generate_series(1, ${k});`);
  const guardada = (extra = {}) => {
    const e = correo(CTA, []);
    return JSON.parse(pg.valor(`SELECT mail.apply_rules_guarded(${lit({ email_id: e, rule: 'facturas', tags: ['factura'], notifications: [],
      actions: [{ action: 'add_labels', rule: 'facturas', payload: { labelIds: ['IMPORTANT'] } }], ...extra })}::jsonb);`, 'mail_app'));
  };
  const limpiar = () => pg.valor(`DELETE FROM mail.actions; DELETE FROM mail.notifications; DELETE FROM mail.rule_log; DELETE FROM mail.history_import;
    UPDATE mail.settings SET value = 'activo' WHERE key = 'rules_mode'; UPDATE mail.settings SET value = '3000' WHERE key = 'gmail_labels_daily_cap';`);

  try {
    console.log('\n## Archivos del repo');
    const mig = fs.readFileSync(path.join(RAIZ, 'sql', 'migrations', '029-tope-etiquetas-gmail.sql'), 'utf8');
    ok(!/\b(archive|trash|forward|mark_read)\b/.test(mig.split('\n').filter((l) => !l.trim().startsWith('--') && /INSERT INTO mail\.actions/.test(l)).join('\n')),
      'la 029 solo inserta add_labels, sync_labels y create_label');
    ok(pg.valor("SELECT value FROM mail.settings WHERE key = 'gmail_labels_daily_cap';") === '3000', 'tope por defecto 3000');

    console.log('\n## CA1 y CA2: el freno de 300 ya no cuenta las etiquetas');
    accionesEtiqueta(299);
    let g = guardada();
    ok(g.modo === 'activo' && pg.valor('SELECT mail.rules_mode();') === 'activo', 'con 299 acciones de etiquetas, 03 sigue aplicando acciones', JSON.stringify(g));
    accionesEtiqueta(400);
    g = guardada();
    ok(g.modo === 'activo', 'y con 699 también', JSON.stringify(g));
    accionesOtras(299);
    g = guardada();
    ok(g.modo === 'freno' && pg.valor('SELECT mail.rules_mode();') === 'pausado'
      && n("SELECT count(*) FROM mail.notifications WHERE rule = 'freno_reglas'") === 1, 'con 300 de otras reglas, el freno salta como antes', JSON.stringify(g));
    limpiar();
    for (let i = 0; i < 11; i++) {
      g = guardada({ lote: 'l773', lote_total: 21 });
    }
    ok(g.modo === 'freno', 'la regla del 50 % de un lote de más de 20 sigue igual', JSON.stringify(g));
    limpiar();

    console.log('\n## CA3 y CA4: tope propio, también con el histórico en curso');
    for (let i = 0; i < 120; i++) correo(CTA, ['promocion'], { horas: 2 + i });
    pg.valor(`INSERT INTO mail.gmail_labels (account, name, label_id) VALUES ('${CTA}', 'mailhub', 'Label_p'), ('${CTA}', 'mailhub/promocion', 'Label_1');`);
    pg.valor(`INSERT INTO mail.actions (provider, account, action, payload, source, rule, status, executed_at) VALUES ('gmail', '${CTA}', 'sync_labels', '{}', 'rule', 'mailhub-etiquetas', 'done', now());`);
    pg.valor(`INSERT INTO mail.history_import (provider, account, state) VALUES ('gmail', '${CTA}', 'importando');`);
    accionesEtiqueta(280);
    let r = encolar(50);
    ok(r.encoladas === 50 && r.cuentas[0].motivo === 'etiquetando', 'con 281 de etiquetas en 24 h y el histórico en curso sigue encolando (sin el límite de 140)', JSON.stringify(r));
    const paso = JSON.parse(pg.valor(`SELECT mail.history_step(${lit({ provider: 'gmail', account: CTA, lote: 20, reserva: 40, acciones_por_correo: 3 })}::jsonb);`, 'mail_app'));
    ok(!(paso.accion === 'esperar' && paso.motivo === 'tope_24h'), 'history_step no espera por tope_24h', JSON.stringify(paso));
    pg.valor("UPDATE mail.settings SET value = '350' WHERE key = 'gmail_labels_daily_cap';");
    r = encolar(50);
    ok(r.encoladas === 19 && r.cuentas[0].usadas_24h === 350, 'con el tope en 350, solo hasta 350 (sync_labels también cuenta)', JSON.stringify(r));
    r = encolar(50);
    ok(r.encoladas === 0 && r.cuentas[0].motivo === 'tope_etiquetas_24h', 'y luego espera (tope_etiquetas_24h)', JSON.stringify(r));
    ok(n(`SELECT mail.rule_actions_24h('gmail', '${CTA}');`) === 0, 'rule_actions_24h no cuenta las etiquetas');
    limpiar();

    console.log('\n## CA5: cuota de la API');
    pg.valor(`INSERT INTO mail.actions (provider, account, email_id, action, payload, source, rule, status, attempts, last_error, updated_at)
      SELECT 'gmail', '${CTA}', e.id, 'add_labels', '{"labelIds":["Label_1"],"labelNames":["mailhub/promocion"]}', 'rule', 'mailhub-etiquetas', 'error', 3,
             'HTTP 429: {"error":{"code":429,"message":"User-rate limit exceeded"}}', now() - interval '2 minutes'
        FROM mail.emails e WHERE e.account = '${CTA}' AND 'promocion' = ANY (e.tags) ORDER BY e.received_at DESC LIMIT 1;`);
    r = encolar(50);
    ok(r.encoladas === 0 && r.cuentas[0].motivo === 'backoff_api', 'con un 429 hace 2 min no encola nada (backoff_api)', JSON.stringify(r));
    pg.valor("UPDATE mail.actions SET updated_at = now() - interval '11 minutes' WHERE status = 'error';");
    r = encolar(50);
    const reenc = n(`SELECT count(*) FROM mail.actions a JOIN mail.actions b ON a.email_id = b.email_id AND a.id <> b.id
      WHERE a.status = 'error' AND b.status = 'pending' AND b.rule = 'mailhub-etiquetas'`);
    ok(r.encoladas > 0 && reenc === 1, 'pasados 10 min encola otra vez, también el que agotó los intentos por 429', JSON.stringify(r));
    pg.valor("UPDATE mail.actions SET status = 'error', attempts = 3, last_error = 'HTTP 503: backendError', updated_at = now() WHERE status = 'pending';");
    r = encolar(50);
    ok(r.cuentas[0].motivo === 'backoff_api', 'un 503 también pausa', JSON.stringify(r));
    pg.valor("UPDATE mail.actions SET last_error = 'HTTP 400: Bad Request', updated_at = now() - interval '11 minutes' WHERE status = 'error';");
    r = encolar(50);
    ok(r.cuentas[0].motivo !== 'backoff_api' && n("SELECT count(*) FROM mail.actions WHERE status = 'pending'") > 0, 'un 400 no pausa', JSON.stringify(r));
    limpiar();

    console.log('\n## CA6: solo etiquetas, Outlook nada, permisos');
    correo(OUTLOOK, ['promocion'], { provider: 'outlook' });
    for (let i = 0; i < 5; i++) encolar(50);
    ok(n(`SELECT count(*) FROM mail.actions WHERE action NOT IN ('add_labels', 'sync_labels', 'create_label')`) === 0, 'ninguna acción que no sea de etiquetas');
    ok(n(`SELECT count(*) FROM mail.actions WHERE account = '${OUTLOOK}'`) === 0, 'Outlook no recibe nada');
    let error = pg.psql("UPDATE mail.settings SET value = '999999' WHERE key = 'gmail_labels_daily_cap';");
    ok(error.status !== 0 && /check/i.test(error.err), 'el tope no admite más de 20000', error.err);
    error = pg.psql("UPDATE mail.settings SET value = '10' WHERE key = 'gmail_labels_daily_cap';", 'mail_app');
    ok(error.status !== 0 && /permission denied/.test(error.err), 'mail_app no puede cambiar el tope', error.err);

    console.log('\n## sql/deshacer/029 y volver a aplicar');
    const leer = (...p) => fs.readFileSync(path.join(RAIZ, 'sql', ...p), 'utf8');
    error = pg.psql(leer('deshacer', '029-tope-etiquetas-gmail.sql'));
    const quedan = pg.valor(`SELECT concat_ws(' ', to_regprocedure('mail.rule_actions_24h(text,text)')::text, to_regprocedure('mail.is_label_action(text,text)')::text,
      (SELECT value FROM mail.settings WHERE key = 'gmail_labels_daily_cap'), (SELECT version FROM mail.schema_migrations WHERE version = '029-tope-etiquetas-gmail'));`);
    ok(error.status === 0 && quedan === '', 'el deshacer quita funciones, ajuste y fila de schema_migrations', error.err || quedan);
    ok(encolar(50).cuentas.length >= 1, 'enqueue_gmail_labels de 028 sigue funcionando tras deshacer');
    error = pg.psql(`BEGIN;\nINSERT INTO mail.schema_migrations (version) VALUES ('029-tope-etiquetas-gmail');\n${mig}\n;COMMIT;\n`);
    ok(error.status === 0 && encolar(50).cuentas[0].tope_24h === 3000, 'la 029 se vuelve a aplicar', error.err);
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
