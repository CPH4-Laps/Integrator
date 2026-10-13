// Pruebas de .semgrep/mailhub/tls.yml (semgrep --test).
const https = require('https');

function agentes() {
  // ruleid: mailhub.tls-sin-verificar-js
  const a = new https.Agent({ keepAlive: true, rejectUnauthorized: false });
  // ruleid: mailhub.tls-sin-verificar-js
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  // ok: mailhub.tls-sin-verificar-js
  const b = new https.Agent({ rejectUnauthorized: true });
  return [a, b];
}

module.exports = { agentes };
