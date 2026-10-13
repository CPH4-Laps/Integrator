// Uso (desde la carpeta del proyecto, con el stack levantado y tras ejecutar "92 Cargar correos fake"):
//   node scripts/fake-mail/verificar.js [--hasta 08|09|10] [--contenedor <nombre>] [--manifiesto <ruta.json>]
//
// Compara la bandeja (mail.emails, mail.notifications, mail.actions, mail.accounts) y el estado de cada adjunto
// (mail.attachments) con la verdad conocida de tests/fixtures/manifiesto.json. Solo lee, con el rol mail_reader.
// Llama a docker desde Node para que la salida de psql llegue en UTF-8 sin pasar por la consola.
//   --hasta        última fase de adjuntos que ha corrido: 08 (sin el perfil av), 09 (sin tika) o 10 (por defecto).
//   --contenedor   contenedor de Postgres (p. ej. el de un proyecto efímero); por defecto, el servicio postgres
//                  del docker-compose.yml de la carpeta actual.
//   --manifiesto   otro manifiesto con el mismo formato (p. ej. una copia modificada para probar este script).
'use strict';

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const USO = 'Uso: node scripts/fake-mail/verificar.js [--hasta 08|09|10] [--contenedor <nombre>] [--manifiesto <ruta.json>]';
const OPCIONES = { '--hasta': 'hasta', '--contenedor': 'contenedor', '--manifiesto': 'manifiesto' };

function leerOpciones(args) {
  const o = { hasta: '10', contenedor: null, manifiesto: path.join(__dirname, '..', '..', 'tests', 'fixtures', 'manifiesto.json') };
  for (let i = 0; i < args.length; i += 2) {
    const clave = OPCIONES[args[i]];
    if (!clave || args[i + 1] === undefined || args[i + 1].startsWith('--')) throw new Error(`opción no válida: ${args[i]}`);
    o[clave] = args[i + 1];
  }
  if (!['08', '09', '10'].includes(o.hasta)) throw new Error(`--hasta debe ser 08, 09 o 10 (llegó ${o.hasta})`);
  if (o.contenedor !== null && !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(o.contenedor)) throw new Error('--contenedor no es un nombre de contenedor');
  return o;
}

const SQL = `
SET ROLE mail_reader;
SELECT json_build_object(
  'correos', (SELECT coalesce(json_agg(x ORDER BY x.id), '[]') FROM (
    SELECT e.id, e.account, e.message_id, e.subject, e.from_addr, e.has_attachments, e.is_read, e.tags,
           length(e.body_text) AS body_len,
           (SELECT coalesce(json_agg(json_build_object('rule', n.rule, 'message', n.message) ORDER BY n.id), '[]') FROM mail.notifications n
             WHERE n.email_id = e.id AND n.rule NOT IN ('antivirus', 'adjuntos_sin_procesar', 'inline_sin_obtener')) AS notificaciones,
           (SELECT coalesce(json_agg(json_build_object('rule', n.rule, 'message', n.message) ORDER BY n.id), '[]') FROM mail.notifications n
             WHERE n.email_id = e.id AND n.rule IN ('antivirus', 'adjuntos_sin_procesar', 'inline_sin_obtener')) AS alertas,
           (SELECT coalesce(json_agg(json_build_object('action', a.action, 'payload', a.payload, 'status', a.status) ORDER BY a.id), '[]')
              FROM mail.actions a WHERE a.email_id = e.id) AS acciones,
           (SELECT coalesce(json_agg(json_build_object('id', a.id, 'filename', a.filename, 'size_bytes', a.size_bytes,
                     'is_inline', a.is_inline, 'status', a.status, 'status_reason', a.status_reason) ORDER BY a.id), '[]')
              FROM mail.attachments a WHERE a.email_id = e.id) AS adjuntos
      FROM mail.emails e
     WHERE e.account LIKE '%@example.test') x),
  'cuentas', (SELECT coalesce(json_agg(json_build_object('address', address, 'provider', provider, 'kind', kind, 'enabled', enabled) ORDER BY address), '[]')
                FROM mail.accounts WHERE address LIKE '%@example.test'),
  'acciones_done', (SELECT count(*) FROM mail.actions WHERE account LIKE '%@example.test' AND status = 'done'),
  'forward_m365', (SELECT count(*) FROM mail.actions a JOIN mail.accounts c ON c.provider = a.provider AND c.address = a.account
                    WHERE c.kind = 'm365' AND a.action = 'forward')
)::jsonb;
`;

function leerBandeja(contenedor) {
  const psql = ['sh', '-c', 'psql -X -q -At -U "$POSTGRES_USER" -d "$POSTGRES_DB"'];
  const args = contenedor ? ['exec', '-i', contenedor, ...psql] : ['compose', 'exec', '-T', 'postgres', ...psql];
  const salida = execFileSync('docker', args, { input: SQL, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'] });
  const inicio = salida.indexOf('{');
  if (inicio < 0) throw new Error(`psql no devolvió JSON:\n${salida}`);
  return JSON.parse(salida.slice(inicio));
}

const ordenar = (lista) => [...lista].sort();
const igual = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const accionComparable = (a) => ({ action: a.action, payload: a.payload || {} });
// La salida solo lleva identificadores: ni asuntos, ni remitentes, ni textos de notificación, ni payloads.
const reglas = (lista) => [...new Set(lista.map((n) => n.rule))].join(', ') || 'ninguna';
const tipos = (lista) => `[${lista.map((a) => a.action).join(', ')}]`;

// Estado de un adjunto tras la fase indicada. El manifiesto guarda el estado final, con el OCR de la Fase 3:
// - 08 decide blocked y los topes (unscannable por too_large o limits_exceeded); el resto queda pending. Las inline
//   filtradas (tracking_pixel, icon o repeated_logo) quedan pending con su motivo para el antivirus (#291).
// - 09 decide infected y el resto de unscannable (encrypted...); cierra las inline filtradas limpias en skipped con su
//   motivo y lo demás queda clean (clean/empty si pesa 0 bytes).
// - 10 extrae (extracted), descarta (skipped por archive, unsupported o empty) o deja para el OCR (clean/pending_ocr).
// Un sha256 repetido puede reutilizar el veredicto de 09 (dedupe_24h) o el texto de 10 (dedupe_sha256), según cómo
// caigan los lotes: cuenta como el mismo estado.
const MOTIVOS_08 = { blocked: null, unscannable: ['too_large', 'limits_exceeded'] };
const INLINE_FILTRADAS = ['tracking_pixel', 'icon', 'repeated_logo'];
function esperadoTras(a, hasta) {
  const de08 = a.estado in MOTIVOS_08 && (MOTIVOS_08[a.estado] === null || MOTIVOS_08[a.estado].includes(a.motivo));
  if (de08) return { status: a.estado, motivos: [a.motivo] };
  const filtrada = a.estado === 'skipped' && INLINE_FILTRADAS.includes(a.motivo);
  if (hasta === '08') return { status: 'pending', motivos: [filtrada ? a.motivo : null] };
  if (filtrada) return { status: a.estado, motivos: [a.motivo] };
  if (a.estado === 'infected' || a.estado === 'unscannable') return { status: a.estado, motivos: [a.motivo] };
  if (hasta === '09') return a.motivo === 'empty' ? { status: 'clean', motivos: ['empty'] } : { status: 'clean', motivos: [null, 'dedupe_24h'] };
  if (a.estado === 'extracted' && a.ruta === 'ocr') return { status: 'clean', motivos: ['pending_ocr'] };
  if (a.estado === 'extracted') return { status: 'extracted', motivos: [null, 'dedupe_sha256'] };
  return { status: a.estado, motivos: [a.motivo] };
}

const estadoTexto = (status, motivo) => (motivo ? `${status}/${motivo}` : status);
const mismoAdjunto = (fila, a) => fila.filename === (a.nombre == null ? null : a.nombre.slice(0, 255))
  && Number(fila.size_bytes) === a.bytes && fila.is_inline === a.inline;

// Empareja las filas de mail.attachments del correo con los adjuntos descargados del manifiesto (los que tienen
// clave; los inline que el proveedor no descarga no tienen fila). mail_reader no ve part_index ni sha256: se
// empareja por nombre, bytes e inline, primero las que ya coinciden en estado y después las demás.
function compararAdjuntos(filas, esperados, hasta) {
  const problemas = [];
  const libres = [...filas];
  const pendientes = [];
  for (const a of esperados) {
    const e = esperadoTras(a, hasta);
    const i = libres.findIndex((f) => mismoAdjunto(f, a) && f.status === e.status && e.motivos.includes(f.status_reason));
    if (i >= 0) libres.splice(i, 1);
    else pendientes.push({ a, e });
  }
  for (const { a, e } of pendientes) {
    const esperado = e.motivos.map((m) => estadoTexto(e.status, m)).join(' o ');
    const i = libres.findIndex((f) => mismoAdjunto(f, a));
    if (i < 0) {
      problemas.push(`adjunto ${a.nombre ?? '(sin nombre)'} (${a.bytes} bytes): sin fila en mail.attachments, se esperaba ${esperado}`);
      continue;
    }
    const [f] = libres.splice(i, 1);
    problemas.push(`adjunto ${f.filename ?? '(sin nombre)'} (id ${f.id}): ${estadoTexto(f.status, f.status_reason)}, se esperaba ${esperado}`);
  }
  for (const f of libres) {
    problemas.push(`adjunto ${f.filename ?? '(sin nombre)'} (id ${f.id}, ${estadoTexto(f.status, f.status_reason)}): fila de más`);
  }
  if (filas.length !== esperados.length) problemas.unshift(`${filas.length} filas en mail.attachments, se esperaban ${esperados.length}`);
  return problemas;
}

// Las alertas de adjuntos (rule = 'antivirus') no son de las reglas de 03: las crean 08 y 09, una por cada adjunto
// blocked, unscannable o infected (001). Las de 08 llevan el motivo; las de 09, la firma o el motivo. Las demás
// alertas del pipeline (inline_sin_obtener, de 02: #127) se comparan solo por su regla con esperado.alertas, porque
// su texto lleva el asunto. Un correo fake nunca debe tener alertas de reenvío retenido (adjuntos_sin_procesar).
function alertaEsperada(a, hasta) {
  const { status } = esperadoTras(a, hasta);
  const nombre = (a.nombre ?? '(sin nombre)').slice(0, 100);
  const de08 = hasta === '08' || esperadoTras(a, '08').status === status;
  const tipo = { unscannable: 'no escaneable', infected: 'EN CUARENTENA',
    blocked: a.motivo === 'mime_mismatch' ? 'BLOQUEADO, extensión engañosa' : 'BLOQUEADO' }[status];
  if (!tipo) return null;
  return { texto: `Adjunto ${tipo}: ${nombre} (${de08 ? `${a.motivo})` : ''}`, exacta: de08 };
}

function compararAlertas(alertas, esperados, hasta, reglas = []) {
  const libres = [...alertas];
  const problemas = [];
  for (const e of esperados.map((a) => alertaEsperada(a, hasta)).filter(Boolean)) {
    const i = libres.findIndex((x) => x.rule === 'antivirus' && (e.exacta ? x.message === e.texto : x.message.startsWith(e.texto)));
    if (i >= 0) libres.splice(i, 1);
    else problemas.push(`falta la alerta "${e.texto}${e.exacta ? '' : '...)'}"`);
  }
  for (const regla of reglas) {
    const i = libres.findIndex((x) => x.rule === regla);
    if (i >= 0) libres.splice(i, 1);
    else problemas.push(`falta la alerta (${regla})`);
  }
  for (const x of libres) problemas.push(x.rule === 'antivirus' ? `alerta de más: "${x.message}"` : `alerta de más (${x.rule})`);
  return problemas;
}

function main() {
  const opciones = leerOpciones(process.argv.slice(2));
  let manifiesto;
  try {
    manifiesto = JSON.parse(fs.readFileSync(opciones.manifiesto, 'utf8'));
  } catch (error) {
    throw new Error(`--manifiesto: no se pudo leer ${opciones.manifiesto} (${error.message.split('\n')[0]})`);
  }
  const bd = leerBandeja(opciones.contenedor);
  const fallos = [];
  const avisos = [];
  let revisados = 0;
  let adjuntosRevisados = 0;

  for (const e of manifiesto.escenarios) {
    const esperado = e.esperado;
    const filas = bd.correos.filter((c) => c.account === e.cuenta && c.message_id === e.message_id);
    const problemas = [];
    if (filas.length !== esperado.filas) problemas.push(`filas ${filas.length}, se esperaba ${esperado.filas}`);
    const c = filas[0];
    if (c) {
      if (c.subject !== e.asunto) problemas.push('asunto distinto del manifiesto');
      // Un remitente vacío en el manifiesto es NULL en mail.emails: 02 no guarda una dirección vacía (REGLA-PHISHING-10).
      if ((c.from_addr ?? '') !== e.remitente.toLowerCase()) problemas.push('from_addr distinto del manifiesto');
      if (c.has_attachments !== esperado.has_attachments) problemas.push(`has_attachments ${c.has_attachments}`);
      if (c.is_read !== esperado.is_read) problemas.push(`is_read ${c.is_read}`);
      if (!igual(ordenar(c.tags), ordenar(esperado.tags))) problemas.push(`tags ${JSON.stringify(c.tags)}`);
      if (!igual(c.notificaciones.map((n) => n.message), esperado.notificaciones)) {
        problemas.push(`notificaciones de reglas: ${c.notificaciones.length} (${reglas(c.notificaciones)}), se esperaban ${esperado.notificaciones.length}`
          + `${c.notificaciones.length === esperado.notificaciones.length ? ' con otro texto' : ''}`);
      }
      if (!igual(c.acciones.map(accionComparable), esperado.acciones.map(accionComparable))) {
        problemas.push(`acciones ${tipos(c.acciones)}, se esperaban ${tipos(esperado.acciones)}`);
      }
      if (c.acciones.some((a) => a.status === 'done')) problemas.push('hay acciones en estado done');
      if (esperado.body_text_longitud != null && c.body_len !== esperado.body_text_longitud) {
        problemas.push(`body_text de ${c.body_len} caracteres, se esperaban ${esperado.body_text_longitud}`);
      }
      const descargados = Array.isArray(esperado.adjuntos) ? esperado.adjuntos.filter((a) => a.clave != null) : null;
      if (!descargados || descargados.some((a) => !a.estado)) {
        avisos.push(`${e.id}: el manifiesto no trae el estado esperado de sus adjuntos; no se comparan con mail.attachments`);
      } else {
        problemas.push(...compararAdjuntos(c.adjuntos, descargados, opciones.hasta));
        problemas.push(...compararAlertas(c.alertas, descargados, opciones.hasta, esperado.alertas ?? []));
        adjuntosRevisados += c.adjuntos.length;
      }
    }
    revisados++;
    if (problemas.length) fallos.push(`${e.id}: ${problemas.join('; ')}`);
    console.log(`${problemas.length ? 'FALLA' : 'ok   '} ${e.id}${problemas.length ? ` -> ${problemas.join('; ')}` : ''}`);
  }

  const globales = [];
  const enBandeja = bd.correos.filter((c) => manifiesto.cuentas.some((cu) => cu.direccion === c.account)).length;
  // Los escenarios con cargas: 0 (cifrados y el de 30 MiB) no pasan por 92 y esperan 0 filas.
  const esperados = manifiesto.escenarios.reduce((n, e) => n + e.esperado.filas, 0);
  if (enBandeja !== esperados) globales.push(`hay ${enBandeja} correos en cuentas fake, se esperaban ${esperados}`);
  const activas = bd.cuentas.filter((c) => c.enabled).map((c) => c.address);
  if (activas.length) globales.push(`cuentas fake activas: ${activas.join(', ')}`);
  if (Number(bd.acciones_done) !== 0) globales.push(`acciones done en cuentas example.test: ${bd.acciones_done}`);
  if (Number(bd.forward_m365) !== 0) globales.push(`forward encolados en cuentas m365: ${bd.forward_m365}`);
  for (const g of globales) console.log(`FALLA global -> ${g}`);
  for (const a of avisos) console.log(`AVISO ${a}`);

  const total = fallos.length + globales.length;
  console.log(`\n${revisados} escenarios revisados; cuentas fake: ${bd.cuentas.map((c) => `${c.address} (${c.kind}, enabled=${c.enabled})`).join(', ')}`);
  console.log(`acciones_done=${bd.acciones_done} forward_m365=${bd.forward_m365}`);
  console.log(`adjuntos comparados con el estado tras ${opciones.hasta}: ${adjuntosRevisados}${avisos.length ? ` (${avisos.length} escenario(s) omitidos)` : ''}`);
  if (total && opciones.hasta !== '08' && fallos.some((f) => /: pending, se esperaba/.test(f))) {
    console.log(`Hay adjuntos en pending: si 09 o 10 todavía no han corrido, usa --hasta ${opciones.hasta === '10' ? '08 o --hasta 09' : '08'}.`);
  }
  console.log(total ? `${total} fallo(s).` : 'Todo coincide con el manifiesto.');
  process.exitCode = total ? 1 : 0;
}

try {
  main();
} catch (error) {
  const uso = /^(opción|--)/.test(error.message);
  console.error(uso ? `Error: ${error.message}.` : `Error: no se pudo leer la bandeja (${error.message.split('\n')[0]}).\n`
    + 'Comprueba que el stack está levantado (docker compose ps) y ejecuta el script desde la carpeta del proyecto.');
  console.error(USO);
  process.exitCode = 1;
}
