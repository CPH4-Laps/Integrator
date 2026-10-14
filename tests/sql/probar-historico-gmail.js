#!/usr/bin/env node
// Prueba de la migración 026 (#759): importación del histórico de Gmail en el 00, en una base de tests/sql/base-prueba.js
// (por defecto, el Postgres compartido de mailhub-pruebas) con todas las migraciones y datos fake example.test. Simula un
// buzón de 450 correos en páginas de 100 y hace de n8n (03 se simula con mail.apply_rules_guarded y una acción por correo):
//   1. con las reglas en pausa o simulacro, o con la cuenta desactivada, espera sin listar ni pedir nada;
//   2. paginación con pageToken, lotes de 20 en el orden de Gmail, un lote a la vez y conciliación con lo que ya entró
//      por el trigger (no se pide ni se duplica);
//   3. reanudación: lo pedido que no llegó en 15 min vuelve a pendiente y, al tercer intento, queda omitido;
//   4. mail.history_failed: espera exponencial y error guardado sin direcciones;
//   5. freno: con más de 300 acciones de reglas en 24 h espera; el histórico completo (450 acciones, más que el tope)
//      termina en varios «días» sin que salte el freno, sin 'limite' y sin perder ninguna acción;
//   6. terminado: no vuelve a pedir nada ni cambia filas; diagnostico.ps1 muestra el progreso solo con conteos;
//   7. permisos: mail_reader no lee las tablas nuevas y mail_app no puede borrar.
// Nunca toca el stack real.
// Uso: scripts\turno-prueba.ps1 -- node tests/sql/probar-historico-gmail.js [--efimero]
'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const P = require('./base-prueba');

const RAIZ = path.resolve(__dirname, '..', '..');
const CTA = 'fake.historico759@example.test';
const TOTAL = 450;
const POR_PAGINA = 100;
const IDS = Array.from({ length: TOTAL }, (_, i) => `f759${(i + 1).toString(16).padStart(8, '0')}`);
const YA_ESTABA = IDS[29];
const FALLA = IDS[25];
const CFG = { provider: 'gmail', account: CTA, lote: 20, reserva: 40, acciones_por_correo: 3, q: '-in:sent -in:chats -in:drafts', por_pagina: POR_PAGINA };
let fallos = 0;

function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  console.log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}
const lit = (o) => `$j$${JSON.stringify(o)}$j$`;

function pagina(token) {
  const desde = token ? Number(String(token).replace(/^tok/, '')) : 0;
  const hasta = desde + POR_PAGINA;
  return { ids: IDS.slice(desde, hasta), next_page_token: hasta < TOTAL ? `tok${hasta}` : null, estimate: TOTAL + 3 };
}

(async () => {
  console.log('\n## Base de prueba con todas las migraciones');
  const pg = await P.prepararBase('historico-759', { migraciones: 'todas', log: (x) => console.log(`      ${x}`) });
  const paso = (extra = {}) => JSON.parse(pg.valor(`SELECT mail.history_step(${lit({ ...CFG, ...extra })}::jsonb);`, 'mail_app'));
  const listar = (token) => JSON.parse(pg.valor(`SELECT mail.history_listed(${lit({ ...CFG, ...pagina(token) })}::jsonb);`, 'mail_app'));
  const ids = (estado) => pg.filas(`SELECT message_id, tries FROM mail.history_import_ids WHERE account = '${CTA}'${estado ? ` AND state = '${estado}'` : ''} ORDER BY seq`);
  const n = (sql) => Number(pg.valor(sql));
  const modo = (valor, hasta) => pg.valor(`INSERT INTO mail.settings (key, value) VALUES ('rules_mode', '${valor}') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
${hasta ? `INSERT INTO mail.settings (key, value) VALUES ('rules_simulation_until', '${hasta}') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;` : ''}`);
  const pasarMinutos = (m) => pg.valor(`UPDATE mail.history_import_ids SET requested_at = requested_at - interval '${m} minutes' WHERE state = 'pedido';`);
  let lotes = 0;
  // Lo que haría el 00 con un lote: 02 (upsert_email) y 03 (apply_rules_guarded, una acción por correo). FALLA nunca llega.
  const ingerir = (lista) => {
    lotes++;
    const llegan = lista.filter((id) => id !== FALLA);
    pg.valor(`DO $do$
DECLARE r record; v_id bigint;
BEGIN
  FOR r IN SELECT x.id FROM jsonb_array_elements_text(${lit(llegan)}::jsonb) x (id) LOOP
    SELECT email_id INTO v_id FROM mail.upsert_email(jsonb_build_object('provider', 'gmail', 'account', '${CTA}', 'account_kind', 'personal',
      'message_id', r.id, 'subject', 'Factura fake 759', 'from_addr', 'facturas@proveedor759.example.test', 'body_text', 'cuerpo fake',
      'has_attachments', false, 'received_at', now()::text));
    PERFORM mail.apply_rules_guarded(jsonb_build_object('email_id', v_id, 'rule', 'facturas', 'lote', 'lote-759-${lotes}',
      'lote_total', ${llegan.length}, 'tags', '["factura"]'::jsonb, 'notifications', '[]'::jsonb,
      'actions', '[{"action": "add_labels", "rule": "facturas", "payload": {"labelIds": ["IMPORTANT"]}}]'::jsonb));
  END LOOP;
END $do$;`, 'mail_app');
  };
  const diagnostico = () => {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(RAIZ, 'scripts', 'diagnostico.ps1'),
      '-Container', pg.contenedor, '-Plano'], { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout: 180000 });
    const out = `${r.stdout || ''}${r.stderr || ''}`;
    const filas = (r.stdout || '').split(/\r?\n/).filter((l) => l.split('|').length === 5 && l.startsWith('Historico|'))
      .map((l) => { const [, comprobacion, valor, estado] = l.split('|'); return { comprobacion, valor, estado }; });
    return { status: r.status, out, filas };
  };
  const sinDatos = (d, contexto) => ok(!d.out.includes(CTA) && !d.out.includes('fake.historico759') && !/f759[0-9a-f]{8}/.test(d.out)
    && !d.out.includes('proveedor759') && !d.out.includes('Factura fake'), `${contexto}: sin la direccion, ids de mensaje, remitentes ni asuntos`);

  try {
    console.log('\n## Archivos del repo');
    const sqlDiag = fs.readFileSync(path.join(RAIZ, 'sql', 'diagnostico-historico.sql'), 'utf8');
    ok(!/[^\x00-\x7F]/.test(sqlDiag), 'sql/diagnostico-historico.sql es solo ASCII (va por stdin)');
    const codigo = sqlDiag.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
    ok(/^BEGIN TRANSACTION READ ONLY;$/m.test(sqlDiag) && /\nROLLBACK;\s*$/.test(sqlDiag) && !/\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE|GRANT)\b/i.test(codigo),
      'el diagnostico del historico es una transaccion READ ONLY sin escrituras');

    console.log('\n## Sin importación: diagnóstico y esperas');
    let d = diagnostico();
    ok(d.status === 0 && d.filas.length === 1 && d.filas[0].valor === 'sin importacion empezada', 'diagnostico: INFO sin importacion empezada', d.out.slice(-1500));
    pg.valor(`SELECT email_id FROM mail.upsert_email(${lit({ provider: 'gmail', account: CTA, account_kind: 'personal', message_id: YA_ESTABA,
      subject: 'Entró por el trigger', from_addr: 'avisos@tienda759.example.test', body_text: 'cuerpo fake', has_attachments: false,
      received_at: new Date().toISOString() })}::jsonb);`, 'mail_app');
    modo('pausado');
    let s = paso();
    ok(s.accion === 'esperar' && s.motivo === 'reglas_pausado', 'reglas pausadas: espera (reglas_pausado)', JSON.stringify(s));
    modo('simulacro', new Date(Date.now() + 86400000).toISOString().replace(/\.\d{3}Z$/, 'Z'));
    s = paso();
    ok(s.accion === 'esperar' && s.motivo === 'reglas_simulacro', 'simulacro: espera (reglas_simulacro)', JSON.stringify(s));
    modo('activo');
    pg.valor(`UPDATE mail.accounts SET enabled = false WHERE address = '${CTA}';`);
    s = paso();
    ok(s.accion === 'esperar' && s.motivo === 'cuenta_desactivada', 'cuenta desactivada: espera', JSON.stringify(s));
    pg.valor(`UPDATE mail.accounts SET enabled = true WHERE address = '${CTA}';`);
    ok(ids().length === 0, 'mientras espera no se lista nada');
    let error = pg.psql(`SELECT mail.history_step(${lit({ ...CFG, account: 'sin-arroba' })}::jsonb);`, 'mail_app');
    ok(error.status !== 0 && /cuenta no valida/.test(error.err), 'una cuenta no valida da error', error.err);

    console.log('\n## Paginación, lotes de 20 y conciliación con el trigger');
    s = paso();
    ok(s.accion === 'listar' && s.page_token === null && s.q === CFG.q && s.por_pagina === POR_PAGINA, 'primer paso: listar sin pageToken, con la q y el tamaño de página', JSON.stringify(s));
    s = listar(null);
    ok(s.accion === 'obtener' && JSON.stringify(s.ids) === JSON.stringify(IDS.slice(0, 20)), 'tras la primera página: obtener los 20 más recientes, en orden', JSON.stringify(s));
    ok(ids().length === POR_PAGINA, `${POR_PAGINA} ids listados`);
    const lote1 = s.ids;
    s = paso();
    ok(s.accion === 'esperar' && s.motivo === 'lote_en_curso', 'con un lote pedido sin llegar: espera (lote_en_curso)', JSON.stringify(s));
    d = diagnostico();
    const estado = d.filas.find((f) => /: estado$/.test(f.comprobacion));
    ok(d.status === 0 && /^listando, esperando: lote_en_curso/.test(estado?.valor ?? '') && /^Gmail #\d+: estado$/.test(estado?.comprobacion ?? ''),
      'diagnostico a mitad: listando, esperando lote_en_curso, cuenta como #id', JSON.stringify(d.filas));
    ok(/^importados 1 de 100 listados \(estimado 453, paginas 1\); pendientes 79; en curso 20; omitidos 0$/.test(d.filas.find((f) => /progreso$/.test(f.comprobacion))?.valor ?? ''),
      'diagnostico a mitad: progreso con conteos (el que entró por el trigger ya conciliado)', JSON.stringify(d.filas));
    sinDatos(d, 'diagnostico a mitad');
    ingerir(lote1);
    s = paso();
    const lote2 = s.ids || [];
    ok(s.accion === 'obtener' && lote2.length === 20 && !lote2.includes(YA_ESTABA)
      && JSON.stringify(lote2) === JSON.stringify(IDS.slice(20, 41).filter((x) => x !== YA_ESTABA)),
    'el segundo lote salta el correo que ya entró por el trigger', JSON.stringify(s));
    ok(ids('importado').some((x) => x.message_id === YA_ESTABA), 'el correo del trigger queda importado sin pedirlo');

    console.log('\n## Reanudación tras una interrupción');
    ingerir(lote2.slice(0, 15));
    s = paso();
    ok(s.accion === 'esperar' && s.motivo === 'lote_en_curso', 'faltan 5 del lote: espera menos de 15 min', JSON.stringify(s));
    pasarMinutos(16);
    s = paso();
    // Los 5 del final del lote y el que nunca llega (FALLA, en medio del lote), en el orden de Gmail.
    const vuelven = [FALLA, ...lote2.slice(15)];
    ok(lote2.includes(FALLA) && s.accion === 'obtener' && JSON.stringify(s.ids.slice(0, vuelven.length)) === JSON.stringify(vuelven),
      'a los 15 min, los 6 que no llegaron vuelven primero, en orden', JSON.stringify(s));
    ok(ids().filter((x) => vuelven.includes(x.message_id)).every((x) => x.tries === 2), 'los que vuelven llevan 2 intentos', JSON.stringify(ids().filter((x) => vuelven.includes(x.message_id))));

    console.log('\n## Errores de la API: espera exponencial sin perder el cursor');
    const f1 = JSON.parse(pg.valor(`SELECT mail.history_failed(${lit({ ...CFG, error: 'listar: HTTP 429 para ana.759@example.test', fallos: 1 })}::jsonb);`, 'mail_app'));
    ok(f1.errores_seguidos === 1 && f1.devueltos === 20, 'history_failed: 1 error seguido y los 20 pedidos vuelven a pendiente', JSON.stringify(f1));
    const fila = pg.filas(`SELECT last_error, extract(epoch FROM retry_after - now()) AS s, page_token FROM mail.history_import WHERE account = '${CTA}'`)[0];
    ok(/HTTP 429 para <direccion>$/.test(fila.last_error) && !fila.last_error.includes('ana.759'), 'el error se guarda sin la direccion', fila.last_error);
    ok(fila.s > 100 && fila.s <= 120 && fila.page_token === 'tok100', 'espera de 2 min y el cursor sigue en la pagina 2', JSON.stringify(fila));
    s = paso();
    ok(s.accion === 'esperar' && s.motivo === 'reintento', 'durante la espera: esperar (reintento)', JSON.stringify(s));
    pg.valor(`SELECT mail.history_failed(${lit({ ...CFG, error: 'HTTP 503' })}::jsonb);`, 'mail_app');
    ok(Math.round(n(`SELECT extract(epoch FROM retry_after - now()) / 60 FROM mail.history_import WHERE account = '${CTA}'`)) === 4, 'segundo error seguido: espera de 4 min');
    pg.valor(`UPDATE mail.history_import SET retry_after = now() - interval '1 second' WHERE account = '${CTA}';`);

    console.log('\n## Freno: más de 300 acciones de reglas en 24 h');
    const idTrigger = n(`SELECT id FROM mail.emails WHERE message_id = '${YA_ESTABA}'`);
    pg.valor(`INSERT INTO mail.actions (provider, account, email_id, action, source, rule, status)
SELECT 'gmail', '${CTA}', ${idTrigger}, 'add_labels', 'rule', 'fake-759', 'done' FROM generate_series(1, 310);`);
    s = paso();
    ok(s.accion === 'esperar' && s.motivo === 'tope_24h', 'con 310 acciones en 24 h: espera (tope_24h) sin pedir nada', JSON.stringify(s));
    ok(pg.valor('SELECT mail.rules_mode();') === 'activo' && n("SELECT count(*) FROM mail.notifications WHERE rule = 'freno_reglas'") === 0,
      'las reglas siguen activas y no hay alerta del freno');
    pg.valor(`UPDATE mail.actions SET created_at = now() - interval '25 hours' WHERE rule = 'fake-759';`);
    s = paso({ lote: 50 });
    ok(s.accion === 'obtener' && s.ids.length === 20, 'pasadas 24 h sigue; un lote de 50 se queda en 20', JSON.stringify(s));
    ingerir(s.ids);

    console.log('\n## Todo el histórico (450 correos, una acción cada uno: más que el tope de 300 en 24 h)');
    let dias = 0;
    let esperasLote = 0;
    for (let i = 0; i < 400; i++) {
      s = paso();
      if (s.accion === 'listar') s = listar(s.page_token);
      if (s.accion === 'obtener') ingerir(s.ids);
      else if (s.accion === 'esperar' && s.motivo === 'lote_en_curso') { pasarMinutos(16); esperasLote++; }
      else if (s.accion === 'esperar' && s.motivo === 'tope_24h') {
        ok(n(`SELECT count(*) FROM mail.actions WHERE account = '${CTA}' AND source = 'rule' AND created_at > now() - interval '24 hours'`) <= 300 - 40,
          `dia ${dias + 1}: espera con las acciones en 24 h por debajo del tope menos la reserva`);
        pg.valor(`UPDATE mail.actions SET created_at = created_at - interval '24 hours' WHERE account = '${CTA}';`);
        dias++;
      } else if (s.accion === 'terminado') break;
      else if (s.accion !== 'listar') throw new Error(`paso inesperado: ${JSON.stringify(s)}`);
    }
    ok(s.accion === 'terminado' && s.recien === true, 'termina (terminado, recien)', JSON.stringify(s));
    ok(dias >= 2, `se reparte en varios dias por el tope de 24 h (${dias} esperas de tope_24h)`);
    ok(esperasLote >= 1, 'el correo que nunca llega se reintenta');
    const final = pg.filas(`SELECT state, count(*)::int AS n, max(tries) AS tries FROM mail.history_import_ids WHERE account = '${CTA}' GROUP BY 1 ORDER BY 1`);
    ok(JSON.stringify(final) === JSON.stringify([{ state: 'importado', n: TOTAL - 1, tries: final[0]?.tries }, { state: 'omitido', n: 1, tries: 3 }]),
      `${TOTAL - 1} importados y 1 omitido al tercer intento`, JSON.stringify(final));
    ok(n(`SELECT count(*) FROM mail.emails WHERE account = '${CTA}'`) === TOTAL - 1
      && n(`SELECT count(*) FROM (SELECT message_id FROM mail.emails WHERE account = '${CTA}' GROUP BY 1 HAVING count(*) > 1) x`) === 0,
    `${TOTAL - 1} correos en la bandeja, sin duplicados`);
    const log = pg.filas(`SELECT mode, count(*)::int AS n, max(batch_size) AS max_lote FROM mail.rule_log WHERE account = '${CTA}' GROUP BY 1`);
    ok(log.length === 1 && log[0].mode === 'activo' && log[0].n === TOTAL - 2 && log[0].max_lote <= 20,
      'todas las reglas en modo activo (sin freno ni limite) y lotes de 20 como mucho', JSON.stringify(log));
    ok(n(`SELECT count(*) FROM mail.actions WHERE account = '${CTA}' AND rule = 'facturas'`) === TOTAL - 2,
      'ninguna accion descartada: una por cada correo del historico', String(n(`SELECT count(*) FROM mail.actions WHERE account = '${CTA}' AND rule = 'facturas'`)));
    ok(pg.valor('SELECT mail.rules_mode();') === 'activo' && n("SELECT count(*) FROM mail.notifications WHERE rule = 'freno_reglas'") === 0,
      'el freno no ha saltado: reglas activas y sin alerta freno_reglas');
    ok(n("SELECT count(*) FROM mail.actions WHERE action = 'forward'") === 0, 'ningun reenvio encolado');

    console.log('\n## Terminado: no vuelve a pedir nada');
    const huella = () => pg.valor('SELECT md5(string_agg(h::text, \',\')) FROM mail.history_import h;')
      + pg.valor(`SELECT md5(string_agg(i::text, ',' ORDER BY i.seq)) FROM mail.history_import_ids i;`);
    const antes = huella();
    s = paso();
    ok(s.accion === 'terminado' && !s.recien, 'otra vez: terminado', JSON.stringify(s));
    ok(huella() === antes, 'sin cambios en las tablas del historico');
    error = pg.psql(`SELECT mail.history_listed(${lit({ ...CFG, ...pagina(null) })}::jsonb);`, 'mail_app');
    ok(error.status !== 0 && /no esta listando/.test(error.err), 'history_listed tras terminar da error', error.err);
    d = diagnostico();
    const fe = (re) => d.filas.find((f) => re.test(f.comprobacion));
    ok(d.status === 0 && fe(/estado$/)?.estado === 'OK' && /^terminado el /.test(fe(/estado$/)?.valor ?? ''), 'diagnostico: OK terminado', JSON.stringify(d.filas));
    ok(fe(/progreso$/)?.estado === 'AVISO' && fe(/progreso$/)?.valor === `importados ${TOTAL - 1} de ${TOTAL} listados (estimado ${TOTAL + 3}, paginas 5); pendientes 0; en curso 0; omitidos 1`,
      'diagnostico: progreso final (AVISO por el omitido)', JSON.stringify(d.filas));
    ok(/^en 24 h \d+ \(tope del freno 300\); pendientes \d+; hechas \d+; con error 0$/.test(fe(/acciones de reglas$/)?.valor ?? ''), 'diagnostico: acciones de reglas', JSON.stringify(d.filas));
    ok(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} HTTP 503$/.test(fe(/ultimo error$/)?.valor ?? ''), 'diagnostico: ultimo error tecnico', JSON.stringify(d.filas));
    sinDatos(d, 'diagnostico final');

    console.log('\n## Permisos');
    error = pg.psql('SELECT count(*) FROM mail.history_import;', 'mail_reader');
    ok(error.status !== 0 && /permission denied/.test(error.err), 'mail_reader no lee mail.history_import (no se amplian sus permisos)', error.err);
    error = pg.psql('DELETE FROM mail.history_import_ids;', 'mail_app');
    ok(error.status !== 0 && /permission denied/.test(error.err), 'mail_app no puede borrar ids del historico', error.err);
    error = pg.psql(`SELECT mail.history_step(${lit(CFG)}::jsonb);`, 'mail_reader');
    ok(error.status !== 0 && /permission denied/.test(error.err), 'mail_reader no ejecuta history_step', error.err);

    console.log('\n## sql/deshacer/026 y volver a aplicar');
    const leer = (...p) => fs.readFileSync(path.join(RAIZ, 'sql', ...p), 'utf8');
    const emails = n(`SELECT count(*) FROM mail.emails WHERE account = '${CTA}'`);
    error = pg.psql(leer('deshacer', '026-historico-gmail.sql'));
    const quedan = pg.valor(`SELECT concat_ws(' ', to_regclass('mail.history_import')::text, to_regclass('mail.history_import_ids')::text,
      to_regprocedure('mail.history_step(jsonb)')::text, to_regprocedure('mail.history_listed(jsonb)')::text,
      to_regprocedure('mail.history_failed(jsonb)')::text,
      (SELECT version FROM mail.schema_migrations WHERE version = '026-historico-gmail'));`);
    ok(error.status === 0 && quedan === '', 'el deshacer quita tablas, funciones y la fila de schema_migrations', error.err || quedan);
    ok(n(`SELECT count(*) FROM mail.emails WHERE account = '${CTA}'`) === emails, 'los correos importados se quedan en la bandeja');
    error = pg.psql(`BEGIN;\nINSERT INTO mail.schema_migrations (version) VALUES ('026-historico-gmail');\n${leer('migrations', '026-historico-gmail.sql')}\n;COMMIT;\n`);
    ok(error.status === 0 && pg.valor(`SELECT mail.history_step(${lit(CFG)}::jsonb)->>'accion';`, 'mail_app') === 'listar',
      'la 026 se vuelve a aplicar y el historico empieza de cero', error.err);
  } catch (e) {
    ok(false, e.message.split('\n')[0], e.stack);
  } finally {
    const { quedan } = await pg.retirar();
    ok(!quedan.length, 'sin restos (contenedor cliente, base y roles)', quedan.join(', '));
  }
  console.log(`\n${fallos ? `${fallos} FALLO(S)` : 'Todo correcto'}`);
  process.exitCode = fallos ? 1 : 0;
})();
