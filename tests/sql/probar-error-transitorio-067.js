#!/usr/bin/env node
// Migracion 067 (#993): error_transitorio cubre DNS, access token y connection cannot be established;
// list_ids es accion_reintentable; 404 / borrado en Gmail siguen fuera. Datos fake example.test.
//   scripts\turno-prueba.ps1 -- node tests/sql/probar-error-transitorio-067.js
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

const casos = String.raw`
\set ON_ERROR_STOP 1
SELECT 'dns|' || mail.error_transitorio('The DNS server returned an error, perhaps the server is offline');
SELECT 'token|' || mail.error_transitorio('Unable to sign without access token');
SELECT 'conn|' || mail.error_transitorio('The connection cannot be established, this usually occurs due to an incorrect host (domain) value');
SELECT 'oauth|' || mail.error_transitorio('The credential "Gmail account 3" needs to be reconnected.');
SELECT 'timeout|' || mail.error_transitorio('The connection timed out, consider setting the Retry on Fail option');
SELECT '404|' || mail.error_transitorio('borrado en Gmail (HTTP 404)');
SELECT 'http404|' || mail.error_transitorio('HTTP 404');
SELECT 'list_ids|' || mail.accion_reintentable('mailhub-etiquetas', 'list_ids');
SELECT 'add_mh|' || mail.accion_reintentable('mailhub-etiquetas', 'add_labels');
SELECT 'add_regla|' || mail.accion_reintentable('mi-regla', 'add_labels');
`;

const campo = (salida, clave) => ((String(salida).match(new RegExp(`^${clave}\\|(.*)$`, 'm')) || [])[1] || '').trim();

(async () => {
  await E.asegurarEntorno({ servicios: ['postgres'] });
  const db = await E.crearBase('err-trans-067', { migraciones: 'todas' });
  try {
    const v = (sql) => db.valor(sql);
    ok(await v("SELECT count(*) FROM mail.schema_migrations WHERE version = '067-error-transitorio-dns-token';") === '1',
      '067 aplicada');

    const esTrue = (x) => x === 't' || x === 'true';
    const esFalse = (x) => x === 'f' || x === 'false';
    const s = await v(casos);
    ok(esTrue(campo(s, 'dns')), 'DNS es transitorio', campo(s, 'dns'));
    ok(esTrue(campo(s, 'token')), 'access token es transitorio', campo(s, 'token'));
    ok(esTrue(campo(s, 'conn')), 'connection cannot be established es transitorio', campo(s, 'conn'));
    ok(esTrue(campo(s, 'oauth')), 'needs to be reconnected sigue transitorio', campo(s, 'oauth'));
    ok(esTrue(campo(s, 'timeout')), 'timed out sigue transitorio', campo(s, 'timeout'));
    ok(esFalse(campo(s, '404')), 'borrado en Gmail no es transitorio', campo(s, '404'));
    ok(esFalse(campo(s, 'http404')), 'HTTP 404 no es transitorio', campo(s, 'http404'));
    ok(esTrue(campo(s, 'list_ids')), 'list_ids es reintentable', campo(s, 'list_ids'));
    ok(esFalse(campo(s, 'add_mh')), 'add_labels mailhub-etiquetas no es reintentable (plan)', campo(s, 'add_mh'));
    ok(esTrue(campo(s, 'add_regla')), 'add_labels de regla si es reintentable', campo(s, 'add_regla'));

    const leer = (...p) => fs.readFileSync(path.join(RAIZ, 'sql', ...p), 'utf8');
    await v(leer('deshacer', '067-error-transitorio-dns-token.sql'));
    ok(await v("SELECT count(*) FROM mail.schema_migrations WHERE version = '067-error-transitorio-dns-token';") === '0',
      'deshacer quita schema_migrations');
    ok(esFalse(await v("SELECT mail.error_transitorio('The DNS server returned an error')::text;")),
      'tras deshacer DNS vuelve a no ser transitorio');
    ok(esFalse(await v("SELECT mail.accion_reintentable('mailhub-etiquetas','list_ids')::text;")),
      'tras deshacer list_ids deja de ser reintentable');

    const mig = leer('migrations', '067-error-transitorio-dns-token.sql');
    await v(`BEGIN;\nINSERT INTO mail.schema_migrations (version) VALUES ('067-error-transitorio-dns-token');\n${mig}\nCOMMIT;\n`);
    await v(`BEGIN;\n${mig}\nROLLBACK;\n`);
    ok(esTrue(await v("SELECT mail.error_transitorio('Unable to sign without access token')::text;")),
      '067 se reaplica e idempotente');
  } finally {
    await E.borrarBase(db);
  }
  console.log(fallos ? `${fallos} FALLOS` : 'todo ok');
  process.exitCode = fallos ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
