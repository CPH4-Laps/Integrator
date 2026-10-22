#!/usr/bin/env node
// Prepara para importar en n8n la plantilla de una cuenta Outlook del repo (#893) con los datos que solo existen en n8n:
// la dirección, el tipo (personal o m365), la credencial Microsoft Outlook OAuth2 y el estado del trigger (staticData).
// Nunca imprime la dirección ni nada de la credencial; solo cuántos nodos ha tocado. Los archivos con la dirección los
// borra quien llama (scripts\agregar-cuenta-outlook.ps1 y scripts\actualizar-00.ps1).
// Uso:
//   node scripts/parchear-workflow-outlook.js --nuevo <repo.json> --salida <tmp.json> --actual <exportado.json>
//   node scripts/parchear-workflow-outlook.js --nuevo <plantilla.json> --salida <tmp.json> --cuenta-archivo <tmp.txt>
//        --tipo personal|m365 --credencial-id <id> --credencial-nombre <nombre> --id <id16> --nombre <nombre>
'use strict';

const fs = require('fs');

const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const leer = (f) => JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
const fallar = (m) => { console.error(`ERROR: ${m}`); process.exit(1); };

const nuevo = leer(args.nuevo);
const RESERVADO = /(^|\.)(test|example|invalid|localhost)$|(^|\.)example\.(com|net|org)$/;
const PLANTILLA = ['tu.cuenta@gmail.com', 'tu@outlook.com', 'tu@empresa.com'];
const valida = (c) => {
  const d = /^[^@\s=]+@([^@\s]+)$/.exec(c)?.[1];
  return Boolean(d) && !PLANTILLA.includes(c) && !RESERVADO.test(d);
};
const CRED = 'microsoftOutlookOAuth2Api';
const usaOutlook = (n) => n.type === 'n8n-nodes-base.microsoftOutlookTrigger' || n.type === 'n8n-nodes-base.microsoftOutlook'
  || (n.type === 'n8n-nodes-base.httpRequest' && n.parameters?.nodeCredentialType === CRED);
const asignaciones = (w) => w.nodes.find((n) => n.name === 'Cuenta: Outlook')?.parameters?.assignments?.assignments;
const asignacion = (w, nombre) => asignaciones(w)?.find((a) => a.name === nombre);
const salidaCuenta = (w) => w.nodes.find((n) => n.name === '04 · Por cuenta')?.parameters?.rules?.values?.[1];

let cuenta;
let tipo;
let credencial;
let staticData = null;
if (args.actual) {
  let actual = leer(args.actual);
  if (Array.isArray(actual)) actual = actual.find((w) => w.id === nuevo.id) ?? actual[0];
  if (!actual || actual.id !== nuevo.id) fallar('el workflow exportado no es el mismo id');
  cuenta = String(asignacion(actual, '_account')?.value ?? '').trim().toLowerCase();
  tipo = String(asignacion(actual, '_account_kind')?.value ?? '');
  const enActual = actual.nodes.filter(usaOutlook).map((n) => n.credentials?.[CRED]).filter((c) => c?.id);
  const ids = [...new Set(enActual.map((c) => c.id))];
  if (ids.length !== 1) fallar(`el workflow exportado tiene ${ids.length} credenciales de Outlook distintas (se esperaba 1)`);
  credencial = enActual[0];
  staticData = actual.staticData ?? null;
} else {
  cuenta = fs.readFileSync(args['cuenta-archivo'], 'utf8').trim().toLowerCase();
  tipo = args.tipo;
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(args['credencial-id'] || '')) fallar('id de credencial no valido');
  credencial = { id: args['credencial-id'], name: args['credencial-nombre'] };
  if (!/^mhOutlookCta[0-9]{4}$/.test(args.id || '')) fallar('id de workflow no valido');
  nuevo.id = args.id;
  nuevo.name = args.nombre;
}
// Sin tipo explícito no se supone personal: una cuenta de empresa podría reenviar (política M365, 009).
if (!['personal', 'm365'].includes(tipo)) fallar('el tipo de cuenta tiene que ser personal o m365');
// --seco (agregar-cuenta-outlook.ps1 -WhatIf): dirección de prueba .invalid; el resultado nunca se importa.
if (!(args.seco && /^[^@\s]+@seco\.invalid$/.test(cuenta)) && !valida(cuenta)) fallar('la direccion de la cuenta no es valida o es de ejemplo');

const a = asignacion(nuevo, '_account');
const k = asignacion(nuevo, '_account_kind');
const p = asignacion(nuevo, '_provider');
const s = salidaCuenta(nuevo);
if (!a || !k || p?.value !== 'outlook' || !s || s.outputKey !== 'tu.cuenta@example.test') {
  fallar('el workflow del repo no tiene Cuenta: Outlook o 04 · Por cuenta esperados');
}
a.value = cuenta;
k.value = tipo;
s.outputKey = cuenta;
s.conditions.conditions[0].rightValue = cuenta;
let tocados = 0;
for (const n of nuevo.nodes.filter(usaOutlook)) {
  n.credentials = { ...(n.credentials || {}), [CRED]: { id: credencial.id, name: credencial.name } };
  tocados++;
}
if (staticData) nuevo.staticData = staticData;
nuevo.active = false;
fs.writeFileSync(args.salida, JSON.stringify(nuevo, null, 2));
console.log(`Parcheado: ${tocados} nodos con la credencial de Outlook, cuenta (${tipo}) en 2 nodos, estado del trigger ${staticData ? 'conservado' : 'nuevo'}.`);
