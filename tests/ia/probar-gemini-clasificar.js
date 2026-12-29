#!/usr/bin/env node
// Pruebas locales de la clasificacion con Gemini (#999): esquema, parseo y workflows. No llama a la API ni usa secretos.
// Uso: node tests/ia/probar-gemini-clasificar.js
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const gemini = require('../../scripts/gemini-clasificar');

const RAIZ = path.resolve(__dirname, '..', '..');
let n = 0;
const ok = (cond, msg) => {
  n += 1;
  assert.ok(cond, msg);
};

const esquemaInt = JSON.parse(fs.readFileSync(path.join(RAIZ, 'prompts', 'int-v4', 'esquema.json'), 'utf8'));
const esquemaTax = JSON.parse(fs.readFileSync(path.join(RAIZ, 'prompts', 'tax-v2', 'esquema.json'), 'utf8'));
const gInt = gemini.esquemaGemini(esquemaInt);
const gTax = gemini.esquemaGemini(esquemaTax);

ok(gInt.properties.evento.properties.fecha.type === 'string', 'fecha deja de ser union');
ok(gInt.properties.evento.properties.fecha.nullable === true, 'fecha queda nullable');
ok(!JSON.stringify(gTax).includes('"$ref"'), 'tax sin $ref');
ok(!JSON.stringify(gInt).includes('"pattern"'), 'int sin pattern');
ok(gTax.properties.contexto.items.properties.etiqueta.enum.includes('edu_universidad'), 'enum de taxonomia');

const pet = gemini.peticionGemini({
  sistema: 'sistema', esquema: esquemaTax, texto: '<<<CORREO_INICIO>>> hola <<<CORREO_FIN>>>', maxOutputTokens: 384,
});
ok(pet.generationConfig.responseMimeType === 'application/json', 'pide JSON');
ok(pet.generationConfig.thinkingConfig.thinkingBudget === 0, 'sin thinking');
ok(!pet.tools, 'sin herramientas');
ok(pet.contents[0].parts[0].text.includes('<<<CORREO_INICIO>>>'), 'delimitadores');

const body = {
  candidates: [{ content: { parts: [{ text: '{"contexto":[]}' }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4 },
};
ok(gemini.textoRespuesta(body) === '{"contexto":[]}', 'texto de candidates');
ok(gemini.tokensRespuesta(body).entrada === 10, 'tokens de entrada');
ok(gemini.motivoFin(body) === 'STOP', 'finishReason');

for (const archivo of ['16-correos-interesantes.json', '17-taxonomia-ia.json', '00-mailhub-gmail-completo.json']) {
  const raw = fs.readFileSync(path.join(RAIZ, 'workflows', archivo), 'utf8');
  ok(!raw.includes('Clasificar con Ollama'), `${archivo} ya no clasifica con Ollama`);
  ok(raw.includes('Clasificar con Gemini') || archivo.startsWith('00-'), `${archivo} nombra Gemini o es el 00`);
  if (archivo !== '00-mailhub-gmail-completo.json') {
    const wf = JSON.parse(raw);
    const nodo = wf.nodes.find((x) => x.name === 'Clasificar con Gemini');
    ok(nodo, `${archivo} tiene Clasificar con Gemini`);
    ok(nodo.credentials.googlePalmApi.id === 'mailhubGemini001', `${archivo} usa mailhubGemini001`);
    ok(nodo.parameters.nodeCredentialType === 'googlePalmApi', `${archivo} autentica googlePalmApi`);
    ok(!JSON.stringify(nodo).includes('AIza') && !JSON.stringify(nodo).includes('AQ.'), `${archivo} no lleva clave`);
    ok(nodo.parameters.url.includes('generateContent'), `${archivo} llama generateContent`);
  } else {
    ok(raw.includes('16 · Clasificar con Gemini'), '00 copia 16 Gemini');
    ok(raw.includes('17 · Clasificar con Gemini'), '00 copia 17 Gemini');
    ok(raw.includes('mailhubGemini001'), '00 referencia la credencial fija');
    ok(raw.includes('glm-ocr') || raw.includes('/api/chat'), '00 conserva OCR/vision en Ollama');
    ok(raw.includes('qwen3-embedding:0.6b'), '00 conserva embeddings locales');
  }
}

const tax = JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', '17-taxonomia-ia.json'), 'utf8'));
const validar = tax.nodes.find((x) => x.name === 'Validar').parameters.jsCode;
ok(validar.includes('evidence_quote') || validar.includes('validar('), '17 sigue validando citas');
ok(validar.includes('textoGemini'), '17 lee candidates de Gemini');
ok(!validar.includes('r.body?.message?.content'), '17 ya no lee message.content de Ollama');

console.log(`ok  ${n} comprobaciones de clasificacion Gemini`);
