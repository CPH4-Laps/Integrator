'use strict';
// QA #971: aplicar 061 dos veces no cambia nada; deshacer y reaplicar vuelve al mismo estado. Base efímera, sin datos.
const fs = require('fs');
const path = require('path');
const RAIZ = path.join(__dirname, '..', '..');
const E = require(path.join(RAIZ, 'tests', 'lib', 'entorno-compartido'));
const MIG = fs.readFileSync(path.join(RAIZ, 'sql/migrations/061-panel-estado-sin-plan.sql'), 'utf8');
const DES = fs.readFileSync(path.join(RAIZ, 'sql/deshacer/061-panel-estado-sin-plan.sql'), 'utf8');

let fallos = 0;
const ok = (c, t, d) => { if (!c) fallos++; console.log(`${c ? 'ok   ' : 'FALLO'} ${t}${!c && d ? ` -> ${d}` : ''}`); };

const FOTO = `SELECT md5(string_agg(x, '|' ORDER BY x)) FROM (
  SELECT p.oid::regprocedure::text || md5(p.prosrc) || coalesce(p.proacl::text, '') || coalesce(p.proconfig::text, '')
         || p.prosecdef::text || p.provolatile::text AS x
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'panel'
  UNION ALL SELECT 'rol ' || coalesce(rolconfig::text, '') FROM pg_roles WHERE rolname = 'mail_panel'
  UNION ALL SELECT 'mig ' || string_agg(version, ',' ORDER BY version) FROM mail.schema_migrations) t;`;

(async () => {
  await E.asegurarEntorno({ servicios: ['postgres'] });
  const db = await E.crearBase('qa-971-idem', { migraciones: 'todas' });
  try {
    const f1 = await db.valor(FOTO);
    const lector = db.roles.mail_reader.usuario;
    const privs = async () => db.valor(`SELECT concat_ws(',',
        has_function_privilege('mail_panel', 'panel.estado()', 'EXECUTE'),
        has_function_privilege('${lector}', 'panel.estado()', 'EXECUTE'),
        has_function_privilege('${lector}', 'panel.etiquetas_plan(int)', 'EXECUTE'),
        has_function_privilege('mail_reader', 'panel.etiquetas_plan(int)', 'EXECUTE'),
        (SELECT count(*) FROM pg_proc p, aclexplode(p.proacl) x WHERE p.oid = 'panel.etiquetas_plan(int)'::regprocedure AND x.grantee = 0),
        (SELECT count(*) FROM pg_proc p, aclexplode(p.proacl) x WHERE p.oid = 'panel.estado()'::regprocedure AND x.grantee = 0));`);
    const p1 = await privs();
    ok(p1 === 't,f,f,f,0,0', 'permisos: mail_panel ejecuta estado; mail_reader (base y grupo) y PUBLIC no ejecutan estado ni etiquetas_plan', p1);

    const r2 = await db.sql(`BEGIN;\n${MIG}\nCOMMIT;\n`);
    ok(r2.ok, '061 aplicada por segunda vez sin error', r2.err);
    const f2 = await db.valor(FOTO);
    ok(f1 === f2, 'segunda aplicación: funciones, permisos, statement_timeout y migraciones idénticos', `${f1} vs ${f2}`);
    ok(await privs() === p1, 'segunda aplicación: permisos iguales');

    const rd = await db.sql(DES);
    ok(rd.ok, 'deshacer 061 se ejecuta sin error', rd.err);
    const tras = await db.valor(`SELECT concat_ws(',',
        (SELECT prosrc ~ 'label_plan' FROM pg_proc WHERE oid = 'panel.estado()'::regprocedure),
        to_regprocedure('panel.etiquetas_plan(int)') IS NULL,
        (SELECT rolconfig @> ARRAY['statement_timeout=30s'] FROM pg_roles WHERE rolname = 'mail_panel'),
        (SELECT count(*) FROM mail.schema_migrations WHERE version = '061-panel-estado-sin-plan'));`);
    ok(tras === 't,t,t,0', 'deshacer: estado con label_plan, sin etiquetas_plan, 30 s y sin fila en schema_migrations', tras);

    const r3 = await db.sql(`BEGIN;\n${MIG}\nINSERT INTO mail.schema_migrations (version) VALUES ('061-panel-estado-sin-plan');\nCOMMIT;\n`);
    ok(r3.ok, 'reaplicar 061 tras deshacer (como migrate.ps1)', r3.err);
    const f3 = await db.valor(FOTO);
    ok(f3 === f1, 'tras deshacer y reaplicar: mismo estado que la primera aplicación', `${f1} vs ${f3}`);
    ok(await privs() === p1, 'tras reaplicar: permisos iguales');
  } finally {
    await E.borrarBase(db);
  }
  console.log(fallos ? `${fallos} FALLOS` : 'todo ok');
  process.exitCode = fallos ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
