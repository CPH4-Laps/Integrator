#!/usr/bin/env node
// Migracion 068 (#997): borrado desactivado, propuesta en seco, ejecucion bloqueada. Datos fake example.test.
// No toca el stack real ni llama a Gmail/Graph.
//   scripts\turno-prueba.ps1 -- node tests/sql/probar-borrado-068.js
'use strict';

const fs = require('fs');
const path = require('path');
const E = require(path.join(__dirname, '..', 'lib', 'entorno-compartido'));

const RAIZ = path.resolve(__dirname, '..', '..');
let fallos = 0;
const ok = (cond, texto, detalle) => {
  if (!cond) fallos++;
  console.log(`${cond ? 'ok   ' : 'FALLO'} ${texto}${!cond && detalle ? ` -> ${detalle}` : ''}`);
};

const WF = path.join(RAIZ, 'workflows', 'pendientes', '19-proponer-borrado.json');
const WF04 = path.join(RAIZ, 'workflows', '04-ejecutor-acciones.json');

(async () => {
  await E.asegurarEntorno({ servicios: ['postgres'] });
  const db = await E.crearBase('borrado-068', { migraciones: 'todas' });
  try {
    const v = (sql, user) => db.valor(sql, user);

    ok(await v("SELECT count(*) FROM mail.schema_migrations WHERE version = '068-borrado-desactivado';") === '1',
      '068 aplicada');
    ok(await v("SELECT value FROM mail.settings WHERE key = 'delete_mode';") === 'off', 'delete_mode=off');
    ok(await v("SELECT value FROM mail.settings WHERE key = 'delete_execution_lock';") === 'on',
      'delete_execution_lock=on');

    await v(`INSERT INTO mail.accounts (provider, address, kind) VALUES
      ('gmail', 'borra.gmail@example.test', 'personal'),
      ('outlook', 'borra.outlook@example.test', 'personal'),
      ('outlook', 'borra.m365@example.test', 'm365');`);
    ok(await v("SELECT bool_and(NOT delete_enabled) FROM mail.accounts WHERE address LIKE 'borra.%@example.test';") === 't',
      'delete_enabled=false en las cuentas nuevas');

    await v(`INSERT INTO mail.emails (provider, account, message_id, from_addr, subject, received_at, labels, tags, has_attachments)
      VALUES
      ('gmail', 'borra.gmail@example.test', 'g-ok', 'promo@boletin.example.test', 'Oferta', now() - interval '40 days',
        ARRAY['INBOX'], ARRAY['candidato-papelera', 'promocion'], false),
      ('gmail', 'borra.gmail@example.test', 'g-star', 'promo@boletin.example.test', 'Star', now() - interval '40 days',
        ARRAY['INBOX', 'STARRED'], ARRAY['candidato-papelera'], false),
      ('gmail', 'borra.gmail@example.test', 'g-banco', 'aviso@banco.example.test', 'Banco', now() - interval '40 days',
        ARRAY['INBOX'], ARRAY['candidato-papelera', 'banco'], false),
      ('gmail', 'borra.gmail@example.test', 'g-nuevo', 'promo@boletin.example.test', 'Nuevo', now() - interval '2 days',
        ARRAY['INBOX'], ARRAY['candidato-papelera'], false),
      ('gmail', 'borra.gmail@example.test', 'g-adj', 'promo@boletin.example.test', 'Adj', now() - interval '40 days',
        ARRAY['INBOX'], ARRAY['candidato-papelera'], true),
      ('outlook', 'borra.outlook@example.test', 'o-ok', 'app@apps.example.test', 'App', now() - interval '40 days',
        ARRAY[]::text[], ARRAY['candidato-papelera', 'apps'], false),
      ('outlook', 'borra.m365@example.test', 'm-ok', 'red@redes.example.test', 'Red', now() - interval '40 days',
        ARRAY[]::text[], ARRAY['candidato-papelera', 'redes'], false);`);

    const seco = await v("SELECT count(*) FROM mail.delete_propose(50, true);");
    ok(seco === '3', 'dry-run propone 3 (gmail, outlook, m365) y excluye protegidos', seco);
    ok(await v('SELECT count(*) FROM mail.delete_candidates;') === '0', 'dry-run no inserta');

    const nIns = await v("SELECT count(*) FROM mail.delete_propose(50, false);");
    ok(nIns === '3', 'propose sin seco inserta 3 propuestos', nIns);
    ok(await v("SELECT count(*) FROM mail.delete_candidates WHERE status = 'propuesto';") === '3',
      'estado propuesto');
    ok(await v("SELECT count(*) FROM mail.delete_candidates WHERE status = 'ejecutado';") === '0',
      'ningun ejecutado tras proponer');

    const cols = await v(`SELECT count(*) FROM information_schema.columns
      WHERE table_schema = 'mail' AND table_name = 'delete_candidates'
        AND column_name IN ('motivo', 'score', 'revisado_por', 'revisado_en');`);
    ok(cols === '4', 'hueco IA: motivo, score, revisado_por, revisado_en');

    const stub = JSON.parse(await v('SELECT mail.delete_ai_review_stub();'));
    ok(stub.activo === false && stub.modelo === null, 'stub IA desactivado', JSON.stringify(stub));

    const idG = await v("SELECT c.id FROM mail.delete_candidates c JOIN mail.emails e ON e.id = c.email_id WHERE e.message_id = 'g-ok';");
    const idO = await v("SELECT c.id FROM mail.delete_candidates c JOIN mail.emails e ON e.id = c.email_id WHERE e.message_id = 'o-ok';");
    const idM = await v("SELECT c.id FROM mail.delete_candidates c JOIN mail.emails e ON e.id = c.email_id WHERE e.message_id = 'm-ok';");

    const execOff = JSON.parse(await v(`SELECT mail.delete_execute(${idG});`));
    ok(execOff.ejecutado === false && /delete_mode=off/.test(execOff.motivo), 'flag off aborta', JSON.stringify(execOff));

    await v("UPDATE mail.settings SET value = 'activo' WHERE key = 'delete_mode';");
    const execLock = JSON.parse(await v(`SELECT mail.delete_execute(${idG});`));
    ok(execLock.ejecutado === false && /delete_execution_lock=on/.test(execLock.motivo),
      'candado on aborta aunque el modo sea activo', JSON.stringify(execLock));

    await v("UPDATE mail.settings SET value = 'off' WHERE key = 'delete_execution_lock';");
    const execCta = JSON.parse(await v(`SELECT mail.delete_execute(${idG});`));
    ok(execCta.ejecutado === false && /delete_enabled=false/.test(execCta.motivo),
      'cuenta con delete_enabled false aborta', JSON.stringify(execCta));

    await v("UPDATE mail.accounts SET delete_enabled = true WHERE address = 'borra.gmail@example.test';");
    const execHum = JSON.parse(await v(`SELECT mail.delete_execute(${idG});`));
    ok(execHum.ejecutado === false && /aprobacion humana/.test(execHum.motivo),
      'sin aprobacion humana aborta', JSON.stringify(execHum));

    await v(`SELECT mail.delete_human_decide(${idG}, 'aprobado', 'humano:qa-fake');`);
    const execEntrega = JSON.parse(await v(`SELECT mail.delete_execute(${idG});`));
    ok(execEntrega.ejecutado === false && /no ejecuta el borrado/.test(execEntrega.motivo),
      'aunque este aprobado, esta entrega no ejecuta', JSON.stringify(execEntrega));

    await v("UPDATE mail.accounts SET delete_enabled = true WHERE address LIKE 'borra.%@example.test';");
    await v(`SELECT mail.delete_human_decide(${idO}, 'aprobado', 'humano:qa-fake');`);
    const execOut = JSON.parse(await v(`SELECT mail.delete_execute(${idO});`));
    ok(execOut.ejecutado === false && /Outlook/.test(execOut.motivo), 'Outlook aborta por carpetas', JSON.stringify(execOut));

    await v(`SELECT mail.delete_human_decide(${idM}, 'aprobado', 'humano:qa-fake');`);
    const execM = JSON.parse(await v(`SELECT mail.delete_execute(${idM});`));
    ok(execM.ejecutado === false && /m365|Outlook/.test(execM.motivo), 'M365 no se borra ni reenvia', JSON.stringify(execM));

    ok(await v("SELECT count(*) FROM mail.delete_candidates WHERE status = 'ejecutado';") === '0',
      '0 transiciones a ejecutado');
    ok(await v("SELECT count(*) FROM mail.actions WHERE action IN ('trash', 'delete', 'forward');") === '0',
      '0 acciones trash/delete/forward');

    let boom = '';
    try {
      await v(`UPDATE mail.delete_candidates SET status = 'ejecutado' WHERE id = ${idG};`);
    } catch (e) {
      boom = String(e.message || e);
    }
    ok(/ejecutado prohibida|bloqueado/.test(boom), 'el trigger impide pasar a ejecutado', boom);

    const denied = async (sql, user, etiqueta) => {
      try {
        await v(sql, user);
        ok(false, etiqueta, 'no fallo');
      } catch (e) {
        ok(/permission denied|solo el superusuario|debe ser|prohibida/i.test(String(e.message || e)),
          etiqueta, String(e.message || e));
      }
    };
    await v("UPDATE mail.accounts SET delete_enabled = false WHERE address = 'borra.gmail@example.test';");
    await denied("UPDATE mail.settings SET value = 'activo' WHERE key = 'delete_mode';", 'mail_app',
      'mail_app no cambia delete_mode');
    await denied("UPDATE mail.accounts SET delete_enabled = true WHERE address = 'borra.gmail@example.test';",
      'mail_app', 'mail_app no cambia delete_enabled');
    ok(await v("SELECT delete_enabled FROM mail.accounts WHERE address = 'borra.gmail@example.test';") === 'f',
      'delete_enabled sigue false tras el intento de mail_app');
    await denied('SELECT * FROM mail.settings;', 'mail_reader', 'mail_reader no lee mail.settings');
    ok(await v('SELECT mail.delete_estado() IS NOT NULL;', 'mail_reader') === 't',
      'mail_reader lee delete_estado');

    await v("UPDATE mail.settings SET value = 'off' WHERE key = 'delete_mode';");
    await v("UPDATE mail.settings SET value = 'on' WHERE key = 'delete_execution_lock';");
    await v("UPDATE mail.accounts SET delete_enabled = false WHERE address LIKE 'borra.%@example.test';");

    const leer = (...p) => fs.readFileSync(path.join(RAIZ, 'sql', ...p), 'utf8');
    await v(leer('deshacer', '068-borrado-desactivado.sql'));
    ok(await v("SELECT count(*) FROM mail.schema_migrations WHERE version = '068-borrado-desactivado';") === '0',
      'deshacer quita schema_migrations');
    const mig = leer('migrations', '068-borrado-desactivado.sql');
    await v(`BEGIN;\nINSERT INTO mail.schema_migrations (version) VALUES ('068-borrado-desactivado');\n${mig}\nCOMMIT;\n`);
    await v(`BEGIN;\n${mig}\nROLLBACK;\n`);
    ok(await v("SELECT value FROM mail.settings WHERE key = 'delete_mode';") === 'off', '068 se reaplica e idempotente');

    const wf = JSON.parse(fs.readFileSync(WF, 'utf8'));
    const texto = fs.readFileSync(WF, 'utf8');
    ok(wf.id === 'mhPropBorrado019' && wf.active === false, 'workflow 19 inactivo, id 16');
    ok(!wf.nodes.some((n) => /httpRequest|gmail|microsoftOutlook/i.test(n.type)), 'workflow 19 sin nodos HTTP/Gmail/Outlook');
    ok(!/gmail\.googleapis|graph\.microsoft|\/trash|batchDelete|permanentDelete/i.test(texto),
      'workflow 19 sin URLs de borrado');
    ok(/mail\.delete_propose\(50, true\)/.test(texto), 'workflow 19 dry-run obligatorio');
    ok(/Ejecucion bloqueada/.test(texto) && /ejecutado: false/.test(texto), 'nodo de ejecucion aborta');

    const t04 = fs.readFileSync(WF04, 'utf8');
    ok(!/\/messages\/[^"'\\s]+\/trash|batchDelete|permanentDelete/.test(t04),
      '04 sigue sin trash ni borrado definitivo');
    ok(!/"action": "trash"/.test(t04), '04 no encola trash');
  } finally {
    await E.borrarBase(db);
  }
  console.log(fallos ? `${fallos} FALLOS` : 'todo ok');
  process.exitCode = fallos ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
