// Uso (desde la carpeta del proyecto, con el stack levantado y tras ejecutar "92 Cargar correos fake"):
//   node scripts/fake-mail/verificar.js
//
// Compara la bandeja (mail.emails, mail.notifications, mail.actions, mail.accounts) con la verdad conocida
// de tests/fixtures/manifiesto.json. Solo lee, con el rol mail_reader. Llama a docker desde Node para que
// la salida de psql llegue en UTF-8 sin pasar por la consola.
'use strict';

const { execFileSync } = require('child_process');
const path = require('path');

const manifiesto = require(path.join(__dirname, '..', '..', 'tests', 'fixtures', 'manifiesto.json'));

const SQL = `
SET ROLE mail_reader;
SELECT json_build_object(
  'correos', (SELECT coalesce(json_agg(x ORDER BY x.id), '[]') FROM (
    SELECT e.id, e.account, e.message_id, e.subject, e.from_addr, e.has_attachments, e.is_read, e.tags,
           length(e.body_text) AS body_len,
           (SELECT coalesce(json_agg(n.message ORDER BY n.id), '[]') FROM mail.notifications n WHERE n.email_id = e.id) AS notificaciones,
           (SELECT coalesce(json_agg(json_build_object('action', a.action, 'payload', a.payload, 'status', a.status) ORDER BY a.id), '[]')
              FROM mail.actions a WHERE a.email_id = e.id) AS acciones
      FROM mail.emails e
     WHERE e.account LIKE '%@example.test') x),
  'cuentas', (SELECT coalesce(json_agg(json_build_object('address', address, 'provider', provider, 'kind', kind, 'enabled', enabled) ORDER BY address), '[]')
                FROM mail.accounts WHERE address LIKE '%@example.test'),
  'acciones_done', (SELECT count(*) FROM mail.actions WHERE account LIKE '%@example.test' AND status = 'done'),
  'forward_m365', (SELECT count(*) FROM mail.actions a JOIN mail.accounts c ON c.provider = a.provider AND c.address = a.account
                    WHERE c.kind = 'm365' AND a.action = 'forward')
)::jsonb;
`;

function leerBandeja() {
  const salida = execFileSync('docker', ['compose', 'exec', '-T', 'postgres', 'sh', '-c', 'psql -X -q -At -U "$POSTGRES_USER" -d "$POSTGRES_DB"'],
    { input: SQL, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'] });
  const inicio = salida.indexOf('{');
  if (inicio < 0) throw new Error(`psql no devolvió JSON:\n${salida}`);
  return JSON.parse(salida.slice(inicio));
}

const ordenar = (lista) => [...lista].sort();
const igual = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const accionComparable = (a) => ({ action: a.action, payload: a.payload || {} });

function main() {
  const bd = leerBandeja();
  const fallos = [];
  let revisados = 0;

  for (const e of manifiesto.escenarios) {
    const esperado = e.esperado;
    const filas = bd.correos.filter((c) => c.account === e.cuenta && c.message_id === e.message_id);
    const problemas = [];
    if (filas.length !== esperado.filas) problemas.push(`filas ${filas.length}, se esperaba ${esperado.filas}`);
    const c = filas[0];
    if (c) {
      if (c.subject !== e.asunto) problemas.push(`asunto ${JSON.stringify(c.subject)}, se esperaba ${JSON.stringify(e.asunto)}`);
      if (c.from_addr !== e.remitente.toLowerCase()) problemas.push(`from_addr ${c.from_addr}`);
      if (c.has_attachments !== esperado.has_attachments) problemas.push(`has_attachments ${c.has_attachments}`);
      if (c.is_read !== esperado.is_read) problemas.push(`is_read ${c.is_read}`);
      if (!igual(ordenar(c.tags), ordenar(esperado.tags))) problemas.push(`tags ${JSON.stringify(c.tags)}`);
      if (!igual(c.notificaciones, esperado.notificaciones)) problemas.push(`notificaciones ${JSON.stringify(c.notificaciones)}`);
      if (!igual(c.acciones.map(accionComparable), esperado.acciones.map(accionComparable))) {
        problemas.push(`acciones ${JSON.stringify(c.acciones.map(accionComparable))}`);
      }
      if (c.acciones.some((a) => a.status === 'done')) problemas.push('hay acciones en estado done');
      if (esperado.body_text_longitud != null && c.body_len !== esperado.body_text_longitud) {
        problemas.push(`body_text de ${c.body_len} caracteres, se esperaban ${esperado.body_text_longitud}`);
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

  const total = fallos.length + globales.length;
  console.log(`\n${revisados} escenarios revisados; cuentas fake: ${bd.cuentas.map((c) => `${c.address} (${c.kind}, enabled=${c.enabled})`).join(', ')}`);
  console.log(`acciones_done=${bd.acciones_done} forward_m365=${bd.forward_m365}`);
  console.log(total ? `${total} fallo(s).` : 'Todo coincide con el manifiesto.');
  process.exitCode = total ? 1 : 0;
}

try {
  main();
} catch (error) {
  console.error(`Error: no se pudo leer la bandeja (${error.message.split('\n')[0]}).\n`
    + 'Comprueba que el stack está levantado (docker compose ps) y ejecuta el script desde la carpeta del proyecto.\n'
    + 'Uso: node scripts/fake-mail/verificar.js');
  process.exitCode = 1;
}
