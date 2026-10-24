#!/usr/bin/env node
// Prueba de la migración 022 (#599, #579) en el entorno de pruebas compartido (tests/lib/entorno-compartido.js): una base
// t_* propia con sql/init.sql y todas las migraciones, y otra sin la 022 para reproducir el fallo. Datos fake
// example.test; no toca el stack real ni arranca Postgres propio, y no escribe archivos (solo rutas en la base).
//   - mail.expired_attachment_files no da por vencido ningún adjunto que espera extracción: clean de la cola de Tika (sin
//     motivo, dedupe_24h, empty), del OCR (pending_ocr) y de la visión (pending_vision), ni un archivo que comparte uno
//     de ellos; sí los ya procesados (extracted, skipped) y los unscannable, con los mismos plazos que la 011.
//   - Con los adjuntos de tests/sql/probar-retencion-adjuntos.js, elige los mismos archivos que espera esa prueba.
//   - Tras la 022, claim_ocr y claim_vision reservan esos adjuntos con su storage_path; un adjunto que sale de la cola
//     después del día 30 vence en la siguiente ejecución de 14.
// Uso: scripts\turno-prueba.ps1 -- node tests/sql/probar-retencion-colas.js
'use strict';

const fs = require('fs');
const path = require('path');
const E = require('../lib/entorno-compartido');

const RAIZ = path.resolve(__dirname, '..', '..');
const MIGRACION = '022-retencion-sin-colas';
const CUENTA = 'fake.retencion@example.test';
const TEXTO = 'TEXTO-EXTRAIDO-599: factura fake FE-2026-0599 por 123,45 EUR';
let fallos = 0;

function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  console.log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}

// Adjunto fake en el estado y con el motivo pedidos (las transiciones pasan por el trigger de la 001) y alta hace p_dias.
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
    v_inicial := CASE WHEN p_estado IN ('skipped', 'unscannable', 'blocked') THEN p_estado ELSE 'pending' END;
    INSERT INTO mail.attachments (email_id, part_index, filename, declared_mime, size_bytes, sha256, storage_path, status, status_reason)
    VALUES (v_email, 0, 'adjunto-' || p_mid || '.png', 'image/png', 4096, encode(sha256(convert_to(coalesce(p_ruta, p_mid), 'UTF8')), 'hex'),
            p_ruta, v_inicial, CASE WHEN v_inicial = 'pending' THEN NULL ELSE p_motivo END)
    RETURNING id INTO v_id;
    IF p_estado IN ('scanning', 'clean', 'extracting', 'extracted') THEN UPDATE mail.attachments SET status = 'scanning' WHERE id = v_id; END IF;
    IF p_estado IN ('clean', 'extracting', 'extracted') THEN UPDATE mail.attachments SET status = 'clean', av_scanned_at = now() WHERE id = v_id; END IF;
    IF p_estado IN ('extracting', 'extracted') THEN UPDATE mail.attachments SET status = 'extracting' WHERE id = v_id; END IF;
    IF p_estado = 'extracted' THEN
        UPDATE mail.attachments SET status = 'extracted', extracted_text = '${TEXTO}', extraction_method = coalesce(p_motivo, 'tika'), pages = 1 WHERE id = v_id;
    END IF;
    IF p_estado IN ('clean', 'extracting') AND p_motivo IS NOT NULL THEN UPDATE mail.attachments SET status_reason = p_motivo WHERE id = v_id; END IF;
    IF p_estado = 'error' THEN UPDATE mail.attachments SET status = 'error', status_reason = 'escaneo_fallido' WHERE id = v_id; END IF;
    UPDATE mail.attachments SET created_at = now() - make_interval(days => p_dias), updated_at = now() - make_interval(days => p_dias) WHERE id = v_id;
    RETURN v_id;
END $$;`;

// [clave, estado, días, ruta, motivo]. Los de tests/sql/probar-retencion-adjuntos.js, con su resultado esperado.
const DE_68 = [
  ['extracted31', 'extracted', 31, 'retencion/extracted31.bin'],
  ['unscannable8', 'unscannable', 8, 'retencion/unscannable8.bin', 'encrypted'],
  ['compViejo', 'extracted', 31, 'retencion/compartido.bin'],
  ['compNuevo', 'extracted', 5, 'retencion/compartido.bin'],
  ['skipped31', 'skipped', 31, 'retencion/skipped31.bin', 'archive'],
  ['sinBinBlocked', 'blocked', 40, null, 'mime_mismatch'],
  ['sinBinGrande', 'unscannable', 40, null, 'too_large'],
  ['sinBinLimites', 'unscannable', 40, null, 'limits_exceeded'],
  ['noEscribible', 'extracted', 35, 'retencion/no-escribible.bin'],
  ['clean29', 'clean', 29, 'retencion/clean29.bin'],
  ['clean40', 'clean', 40, 'retencion/clean40.bin'],
  ['extracted10', 'extracted', 10, 'retencion/extracted10.bin'],
  ['unscannable6', 'unscannable', 6, 'retencion/unscannable6.bin', 'encrypted'],
  ['pending40', 'pending', 40, 'retencion/pending40.bin'],
  ['scanning40', 'scanning', 40, 'retencion/scanning40.bin'],
  ['extracting40', 'extracting', 40, 'retencion/extracting40.bin'],
  ['error40', 'error', 40, 'retencion/error40.bin'],
];
const ESPERADO_68 = ['retencion/extracted31.bin', 'retencion/no-escribible.bin', 'retencion/skipped31.bin', 'retencion/unscannable8.bin'];

// Las colas de 10 con 40 días: ninguna vence. Y un procesado por visión (extraction_method vlm), que sí.
const COLAS = [
  ['tika40', 'clean', 40, 'colas/tika40.png'],
  ['dedupe40', 'clean', 40, 'colas/dedupe40.png', 'dedupe_24h'],
  ['vacio40', 'clean', 40, 'colas/vacio40.png', 'empty'],
  ['ocr40', 'clean', 40, 'colas/ocr40.png', 'pending_ocr'],
  ['vision40', 'clean', 40, 'colas/vision40.png', 'pending_vision'],
  ['ocrCurso40', 'extracting', 40, 'colas/ocr-curso40.png', 'ocr_en_curso'],
  ['visionCurso40', 'extracting', 40, 'colas/vision-curso40.png', 'vision_en_curso'],
  ['compProcesado', 'extracted', 40, 'colas/compartido.png', 'vlm'],
  ['compEnCola', 'clean', 40, 'colas/compartido.png', 'pending_vision'],
  ['vlm40', 'extracted', 40, 'colas/vlm40.png', 'vlm'],
];
const EN_COLA = ['colas/compartido.png', 'colas/dedupe40.png', 'colas/ocr-curso40.png', 'colas/ocr40.png', 'colas/tika40.png',
  'colas/vacio40.png', 'colas/vision-curso40.png', 'colas/vision40.png'];

async function sembrar(db) {
  await db.valor(AYUDANTE);
  const id = {};
  for (const [clave, estado, dias, ruta, motivo] of [...DE_68, ...COLAS]) {
    id[clave] = Number(await db.valor(`SELECT public.prueba_adjunto('mh599-${clave}', '${estado}', ${dias}, ${ruta ? `'${ruta}'` : 'NULL'}, ${motivo ? `'${motivo}'` : 'NULL'});`));
  }
  return id;
}
const vencidos = async (db) => (await db.filas('SELECT storage_path FROM mail.expired_attachment_files(200, 30, 7)', 'mail_app')).map((x) => x.storage_path).sort();
const fila = async (db, id) => (await db.filas(`SELECT status, status_reason, storage_path FROM mail.attachments WHERE id = ${id}`))[0];

async function main(db, antes) {
  console.log('\n## Estructura');
  const w14 = JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', '14-retencion-adjuntos.json'), 'utf8'));
  ok(/expired_attachment_files\(200, 30, 7\)/.test(w14.nodes.find((n) => n.name === 'Buscar binarios vencidos')?.parameters.query || ''),
    '14 sigue llamando a mail.expired_attachment_files(200, 30, 7): no cambia');
  const firma = await db.valor(`SELECT p.provolatile::text || ' ' || l.lanname || ' ' || pg_get_function_identity_arguments(p.oid)
    FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang WHERE p.oid = 'mail.expired_attachment_files(int,int,int)'::regprocedure;`);
  ok(firma === 's sql p_limit integer, p_clean_days integer, p_unscannable_days integer', `misma firma, STABLE y LANGUAGE sql (${firma})`, firma);
  const priv = await db.valor(`SELECT has_function_privilege('mail_app', 'mail.expired_attachment_files(int,int,int)', 'EXECUTE')
    || ' ' || has_function_privilege('mail_reader', 'mail.expired_attachment_files(int,int,int)', 'EXECUTE')
    || ' ' || has_function_privilege('public', 'mail.expired_attachment_files(int,int,int)', 'EXECUTE');`);
  ok(priv === 'true false false', 'permisos como en la 011: solo mail_app la ejecuta (mail_reader y PUBLIC no)', priv);

  console.log('\n## Sin la 022: el fallo de #599 y #579');
  await sembrar(antes);
  const viejo = await vencidos(antes);
  const enColaVencidos = EN_COLA.filter((r) => viejo.includes(r));
  ok(enColaVencidos.length === 6 && ['colas/tika40.png', 'colas/ocr40.png', 'colas/vision40.png', 'colas/compartido.png'].every((r) => viejo.includes(r)),
    `la 011 da por vencidos ${enColaVencidos.length} archivos de adjuntos aún en cola (Tika, OCR, visión y el compartido): ${enColaVencidos.join(', ')}`, viejo.join(', '));

  console.log('\n## Con la 022');
  const id = await sembrar(db);
  // La 066 (#988) deja la retención indefinida; esta prueba es la de los plazos.
  await db.valor(`UPDATE mail.settings SET value = 'plazos', updated_at = now() WHERE key = 'attachments_binary_retention';`);
  const nuevo = await vencidos(db);
  ok(JSON.stringify(nuevo) === JSON.stringify([...ESPERADO_68, 'colas/vlm40.png'].sort()),
    `vencen solo los procesados y los unscannable: ${nuevo.join(', ')}`, nuevo.join(', '));
  ok(EN_COLA.every((r) => !nuevo.includes(r)),
    'ningún clean de las colas de Tika (sin motivo, dedupe_24h, empty), OCR o visión, ni los extracting de OCR o visión, con 40 días');
  ok(!nuevo.includes('colas/compartido.png'), 'el archivo compartido por un extracted de 40 días y un pending_vision de 40 no se toca');
  ok(ESPERADO_68.every((r) => nuevo.includes(r)) && !nuevo.some((r) => r.startsWith('retencion/') && !ESPERADO_68.includes(r)),
    `con los adjuntos de probar-retencion-adjuntos.js elige los mismos archivos que espera esa prueba: ${ESPERADO_68.join(', ')}`);

  console.log('\n## Las colas reservan los adjuntos con su binario');
  const ocr = JSON.parse(await db.valor(`BEGIN;
SELECT coalesce(json_agg(json_build_object('id', id, 'ruta', storage_path, 'motivo', status_reason)), '[]') FROM mail.claim_ocr(5, 40, 20, 5);
ROLLBACK;`, 'mail_app'));
  const ocrFila = ocr.find((x) => x.id === id.ocr40);
  ok(ocrFila && ocrFila.ruta === 'colas/ocr40.png' && ocrFila.motivo === 'ocr_en_curso',
    `claim_ocr reserva el pending_ocr de 40 días con su storage_path (paso 4 de #579): ${JSON.stringify(ocrFila)}`, JSON.stringify(ocr));
  const vis = JSON.parse(await db.valor(`BEGIN;
SELECT coalesce(json_agg(json_build_object('id', id, 'ruta', storage_path, 'motivo', status_reason)), '[]') FROM mail.claim_vision(5, 5, 5);
ROLLBACK;`, 'mail_app'));
  const visFila = vis.find((x) => x.id === id.vision40);
  ok(visFila && visFila.ruta === 'colas/vision40.png' && visFila.motivo === 'vision_en_curso',
    `claim_vision reserva el pending_vision de 40 días con su storage_path: ${JSON.stringify(visFila)}`, JSON.stringify(vis));
  const tika = JSON.parse(await db.valor(`BEGIN;
SELECT coalesce(json_agg(json_build_object('id', id, 'ruta', storage_path)), '[]') FROM mail.claim_extraction(200);
ROLLBACK;`, 'mail_app'));
  const tikaIds = [id.tika40, id.dedupe40, id.vacio40];
  ok(tikaIds.every((x) => tika.some((t) => t.id === x && t.ruta)),
    'claim_extraction reserva los clean de Tika de 40 días (sin motivo, dedupe_24h, empty) con su storage_path', JSON.stringify(tika));

  console.log('\n## Sale de la cola después del día 30');
  await db.valor(`UPDATE mail.attachments SET status = 'extracting', status_reason = 'vision_en_curso' WHERE id = ${id.vision40};
UPDATE mail.attachments SET status = 'extracted', status_reason = NULL, extracted_text = '${TEXTO}', extraction_method = 'vlm' WHERE id = ${id.vision40};`);
  const tras = await vencidos(db);
  ok(tras.includes('colas/vision40.png') && !tras.includes('colas/compartido.png') && tras.length === nuevo.length + 1,
    'la imagen de 40 días, ya descrita por la visión (extracted/vlm), vence en la siguiente ejecución; el resto no cambia', tras.join(', '));
  const purgadas = Number(await db.valor(`SELECT mail.attachment_file_purged('{"storage_path": "colas/vision40.png", "ids": [${id.vision40}]}');`, 'mail_app'));
  const f = await fila(db, id.vision40);
  ok(purgadas === 1 && f.status === 'extracted' && f.storage_path === null && !(await vencidos(db)).includes('colas/vision40.png'),
    'attachment_file_purged la anota como en la 011 (sigue extracted, storage_path NULL) y no se repite', JSON.stringify(f));

  console.log('\n## La 022 se puede volver a ejecutar');
  const cuerpo = fs.readFileSync(path.join(RAIZ, 'sql', 'migrations', `${MIGRACION}.sql`), 'utf8');
  const r = await db.sql(`BEGIN;\n${cuerpo}\nCOMMIT;`);
  const otra = await vencidos(db);
  ok(r.ok && JSON.stringify(otra) === JSON.stringify(tras.filter((x) => x !== 'colas/vision40.png'))
    && (await db.valor(`SELECT has_function_privilege('mail_reader', 'mail.expired_attachment_files(int,int,int)', 'EXECUTE')::text;`)) === 'false',
    'segunda ejecución sin errores, con el mismo resultado y los mismos permisos', r.err);
}

(async () => {
  const t = Date.now();
  let db = null;
  let antes = null;
  try {
    db = await E.crearBase('retencion-colas', { migraciones: 'todas', log: (x) => console.log(`      ${x}`) });
    // Sin la 022 ni la 066, que parte de ella (#988).
    const sin022 = db.migraciones.filter((m) => !m.startsWith(MIGRACION) && !m.startsWith('066-'));
    antes = await E.crearBase('retencion-colas-sin-022', { migraciones: sin022, log: (x) => console.log(`      ${x}`) });
    console.log(`# Retención de binarios frente a las colas de 10 (#599, #579): ${db.migraciones.length} migraciones; la segunda base sin la 022`);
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
