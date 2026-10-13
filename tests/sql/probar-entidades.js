#!/usr/bin/env node
// Prueba sql/migrations/013-grafo-entidades.sql (HU #91, ADR 001) en un Postgres efímero (docker run --rm, sin red)
// con sql/init.sql, todas las migraciones y datos fake example.test: normalización, derivación de entidades y menciones,
// sustitución al reprocesar, borrado en cascada, purga, refresco de las aristas y permisos.
// No toca el stack de docker compose ni sus volúmenes y no llama a ningún modelo.
// Uso (Windows, Docker Desktop): node tests/sql/probar-entidades.js
'use strict';

const { spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const RAIZ = path.resolve(__dirname, '..', '..');
const IMAGEN = require('./imagen-postgres')();
const NOMBRE = `mailhub-prueba-ent-${crypto.randomBytes(4).toString('hex')}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-prueba-ent-'));
let fallos = 0;

const dormir = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const sha = (c) => c.repeat(64);

function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  console.log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}

const docker = (args, opciones = {}) => spawnSync('docker', args, { encoding: 'utf8', ...opciones });

function psql(sql, rol) {
  const r = docker(['exec', '-i', NOMBRE, 'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'n8n', '-d', 'n8n', '-At', '-f', '-'],
    { input: (rol ? `SET ROLE ${rol};\n` : '') + sql });
  return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

function valor(sql, rol) {
  const r = psql(sql, rol);
  if (r.status !== 0) throw new Error(`SQL falló (${rol || 'superusuario'}): ${sql}\n${r.err}`);
  return r.out;
}

function esperaError(texto, sql, rol, patron) {
  const r = psql(sql, rol);
  ok(r.status !== 0 && patron.test(r.err), texto, r.status === 0 ? `sin error; salida: ${r.out}` : r.err);
}

function ps(script, ...args) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
    path.join(RAIZ, 'scripts', script), '-Container', NOMBRE, ...args], { encoding: 'utf8' });
  return { status: r.status, out: `${r.stdout || ''}${r.stderr || ''}`.trim() };
}
const migrate = (...args) => ps('migrate.ps1', '-NoBackup', ...args);

// docker rm -f sin -v deja el volumen anónimo de /var/lib/postgresql/data (#307): se anotan los volúmenes del
// contenedor, se borra con -v y se quita lo que quede.
function retirar(nombre) {
  const montajes = (docker(['inspect', '-f', '{{range .Mounts}}{{.Type}}={{.Name}} {{end}}', nombre]).stdout || '').trim().split(/\s+/);
  const vols = montajes.filter((m) => m.startsWith('volume=')).map((m) => m.slice('volume='.length)).filter(Boolean);
  docker(['rm', '-f', '-v', nombre]);
  for (const v of vols) if (docker(['volume', 'inspect', v]).status === 0) docker(['volume', 'rm', '-f', v]);
  return { vols, quedan: [...(docker(['ps', '-aq', '--filter', `name=^${nombre}$`]).stdout || '').trim().split(/\s+/).filter(Boolean),
    ...vols.filter((v) => docker(['volume', 'inspect', v]).status === 0)] };
}

function arrancar() {
  const r = docker(['run', '-d', '--rm', '--name', NOMBRE, '--network', 'none',
    '-e', 'POSTGRES_USER=n8n', '-e', 'POSTGRES_PASSWORD=prueba-no-secreta', '-e', 'POSTGRES_DB=n8n',
    '-e', 'MAIL_APP_PASSWORD=prueba-no-secreta-app', '-e', 'MAIL_READER_PASSWORD=prueba-no-secreta-reader',
    '-v', `${path.join(RAIZ, 'sql', 'init.sql')}:/docker-entrypoint-initdb.d/10-init.sql:ro`, IMAGEN]);
  if (r.status !== 0) throw new Error(`docker run falló: ${r.stderr}`);
  const limite = Date.now() + 90000;
  while (Date.now() < limite) {
    const logs = docker(['logs', NOMBRE]);
    if (/PostgreSQL init process complete/.test(`${logs.stdout}${logs.stderr}`) && psql('SELECT 1;').out === '1') return;
    dormir(1000);
  }
  throw new Error('Postgres efímero no arrancó en 90 s');
}

const correo = (mid, desde, asunto) => `SELECT mail.upsert_email('${JSON.stringify({
  provider: 'gmail', account: 'fake.gmail@example.test', message_id: mid, subject: asunto, from_addr: desde,
  received_at: '2026-10-01T10:00:00Z' }).replace(/'/g, "''")}');`;
const id = (mid) => `(SELECT id FROM mail.emails WHERE message_id = '${mid}')`;
const lit = (o) => `'${JSON.stringify(o).replace(/'/g, "''")}'::jsonb`;
const ref = (tipo, v) => ({ tipo, valor: v, evidence_quote: `Referencia ${v}` });
const monto = (v) => ({ valor: v, moneda: 'COP', tipo: 'total', concepto: 'Total fake', evidence_quote: `Total ${v} COP`, origen_tipo: 'cuerpo' });

function extraccion(mid, { estado = 'valid', org = [], per = [], refs = [], montos = [], hash = 'a', creada, data } = {}) {
  const d = data || { categoria: 'factura', montos, entidades: { organizaciones: org, personas: per, referencias: refs } };
  return `INSERT INTO mail.extractions (email_id, categoria, prioridad, requiere_accion, resumen, data, model, prompt_version,
      input_sha256, confidence, validation_status${creada ? ', created_at' : ''})
    SELECT ${id(mid)}, 'factura', 'media', false, 'Resumen fake.', ${lit(d)}, 'qwen3.5:4b', 'ext-v2', '${sha(hash)}', 0.9,
      '${estado}'${creada ? `, '${creada}'` : ''} RETURNING id;`;
}

const derivar = (limite = 200) => JSON.parse(valor(`SELECT mail.derive_entities(${limite});`, 'mail_app'));
const entidad = (tipo, nombre) => `(SELECT id FROM mail.entities WHERE tipo = '${tipo}' AND clave = mail.normalizar_entidad('${nombre}'))`;
const menciones = (mid) => valor(`SELECT coalesce(string_agg(en.tipo || ':' || en.clave || '/' || m.origen, ',' ORDER BY en.tipo, en.clave), '')
  FROM mail.entity_mentions m JOIN mail.entities en ON en.id = m.entity_id WHERE m.email_id = ${id(mid)};`, 'mail_reader');

function main() {
  console.log(`Postgres efímero ${IMAGEN} (${NOMBRE}, --network none) con sql/init.sql y correos fake`);
  arrancar();

  console.log('\n## Migración 013 con scripts/migrate.ps1');
  let r = migrate();
  ok(r.status === 0 && /Aplicada 013-grafo-entidades/.test(r.out), 'aplica 013-grafo-entidades junto con las anteriores', r.out);
  r = migrate();
  ok(r.status === 0 && /ninguna pendiente/.test(r.out), 'segunda ejecución: no reaplica nada', r.out);
  ok(valor(`SELECT concat_ws(', ', to_regclass('mail.entities'), to_regclass('mail.entity_mentions'), to_regclass('mail.entity_derivations'),
      to_regclass('mail.entity_edges'), to_regclass('mail.entity_degree'), to_regprocedure('mail.derive_entities(int)'));`)
    === 'mail.entities, mail.entity_mentions, mail.entity_derivations, mail.entity_edges, mail.entity_degree, mail.derive_entities(integer)',
  'existen las tablas, las dos vistas materializadas y mail.derive_entities(int)');
  const extensionesDe = (f) => [...fs.readFileSync(path.join(RAIZ, 'sql', 'migrations', f), 'utf8')
    .matchAll(/CREATE\s+EXTENSION\s+(?:IF\s+NOT\s+EXISTS\s+)?"?(\w+)/gi)].map((m) => m[1].toLowerCase());
  const migraciones = fs.readdirSync(path.join(RAIZ, 'sql', 'migrations')).filter((f) => /^\d{3}-.*\.sql$/.test(f));
  const esperadas = [...new Set(['pg_trgm', 'plpgsql', ...migraciones.filter((f) => !f.startsWith('013-')).flatMap(extensionesDe)])].sort().join(',');
  const extensiones = valor("SELECT string_agg(extname, ',' ORDER BY extname) FROM pg_extension;");
  ok(extensionesDe('013-grafo-entidades.sql').length === 0 && extensiones === esperadas,
    `la 013 no añade extensiones: solo pg_trgm (init.sql), plpgsql y las de otras migraciones (${extensiones})`, `esperadas: ${esperadas}`);

  console.log('\n## Permisos');
  const priv = (rol, obj, p) => valor(`SELECT has_table_privilege('${rol}', '${obj}', '${p}');`);
  const nuevas = ['mail.entities', 'mail.entity_mentions', 'mail.entity_derivations', 'mail.entity_edges', 'mail.entity_degree'];
  ok(nuevas.every((t) => priv('mail_reader', t, 'SELECT') === 't'), 'mail_reader lee las tablas y vistas nuevas');
  ok(nuevas.every((t) => ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'].every((p) => priv('mail_reader', t, p) === 'f')),
    'mail_reader no tiene INSERT, UPDATE, DELETE ni TRUNCATE en ninguna');
  ok(priv('mail_reader', 'mail.entity_graph_changes', 'SELECT') === 'f', 'mail_reader no lee la cola interna de cambios');
  ok(nuevas.every((t) => ['INSERT', 'UPDATE', 'DELETE'].every((p) => priv('mail_app', t, p) === 'f')),
    'mail_app no escribe directamente: solo a través de derive_entities');
  ok(valor("SELECT has_function_privilege('mail_app', 'mail.derive_entities(int)', 'EXECUTE');") === 't', 'mail_app ejecuta derive_entities');
  ok(['mail_reader', 'public'].every((rol) => valor(`SELECT has_function_privilege('${rol}', 'mail.derive_entities(int)', 'EXECUTE');`) === 'f'),
    'ni mail_reader ni PUBLIC ejecutan derive_entities');
  esperaError('mail_reader no puede derivar', 'SELECT mail.derive_entities(10);', 'mail_reader', /permission denied for function/);
  esperaError('mail_app no inserta entidades a mano', "INSERT INTO mail.entities (tipo, clave, nombre) VALUES ('persona', 'x', 'x');",
    'mail_app', /permission denied/);
  ok(valor("SELECT has_function_privilege('mail_reader', 'mail.normalizar_entidad(text)', 'EXECUTE');") === 't',
    'mail_reader puede normalizar (para buscar por nombre en #92)');

  console.log('\n## Criterio 2: normalización');
  const norm = (s) => valor(`SELECT mail.normalizar_entidad(${lit(s)}::jsonb #>> '{}');`);
  ok(norm('ACME S.A.S.') === norm('Acme SAS') && norm('Acme SAS') === 'acme sas', `«ACME S.A.S.» y «Acme SAS» dan «${norm('ACME S.A.S.')}»`);
  ok(norm('  Distribuidora   Ñandú, Ltda. ') === 'distribuidora nandu ltda', `tildes, eñe, comas y espacios: «${norm('  Distribuidora   Ñandú, Ltda. ')}»`);
  ok(norm('Ｃａｆé Ｆｉｃｔｉｃｉｏ') === 'cafe ficticio', `formas de ancho completo (NFKC): «${norm('Ｃａｆé Ｆｉｃｔｉｃｉｏ')}»`);
  ok(norm('FE-123') === norm('fe-123') && norm('FE-123') === 'fe-123', 'FE-123 y fe-123 dan fe-123 (el guion se conserva)');
  ok(valor("SELECT mail.normalizar_entidad('...') IS NULL AND mail.normalizar_entidad(NULL) IS NULL;") === 't',
    'solo signos o NULL dan NULL (no se crea entidad)');

  console.log('\n## Datos fake');
  valor([
    correo('ent-a', 'facturacion@acme.example.test', 'Factura FE-123'),
    correo('ent-b', 'cartera@acme.example.test', 'Recordatorio fe-123'),
    correo('ent-c', 'intrusa@phish.example.test', 'Solo rechazada'),
    correo('ent-d', 'ventas@proveedor-ficticio.example.test', 'Reprocesada'),
    correo('ent-e', 'temporal@borrable.example.test', 'Se borra'),
    correo('ent-f', 'raro@formatos.example.test', 'Datos mal formados'),
    correo('ent-g', 'Nombre Raro <sin-arroba>', 'Remitente no valido'),
  ].join('\n'), 'mail_app');
  const ext = {};
  ext.a = valor(extraccion('ent-a', { org: ['ACME S.A.S.'], per: ['Ana Ficticia'], refs: [ref('factura', 'FE-123')], montos: [monto(1190000)] }), 'mail_app');
  ext.b = valor(extraccion('ent-b', { estado: 'partial', org: ['Acme SAS'], refs: [ref('factura', 'fe-123')] }), 'mail_app');
  ext.c = valor(extraccion('ent-c', { estado: 'rejected', org: ['Intrusa Ficticia S.A.'], per: ['Intruso Ficticio'], montos: [monto(999999999)] }), 'mail_app');
  ext.d1 = valor(extraccion('ent-d', { org: ['Viejo Proveedor Ficticio'], montos: [monto(5)], hash: 'b', creada: '2026-10-01T10:05:00Z' }), 'mail_app');
  ext.e = valor(extraccion('ent-e', { org: ['Borrable Ficticia S.A.S.', 'ACME S.A.S.'], hash: 'c' }), 'mail_app');
  ext.f = valor(extraccion('ent-f', { hash: 'd', data: { entidades: { organizaciones: [42, null, { nombre: 'x' }, '   ', 'x'.repeat(130), 'Formato Ficticio'],
    personas: 'no es lista', referencias: [{ tipo: 'Factura', valor: 'MAY-1' }, { tipo: 'pedido', valor: 7 }, { tipo: 'pedido', valor: 'PED-9' }, 'suelta'] } } }), 'mail_app');
  ext.g = valor(extraccion('ent-g', { org: ['Remitente Raro Ficticio'], hash: 'e' }), 'mail_app');

  console.log('\n## Criterios 1, 3 y del remitente: primera derivación');
  let d = derivar();
  console.log(`      derive_entities: ${JSON.stringify(d)}`);
  ok(d.correos === 6 && d.pendientes === 0 && d.refrescado === true, '6 correos derivados (la rejected no cuenta), 0 pendientes y aristas refrescadas');
  ok(menciones('ent-a') === 'organizacion:acme sas/extraccion,persona:ana ficticia/extraccion,referencia:factura:fe-123/extraccion,remitente:facturacion@acme.example.test/cabecera',
    `correo valid: organización, persona, referencia y remitente: ${menciones('ent-a')}`);
  ok(menciones('ent-b') === 'organizacion:acme sas/extraccion,referencia:factura:fe-123/extraccion,remitente:cartera@acme.example.test/cabecera',
    `correo partial: también deriva: ${menciones('ent-b')}`);
  ok(valor("SELECT count(*) FROM mail.entities WHERE tipo = 'organizacion' AND clave = 'acme sas';", 'mail_reader') === '1'
    && valor(`SELECT count(*) FROM mail.entity_mentions WHERE entity_id = ${entidad('organizacion', 'Acme SAS')};`, 'mail_reader') === '3',
  '«ACME S.A.S.» y «Acme SAS» son una sola entidad con 3 menciones (a, b y e)');
  ok(valor("SELECT nombre FROM mail.entities WHERE tipo = 'organizacion' AND clave = 'acme sas';", 'mail_reader') === 'ACME S.A.S.',
    '  y conserva para mostrar la forma de la primera extracción');
  ok(valor("SELECT count(*) FROM mail.entities WHERE tipo = 'referencia' AND clave = 'factura:fe-123';", 'mail_reader') === '1'
    && valor(`SELECT count(*) FROM mail.entity_mentions WHERE entity_id = (SELECT id FROM mail.entities WHERE clave = 'factura:fe-123');`, 'mail_reader') === '2',
  'FE-123 y fe-123 (tipo factura) son una sola entidad factura:fe-123 con 2 menciones');
  ok(valor("SELECT cita FROM mail.entity_mentions m JOIN mail.entities en ON en.id = m.entity_id WHERE en.clave = 'factura:fe-123' ORDER BY m.email_id LIMIT 1;", 'mail_reader')
    === 'Referencia FE-123', 'la mención de la referencia guarda su cita (evidence_quote)');
  ok(menciones('ent-c') === '' && valor("SELECT count(*) FROM mail.entities WHERE clave IN ('intrusa ficticia sa', 'intruso ficticio', 'intrusa@phish.example.test');") === '0',
    'la extracción rejected no genera entidades ni menciones (tampoco el remitente)');
  ok(valor(`SELECT count(*) FROM mail.entity_mentions WHERE extraction_id <> (SELECT id FROM mail.extractions x WHERE x.email_id = entity_mentions.email_id
      AND validation_status IN ('valid', 'partial') ORDER BY created_at DESC, id DESC LIMIT 1);`) === '0'
    && valor(`SELECT count(*) FROM mail.entity_mentions WHERE email_id = ${id('ent-a')} AND extraction_id = ${ext.a};`) === '4',
  'cada mención guarda el extraction_id de la última extracción valid/partial de su correo (también la del remitente)');
  ok(valor(`SELECT origen FROM mail.entity_mentions WHERE entity_id = (SELECT id FROM mail.entities WHERE tipo = 'remitente' AND clave = 'facturacion@acme.example.test');`, 'mail_reader')
    === 'cabecera', 'el remitente de la cabecera es una entidad remitente con origen = cabecera');
  ok(menciones('ent-f') === 'organizacion:formato ficticio/extraccion,referencia:pedido:ped-9/extraccion,remitente:raro@formatos.example.test/cabecera',
    `datos mal formados (no texto, vacíos, de más de 120, personas que no es lista, tipo en mayúsculas, valor numérico) se ignoran sin error: ${menciones('ent-f')}`);
  ok(menciones('ent-g') === 'organizacion:remitente raro ficticio/extraccion', 'un remitente que no es una dirección no crea entidad');

  console.log('\n## Aristas y grados (entity_edges y entity_degree)');
  const acme = entidad('organizacion', 'Acme SAS');
  const fe = "(SELECT id FROM mail.entities WHERE clave = 'factura:fe-123')";
  ok(valor(`SELECT peso FROM mail.entity_edges WHERE src = ${acme} AND dst = ${fe};`, 'mail_reader') === '2'
    && valor(`SELECT peso FROM mail.entity_edges WHERE src = ${fe} AND dst = ${acme};`, 'mail_reader') === '2',
  'ACME y FE-123 comparten 2 correos: arista de peso 2 en los dos sentidos');
  ok(valor(`SELECT correos FROM mail.entity_degree WHERE entity_id = ${acme};`, 'mail_reader') === '3', 'grado de ACME: 3 correos');
  ok(valor("SELECT count(*) FROM pg_indexes WHERE schemaname = 'mail' AND indexname IN ('entity_edges_pk', 'entity_degree_pk') AND indexdef LIKE 'CREATE UNIQUE%';") === '2',
    'las dos vistas tienen índice único (necesario para REFRESH ... CONCURRENTLY)');

  console.log('\n## Sin cambios: no rehace nada ni refresca');
  d = derivar();
  ok(d.correos === 0 && d.refrescado === false && d.entidades_purgadas === 0, `segunda derivación sin cambios: ${JSON.stringify(d)}`);
  valor(extraccion('ent-a', { estado: 'rejected', org: ['Otra Ficticia'], hash: 'f', creada: '2030-01-01T00:00:00Z' }), 'mail_app');
  d = derivar();
  ok(d.correos === 0 && menciones('ent-a').startsWith('organizacion:acme sas'), 'una rejected más reciente no sustituye a la última valid: no se rederiva');

  console.log('\n## Criterio de reproceso: la última extracción sustituye las menciones');
  const totalDe = (nombre) => valor(`SELECT coalesce(sum((mo->>'valor')::numeric), 0) FROM mail.entity_mentions m
      JOIN mail.extractions x ON x.id = m.extraction_id
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(x.data->'montos') = 'array' THEN x.data->'montos' ELSE '[]' END) mo
     WHERE m.entity_id = ${entidad('organizacion', nombre)} AND m.origen = 'extraccion' AND mo->>'tipo' = 'total';`, 'mail_reader');
  ok(totalDe('Viejo Proveedor Ficticio') === '5', 'antes del reproceso: «Viejo Proveedor Ficticio» suma 5');
  ext.d2 = valor(extraccion('ent-d', { org: ['Nuevo Proveedor Ficticio'], montos: [monto(2500000)], hash: '7', creada: '2026-10-02T10:00:00Z' }), 'mail_app');
  d = derivar();
  ok(d.correos === 1 && d.entidades_purgadas === 1 && d.refrescado === true, `rederiva 1 correo y purga la entidad que se queda sin menciones: ${JSON.stringify(d)}`);
  ok(menciones('ent-d') === 'organizacion:nuevo proveedor ficticio/extraccion,remitente:ventas@proveedor-ficticio.example.test/cabecera'
    && valor(`SELECT count(DISTINCT extraction_id) || ':' || min(extraction_id) FROM mail.entity_mentions WHERE email_id = ${id('ent-d')};`) === `1:${ext.d2}`,
  'las menciones del correo son las de la última extracción, todas con su extraction_id');
  ok(valor("SELECT count(*) FROM mail.entities WHERE clave = 'viejo proveedor ficticio';") === '0', '«Viejo Proveedor Ficticio» ya no existe (sin menciones)');
  ok(totalDe('Nuevo Proveedor Ficticio') === '2500000', 'el total por extraction_id es 2 500 000: el monto viejo (5) no cuenta dos veces');
  ok(valor(`SELECT count(*) FROM mail.entity_mentions WHERE email_id = ${id('ent-d')} AND entity_id = (SELECT id FROM mail.entities WHERE tipo = 'remitente' AND clave = 'ventas@proveedor-ficticio.example.test');`) === '1',
    'el remitente no se duplica al rederivar');

  console.log('\n## Criterio 4: borrar un correo borra sus menciones en cascada; la derivación purga y refresca');
  const borrable = entidad('organizacion', 'Borrable Ficticia S.A.S.');
  const idE = valor(`SELECT ${id('ent-e')};`);
  ok(valor(`SELECT count(*) FROM mail.entity_edges WHERE src = ${borrable};`) === '2', 'antes: «Borrable Ficticia» tiene 2 aristas (ACME y su remitente)');
  valor(`DELETE FROM mail.emails WHERE id = ${idE};`);
  ok(valor(`SELECT count(*) FROM mail.entity_mentions WHERE email_id = ${idE};`) === '0'
    && valor(`SELECT count(*) FROM mail.entity_derivations WHERE email_id = ${idE};`) === '0',
  'tras el DELETE no queda ninguna mención ni derivación del correo (ON DELETE CASCADE)');
  ok(valor('SELECT count(*) > 0 FROM mail.entity_graph_changes;') === 't', '  y el borrado deja constancia del cambio para el siguiente refresco');
  d = derivar();
  ok(d.correos === 0 && d.entidades_purgadas === 2 && d.refrescado === true, `la siguiente derivación purga «Borrable Ficticia» y su remitente y refresca: ${JSON.stringify(d)}`);
  ok(valor("SELECT count(*) FROM mail.entities WHERE clave IN ('borrable ficticia sas', 'temporal@borrable.example.test');") === '0',
    'no quedan nombres del correo borrado');
  ok(valor(`SELECT correos FROM mail.entity_degree WHERE entity_id = ${acme};`) === '2'
    && valor(`SELECT count(*) FROM mail.entity_edges WHERE src NOT IN (SELECT id FROM mail.entities) OR dst NOT IN (SELECT id FROM mail.entities);`) === '0',
  'grado de ACME baja a 2 y ninguna arista apunta a una entidad borrada');
  ok(valor('SELECT count(*) FROM mail.entity_graph_changes;') === '0', 'la cola de cambios queda vacía');

  console.log('\n## Lotes: p_limit y pendientes');
  const masCorreos = Array.from({ length: 5 }, (_, i) => correo(`ent-lote-${i}`, `lote${i}@lotes.example.test`, `Lote ${i}`)).join('\n');
  valor(masCorreos, 'mail_app');
  for (let i = 0; i < 5; i++) valor(extraccion(`ent-lote-${i}`, { org: [`Lote Ficticio ${i % 2}`], hash: String(i) }), 'mail_app');
  d = derivar(2);
  ok(d.correos === 2 && d.pendientes === 3, `derive_entities(2): 2 correos y 3 pendientes: ${JSON.stringify(d)}`);
  d = derivar(0);
  ok(d.correos === 1 && d.pendientes === 2, 'p_limit 0 se ajusta a 1');
  d = derivar(100000);
  ok(d.correos === 2 && d.pendientes === 0, 'p_limit enorme se acota (5000) y termina los pendientes');
  ok(valor("SELECT correos FROM mail.entity_degree WHERE entity_id = (SELECT id FROM mail.entities WHERE clave = 'lote ficticio 0');") === '3',
    '«Lote Ficticio 0» aparece en 3 correos');

  console.log('\n## Copia y restauración (scripts/backup.ps1 y restore.ps1) con las vistas materializadas');
  const huella = () => valor(`SELECT md5(string_agg(t, '|' ORDER BY t)) FROM (
      SELECT 'e' || id || tipo || clave || nombre AS t FROM mail.entities
      UNION ALL SELECT 'm' || entity_id || '-' || email_id || '-' || extraction_id || origen || coalesce(cita, '') FROM mail.entity_mentions
      UNION ALL SELECT 'a' || src || '-' || dst || '-' || peso FROM mail.entity_edges
      UNION ALL SELECT 'g' || entity_id || '-' || correos FROM mail.entity_degree) x;`);
  const antes = huella();
  const copia = path.join(TMP, 'copia-grafo.sql');
  r = ps('backup.ps1', '-Path', copia);
  ok(r.status === 0 && fs.existsSync(copia), 'backup.ps1 guarda la copia', r.out);
  valor(`DELETE FROM mail.emails WHERE id = ${id('ent-a')};`);
  derivar();
  ok(huella() !== antes, 'después de la copia se borra un correo y se rederiva: el grafo cambia');
  r = ps('restore.ps1', '-Path', copia, '-Force');
  ok(r.status === 0, 'restore.ps1 restaura', r.out);
  ok(huella() === antes, `entidades, menciones, aristas y grados vuelven a ser idénticos (md5 ${antes.slice(0, 12)}...)`);
  ok(valor(`SELECT count(*) FROM mail.entity_edges WHERE src = ${acme};`, 'mail_reader') !== '0', 'mail_reader sigue leyendo las aristas restauradas');
  valor(extraccion('ent-b', { org: ['Acme SAS', 'Tras Restaurar Ficticia'], hash: '8', creada: '2030-01-02T00:00:00Z' }), 'mail_app');
  d = derivar();
  ok(d.correos === 1 && d.refrescado === true && valor("SELECT count(*) FROM mail.entity_degree WHERE entity_id = (SELECT id FROM mail.entities WHERE clave = 'tras restaurar ficticia');") === '1',
    `tras restaurar, derive_entities sigue derivando y refrescando (dueño y permisos intactos): ${JSON.stringify(d)}`);

  console.log('\n## Regresión');
  ok(valor(`SELECT count(*) FROM mail.v_montos WHERE email_id = ${id('ent-d')};`, 'mail_reader') === '1'
    && valor(`SELECT valor FROM mail.v_montos WHERE email_id = ${id('ent-d')};`, 'mail_reader') === '2500000',
  'mail.v_montos no cambia (sigue dando la última extracción)');
  ok(valor(`SELECT subject FROM mail.search_emails('{"q":"Reprocesada"}');`, 'mail_reader') === 'Reprocesada', 'search_emails (mail_reader) sigue funcionando');
}

try {
  main();
} catch (error) {
  fallos++;
  console.log(`FALLO ${error.message}`);
} finally {
  const r = retirar(NOMBRE);
  ok(r.quedan.length === 0 && r.vols.length === 1,
    `sin contenedor ni volúmenes de la prueba (${r.vols.length} volumen anónimo borrado)`, `quedan: ${r.quedan.join(', ')}; volúmenes: ${r.vols.join(', ')}`);
  fs.rmSync(TMP, { recursive: true, force: true });
  console.log(`\nResultado: ${fallos === 0 ? 'ok' : `${fallos} fallos`}`);
  process.exitCode = fallos ? 1 : 0;
}
