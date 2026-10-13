#!/usr/bin/env node
// Prueba sql/migrations/003-trozos-pgvector.sql (HU #84) con sql/init.sql y datos fake example.test: orden de aplicación
// (base nueva y base que ya tenía la 004 en adelante), mail.chunks con halfvec(1024) y HNSW, texto completo spanish +
// unaccent, sin duplicados, permisos de mail_app y mail_reader, copia y restauración, y el aviso con la imagen sin
// pgvector. Bases de tests/sql/base-prueba.js: por defecto, bases propias de crearBase en el Postgres compartido de
// mailhub-pruebas (#396, imagen con pgvector y roles por base); con --efimero, Postgres propios en tmpfs. El aviso sin
// pgvector necesita un Postgres sin la extensión: solo se prueba con --efimero (postgres:17-alpine, sin red).
// No toca el stack de docker compose ni sus volúmenes y no llama a ningún modelo (los vectores son fake).
// Uso (Windows, Docker Desktop): node tests/sql/probar-trozos-003.js [--efimero]
'use strict';

const { spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const P = require('./base-prueba');

const RAIZ = path.resolve(__dirname, '..', '..');
const VIEJA = 'postgres:17-alpine';
const BASE = `mailhub-prueba-003-${crypto.randomBytes(3).toString('hex')}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-prueba-003-'));
const MIGRACIONES = fs.readdirSync(path.join(RAIZ, 'sql', 'migrations')).filter((f) => f.endsWith('.sql')).sort();
const MODELO = 'qwen3-embedding:0.6b';
let fallos = 0;

const dormir = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const sha256 = (texto) => crypto.createHash('sha256').update(texto, 'utf8').digest('hex');

function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  console.log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}

const docker = (args, opciones = {}) => spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opciones });

// n: la base de prepararBase ({ contenedor, rolDe }) o el Postgres sin pgvector de arrancarVieja.
function psql(n, sql, rol) {
  const r = docker(['exec', '-i', n.contenedor, 'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-At', '-f', '-'],
    { input: (rol ? `SET ROLE ${n.rolDe(rol)};\n` : '') + sql });
  return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}
function valor(n, sql, rol) {
  const r = psql(n, sql, rol);
  if (r.status !== 0) throw new Error(`SQL falló (${rol || 'superusuario'}): ${sql}\n${r.err}`);
  return r.out;
}
function esperaError(n, texto, sql, rol, patron) {
  const r = psql(n, sql, rol);
  ok(r.status !== 0 && patron.test(r.err), texto, r.status === 0 ? `sin error; salida: ${r.out}` : r.err);
}
function ps(n, script, ...args) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
    path.join(RAIZ, 'scripts', script), '-Container', n.contenedor, ...args], { encoding: 'utf8' });
  return { status: r.status, out: `${r.stdout || ''}${r.stderr || ''}`.split(`En ${RAIZ}`)[0].trim() };
}
const migrate = (n, ...args) => ps(n, 'migrate.ps1', '-NoBackup', ...args);
const aplicadas = (out) => (out.match(/Aplicada \S+/g) || []).map((x) => x.slice(9));

// Bases de la prueba (base-prueba.js); retirar() quita su contenedor, volúmenes, bases y roles. Sin la plantilla de
// n8n: sus tablas son de <base>_n8n, un rol distinto en cada base, y pg_dump nunca daría el mismo esquema en las dos.
const bases = [];
async function arrancar(sufijo) {
  const pg = await P.prepararBase(`003-${sufijo}`, { plantillaN8n: false });
  bases.push(pg);
  return pg;
}

// Postgres sin pgvector (solo con --efimero): docker run sin red, con init.sql. docker rm -f sin -v deja el volumen
// anónimo de /var/lib/postgresql/data (#307): se borra con -v y se quita lo que quede.
function retirarVieja(nombre) {
  const montajes = (docker(['inspect', '-f', '{{range .Mounts}}{{.Type}}={{.Name}} {{end}}', nombre]).stdout || '').trim().split(/\s+/);
  const vols = montajes.filter((m) => m.startsWith('volume=')).map((m) => m.slice('volume='.length)).filter(Boolean);
  docker(['rm', '-f', '-v', nombre]);
  for (const v of vols) if (docker(['volume', 'inspect', v]).status === 0) docker(['volume', 'rm', '-f', v]);
  return [...(docker(['ps', '-aq', '--filter', `name=^${nombre}$`]).stdout || '').trim().split(/\s+/).filter(Boolean),
    ...vols.filter((v) => docker(['volume', 'inspect', v]).status === 0)];
}
let vieja = null;
function arrancarVieja() {
  const nombre = `${BASE}-vieja`;
  vieja = { contenedor: nombre, rolDe: (rol) => rol };
  const r = docker(['run', '-d', '--name', nombre, '--network', 'none',
    '-e', 'POSTGRES_USER=n8n', '-e', 'POSTGRES_PASSWORD=prueba-no-secreta', '-e', 'POSTGRES_DB=n8n', '-e', 'PGUSER=n8n', '-e', 'PGDATABASE=n8n',
    '-e', 'MAIL_APP_PASSWORD=prueba-no-secreta-app', '-e', 'MAIL_READER_PASSWORD=prueba-no-secreta-reader',
    '-v', `${path.join(RAIZ, 'sql', 'init.sql')}:/docker-entrypoint-initdb.d/10-init.sql:ro`, VIEJA]);
  if (r.status !== 0) throw new Error(`docker run falló: ${r.stderr}`);
  const limite = Date.now() + 90000;
  while (Date.now() < limite) {
    const logs = docker(['logs', nombre]);
    if (/PostgreSQL init process complete/.test(`${logs.stdout}${logs.stderr}`) && psql(vieja, 'SELECT 1;').out === '1') return vieja;
    dormir(1000);
  }
  throw new Error(`Postgres efímero ${nombre} no arrancó en 90 s`);
}
function carpetaSin(prefijo) {
  const dir = path.join(TMP, `sin-${prefijo}`);
  fs.mkdirSync(dir);
  for (const f of MIGRACIONES.filter((x) => !x.startsWith(`${prefijo}-`))) fs.copyFileSync(path.join(RAIZ, 'sql', 'migrations', f), path.join(dir, f));
  return dir;
}
const esquema = (n) => (docker(['exec', n.contenedor, 'pg_dump', '--schema-only']).stdout || '')
  .split('\n').filter((l) => !/^\\(un)?restrict /.test(l)).join('\n');

const correo = (mid, cuenta, asunto, recibido) => `SELECT mail.upsert_email('${JSON.stringify({
  provider: cuenta.includes('gmail') ? 'gmail' : 'outlook', account: cuenta, message_id: mid, subject: asunto,
  from_addr: 'facturacion@proveedor.example.test', has_attachments: true, received_at: recibido })}');`;
const SEMILLA = [
  correo('tro-1', 'fake.gmail@example.test', 'Factura de octubre', '2026-10-01T10:00:00Z'),
  correo('tro-2', 'fake.outlook@example.test', 'Extracto bancario', '2026-10-02T11:00:00Z'),
].join('\n');
const id = (mid) => `(SELECT id FROM mail.emails WHERE message_id = '${mid}')`;
const adj = (mid) => `(SELECT a.id FROM mail.attachments a JOIN mail.emails e ON e.id = a.email_id WHERE e.message_id = '${mid}' AND a.part_index = 0)`;
// Vector fake de 1024 dimensiones, determinista por semilla.
const vec = (semilla) => `(SELECT array_agg(sin(${semilla} * g)::real ORDER BY g) FROM generate_series(1, 1024) g)::halfvec(1024)`;
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
function trozo(mid, { fuente = 'body', adjunto = false, indice = 0, texto, semilla = 1, modelo = MODELO, conflicto = true, extra = '' }) {
  return `INSERT INTO mail.chunks (email_id, attachment_id, source, chunk_index, content, embedding, model${extra ? ', account, received_at, content_sha256' : ''})
    VALUES (${id(mid)}, ${adjunto ? adj(mid) : 'NULL'}, '${fuente}', ${indice}, ${q(texto)}, ${vec(semilla)}, ${q(modelo)}${extra})
    ${conflicto ? 'ON CONFLICT DO NOTHING' : ''} RETURNING id;`;
}
const TEXTOS = {
  b0: 'Adjuntamos la facturación de octubre de Proveedor Fake.',
  b1: 'Resumen: la facturacion pendiente vence el día 30.',
  b2: 'Reunión del equipo el lunes a las 9.',
  a0: 'FACTURACIÓN ELECTRÓNICA FAC-2026-0042, total 1.234.000 COP.',
  o0: 'Extracto bancario sin novedades este mes.',
};
const fts = (n, consulta) => valor(n, `SELECT coalesce(string_agg(chunk_index::text || ':' || source, ',' ORDER BY source, chunk_index), '')
  FROM mail.chunks WHERE model = ${q(MODELO)} AND tsv @@ websearch_to_tsquery('mail.es_unaccent', ${q(consulta)});`);

async function main() {
  console.log(`Migraciones: ${MIGRACIONES.join(', ')}`);

  console.log('\n## Numeración: base nueva (la 003 antes de la 004) y base existente (la 003 después de la 004 en adelante)');
  const nueva = await arrancar('nueva');
  console.log(`      nueva: ${nueva.descripcion}`);
  let r = migrate(nueva);
  const orden = aplicadas(r.out);
  ok(r.status === 0 && JSON.stringify(orden) === JSON.stringify(MIGRACIONES.map((f) => f.slice(0, -4))),
    `base nueva: migrate.ps1 aplica en orden ${orden.join(', ')}`, r.out);

  const n = await arrancar('existente');
  console.log(`      existente: ${n.descripcion}`);
  valor(n, SEMILLA, 'mail_app');
  r = migrate(n, '-MigrationsDir', carpetaSin('003'));
  ok(r.status === 0 && !aplicadas(r.out).includes('003-trozos-pgvector') && aplicadas(r.out).length === MIGRACIONES.length - 1,
    `base existente sin la 003: ${aplicadas(r.out).join(', ')}`, r.out);
  valor(n, `INSERT INTO mail.attachments (email_id, part_index, filename, size_bytes, sha256) VALUES (${id('tro-1')}, 0, 'factura.pdf', 1234, '${'a'.repeat(64)}');`);
  r = migrate(n, '-List');
  ok(r.status === 0 && /pendiente\s+003-trozos-pgvector/.test(r.out), '-List muestra la 003 pendiente aunque las posteriores estén aplicadas', r.out);
  r = migrate(n);
  ok(r.status === 0 && /Migraciones pendientes: 003-trozos-pgvector\r?\n/.test(r.out) && JSON.stringify(aplicadas(r.out)) === '["003-trozos-pgvector"]',
    'aplica solo la 003 después de las demás', r.out);
  r = migrate(n);
  ok(r.status === 0 && r.out.includes(`ninguna pendiente (${MIGRACIONES.length} aplicadas)`), 'segunda ejecución: no reaplica nada', r.out);
  const [eNueva, eExistente] = [esquema(nueva), esquema(n)];
  ok(eNueva.length > 1000 && eNueva === eExistente, `mismo esquema (pg_dump --schema-only, ${eNueva.length} caracteres) en los dos órdenes de aplicación`);

  console.log('\n## Imagen sin pgvector: la 003 se niega con un aviso y no deja nada a medias');
  if (P.MODO === 'efimero') {
    arrancarVieja();
    r = migrate(vieja);
    ok(r.status !== 0 && /necesita la imagen de Postgres con pgvector \(#83\)/.test(r.out) && !aplicadas(r.out).includes('003-trozos-pgvector')
      && valor(vieja, `SELECT count(*) FROM mail.schema_migrations WHERE version = '003-trozos-pgvector';`) === '0'
      && valor(vieja, `SELECT to_regclass('mail.chunks') IS NULL AND to_regnamespace('mail') IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM pg_ts_config WHERE cfgname = 'es_unaccent');`) === 't',
    `${VIEJA}: migrate.ps1 se detiene en la 003 (aplicadas antes: ${aplicadas(r.out).join(', ') || 'ninguna'}) sin registrarla ni crear nada`, r.out);
  } else {
    console.log('      omitido: el Postgres compartido tiene pgvector y no se puede levantar otro sin la extensión (solo con --efimero)');
  }

  console.log('\n## Criterio 1: mail.chunks con halfvec(1024), HNSW halfvec_cosine_ops, account, received_at y tsvector spanish + unaccent');
  const col = (c) => valor(n, `SELECT format_type(atttypid, atttypmod) || CASE WHEN attnotnull THEN ' not null' ELSE '' END
    || CASE attgenerated WHEN 's' THEN ' generated ' || pg_get_expr(d.adbin, d.adrelid) ELSE '' END
    FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attrelid = 'mail.chunks'::regclass AND a.attname = '${c}';`);
  ok(col('embedding') === 'halfvec(1024) not null', `embedding: ${col('embedding')}`);
  ok(col('account') === 'text not null' && col('received_at') === 'timestamp with time zone not null',
    `account: ${col('account')}; received_at: ${col('received_at')}`);
  ok(/^tsvector generated to_tsvector\('mail\.es_unaccent'::regconfig, content\)$/.test(col('tsv')), `tsv: ${col('tsv')}`);
  const mapa = valor(n, `SELECT string_agg(t.alias || '=' || (SELECT string_agg(d.dictname, '+' ORDER BY m.mapseqno) FROM pg_ts_config_map m
      JOIN pg_ts_dict d ON d.oid = m.mapdict WHERE m.mapcfg = 'mail.es_unaccent'::regconfig AND m.maptokentype = t.tokid), ' ' ORDER BY t.alias)
    FROM ts_token_type('default') t WHERE t.alias IN ('word', 'hword', 'hword_part', 'asciiword');`);
  ok(/asciiword=spanish_stem/.test(mapa) && /hword=unaccent\+spanish_stem/.test(mapa) && /hword_part=unaccent\+spanish_stem/.test(mapa)
    && /(^| )word=unaccent\+spanish_stem/.test(mapa), `configuración mail.es_unaccent: ${mapa}`);
  const indices = valor(n, `SELECT string_agg(indexname || ': ' || regexp_replace(indexdef, '^.* USING ', ''), E'\\n' ORDER BY indexname)
    FROM pg_indexes WHERE schemaname = 'mail' AND tablename = 'chunks';`);
  ok(/chunks_embedding_hnsw: hnsw \(embedding halfvec_cosine_ops\)/.test(indices) && /chunks_tsv_idx: gin \(tsv\)/.test(indices)
    && /chunks_account_received_idx: btree \(account, received_at DESC\)/.test(indices), `índices:\n      ${indices.replace(/\n/g, '\n      ')}`);
  ok(valor(n, `SELECT extversion FROM pg_extension WHERE extname = 'vector';`) === '0.8.7', 'extensión vector 0.8.7 instalada');

  console.log('\n## Trozos fake (como mail_app) y el trigger');
  const insertados = [
    trozo('tro-1', { indice: 0, texto: TEXTOS.b0, semilla: 1 }),
    trozo('tro-1', { indice: 1, texto: TEXTOS.b1, semilla: 2 }),
    trozo('tro-1', { indice: 2, texto: TEXTOS.b2, semilla: 3 }),
    trozo('tro-1', { fuente: 'attachment', adjunto: true, indice: 0, texto: TEXTOS.a0, semilla: 4 }),
    trozo('tro-2', { indice: 0, texto: TEXTOS.o0, semilla: 5, extra: `, 'otra@example.test', '2000-01-01', '${'0'.repeat(64)}'` }),
  ].map((s) => valor(n, s, 'mail_app')).filter(Boolean).length;
  ok(insertados === 5, `mail_app inserta 5 trozos (${insertados})`);
  const copia = valor(n, `SELECT c.account || ' ' || c.received_at::text || ' ' || c.content_sha256 FROM mail.chunks c WHERE c.email_id = ${id('tro-2')};`);
  ok(copia === `fake.outlook@example.test 2026-10-02 11:00:00+00 ${sha256(TEXTOS.o0)}`,
    'el trigger copia account y received_at del correo y calcula content_sha256, aunque lleguen otros valores', copia);
  esperaError(n, 'un adjunto de otro correo se rechaza', trozo('tro-2', { fuente: 'attachment', indice: 0, texto: 'x', semilla: 6 })
    .replace(adj('tro-2'), adj('tro-1')).replace('NULL', adj('tro-1')), 'mail_app', /el adjunto \d+ no es del correo \d+/);
  esperaError(n, 'un trozo de cuerpo con attachment_id se rechaza',
    trozo('tro-1', { indice: 9, texto: 'x', semilla: 6 }).replace('NULL', adj('tro-1')), 'mail_app', /chunks_check1|check constraint/);
  esperaError(n, 'un vector de otra dimensión se rechaza',
    trozo('tro-1', { indice: 8, texto: 'x' }).replace(vec(1), `'[1,2,3]'`), 'mail_app', /expected 1024 dimensions/);

  console.log('\n## Criterio 2: «facturación» y «facturacion» encuentran los mismos trozos');
  const conAcento = fts(n, 'facturación');
  const sinAcento = fts(n, 'facturacion');
  const mayusculas = fts(n, 'FACTURACIÓN');
  ok(conAcento === '0:attachment,0:body,1:body' && sinAcento === conAcento && mayusculas === conAcento,
    `facturación -> ${conAcento}; facturacion -> ${sinAcento}; FACTURACIÓN -> ${mayusculas}`);
  ok(fts(n, 'reunion') === '2:body' && fts(n, 'Reunión') === '2:body' && fts(n, 'electronica') === '0:attachment',
    'también con otras palabras: reunion/Reunión y electronica');
  const planTexto = valor(n, `SET enable_seqscan = off; EXPLAIN SELECT id FROM mail.chunks WHERE tsv @@ websearch_to_tsquery('mail.es_unaccent', 'facturacion');`);
  const planVector = valor(n, `SET enable_seqscan = off; EXPLAIN SELECT id FROM mail.chunks ORDER BY embedding <=> ${vec(1)} LIMIT 3;`);
  ok(/chunks_tsv_idx/.test(planTexto) && /chunks_embedding_hnsw/.test(planVector), 'las consultas pueden usar el índice GIN y el HNSW',
    `${planTexto}\n${planVector}`);
  const cercano = valor(n, `SELECT chunk_index || ':' || source FROM mail.chunks ORDER BY embedding <=> ${vec(4)} LIMIT 1;`);
  ok(cercano === '0:attachment', `el vecino más cercano del vector del adjunto es el adjunto (${cercano})`);

  console.log('\n## Criterio 3: el mismo trozo y modelo no se duplica');
  const total = () => Number(valor(n, 'SELECT count(*) FROM mail.chunks;'));
  const antes = total();
  const otraVez = valor(n, trozo('tro-1', { indice: 0, texto: TEXTOS.b0, semilla: 1 }), 'mail_app');
  const otraVezAdj = valor(n, trozo('tro-1', { fuente: 'attachment', adjunto: true, indice: 0, texto: TEXTOS.a0, semilla: 4 }), 'mail_app');
  ok(otraVez === '' && otraVezAdj === '' && total() === antes,
    `ON CONFLICT DO NOTHING: el trozo de cuerpo (attachment_id NULL) y el del adjunto no se insertan otra vez (${antes} trozos)`);
  esperaError(n, 'sin ON CONFLICT, la clave única lo rechaza', trozo('tro-1', { indice: 0, texto: TEXTOS.b0, conflicto: false }), 'mail_app',
    /duplicate key value violates unique constraint "chunks_email_id_source_attachment_id_chunk_index_model_key"/);
  ok(valor(n, trozo('tro-1', { indice: 0, texto: TEXTOS.b0, semilla: 1, modelo: 'otro-modelo-fake' }), 'mail_app') !== '' && total() === antes + 1,
    'con otro modelo sí es otro trozo');
  ok(valor(n, `SELECT count(*) FROM mail.chunks WHERE content_sha256 = '${sha256(TEXTOS.b0)}' AND model = '${MODELO}';`) === '1',
    'content_sha256 + modelo localiza el trozo ya vectorizado (índice chunks_sha_model_idx, para #85)');

  console.log('\n## Criterio 4: mail_reader no lee mail.chunks directamente');
  esperaError(n, 'mail_reader: SELECT * FROM mail.chunks -> permiso denegado', 'SELECT * FROM mail.chunks;', 'mail_reader', /permission denied for table chunks/);
  esperaError(n, 'mail_reader: SELECT count(*) -> permiso denegado', 'SELECT count(*) FROM mail.chunks;', 'mail_reader', /permission denied for table chunks/);
  esperaError(n, 'mail_reader: INSERT -> permiso denegado', trozo('tro-1', { indice: 7, texto: 'x' }), 'mail_reader', /permission denied for table chunks/);
  const priv = (rol, p) => valor(n, `SELECT has_table_privilege('${rol}', 'mail.chunks', '${p}');`);
  const privReader = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'].map((p) => priv('mail_reader', p));
  const colReader = valor(n, `SELECT count(*) FROM information_schema.column_privileges WHERE table_schema = 'mail' AND table_name = 'chunks' AND grantee = 'mail_reader';`);
  ok(privReader.every((x) => x === 'f') && colReader === '0', 'mail_reader sin ningún privilegio de tabla ni de columna sobre mail.chunks');
  ok(['SELECT', 'INSERT', 'DELETE'].every((p) => priv('mail_app', p) === 't') && priv('mail_app', 'UPDATE') === 'f',
    'mail_app: SELECT, INSERT y DELETE; sin UPDATE');
  esperaError(n, 'mail_app: UPDATE -> permiso denegado', `UPDATE mail.chunks SET content = 'cambiado';`, 'mail_app', /permission denied for table chunks/);
  ok(valor(n, `SELECT has_function_privilege('mail_reader', 'mail.chunks_fill()', 'EXECUTE')::text || has_function_privilege('mail_app', 'mail.chunks_fill()', 'EXECUTE')::text;`) === 'falsefalse',
    'nadie ejecuta mail.chunks_fill() fuera del trigger');

  console.log('\n## Copia y restauración con la 003 aplicada (backup.ps1 y restore.ps1)');
  const huella = () => valor(n, `SELECT count(*) || ' ' || md5(string_agg(id || content || embedding::text || tsv::text || account || received_at, ',' ORDER BY id)) FROM mail.chunks;`);
  const huellaAntes = huella();
  const archivo = path.join(TMP, 'con-003.sql');
  r = ps(n, 'backup.ps1', '-Path', archivo);
  ok(r.status === 0 && fs.statSync(archivo).size > 0, 'backup.ps1 termina bien', r.out);
  valor(n, `DELETE FROM mail.chunks;`);
  r = ps(n, 'restore.ps1', '-Force', '-Path', archivo);
  ok(r.status === 0 && huella() === huellaAntes, `restore.ps1 devuelve los mismos trozos, vectores y tsvector (${huellaAntes.split(' ')[0]})`, r.out);
  const trasRestaurar = fts(n, 'facturacion');
  ok(trasRestaurar === conAcento, `y el texto completo sigue funcionando tras restaurar (${trasRestaurar})`, trasRestaurar);

  console.log('\n## Borrado en cascada');
  valor(n, `DELETE FROM mail.emails WHERE message_id = 'tro-1';`);
  ok(valor(n, `SELECT count(*) FROM mail.chunks WHERE email_id NOT IN (SELECT id FROM mail.emails);`) === '0'
    && valor(n, 'SELECT count(*) FROM mail.chunks;') === '1', 'al borrar el correo se borran sus trozos (los del adjunto incluidos)');
}

(async () => {
  let quedan = [];
  try {
    await main();
  } catch (error) {
    ok(false, 'la prueba terminó con una excepción', error.stack || error);
  } finally {
    for (const b of bases) quedan = quedan.concat((await b.retirar()).quedan);
    if (vieja) quedan = quedan.concat(retirarVieja(vieja.contenedor));
    fs.rmSync(TMP, { recursive: true, force: true });
    ok(quedan.length === 0, `sin restos de la prueba (${bases.length} bases con su contenedor, volúmenes, bases y roles${vieja ? ', y el Postgres sin pgvector' : ''})`,
      quedan.join(', '));
    console.log(`\nResultado: ${fallos === 0 ? 'ok' : `${fallos} fallos`}`);
    process.exitCode = fallos === 0 ? 0 : 1;
  }
})();
