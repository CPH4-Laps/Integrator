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
      // Como parseAddresses de 02: sin dirección no hay remitente, tampoco nombre.
      from_addr: de.address ? String(de.address).toLowerCase() : null, from_name: (de.address && de.name) || null, subject: it.subject,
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
  // #691: la etiqueta banco solo con el dominio ASCII exacto; tildes, otros alfabetos, xn-- o un remitente mal formado, nunca.
  ['legítimo: subdominio profundo', { from_addr: 'avisos@a.b.bancoficticio.example.test' }, 'banco'],
  ['legítimo: MAYÚSCULAS', { from_addr: 'AVISOS@BANCOFICTICIO.EXAMPLE.TEST' }, 'banco'],
  ['legítimo: punto final', { from_addr: 'avisos@bancoficticio.example.test.' }, 'banco'],
  ['legítimo: mayúsculas, espacios y punto final', { from_addr: ' Avisos@Mail.BancoFicticio.Example.Test. ' }, 'banco'],
  ['punycode ASCII sin la marca en el asunto ni en el nombre', { from_addr: 'avisos@xn--bancofictcio-0fb.example.test' }, 'banco-sospechoso'],
  ['IDN decodificado con tilde (como el nodo Gmail) y el nombre del banco', { from_addr: 'avisos@bancofictício.example.test', from_name: 'Banco Ficticio' }, 'banco-sospechoso'],
  ['IDN con tilde, sin nombre', { from_addr: 'avisos@bancofictício.example.test' }, 'banco-sospechoso'],
  ['IDN con tilde en otra letra', { from_addr: 'avisos@bancofictic\u00edo.example.test' }, 'banco-sospechoso'],
  ['IDN con eñe', { from_addr: 'avisos@bañcoficticio.example.test' }, 'banco-sospechoso'],
  ['IDN con acento grave', { from_addr: 'avisos@bancofictici\u00f2.example.test' }, 'banco-sospechoso'],
  ['IDN con tilde en MAYÚSCULAS', { from_addr: 'AVISOS@BANCOFICT\u00cdCIO.EXAMPLE.TEST' }, 'banco-sospechoso'],
  ['subdominio de un homógrafo con tilde', { from_addr: 'avisos@mail.bancofictício.example.test' }, 'banco-sospechoso'],
  ['subdominio con eñe bajo el dominio exacto del banco', { from_addr: 'avisos@ñ.bancoficticio.example.test' }, 'banco-sospechoso'],
  ['etiqueta xn-- bajo el dominio exacto del banco', { from_addr: 'avisos@xn--mal-hoa.bancoficticio.example.test' }, 'banco-sospechoso'],
  ['homoglifo cirílico (а)', { from_addr: 'avisos@b\u0430ncoficticio.example.test' }, 'banco-sospechoso'],
  ['homoglifo griego (ο)', { from_addr: 'avisos@banc\u03bfficticio.example.test' }, 'banco-sospechoso'],
  ['letras de ancho completo', { from_addr: 'avisos@\uff42\uff41\uff4e\uff43\uff4f\uff46\uff49\uff43\uff54\uff49\uff43\uff49\uff4f.example.test' }, 'banco-sospechoso'],
  ['punto ideográfico en lugar de punto', { from_addr: 'avisos@bancoficticio\u3002example.test' }, 'banco-sospechoso'],
  ['dígitos por letras (1 y 0), a más de 2 cambios', { from_addr: 'avisos@bancof1ct1c10.example.test' }, 'banco-sospechoso'],
  ['remitente sin @ (el dominio del banco a secas)', { from_addr: 'bancoficticio.example.test' }, 'banco-sospechoso'],
  ['remitente sin @ con el nombre del banco', { from_addr: 'avisos', from_name: 'Banco Ficticio' }, 'banco-sospechoso'],
  ['remitente vacío con el nombre del banco', { from_addr: '', from_name: 'Banco Ficticio' }, 'banco-sospechoso'],
  ['remitente nulo sin nombre', { from_addr: null }, null],
  ['dos @ con el dominio del banco delante', { from_addr: 'avisos@bancoficticio.example.test@otro.example.test' }, 'banco-sospechoso'],
  ['dos @ sin comillas con el dominio del banco detrás: mal formado, nunca banco', { from_addr: 'avisos@example.test@bancoficticio.example.test' }, 'banco-sospechoso'],
  ['legítimo: parte local entre comillas con @ (RFC 5322)', { from_addr: '"avisos@otro.example.test"@bancoficticio.example.test' }, 'banco'],
  ['parte local entre comillas con el dominio del banco y otro dominio detrás', { from_addr: '"avisos@bancoficticio.example.test"@otro.example.test' }, 'banco-sospechoso'],
  ['dominio con espacio', { from_addr: 'avisos@bancoficticio .example.test' }, 'banco-sospechoso'],
  ['parte local vacía', { from_addr: '@bancoficticio.example.test' }, 'banco-sospechoso'],
  // #715: el último trozo solo se descarta si es un TLD conocido; sin TLD, o con la marca de TLD, también alerta.
  ['marca sin TLD (avisos@davivienda)', { from_addr: 'avisos@davivienda' }, 'banco-sospechoso'],
  ['marca de 5 letras sin TLD (avisos@nequi)', { from_addr: 'avisos@nequi' }, 'banco-sospechoso'],
  ['marca como TLD bajo otro subdominio (seguridad.davivienda)', { from_addr: 'avisos@seguridad.davivienda' }, 'banco-sospechoso'],
  ['marca de 5 letras como TLD (mail.nequi)', { from_addr: 'avisos@mail.nequi' }, 'banco-sospechoso'],
  ['punycode ASCII sin TLD (xn--dvivienda-7fg)', { from_addr: 'avisos@xn--dvivienda-7fg' }, 'banco-sospechoso'],
  ['marca sin TLD y guion final (davivienda-)', { from_addr: 'avisos@davivienda-' }, 'banco-sospechoso'],
  ['marca sin TLD en MAYÚSCULAS y punto final', { from_addr: 'AVISOS@DAVIVIENDA.' }, 'banco-sospechoso'],
  ['marca como TLD con mayúsculas y punto final', { from_addr: 'Avisos@Seguridad.Davivienda.' }, 'banco-sospechoso'],
  ['cirílico sin TLD (dаvivienda)', { from_addr: 'avisos@d\u0430vivienda' }, 'banco-sospechoso'],
  ['cirílico como TLD (mail.nеqui)', { from_addr: 'avisos@mail.n\u0435qui' }, 'banco-sospechoso'],
  ['banco de prueba sin TLD', { from_addr: 'avisos@bancoficticio' }, 'banco-sospechoso'],
  ['banco de prueba como TLD', { from_addr: 'avisos@seguridad.bancoficticio' }, 'banco-sospechoso'],
  ['marca a 1 letra como TLD (seguridad.nequl)', { from_addr: 'avisos@seguridad.nequl' }, 'banco-sospechoso'],
  ['legítimo: dominio real del banco', { from_addr: 'avisos@davivienda.com' }, 'banco'],
  ['legítimo: subdominio real con TLD de país', { from_addr: 'avisos@mail.nequi.com.co' }, 'banco'],
  ['sin TLD y sin marca (intranet): sin regla', { from_addr: 'soporte@intranet' }, null],
  ['último trozo no TLD y sin marca (empresa.corp): sin regla', { from_addr: 'soporte@empresa.corp' }, null],
  ['TLD genérico parecido a una marca (cine.movie): sin alerta', { from_addr: 'estrenos@cine.movie' }, null],
  // Marcas de 5 letras (nequi, movii): a 1 cambio, salvo las palabras de parecidos_legitimos.
  ['marca de 5 letras a 1 letra (nequl)', { from_addr: 'pagos@nequl.example.test' }, 'banco-sospechoso'],
  ['marca de 5 letras con letras vecinas intercambiadas (neqiu)', { from_addr: 'pagos@neqiu.example.test' }, 'banco-sospechoso'],
  ['marca de 5 letras con una letra de más, en una palabra con guion (moviii-pagos)', { from_addr: 'pagos@moviii-pagos.example.test' }, 'banco-sospechoso'],
  ['marca de 5 letras con un dígito (mov1i)', { from_addr: 'pagos@mov1i.example.test' }, 'banco-sospechoso'],
  ['palabra común a 1 letra de movii (movil): sin alerta', { from_addr: 'pagos@movil-ficticio.example.test', from_name: 'Pagos' }, null],
  ['palabra común a 1 letra de movii (movie): sin alerta', { from_addr: 'estrenos@movie.example.test' }, null],
  ['palabras sin parecido con marcas de 5 letras', { from_addr: 'info@mueble-nuevo.example.test' }, null],
  ['destacado del banco: no se toca', { from_addr: 'avisos@bancoficticio.example.test', labels: ['INBOX', 'STARRED'] }, 'marcados-por-usuario'],
  ['destacado que imita al banco: no se toca', { from_addr: 'avisos@banco-ficticio.example.test', labels: ['STARRED'] }, 'marcados-por-usuario'],
  ['destacado con IDN homógrafo: no se toca (gana a banco-sospechoso)', { from_addr: 'avisos@bancofictício.example.test', labels: ['STARRED'] }, 'marcados-por-usuario'],
  ['seguridad desde dominio ajeno sin marca', { from_addr: 'noreply@servicio.example.test', subject: 'Nuevo inicio de sesión en tu cuenta' }, 'seguridad-cuentas'],
  ['red social con adjunto: nunca candidato', { from_addr: 'avisos@redsocial-ficticia.example.test', has_attachments: true }, null],
  ['promoción con adjunto: nunca candidato', { from_addr: 'ofertas@tienda.example.test', labels: ['CATEGORY_PROMOTIONS'], has_attachments: true }, null],
];
casos.forEach(([texto, cambios, esperada], i) => {
  const r = reglas03({ ...base, email_id: `caso-${i}`, from_name: null, ...cambios }, senalVacia);
  ok(r.regla === esperada, `${texto}: ${r.regla}`, `se esperaba ${esperada} (banco_estado=${r.prep.banco_estado})`);
  if (r.regla === 'banco-sospechoso') ok(!r.tags.includes('banco') && r.acciones.length === 0, `${texto}: sin etiqueta banco ni acciones`);
});

console.log('\n## Forma ASCII del dominio (punycode del nodo frente a url.domainToASCII de Node)');
const { domainToASCII } = require('url');
for (const d of ['bancofictício.example.test', 'bañcoficticio.example.test', 'mail.bancofictici\u00f2.example.test',
  'b\u0430ncoficticio.example.test', 'm\u00fcnchen-\u00e9t\u00e9.example.test', 'bancoficticio.example.test']) {
  const r = reglas03({ ...base, email_id: `ascii-${d}`, from_name: null, from_addr: `avisos@${d}` }, senalVacia);
  ok(r.prep.dominio_ascii === domainToASCII(d), `${d} -> ${r.prep.dominio_ascii}`, `Node da ${domainToASCII(d)}`);
}

console.log('\n## Alertas sin códigos ni dominios engañosos');
const alerta = (cambios) => reglas03({ ...base, email_id: 'alerta', from_name: null, ...cambios }, senalVacia).notificaciones.join(' ');
let texto = alerta({ from_addr: 'noreply@cuentas.example.test', subject: 'Tu código de verificación es 482913' });
ok(!/482913/.test(texto) && texto.includes('••••'), 'seguridad-cuentas: el código del asunto sale enmascarado', texto);
texto = alerta({ from_addr: 'noreply@cuentas.example.test', subject: 'Código de verificación: 482 913 (o G-4829)' });
ok(!/\d{3}/.test(texto), 'seguridad-cuentas: también con espacios o guiones entre los dígitos', texto);
texto = alerta({ from_addr: 'avisos@bancofictício.example.test', subject: 'Su clave 12345678 vence hoy' });
ok(!/12345678/.test(texto) && texto.includes('(en ASCII: xn--bancofictcio-0fb.example.test)'),
  'banco-sospechoso: sin el código y con el dominio en ASCII si es IDN', texto);
texto = alerta({ from_addr: 'avisos@coop.example.test', from_name: 'Cooperativa', subject: 'Transferencia 99887766 recibida' });
ok(!/99887766/.test(texto), 'banco-posible: sin el código', texto);
for (const codigo of ['482.915', '482 915', '482-915', '482\u00a0915']) {
  texto = alerta({ from_addr: 'noreply@cuentas.example.test', subject: `Tu código de verificación es ${codigo}` });
  ok(!/482|915/.test(texto) && texto.includes('••••'), `seguridad-cuentas: código con separador (${JSON.stringify(codigo)}) enmascarado`, texto);
}
texto = alerta({ from_addr: 'noreply@cuentas.example.test', from_name: 'Código 482915', subject: 'Nuevo inicio de sesión' });
ok(!/482915/.test(texto) && texto.includes('(Código ••••)'), 'seguridad-cuentas: código en el nombre visible enmascarado', texto);
texto = alerta({ from_addr: 'noreply@cuentas.example.test', from_name: 'Seguridad', subject: 'Código de verificación 1234' });
ok(!/1234/.test(texto) && texto.includes('(Seguridad)'), 'seguridad-cuentas: el nombre visible sin código sale tal cual', texto);
texto = alerta({ from_addr: 'avisos@coop.example.test', from_name: 'Cooperativa 4829.15', subject: 'Su extracto de ahorros' });
ok(!/4829/.test(texto), 'banco-posible: código en el nombre visible enmascarado', texto);
texto = alerta({ from_addr: 'avisos@d\u0430vivienda', subject: 'Aviso de su cuenta' });
ok(texto.includes(`(en ASCII: ${domainToASCII('d\u0430vivienda')})`), 'banco-sospechoso: IDN sin TLD con su forma ASCII en la alerta', texto);

console.log('\n## Histórico (#651) y reenvíos');
const red = desdeFixture(manifiesto.escenarios.find((e) => e.id === 'REGLA-REDES-01'));
let r = reglas03(red.fila, red.senal, true);
ok(JSON.stringify(r.tags) === JSON.stringify(['candidato-papelera', 'redes', 'historico']) && !r.acciones.length && !r.notificaciones.length,
  'red social marcada como histórico: solo etiquetas locales', JSON.stringify(r));
const phishing = desdeFixture(manifiesto.escenarios.find((e) => e.id === 'REGLA-PHISHING-01'));
r = reglas03(phishing.fila, phishing.senal, true);
ok(JSON.stringify(r.tags) === JSON.stringify(['sospechoso-banco', 'historico']) && !r.notificaciones.length,
  'suplantación marcada como histórico: etiqueta sin alerta', JSON.stringify(r));
const acciones = wf.nodes.filter((n) => n.type === 'n8n-nodes-base.set');
ok(acciones.length > 0 && acciones.every((n) => n.parameters.assignments.assignments.find((a) => a.name === 'forward_to').value === '={{ [] }}'),
  `ninguna regla reenvía (${acciones.length} Set con forward_to vacío, también reenvio-ejemplo por D35)`);

console.log(fallos ? `\n${fallos} fallo(s)` : '\nTodo en verde');
process.exitCode = fallos ? 1 : 0;
