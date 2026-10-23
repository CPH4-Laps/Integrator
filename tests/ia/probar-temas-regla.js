#!/usr/bin/env node
// Comprueba sin Docker ni modelo que la asignación de temas (scripts/temas-asignacion.js, tema-asig-v3 y v2) respeta
// las reglas remitente -> tema del usuario (#960): la regla manda sobre términos y similitud y no pasa por el modelo;
// una corrección del panel manda sobre la regla; una regla hacia un tema que no está en la taxonomía no cuenta.
// Recursos sintéticos.
//   node tests/ia/probar-temas-regla.js
'use strict';

const crypto = require('crypto');
const path = require('path');

const RAIZ = path.resolve(__dirname, '..', '..');
const TA = require(path.join(RAIZ, 'scripts', 'temas-asignacion.js'));
const V = require(path.join(RAIZ, 'prompts', 'est-v4', 'validacion.js'));

let fallos = 0;
const ok = (cond, texto, detalle) => {
  if (!cond) fallos++;
  console.log(`${cond ? 'ok   ' : 'FALLO'} ${texto}${!cond && detalle !== undefined ? ` -> ${detalle}` : ''}`);
};

let llamadas = 0;
const G = {
  O: { modelo: 'modelo-falso', modeloEmb: 'embeddings-falso' },
  sha256: (t) => crypto.createHash('sha256').update(String(t), 'utf8').digest('hex'),
  json: () => ({}),
  psql: () => {},
  coseno: (a, b) => a.reduce((s, x, i) => s + x * b[i], 0),
  embed: async () => { llamadas++; throw new Error('sin modelo en la prueba'); },
  chat: async () => { llamadas++; throw new Error('sin modelo en la prueba'); },
  refrescarCandado: () => {},
};
const O = { alto: 0.6, bajo: 0.5, margen: 0.05, minimo: 0.42, simVecino: 0.8, minPrototipo: 5, maxModelo: 300, sinPrototipos: false };
const slug = (t) => String(t).toLowerCase().replace(/[^a-z0-9]+/g, '-');
const recurso = (id, tema, conceptos = []) => ({ id, vec: null, asunto: 'Asunto sintético', result: { tema, subtemas: [], conceptos, ideas_clave: [] } });

(async () => {
  for (const version of ['tema-asig-v3', 'tema-asig-v2']) {
    llamadas = 0;
    const asignador = TA.crear({ G, V, O, version, slug });
    const recursos = [
      recurso(1, 'Programación en Python', ['funciones']),
      recurso(2, 'Meditación con chakras', ['chakras', 'reiki']),
      recurso(3, 'Ángeles y arcángeles', ['arcángeles']),
      recurso(4, 'Programación en Python', ['clases']),
      recurso(5, 'Meditación con chakras', ['chakras']),
    ];
    const reglas = new Map([[1, 'magia'], [2, 'psicologia'], [3, 'magia'], [4, 'inexistente']]);
    const correcciones = version === 'tema-asig-v3'
      ? new Map([[3, { email_id: 3, tema_correcto: 'psicologia', vec: null, subtemas: [] }]]) : new Map();
    const st = { embeddings: 0, dudosos: 0, asigCache: 0, asigModelo: 0, asigErrores: 0 };
    await asignador.asignar(recursos, recursos, correcciones, async () => false, st, { reglas });
    const de = (id) => recursos.find((r) => r.id === id).asig;
    const txt = (id) => JSON.stringify(de(id));
    ok(de(1).length === 1 && de(1)[0].id === 'magia' && de(1)[0].metodo === 'regla_remitente' && de(1)[0].conf === 'alta',
      `${version}: un recurso de otro tema con regla queda en el tema de la regla`, txt(1));
    ok(de(2).length === 1 && de(2)[0].id === 'psicologia' && de(2)[0].metodo === 'regla_remitente',
      `${version}: la regla manda sobre los términos de otro tema`, txt(2));
    if (version === 'tema-asig-v3') {
      ok(de(3).length === 1 && de(3)[0].id === 'psicologia' && de(3)[0].metodo === 'usuario',
        `${version}: una corrección del panel manda sobre la regla`, txt(3));
      ok(st.v3.regla_remitente === 2, `${version}: st.v3.regla_remitente cuenta 2`, st.v3.regla_remitente);
    } else {
      ok(de(3).length === 1 && de(3)[0].id === 'magia' && de(3)[0].metodo === 'regla_remitente', `${version}: regla sin corrección`, txt(3));
    }
    ok(!de(4).some((a) => a.metodo === 'regla_remitente'), `${version}: una regla hacia un tema fuera de la taxonomía no cuenta`, txt(4));
    ok(!de(5).some((a) => a.metodo === 'regla_remitente'), `${version}: sin regla, asignación normal`, txt(5));
    ok(llamadas === 0, `${version}: ninguna llamada al modelo`, llamadas);
  }
  console.log(fallos ? `${fallos} FALLOS` : 'todo ok');
  process.exitCode = fallos ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
