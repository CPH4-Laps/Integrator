// Pruebas de .semgrep/mailhub/prompts.yml (semgrep --test). Datos fake.
async function __nodoN8n() {
  const emails = $input.all().map((item) => item.json);
  const lineas = emails.map((e, i) => {
    // ruleid: mailhub.prompt-correo-sin-envoltura
    return `${i + 1}. De: ${e.from_addr} | Asunto: ${e.subject || '(sin asunto)'}`;
  });
  const prompt = ['Resume estos correos:', ...lineas].join('\n');
  return [{ json: { prompt } }];
}

function mensajeDirecto(e) {
  // ruleid: mailhub.prompt-correo-sin-envoltura
  return { messages: [{ role: 'user', content: `Resume: ${e.body_text}` }] };
}

function envuelto(e) {
  const limpio = limpiar(e.body_text);
  // ok: mailhub.prompt-correo-sin-envoltura
  const otro = { messages: [{ role: 'user', content: `<<<CORREO_INICIO>>>\n${limpio}\n<<<CORREO_FIN>>>` }] };
  // ok: mailhub.prompt-correo-sin-envoltura
  const entrada = { prompt: construirEntrada({ asunto: e.subject, cuerpo: e.body_text }).texto };
  // ok: mailhub.prompt-correo-sin-envoltura
  const fijo = { messages: [{ role: 'user', content: 'Text Recognition:' }] };
  return [otro, entrada, fijo];
}

function sinPrompt(e) {
  // ok: mailhub.prompt-correo-sin-envoltura
  const reenvio = `Asunto: ${e.subject}`;
  return reenvio;
}

module.exports = { mensajeDirecto, envuelto, sinPrompt };
