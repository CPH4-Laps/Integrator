#!/usr/bin/env node
// Prueba de la migración 066 (#988) en el entorno de pruebas compartido (tests/lib/entorno-compartido.js): una base t_*
// propia con sql/init.sql y todas las migraciones. Datos fake example.test; no toca el stack real ni escribe archivos.
//   - CA1: con attachments_binary_retention = 'indefinida' (lo que deja la 066) o sin la fila, expired_attachment_files no
//     devuelve nada, ni los unscannable de 8 días ni los extracted y skipped de 31.
//   - CA2: con 'plazos' devuelve lo mismo que la 022; cualquier otro valor se rechaza y mail_app no puede cambiarlo.
//   - La 066 se puede volver a ejecutar sin cambiar el valor elegido; sql/deshacer/066 vuelve a la 022.
//   - CA4: el invariante adjuntos_binarios_vaciados_retencion de sql/invariantes.sql.
// Uso: scripts\turno-prueba.ps1 -- node tests/sql/probar-retencion-indefinida.js
'use strict';

const fs = require('fs');
const path = require('path');
const E = require('../lib/entorno-compartido');

const RAIZ = path.resolve(__dirname, '..', '..');
const MIGRACION = '066-retencion-binarios-indefinida';
const CUENTA = 'fake.retencion988@example.test';
let fallos = 0;

function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  console.log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}

const AYUDANTE = `
INSERT INTO mail.accounts (provider, address, kind, enabled) VALUES ('gmail', '${CUENTA}', 'personal', false);
CREATE FUNCTION public.prueba_adjunto(p_mid text, p_estado text, p_dias int, p_ruta text, p_motivo text DEFAULT NULL)
RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE v_email bigint; v_id bigint; v_inicial text;
BEGIN
    INSERT INTO mail.emails (provider, account, message_id, subject, body_text, from_addr, has_attachments, received_at)
    VALUES ('gmail', '${CUENTA}', p_mid, 'Factura fake ' || p_mid, 'Cuerpo fake', 'facturas@proveedor.example.test', true,
            now() - make_interval(days => p_dias))
    RETURNING id INTO v_email;
    v_inicial := CASE WHEN p_estado IN ('skipped', 'unscannable') THEN p_estado ELSE 'pending' END;
    INSERT INTO mail.attachments (email_id, part_index, filename, declared_mime, size_bytes, sha256, storage_path, status, status_reason)
    VALUES (v_email, 0, 'factura-' || p_mid || '.pdf', 'application/pdf', 4096, encode(sha256(convert_to(p_ruta, 'UTF8')), 'hex'),
            p_ruta, v_inicial, CASE WHEN v_inicial = 'pending' THEN NULL ELSE p_motivo END)
    RETURNING id INTO v_id;
    IF p_estado IN ('clean', 'extracted') THEN UPDATE mail.attachments SET status = 'scanning' WHERE id = v_id; END IF;
    IF p_estado IN ('clean', 'extracted') THEN UPDATE mail.attachments SET status = 'clean', av_scanned_at = now() WHERE id = v_id; END IF;
    IF p_estado = 'extracted' THEN
        UPDATE mail.attachments SET status = 'extracting' WHERE id = v_id;
        UPDATE mail.attachments SET status = 'extracted', extracted_text = 'texto fake 988', extraction_method = 'tika', pages = 1 WHERE id = v_id;
    END IF;
    UPDATE mail.attachments SET created_at = now() - make_interval(days => p_dias), updated_at = now() - make_interval(days => p_dias) WHERE id = v_id;
    RETURN v_id;
END $$;`;

// [clave, estado, días, ruta, motivo]
const CASOS = [
  ['extracted31', 'extracted', 31, 'r988/extracted31.bin'],
  ['skipped31', 'skipped', 31, 'r988/skipped31.bin', 'archive'],
  ['unscannable8', 'unscannable', 8, 'r988/unscannable8.bin', 'encrypted'],
  ['extracted10', 'extracted', 10, 'r988/extracted10.bin'],
  ['unscannable6', 'unscannable', 6, 'r988/unscannable6.bin', 'encrypted'],
  ['clean40', 'clean', 40, 'r988/clean40.bin'],
];
const PLAZOS = ['r988/extracted31.bin', 'r988/skipped31.bin', 'r988/unscannable8.bin'];

const vencidos = async (db) => (await db.filas('SELECT storage_path FROM mail.expired_attachment_files(200, 30, 7)', 'mail_app')).map((x) => x.storage_path).sort();
const ajuste = (db) => db.valor(`SELECT coalesce((SELECT value FROM mail.settings WHERE key = 'attachments_binary_retention'), '<sin fila>');`);
const poner = (db, v) => db.valor(`UPDATE mail.settings SET value = '${v}', updated_at = now() WHERE key = 'attachments_binary_retention';`);
async function falla(db, texto, rol) {
  const r = await db.sql(texto, rol);
  return r.ok ? '' : String(r.err).split('\n')[0];
}
async function invariante(db) {
  const sql = fs.readFileSync(path.join(RAIZ, 'sql', 'invariantes.sql'), 'utf8');
  const r = await db.sql(sql);
  if (!r.ok) throw new Error(`invariantes.sql: ${r.err}`);
  const linea = String(r.out).split('\n').find((l) => l.startsWith('antivirus|adjuntos_binarios_vaciados_retencion|'));
  return linea ? linea.trim().split('|') : null;
}

async function main(db) {
  console.log('\n## CA1: retención indefinida por defecto');
  const id = {};
  await db.valor(AYUDANTE);
  for (const [clave, estado, dias, ruta, motivo] of CASOS) {
    id[clave] = Number(await db.valor(`SELECT public.prueba_adjunto('mh988-${clave}', '${estado}', ${dias}, '${ruta}', ${motivo ? `'${motivo}'` : 'NULL'});`));
  }
  ok(await ajuste(db) === 'indefinida', 'la 066 deja attachments_binary_retention = indefinida', await ajuste(db));
  let v = await vencidos(db);
  ok(v.length === 0, 'con indefinida no vence nada: ni el unscannable de 8 días ni el extracted y el skipped de 31', v.join(', '));
  await db.valor(`DELETE FROM mail.settings WHERE key = 'attachments_binary_retention';`);
  v = await vencidos(db);
  ok(v.length === 0, 'sin la fila tampoco vence nada (por defecto, indefinida)', v.join(', '));
  await db.valor(`INSERT INTO mail.settings (key, value) VALUES ('attachments_binary_retention', 'indefinida');`);

  console.log('\n## CA2: reversible con un ajuste');
  const app = await falla(db, `UPDATE mail.settings SET value = 'plazos' WHERE key = 'attachments_binary_retention';`, 'mail_app');
  ok(/permission denied/.test(app) && await ajuste(db) === 'indefinida', 'mail_app no puede cambiar el ajuste', app);
  const raro = await falla(db, `UPDATE mail.settings SET value = 'nunca' WHERE key = 'attachments_binary_retention';`);
  ok(/settings_attachments_binary_retention_check/.test(raro), 'un valor distinto de indefinida o plazos se rechaza', raro);
  await poner(db, 'plazos');
  v = await vencidos(db);
  ok(JSON.stringify(v) === JSON.stringify(PLAZOS), `con plazos vuelven los criterios de la 022: ${v.join(', ')}`, v.join(', '));
  const firma = await db.valor(`SELECT p.provolatile::text || ' ' || l.lanname || ' ' || pg_get_function_identity_arguments(p.oid)
    || ' ' || has_function_privilege('mail_app', p.oid, 'EXECUTE') || ' ' || has_function_privilege('mail_reader', p.oid, 'EXECUTE')
    || ' ' || has_function_privilege('public', p.oid, 'EXECUTE')
    FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang WHERE p.oid = 'mail.expired_attachment_files(int,int,int)'::regprocedure;`);
  ok(firma === 's sql p_limit integer, p_clean_days integer, p_unscannable_days integer true false false',
    'misma firma, STABLE, LANGUAGE sql y solo mail_app la ejecuta', firma);

  console.log('\n## CA4: invariante adjuntos_binarios_vaciados_retencion');
  await poner(db, 'indefinida');
  let inv = await invariante(db);
  ok(inv && inv[3] === '0' && inv[5] === 'OK' && inv[4] === 'fallo>=1', `sin binarios vaciados: ${inv && inv.join('|')}`);
  const purgadas = Number(await db.valor(`SELECT mail.attachment_file_purged('{"storage_path": "r988/extracted31.bin", "ids": [${id.extracted31}]}');`, 'mail_app'));
  inv = await invariante(db);
  ok(purgadas === 1 && inv && inv[3] === '1' && inv[5] === 'FALLO', `un binario vaciado con la retención indefinida da FALLO: ${inv && inv.join('|')}`);
  await poner(db, 'plazos');
  inv = await invariante(db);
  ok(inv && inv[3] === '1' && inv[5] === 'AVISO' && inv[4] === 'aviso>=1', `con plazos solo AVISO: ${inv && inv.join('|')}`);

  console.log('\n## La 066 se puede volver a ejecutar');
  const cuerpo = fs.readFileSync(path.join(RAIZ, 'sql', 'migrations', `${MIGRACION}.sql`), 'utf8');
  let r = await db.sql(`BEGIN;\n${cuerpo}\nCOMMIT;`);
  ok(r.ok && await ajuste(db) === 'plazos', 'segunda ejecución sin errores y conserva el valor elegido (plazos)', r.err);
  await poner(db, 'indefinida');
  r = await db.sql(`BEGIN;\n${cuerpo}\nCOMMIT;`);
  v = await vencidos(db);
  ok(r.ok && await ajuste(db) === 'indefinida' && v.length === 0, 'y con indefinida sigue sin vencer nada', r.err || v.join(', '));

  console.log('\n## sql/deshacer/066');
  const deshacer = fs.readFileSync(path.join(RAIZ, 'sql', 'deshacer', `${MIGRACION}.sql`), 'utf8');
  r = await db.sql(deshacer);
  v = await vencidos(db);
  const quedan = await db.valor(`SELECT (SELECT count(*) FROM mail.settings WHERE key = 'attachments_binary_retention') || ' '
    || (SELECT count(*) FROM pg_constraint WHERE conname = 'settings_attachments_binary_retention_check') || ' '
    || (SELECT count(*) FROM mail.schema_migrations WHERE version = '${MIGRACION}');`);
  ok(r.ok && JSON.stringify(v) === JSON.stringify(PLAZOS.filter((x) => x !== 'r988/extracted31.bin')) && quedan === '0 0 0',
    `vuelve a la 022 (vencen ${v.join(', ')}), sin la fila, la restricción ni la versión registrada`, r.err || `${v.join(', ')} / ${quedan}`);
}

(async () => {
  const t = Date.now();
  let db = null;
  try {
    db = await E.crearBase('retencion-988', { migraciones: 'todas', log: (x) => console.log(`      ${x}`) });
    console.log(`# Retención de binarios indefinida (#988): ${db.migraciones.length} migraciones`);
    ok(db.migraciones.some((m) => m.startsWith(MIGRACION)), `la ${MIGRACION} está entre las aplicadas`);
    await main(db);
  } catch (e) {
    fallos++;
    console.log(`FALLO ${e.stack || e.message}`);
  } finally {
    if (db) {
      const nombre = await E.borrarBase(db).catch((e) => { fallos++; console.log(`FALLO borrar ${db.base}: ${e.message}`); return null; });
      if (nombre) console.log(`      base ${nombre} borrada con sus roles`);
    }
    console.log(`\nResultado: ${fallos === 0 ? 'ok' : `${fallos} fallos`} (${((Date.now() - t) / 1000).toFixed(1)} s)`);
    process.exitCode = fallos ? 1 : 0;
  }
})();
