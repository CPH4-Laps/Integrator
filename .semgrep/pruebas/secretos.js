// Pruebas de .semgrep/mailhub/secretos.yml (semgrep --test). Valores inventados.
function configuracion() {
  // ruleid: mailhub.credencial-en-codigo
  const apiKey = "AIzaQ7m2Lr9Vx4Kd8Pw3Zt6Hn1Bc5Jf0Ye2Ug";
  // ruleid: mailhub.credencial-en-codigo
  const opciones = { password: "Kq7#vL2m!pX9wR4z" };
  // ruleid: mailhub.credencial-en-codigo
  opciones.client_secret = "s9Vd2Lq8Xw4Rt7Mz1Kp6";
  // ok: mailhub.credencial-en-codigo
  const token = process.env.MAILHUB_MCP_TOKEN;
  // ok: mailhub.credencial-en-codigo
  const fake = { password: "prueba-fake-123" };
  // ok: mailhub.credencial-en-codigo
  const corto = { clave: "abc" };
  // ok: mailhub.credencial-en-codigo
  const fixture = { clave: "vision-atascada", estado: "extracting" };
  // ruleid: mailhub.credencial-en-codigo
  const acceso = { clave_secreta: "Lm4Zq9Xv2Rw7Kp1T" };
  // ok: mailhub.credencial-en-codigo
  const plantilla = { authorization: "Bearer ${token}" };
  return [apiKey, opciones, token, fake, corto, fixture, acceso, plantilla];
}

module.exports = { configuracion };
