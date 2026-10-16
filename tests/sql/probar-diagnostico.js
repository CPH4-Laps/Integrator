#!/usr/bin/env node
// Prueba scripts/diagnostico.ps1 y sql/diagnostico.sql (#626) en bases de tests/sql/base-prueba.js (por defecto, el
// Postgres compartido de mailhub-pruebas), con datos fake example.test:
//   1. base solo con sql/init.sql: degrada con NO INSTALADO, sin FALLO y sin escribir nada;
//   2. todas las migraciones salvo la 012: el ultimo lote del 13 sale NO INSTALADO (mail_reader no lee batch_runs);
//   3. todas las migraciones y vacia: sin FALLO, con los avisos de "sin cuentas" y "13 no ha corrido";
//   4. el corpus fake de los workflows 90 y 92 (n8n de prueba con 02, 03 y 08): sin FALLO y sin datos personales;
//   5. escenarios dirigidos (duplicado, reenvio de una cuenta m365, reenvio hecho con un adjunto sin veredicto,
//      retenidos, inline bloqueados, acciones atascadas o con error, adjuntos atascados, lote antiguo, alertas) mas
//      30 000 correos fake: cada comprobacion con su estado, codigo de salida 1, menos de 5 s y sin datos personales.
// En todas: la huella de las tablas mail.* no cambia (solo lectura). Nunca toca el stack real.
// Uso (Windows, Docker Desktop): node tests/sql/probar-diagnostico.js [--sin-n8n] [--efimero]
'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const P = require('./base-prueba');
const REENVIOS = require('../lib/reenvios');

const RAIZ = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(RAIZ, 'scripts', 'diagnostico.ps1');
const SQL = path.join(RAIZ, 'sql', 'diagnostico.sql');
const SIN_N8N = process.argv.includes('--sin-n8n');
const TABLAS = ['accounts', 'emails', 'notifications', 'actions', 'digests', 'attachments', 'batch_runs', 'settings', 'held_forward_alerts', 'extractions'];
let fallos = 0;

function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  console.log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}

function diagnostico(pg, args = ['-Plano']) {
  const t = Date.now();
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-Container', pg.contenedor, ...args],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  const out = r.stdout || '';
  const filas = out.split(/\r?\n/).filter((l) => l.split('|').length === 5).map((l) => {
    const [seccion, comprobacion, valor, estado, ver] = l.split('|');
    return { seccion, comprobacion, valor, estado, ver };
  });
  return { status: r.status, ms: Date.now() - t, out, err: r.stderr || '', filas };
}

const fila = (d, seccion, patron) => d.filas.find((f) => f.seccion === seccion && patron.test(f.comprobacion));
const texto = (f) => (f ? `${f.seccion} | ${f.comprobacion} | ${f.valor} | ${f.estado} | ${f.ver}` : 'sin fila');
function espera(d, seccion, patron, estado, valor) {
  const f = fila(d, seccion, patron);
  ok(!!f && f.estado === estado && (!valor || valor.test(f.valor)), `${seccion} / ${patron.source}: ${estado}${valor ? ` (${valor.source})` : ''}`, texto(f));
}

// Huella de las tablas mail.* (superusuario): igual antes y despues = el diagnostico no escribio nada.
function huella(pg) {
  return TABLAS.map((t) => `${t}=${pg.valor(`SELECT to_regclass('mail.${t}') IS NOT NULL;`) !== 't' ? 'no'
    : pg.valor(`SELECT count(*) || ':' || md5(coalesce(string_agg(x::text, ',' ORDER BY x::text), '')) FROM mail.${t} x;`)}`).join(' ');
}

// Datos que nunca deben salir: asuntos, remitentes, nombres, nombres de archivo, texto de alertas y partes locales.
function sensibles(pg) {
  const filas = pg.filas(`SELECT v FROM (
      SELECT subject AS v FROM mail.emails UNION SELECT from_addr FROM mail.emails UNION SELECT from_name FROM mail.emails
      UNION SELECT snippet FROM mail.emails UNION SELECT message FROM mail.notifications UNION SELECT split_part(address, '@', 1) || '@' FROM mail.accounts
      ${pg.valor("SELECT to_regclass('mail.attachments') IS NOT NULL;") === 't' ? 'UNION SELECT filename FROM mail.attachments' : ''}) s
    WHERE length(v) >= 8 LIMIT 5000`);
  return filas.map((f) => f.v);
}
function sinDatosPersonales(d, lista, contexto) {
  const vistos = lista.filter((v) => d.out.includes(v));
  ok(!vistos.length, `${contexto}: ningun asunto, remitente, nombre de archivo, texto de alerta ni parte local de una cuenta (${lista.length} valores comprobados)`,
    vistos.slice(0, 5).join(' / '));
  const direccion = /[A-Za-z0-9._%+-]@[A-Za-z0-9-]/.exec(d.out);
  ok(!direccion, `${contexto}: ninguna direccion completa (solo @dominio)`, direccion && d.out.slice(Math.max(0, direccion.index - 30), direccion.index + 30));
}

function comun(d, contexto, { estado = 0 } = {}) {
  ok(d.status === estado, `${contexto}: codigo de salida ${estado}`, `status ${d.status}\n${d.err}\n${d.out.slice(-1500)}`);
  const raras = d.filas.filter((f) => !['OK', 'AVISO', 'FALLO', 'NO INSTALADO', 'INFO'].includes(f.estado));
  ok(d.filas.length > 0 && !raras.length, `${contexto}: ${d.filas.length} filas, todas con estado OK, AVISO, FALLO, NO INSTALADO o INFO`, raras.map(texto).join('\n'));
  const esquema = fila(d, 'Esquema', /objetos que usa el diagnostico/);
  ok(!!esquema && /\(rol mail_reader\)/.test(esquema.comprobacion), `${contexto}: corre con el rol mail_reader`, texto(esquema));
}

function estatico() {
  console.log('\n## Estatico: sql/diagnostico.sql y scripts/diagnostico.ps1');
  const sql = fs.readFileSync(SQL, 'utf8');
  const ps1 = fs.readFileSync(SCRIPT, 'utf8');
  ok(!/[^\x00-\x7F]/.test(sql) && !/[^\x00-\x7F]/.test(ps1), 'los dos son solo ASCII (stdin y PowerShell 5.1)');
  const codigo = sql.split('\n').filter((l) => !/^\s*--/.test(l)).join('\n');
  ok(/BEGIN TRANSACTION READ ONLY;\s*\nSET LOCAL ROLE mail_reader;/.test(codigo) && /\nROLLBACK;\s*$/.test(codigo),
    'transaccion READ ONLY con SET LOCAL ROLE mail_reader y ROLLBACK al final');
  const escritura = /\b(INSERT|UPDATE|DELETE|MERGE|TRUNCATE|CREATE|ALTER|DROP|GRANT|REVOKE|COPY|CALL|VACUUM|ANALYZE|REFRESH|NOTIFY|LOCK)\b/i.exec(codigo);
  ok(!escritura, 'ninguna sentencia de escritura ni DDL', escritura && codigo.slice(Math.max(0, escritura.index - 60), escritura.index + 60));
  ok(!/\b(body_text|snippet|subject|from_addr|from_name|filename|message|last_error|storage_path|extracted_text|raw)\b\s*(,|FROM|AS|\|\|)/i.test(codigo.replace(/last_error (=|LIKE)/g, '')),
    'no selecciona asunto, cuerpo, remitente, nombre de archivo, texto de alertas ni last_error (solo lo compara con los textos fijos)');
  ok(!/\baddress\b(?!\s*,\s*'@')/.test(codigo.replace(/c\.address = x\.account|x\.account = c\.address|split_part\(c\.address, '@', 2\)/g, '')),
    'de las direcciones solo usa el dominio (split_part) y la union con las acciones');
}

async function caso(nombre, migraciones, cuerpo) {
  console.log(`\n## ${nombre}`);
  const pg = await P.prepararBase(`diag-${nombre.split(' ')[0].toLowerCase()}`, { migraciones, log: (x) => console.log(`      ${x}`) });
  try {
    await cuerpo(pg);
  } catch (e) {
    ok(false, `${nombre}: ${e.message.split('\n')[0]}`, e.stack);
  } finally {
    const { quedan } = await pg.retirar();
    ok(!quedan.length, `${nombre}: sin restos (contenedor cliente, base y roles)`, quedan.join(', '));
  }
}

const SIN_012 = fs.readdirSync(path.join(RAIZ, 'sql', 'migrations')).filter((f) => /^\d{3}-.*\.sql$/.test(f) && !f.startsWith('012-')).sort();

(async () => {
  try {
    estatico();

    await caso('init (sin migraciones)', [], async (pg) => {
      const antes = huella(pg);
      const d = diagnostico(pg);
      comun(d, 'init');
      ok(!d.filas.some((f) => f.estado === 'FALLO'), 'init: ningun FALLO', d.filas.filter((f) => f.estado === 'FALLO').map(texto).join('\n'));
      espera(d, 'Ingesta', /^cuentas$/, 'AVISO', /ninguna/);
      espera(d, 'Adjuntos', /estado de los adjuntos/, 'NO INSTALADO');
      espera(d, 'Reenvios', /adjuntos sin veredicto limpio/, 'NO INSTALADO');
      espera(d, 'Lotes', /ultimo lote de 13/, 'NO INSTALADO');
      ok(/falta la migracion 001/.test(texto(fila(d, 'Lotes', /ultimo lote/))), 'init: el lote dice que falta la 001', texto(fila(d, 'Lotes', /ultimo lote/)));
      espera(d, 'Reenvios', /bloqueados: imagenes inline sin obtener/, 'OK', /^0, 0 en 24 h$/);
      espera(d, 'Ajustes', /^Reenvios automaticos$/, 'AVISO', /^sin la migracion 023/);
      ok(huella(pg) === antes, 'init: la huella de las tablas mail.* no cambia');
    });

    await caso('sin-012 (todas salvo la 012)', SIN_012, async (pg) => {
      const d = diagnostico(pg);
      comun(d, 'sin-012');
      espera(d, 'Lotes', /ultimo lote de 13/, 'NO INSTALADO');
      ok(/falta la migracion 012/.test(texto(fila(d, 'Lotes', /ultimo lote/))), 'sin-012: dice que falta la 012', texto(fila(d, 'Lotes', /ultimo lote/)));
      espera(d, 'Adjuntos', /^registrados$/, 'OK', /^0$/);
    });

    await caso('completa (todas las migraciones)', 'todas', async (pg) => {
      let antes = huella(pg);
      let d = diagnostico(pg);
      comun(d, 'vacia');
      ok(!d.filas.some((f) => f.estado === 'FALLO' || f.estado === 'NO INSTALADO'), 'vacia: ni FALLO ni NO INSTALADO con todas las migraciones',
        d.filas.filter((f) => f.estado === 'FALLO' || f.estado === 'NO INSTALADO').map(texto).join('\n'));
      espera(d, 'Ingesta', /cuentas plantilla o dominio reservado/, 'OK', /^0$/);
      espera(d, 'Ingesta', /mismo message_id en varias cuentas/, 'OK', /^0$/);
      espera(d, 'Lotes', /ultimo lote de 13/, 'AVISO', /ninguno/);
      espera(d, 'Alertas', /^en 24 h$/, 'OK', /ninguna/);
      espera(d, 'Ajustes', /modo estricto/, 'INFO');
      espera(d, 'Ajustes', /^Reenvios automaticos$/, 'OK', /^desactivados \(D35\)/);
      ok(huella(pg) === antes, 'vacia: la huella de las tablas mail.* no cambia');

      // Corpus fake de 90 y 92 por la ruta real (02 normaliza y guarda, 03 aplica las reglas, 08 registra adjuntos).
      if (!SIN_N8N) {
        console.log('\n## Corpus fake de los workflows 90 y 92');
        const n8n = await P.arrancarN8n(pg, {
          workflows: ['02-normalizar-y-guardar.json', '03-reglas.json', '08-guardar-adjuntos.json', '90-prueba-sin-cuentas.json', '92-cargar-correos-fake.json'],
          publicar: ['mhNormalizarGua2', 'mhReglasCorreo03', 'mhAdjGuardar0008'], log: (x) => console.log(`      ${x}`),
        });
        try {
          for (const id of ['mhPruebaSinCta90', 'mhCargaFake00092']) {
            const r = await n8n.ejecutarWorkflow(id);
            ok(!r.error, `${id} ejecutado (${(r.ms / 1000).toFixed(1)} s)`, r.error);
          }
        } finally {
          await n8n.parar();
        }
        console.log(`      corpus: ${pg.valor("SELECT format('%s cuentas, %s correos, %s acciones, %s alertas, %s adjuntos', (SELECT count(*) FROM mail.accounts), (SELECT count(*) FROM mail.emails), (SELECT count(*) FROM mail.actions), (SELECT count(*) FROM mail.notifications), (SELECT count(*) FROM mail.attachments));")}`);
        antes = huella(pg);
        d = diagnostico(pg);
        comun(d, 'corpus', { estado: 1 });
        // #767: cuentas example.test / plantilla son FALLO (el corpus fake usa @example.test a proposito).
        espera(d, 'Ingesta', /cuentas plantilla o dominio reservado/, 'FALLO');
        const cuentas = d.filas.filter((f) => f.seccion === 'Ingesta' && /^cuenta #/.test(f.comprobacion));
        ok(cuentas.length >= 2 && cuentas.every((f) => /\(desactivada\)/.test(f.comprobacion) && f.estado === 'FALLO'),
          `corpus: ${cuentas.length} cuentas demo y fake, desactivadas y FALLO por dominio reservado`, cuentas.map(texto).join('\n'));
        ok(!d.filas.some((f) => f.seccion === 'Reenvios' && f.estado === 'FALLO'),
          'corpus: ningun FALLO de reenvios (la politica M365 de 92 no deja reenvios de m365)',
          d.filas.filter((f) => f.seccion === 'Reenvios' && f.estado === 'FALLO').map(texto).join('\n'));
        espera(d, 'Acciones', /pendientes de mas de 15 min/, 'OK', /^0$/);
        espera(d, 'Reglas', /etiquetas puestas por 03/, 'INFO', /con etiqueta: /);
        ok(d.filas.some((f) => f.seccion === 'Adjuntos' && /^estado /.test(f.comprobacion)), 'corpus: adjuntos por estado',
          d.filas.filter((f) => f.seccion === 'Adjuntos').map(texto).join('\n'));
        sinDatosPersonales(d, sensibles(pg), 'corpus');
        ok(huella(pg) === antes, 'corpus: la huella de las tablas mail.* no cambia');
        console.log(d.out.trim().split(/\r?\n/).map((l) => `      ${l}`).join('\n'));
      }

      console.log('\n## Escenarios dirigidos y 30 000 correos fake');
      pg.valor(`
INSERT INTO mail.accounts (provider, address, kind) VALUES
  ('gmail', 'diag.activa@example.test', 'personal'), ('outlook', 'diag.empresa@example.test', 'personal'),
  ('gmail', 'diag.volumen@example.test', 'personal');
UPDATE mail.accounts SET enabled = false WHERE address = 'diag.volumen@example.test';
INSERT INTO mail.emails (provider, account, message_id, internet_message_id, from_addr, from_name, subject, snippet, body_text, tags, received_at, ingested_at)
SELECT 'gmail', 'diag.activa@example.test', 'diag-' || i, CASE WHEN i IN (1, 2) THEN '<duplicado.diag@example.test>' ELSE '<diag-' || i || '@example.test>' END,
       'remitente.secreto' || i || '@proveedor-diag.example.test', 'Nombre Secreto Diag ' || i, 'Asunto secreto del diagnostico ' || i,
       'Extracto secreto ' || i, 'Cuerpo secreto ' || i, CASE WHEN i <= 3 THEN '{factura}'::text[] ELSE '{}' END, now() - interval '2 hours', now() - interval '2 hours'
  FROM generate_series(1, 6) i;
INSERT INTO mail.emails (provider, account, message_id, subject, received_at, ingested_at)
SELECT 'outlook', 'diag.empresa@example.test', 'diag-m365-' || i, 'Asunto secreto empresa ' || i, now() - interval '3 hours', now() - interval '3 hours'
  FROM generate_series(1, 2) i;
INSERT INTO mail.emails (provider, account, message_id, subject, received_at, ingested_at)
SELECT 'gmail', 'diag.volumen@example.test', 'vol-' || i, 'Correo de volumen ' || i, now() - (i || ' minutes')::interval, now() - (i || ' minutes')::interval
  FROM generate_series(1, 30000) i;

-- Los estados finales solo los ponen las funciones del antivirus (guardia de la 004): para el escenario, sin triggers.
SET session_replication_role = replica;
INSERT INTO mail.attachments (email_id, part_index, filename, size_bytes, sha256, status, status_reason, created_at)
SELECT e.id, 0, 'archivo-secreto-diag-' || e.message_id || '.pdf', 1000, repeat('a', 64),
       CASE e.message_id WHEN 'diag-4' THEN 'pending' WHEN 'diag-5' THEN 'pending' ELSE 'infected' END,
       CASE e.message_id WHEN 'diag-6' THEN 'Eicar-Test-Signature' END, now() - interval '2 hours'
  FROM mail.emails e WHERE e.message_id IN ('diag-4', 'diag-5', 'diag-6');
SET session_replication_role = origin;

INSERT INTO mail.actions (provider, account, email_id, action, source, rule, status, attempts, last_error, created_at, updated_at)
SELECT 'gmail', 'diag.activa@example.test', e.id, v.action, 'rule', 'regla-diag', v.status, v.attempts, v.last_error,
       now() - v.edad, now() - v.edad_upd
  FROM (VALUES ('diag-1', 'mark_read', 'pending', 0, NULL, interval '1 hour', interval '1 hour'),
               ('diag-2', 'archive', 'error', 3, 'Error secreto de Gmail con datos', interval '1 hour', interval '30 minutes'),
               ('diag-3', 'add_labels', 'running', 1, NULL, interval '1 hour', interval '40 minutes'),
               ('diag-3', 'mark_read', 'done', 1, NULL, interval '1 hour', interval '50 minutes'),
               ('diag-4', 'forward', 'pending', 0, NULL, interval '2 hours', interval '2 hours'),
               ('diag-5', 'forward', 'done', 1, NULL, interval '1 hour', interval '1 hour'),
               ('diag-6', 'forward', 'error', 99, 'bloqueado por antivirus', interval '1 hour', interval '1 hour'),
               ('diag-1', 'forward', 'error', 99, 'bloqueado: imágenes inline sin obtener de Outlook', interval '2 hours', interval '1 hour'),
               ('diag-2', 'forward', 'error', 3, 'Fallo secreto de Graph', interval '2 hours', interval '1 hour'),
               ('diag-3', 'forward', 'error', 99, 'bloqueado: reenvíos desactivados (D35)', interval '1 hour', interval '1 hour')) AS v (msg, action, status, attempts, last_error, edad, edad_upd)
  JOIN mail.emails e ON e.message_id = v.msg;

-- Un forward hecho cuando la cuenta era personal y otro pendiente: al pasar a m365, 009 cancela el pendiente y el hecho queda.
INSERT INTO mail.actions (provider, account, email_id, action, source, status, attempts, created_at, updated_at)
SELECT 'outlook', 'diag.empresa@example.test', e.id, 'forward', 'rule', CASE WHEN e.message_id = 'diag-m365-1' THEN 'done' ELSE 'pending' END, 0,
       now() - interval '3 hours', now() - interval '3 hours'
  FROM mail.emails e WHERE e.account = 'diag.empresa@example.test';
UPDATE mail.accounts SET kind = 'm365' WHERE address = 'diag.empresa@example.test';

INSERT INTO mail.notifications (email_id, rule, message, created_at)
SELECT e.id, v.rule, v.message, now() - interval '20 minutes'
  FROM (VALUES ('diag-1', 'inline_bloqueado', 'Mensaje secreto de alerta inline'), ('diag-2', 'facturas', 'Mensaje secreto de la regla facturas')) AS v (msg, rule, message)
  JOIN mail.emails e ON e.message_id = v.msg;

INSERT INTO mail.batch_runs (name, last_started, last_finished, last_stats)
VALUES ('orquestador_lotes', now() - interval '3 hours', now() - interval '3 hours' + interval '40 seconds',
        '{"duracion_s": 40, "fases": {"09": {"motivo": "antivirus_en_espera", "pendientes": 3, "rondas": 1}, "10": {"motivo": "sin_trabajo", "pendientes": 0, "rondas": 0}}}')
ON CONFLICT (name) DO UPDATE SET last_started = EXCLUDED.last_started, last_finished = EXCLUDED.last_finished, last_stats = EXCLUDED.last_stats;
`);
      antes = huella(pg);
      d = diagnostico(pg);
      comun(d, 'escenarios', { estado: 1 });
      ok(d.ms < 5000, `escenarios: ${d.filas.length} filas en ${d.ms} ms (< 5 s, con ${pg.valor('SELECT count(*) FROM mail.emails;')} correos)`);
      const activa = d.filas.find((f) => f.seccion === 'Ingesta' && /@example\.test$/.test(f.comprobacion) && /^cuenta #\d+ gmail\/personal @example\.test$/.test(f.comprobacion) && /^6 correos/.test(f.valor));
      ok(!!activa && activa.estado === 'FALLO' && /6 ingeridos en 24 h, ultimo ingerido hace 2 h/.test(activa.valor),
        'cuenta activa example.test: FALLO (#767), con conteos y edad', texto(activa));
      const empresa = d.filas.find((f) => f.seccion === 'Ingesta' && /^cuenta #\d+ outlook\/m365 @example\.test$/.test(f.comprobacion));
      ok(!!empresa && empresa.estado === 'FALLO', 'la cuenta m365 sale como outlook/m365 @dominio y FALLO por reservado', texto(empresa));
      espera(d, 'Ingesta', /cuentas plantilla o dominio reservado/, 'FALLO');
      espera(d, 'Ingesta', /internet_message_id/, 'FALLO', /^1$/);
      espera(d, 'Ingesta', /proveedor, cuenta y message_id/, 'OK', /^0$/);
      // Mismo message_id en dos cuentas gmail (#767): AVISO (no confundir con duplicado intra-cuenta).
      pg.valor(`INSERT INTO mail.emails (provider, account, message_id, subject, received_at, ingested_at)
VALUES ('gmail', 'diag.activa@example.test', 'cruzado-diag-1', 'x', now(), now()),
       ('gmail', 'diag.volumen@example.test', 'cruzado-diag-1', 'y', now(), now());`);
      const cruz = diagnostico(pg);
      espera(cruz, 'Ingesta', /mismo message_id en varias cuentas/, 'AVISO', /^1$/);
      pg.valor("DELETE FROM mail.emails WHERE message_id = 'cruzado-diag-1';");
      d = diagnostico(pg);
      comun(d, 'escenarios-tras-cruzado', { estado: 1 });
      const facturas = pg.valor("SELECT count(*) FROM mail.emails, unnest(tags) t WHERE t = 'factura' AND ingested_at > now() - interval '24 hours';");
      espera(d, 'Reglas', /etiquetas puestas por 03/, 'INFO', new RegExp(`factura=${facturas}(,|$)`));
      espera(d, 'Acciones', /hechas en 24 h/, 'INFO', /mark_read=1/);
      espera(d, 'Acciones', /pendientes de mas de 15 min/, 'AVISO', /^1 \(mark_read=1\)$/);
      espera(d, 'Acciones', /running/, 'AVISO', /^1$/);
      espera(d, 'Acciones', /con error/, 'AVISO', /^1 \(archive=1\)$/);
      espera(d, 'Reenvios', /retenidos/, 'AVISO', /^1 \(1 esperan un veredicto limpio/);
      espera(d, 'Reenvios', /bloqueados: antivirus/, 'AVISO', /^1, 1 en 24 h$/);
      espera(d, 'Reenvios', /bloqueados: imagenes inline sin obtener/, 'AVISO', /^1, 1 en 24 h$/);
      espera(d, 'Reenvios', /bloqueados: politica M365/, 'AVISO', /^1, 1 en 24 h$/);
      espera(d, 'Reenvios', /bloqueados: otro error/, 'AVISO', /^1, 1 en 24 h$/);
      espera(d, 'Reenvios', /bloqueados: adjuntos sin procesar/, 'OK', /^0, 0 en 24 h$/);
      espera(d, 'Reenvios', /bloqueados: reenvios desactivados \(D35\)/, 'AVISO', /^1, 1 en 24 h$/);
      espera(d, 'Ajustes', /^Reenvios automaticos$/, 'OK', /^desactivados \(D35\)/);
      espera(d, 'Reenvios', /de cuentas m365/, 'FALLO', /^1$/);
      espera(d, 'Reenvios', /hechos con adjuntos sin veredicto/, 'FALLO', /^1$/);
      espera(d, 'Adjuntos', /^estado infected$/, 'AVISO', /^1 \(Eicar-Test-Signature=1\)$/);
      espera(d, 'Adjuntos', /^estado pending$/, 'OK');
      espera(d, 'Adjuntos', /pending o scanning/, 'AVISO', /^2$/);
      espera(d, 'Alertas', /^inline_bloqueado$/, 'AVISO', /^1 en 24 h, ultima hace 20 min$/);
      espera(d, 'Alertas', /^facturas$/, 'INFO');
      espera(d, 'Alertas', /^politica_m365$/, 'AVISO');
      espera(d, 'Lotes', /ultimo lote de 13/, 'AVISO', /^empezo hace 3 h, termino hace 3 h, duro 40 s$/);
      espera(d, 'Lotes', /^fase 09$/, 'AVISO', /antivirus_en_espera, pendientes 3, rondas 1/);
      espera(d, 'Lotes', /^fase 10$/, 'OK', /sin_trabajo/);
      const textos = d.out;
      ok(!/secreto|Secreto|Eicar.*\.pdf|regla-diag.*Error/.test(textos.replace(/Eicar-Test-Signature=1/g, '')), 'escenarios: ni asuntos, ni cuerpos, ni remitentes, ni nombres de archivo, ni last_error, ni texto de alertas');
      sinDatosPersonales(d, sensibles(pg), 'escenarios');
      ok(huella(pg) === antes, 'escenarios: la huella de las tablas mail.* no cambia');
      console.log(d.out.trim().split(/\r?\n/).map((l) => `      ${l}`).join('\n'));

      // Ventana de 1 h: lo de hace 2 o 3 horas deja de ser reciente.
      const h1 = diagnostico(pg, ['-Plano', '-Horas', '1']);
      const activa1 = h1.filas.find((f) => /^cuenta #\d+ gmail\/personal @example\.test$/.test(f.comprobacion) && /^6 correos/.test(f.valor));
      ok(!!activa1 && activa1.estado === 'FALLO' && /0 ingeridos en 1 h/.test(activa1.valor),
        '-Horas 1: example.test sigue FALLO (#767); el conteo de la ventana refleja 0 ingeridos', texto(activa1));
      const fuera = diagnostico(pg, ['-Plano', '-Horas', '0']);
      ok(fuera.status !== 0 && !fuera.filas.length, '-Horas 0: rechazado por el script (1 a 720)', `status ${fuera.status}`);

      // Salida para personas: tabla por secciones con el resumen y codigo 1 por los FALLO.
      const tabla = diagnostico(pg, []);
      ok(tabla.status === 1 && /Resumen: .*FALLO/.test(tabla.out) && /\n\s+FALLO\s+de cuentas m365/.test(tabla.out) && /\[F-2\]/.test(tabla.out),
        'sin -Plano: tabla con estado, comprobacion, valor y [consulta], resumen y codigo 1', tabla.out.slice(-1200));
      const version = fs.readFileSync(path.join(RAIZ, 'VERSION'), 'utf8').trim();
      ok(/^\d+\.\d+\.\d+$/.test(version) && tabla.out.trimStart().startsWith(`mailhub ${version}: diagnostico`) && !/^mailhub /m.test(h1.out),
        `sin -Plano: la cabecera muestra la version de VERSION (${version}); -Plano no la muestra`, tabla.out.trimStart().split(/\r?\n/)[0]);
      console.log(tabla.out.trim().split(/\r?\n/).map((l) => `      ${l}`).join('\n'));

      // Reenvios activados por el usuario (scripts/reenvios.ps1 -Activar): AVISO, sin datos personales.
      pg.valor(REENVIOS.ACTIVAR);
      const activados = diagnostico(pg);
      espera(activados, 'Ajustes', /^Reenvios automaticos$/, 'AVISO', /^activados por el usuario/);
      sinDatosPersonales(activados, sensibles(pg), 'reenvios activados');
    });
  } catch (e) {
    fallos++;
    console.log(`FALLO ${e.stack || e.message}`);
  } finally {
    console.log(`\nResultado: ${fallos ? `${fallos} fallos` : 'ok'}`);
    process.exitCode = fallos ? 1 : 0;
  }
})();
