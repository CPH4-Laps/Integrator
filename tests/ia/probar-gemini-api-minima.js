#!/usr/bin/env node
// Llamada minima a Gemini con un correo fake example.test. Lee GEMINI_API_KEY del entorno.
// No imprime la clave ni el cuerpo completo. No toca n8n ni el stack real.
// Uso: node tests/ia/probar-gemini-api-minima.js
'use strict';

const fs = require('fs');
const path = require('path');
const gemini = require('../../scripts/gemini-clasificar');

const clave = String(process.env.GEMINI_API_KEY || '').trim();
if (!clave) {
  console.error('Falta GEMINI_API_KEY en el entorno.');
  process.exit(2);
}

const RAIZ = path.resolve(__dirname, '..', '..');
const sistema = fs.readFileSync(path.join(RAIZ, 'prompts', 'tax-v2', 'sistema.txt'), 'utf8');
const esquema = JSON.parse(fs.readFileSync(path.join(RAIZ, 'prompts', 'tax-v2', 'esquema.json'), 'utf8'));
const validacion = fs.readFileSync(path.join(RAIZ, 'prompts', 'tax-v2', 'validacion.js'), 'utf8');

const correo = {
  subject: 'Calendario de matricula del semestre 2027-1',
  body_text: 'Hola, el calendario de matricula de la universidad ya esta publicado. Revisa las fechas.',
  from_name: 'Registro Academico',
  from_addr: 'registro@universidad.example.test',
  senales: { dominio: 'universidad.example.test', lista: false, categoria_gmail: 'CATEGORY_PERSONAL', automatico: false },
};

async function main() {
  const t0 = Date.now();
  const modeloUrl = `${gemini.HOST}/v1beta/models/${gemini.MODELO}`;
  const modeloRes = await fetch(modeloUrl, { headers: { 'x-goog-api-key': clave } });
  const modeloJson = await modeloRes.json().catch(() => ({}));
  const modeloNombre = modeloJson.name || modeloJson.error?.status || `HTTP ${modeloRes.status}`;
  console.log(`modelo_http=${modeloRes.status} modelo=${modeloNombre}`);

  const entradaFn = new Function(`${validacion.replace(/^'use strict';\n/, '')}; return { construirEntrada, validar };`);
  const { construirEntrada, validar } = entradaFn();
  const entrada = construirEntrada(correo);
  const cuerpo = gemini.peticionGemini({
    sistema, esquema, texto: entrada.texto, maxOutputTokens: 384,
  });

  let gen = await fetch(`${gemini.HOST}/v1beta/models/${gemini.MODELO}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': clave },
    body: JSON.stringify(cuerpo),
  });
  let json = await gen.json().catch(() => ({}));
  if (gen.status === 400 && JSON.stringify(json).toLowerCase().includes('thinking')) {
    delete cuerpo.generationConfig.thinkingConfig;
    gen = await fetch(`${gemini.HOST}/v1beta/models/${gemini.MODELO}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': clave },
      body: JSON.stringify(cuerpo),
    });
    json = await gen.json().catch(() => ({}));
    console.log('reintento_sin_thinkingConfig=1');
  }

  const texto = gemini.textoRespuesta(json);
  let parsed = null;
  let jsonOk = false;
  try {
    parsed = JSON.parse(texto);
    jsonOk = true;
  } catch {
    jsonOk = false;
  }
  let validacionOk = false;
  let etiquetas = [];
  if (jsonOk) {
    const v = validar(parsed, entrada);
    validacionOk = Array.isArray(v?.result?.contexto) || Array.isArray(v?.contexto) || v?.ok !== false;
    const ctx = v?.result?.contexto ?? v?.contexto ?? parsed.contexto ?? [];
    etiquetas = (Array.isArray(ctx) ? ctx : []).map((c) => c.etiqueta || c).slice(0, 4);
  }
  const tokens = gemini.tokensRespuesta(json);
  console.log(`generate_http=${gen.status} json_valido=${jsonOk} ms=${Date.now() - t0}`);
  console.log(`finish=${gemini.motivoFin(json)} tokens_in=${tokens.entrada} tokens_out=${tokens.salida}`);
  console.log(`etiquetas=${etiquetas.join(',') || '(ninguna)'} validacion=${validacionOk}`);
  if (gen.status !== 200 || !jsonOk) {
    const err = String(json?.error?.message || json?.error?.status || 'sin detalle').replace(/key=[^&\s]+/gi, 'key=<secreto>').slice(0, 180);
    console.log(`error=${err}`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(String(e.message || e).replace(/key=[^&\s]+/gi, 'key=<secreto>').slice(0, 180));
  process.exit(1);
});
