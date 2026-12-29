#!/usr/bin/env node
// Ayudas para clasificar con Gemini (tramos 16 y 17, #999). El JSON Schema de Ollama se adapta al
// responseSchema de Gemini; la validacion determinista (evidence_quote, inyeccion) no cambia.
'use strict';

const MODELO = 'gemini-3.8-flash';
const HOST = 'https://generativelanguage.googleapis.com';
const CREDENCIAL = { googlePalmApi: { id: 'mailhubGemini001', name: 'Google Gemini (API key)' } };

function esquemaGemini(nodo) {
  if (Array.isArray(nodo)) return nodo.map(esquemaGemini);
  if (!nodo || typeof nodo !== 'object') return nodo;
  const out = {};
  for (const [clave, valor] of Object.entries(nodo)) {
    if (clave === '$schema' || clave === '$id' || clave === 'additionalProperties' || clave === 'pattern' || clave === 'format') continue;
    out[clave] = esquemaGemini(valor);
  }
  if (Array.isArray(out.type)) {
    const tipos = out.type.filter((t) => t !== 'null');
    if (out.type.includes('null')) out.nullable = true;
    out.type = tipos.length === 1 ? tipos[0] : tipos[0] || 'string';
  }
  return out;
}

function peticionGemini({ sistema, esquema, texto, maxOutputTokens }) {
  return {
    systemInstruction: { parts: [{ text: sistema }] },
    contents: [{ role: 'user', parts: [{ text: texto }] }],
    generationConfig: {
      temperature: 0.1,
      maxOutputTokens,
      responseMimeType: 'application/json',
      responseSchema: esquemaGemini(esquema),
      thinkingConfig: { thinkingBudget: 0 },
    },
  };
}

function textoRespuesta(body) {
  const partes = body?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(partes)) return '';
  return partes.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('');
}

function tokensRespuesta(body) {
  return {
    entrada: body?.usageMetadata?.promptTokenCount ?? null,
    salida: body?.usageMetadata?.candidatesTokenCount ?? null,
  };
}

function motivoFin(body) {
  return body?.candidates?.[0]?.finishReason ?? body?.promptFeedback?.blockReason ?? '?';
}

module.exports = {
  MODELO, HOST, CREDENCIAL, esquemaGemini, peticionGemini, textoRespuesta, tokensRespuesta, motivoFin,
};
