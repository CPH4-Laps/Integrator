// Uso: node tests/reglas/probar-reglas-03.js
// Prueba rápida (sin Docker ni n8n) de las reglas de 03 Reglas (#677): ejecuta los nodos Code del workflow tal cual
// («Preparar datos», «Filtrar histórico», «Construir acciones»), evalúa las condiciones de «Clasificar» y los Set,
// y compara con tests/fixtures/manifiesto.json. Añade casos de suplantación de bancos y del histórico.
// La prueba de verdad en n8n es tests/av/probar-verificar.js (92 + verificar.js); esta solo adelanta los fallos.
'use strict';

const fs = require('fs');
const path = require('path');

const RAIZ = path.join(__dirname, '..', '..');
const wf = JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', '03-reglas.json'), 'utf8'));
const manifiesto = JSON.parse(fs.readFileSync(path.join(RAIZ, 'tests', 'fixtures', 'manifiesto.json'), 'utf8'));
const nodo = (nombre) => wf.nodes.find((n) => n.name === nombre);
const items = (lista) => ({ all: () => lista.map((json) => ({ json })) });
const codigo = (nombre, $input, $) => new Function('$input', '$', nodo(nombre).parameters.jsCode)($input, $);
const ordenar = (lista) => [...lista].sort();
let fallos = 0;
const ok = (cond, texto, detalle) => {
  if (!cond) fallos++;
  console.log(`${cond ? 'ok  ' : 'FALLA'} ${texto}${cond || detalle === undefined ? '' : `\n      ${detalle}`}`);
};

function valor(v, json) {
  if (typeof v !== 'string' || !v.startsWith('=')) return v;
  const m = v.match(/^=\{\{([\s\S]*)\}\}$/);
  if (!m) throw new Error(`expresión no soportada: ${v}`);
  return new Function('$json', `return (${m[1]})`)(json);
}

function cumple(c, json) {
  const izquierda = valor(c.leftValue, json);
  if (c.operator.type === 'boolean') return izquierda === true;
  const a = String(izquierda).toLowerCase();
  const b = String(c.rightValue).toLowerCase();
  return { contains: a.includes(b), endsWith: a.endsWith(b), equals: a === b }[c.operator.operation];
}

// Devuelve { regla, prep, tags, notificaciones, acciones } como lo dejaría 03 en apply_rule_result.
function reglas03(fila, senal, historico = false) {
  const $ = (n) => ({ 'Llamado tras guardar': items([{ email_id: fila.email_id, historico }]), 'Cargar correo': items([fila]) }[n]);
  const prep = codigo('Preparar datos', items([{ email_id: fila.email_id, ...senal }]), $)[0].json;
  const salidas = nodo('Clasificar').parameters.rules.values;
  const i = salidas.findIndex((r) => {
    const res = r.conditions.conditions.map((c) => cumple(c, prep));
    return r.conditions.combinator === 'or' ? res.some(Boolean) : res.every(Boolean);
  });
  const vacio = { prep, tags: [], notificaciones: [], acciones: [] };
  if (i < 0) return { regla: null, ...vacio };
  const destino = nodo(wf.connections.Clasificar.main[i][0].node);
  if (destino.type !== 'n8n-nodes-base.set') return { regla: salidas[i].outputKey, ...vacio };
  const json = { ...prep };
  for (const a of destino.parameters.assignments.assignments) json[a.name] = valor(a.value, prep);
  const filtrado = codigo('Filtrar histórico', items([json]), $);
  const r = codigo('Construir acciones', items(filtrado.map((x) => x.json)), $)[0].json;
  return { regla: salidas[i].outputKey, prep, tags: r.tags, notificaciones: r.notifications.map((n) => n.message),
    acciones: r.actions.map((a) => ({ action: a.action, payload: a.payload || {} })) };
}

// Fila de mail.emails y señales de «Leer señales» a partir del item del trigger (como 02 Normalizar y guardar).
function desdeFixture(esc) {
  const it = JSON.parse(fs.readFileSync(path.join(RAIZ, 'tests', 'fixtures', esc.archivo), 'utf8')).json;
  const gmail = it._provider === 'gmail';
  const de = gmail ? (it.from && it.from.value && it.from.value[0]) || {} : (it.from && it.from.emailAddress) || {};
  const cabecera = (n) => String((gmail && it.headers && it.headers[n]) || '');
  return {
    fila: { email_id: esc.id, provider: it._provider, account: it._account, account_kind: it._account_kind,
      from_addr: String(de.address || '').toLowerCase(), from_name: de.name || null, subject: it.subject,
      labels: gmail ? it.labelIds : it.categories || [], has_attachments: esc.esperado.has_attachments, is_read: esc.esperado.is_read },
    senal: { list_unsubscribe: cabecera('list-unsubscribe') !== '',
      precedence: cabecera('precedence').replace(/^precedence:/i, '').trim().toLowerCase(),
      bandera: !gmail && Boolean(it.flag && it.flag.flagStatus === 'flagged') },
  };
}

console.log('## Escenarios del manifiesto');
const comparable = (acciones) => JSON.stringify(acciones.map((a) => ({ action: a.action, payload: a.payload || {} })));
for (const esc of manifiesto.escenarios.filter((e) => e.esperado.filas > 0 && !String(e.archivo).startsWith('contenedor:'))) {
  const { fila, senal } = desdeFixture(esc);
  const r = reglas03(fila, senal);
  const e = esc.esperado;
  const igual = JSON.stringify(ordenar(r.tags)) === JSON.stringify(ordenar(e.tags))
    && JSON.stringify(r.notificaciones) === JSON.stringify(e.notificaciones) && comparable(r.acciones) === comparable(e.acciones);
  ok(igual, `${esc.id}: regla ${r.regla}`, `obtenido ${JSON.stringify({ tags: r.tags, alertas: r.notificaciones, acciones: r.acciones })}`);
}

console.log('\n## Suplantación de bancos (lista de solo_pruebas: bancoficticio.example.test)');
const base = { provider: 'gmail', account: 'fake.gmail@example.test', account_kind: 'personal', labels: ['INBOX'],
  has_attachments: false, is_read: false, subject: 'Aviso de su cuenta' };
const senalVacia = { list_unsubscribe: false, precedence: '', bandera: false };
const casos = [
  ['dominio exacto', { from_addr: 'avisos@bancoficticio.example.test' }, 'banco'],
  ['subdominio del banco', { from_addr: 'avisos@mail.bancoficticio.example.test' }, 'banco'],
  ['el dominio del banco como subdominio de otro', { from_addr: 'avisos@bancoficticio.example.test.atacante.example.test' }, 'banco-sospechoso'],
  ['prefijo pegado al dominio', { from_addr: 'avisos@mibancoficticio.example.test' }, 'banco-sospechoso'],
  ['marca con guiones', { from_addr: 'avisos@banco-ficticio.example.test' }, 'banco-sospechoso'],
  ['una letra cambiada', { from_addr: 'avisos@bancofictisio.example.test' }, 'banco-sospechoso'],
  ['dos letras cambiadas (marca de 13 letras)', { from_addr: 'avisos@bamcofictisio.example.test' }, 'banco-sospechoso'],
  ['punycode con la marca en el asunto', { from_addr: 'avisos@xn--bnco-ficticio-xyz.example.test', subject: 'Banco Ficticio: su clave vence hoy' }, 'banco-sospechoso'],
  ['nombre visible del banco en un dominio ajeno', { from_addr: 'soporte@correo-gratis.example.test', from_name: 'Banco Ficticio' }, 'banco-sospechoso'],
  ['nombre visible con acentos y espacios', { from_addr: 'x@correo-gratis.example.test', from_name: 'DAVIVIÉNDA ' }, 'banco-sospechoso'],
  ['marca corta solo si la contiene (movii)', { from_addr: 'pagos@movil-ficticio.example.test', from_name: 'Pagos' }, null],
  ['destacado del banco: no se toca', { from_addr: 'avisos@bancoficticio.example.test', labels: ['INBOX', 'STARRED'] }, 'marcados-por-usuario'],
  ['destacado que imita al banco: no se toca', { from_addr: 'avisos@banco-ficticio.example.test', labels: ['STARRED'] }, 'marcados-por-usuario'],
  ['seguridad desde dominio ajeno sin marca', { from_addr: 'noreply@servicio.example.test', subject: 'Nuevo inicio de sesión en tu cuenta' }, 'seguridad-cuentas'],
  ['red social con adjunto: nunca candidato', { from_addr: 'avisos@redsocial-ficticia.example.test', has_attachments: true }, null],
  ['promoción con adjunto: nunca candidato', { from_addr: 'ofertas@tienda.example.test', labels: ['CATEGORY_PROMOTIONS'], has_attachments: true }, null],
];
casos.forEach(([texto, cambios, esperada], i) => {
  const r = reglas03({ ...base, email_id: `caso-${i}`, from_name: null, ...cambios }, senalVacia);
  ok(r.regla === esperada, `${texto}: ${r.regla}`, `se esperaba ${esperada} (banco_estado=${r.prep.banco_estado})`);
  if (r.regla === 'banco-sospechoso') ok(!r.tags.includes('banco') && r.acciones.length === 0, `${texto}: sin etiqueta banco ni acciones`);
});

console.log('\n## Histórico (#651) y reenvíos');
const red = desdeFixture(manifiesto.escenarios.find((e) => e.id === 'REGLA-REDES-01'));
let r = reglas03(red.fila, red.senal, true);
ok(JSON.stringify(r.tags) === JSON.stringify(['candidato-papelera', 'redes', 'historico']) && !r.acciones.length && !r.notificaciones.length,
  'red social marcada como histórico: solo etiquetas locales', JSON.stringify(r));
const phishing = desdeFixture(manifiesto.escenarios.find((e) => e.id === 'REGLA-PHISHING-01'));
r = reglas03(phishing.fila, phishing.senal, true);
ok(JSON.stringify(r.tags) === JSON.stringify(['sospechoso-banco', 'historico']) && !r.notificaciones.length,
  'suplantación marcada como histórico: etiqueta sin alerta', JSON.stringify(r));
const nuevas = wf.nodes.filter((n) => n.type === 'n8n-nodes-base.set' && n.name !== 'Acciones: reenvio-ejemplo');
ok(nuevas.every((n) => n.parameters.assignments.assignments.find((a) => a.name === 'forward_to').value === '={{ [] }}'),
  `ninguna regla reenvía (${nuevas.length} Set sin forward_to; reenvio-ejemplo es de #659)`);

console.log(fallos ? `\n${fallos} fallo(s)` : '\nTodo en verde');
process.exitCode = fallos ? 1 : 0;
