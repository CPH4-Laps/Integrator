// Pruebas de .semgrep/mailhub/sql.yml (semgrep --test). Datos fake.
async function __nodoN8n() {
  const id = $json.email_id;
  // ruleid: mailhub.sql-concatenado
  const q1 = `SELECT * FROM mail.emails WHERE id = ${id}`;
  // ruleid: mailhub.sql-concatenado
  const q2 = "DELETE FROM mail.actions WHERE account = '" + $json.account + "'";
  // ruleid: mailhub.sql-concatenado
  const q3 = `UPDATE mail.settings SET valor = '${$input.first().json.valor}'`;
  // ok: mailhub.sql-concatenado
  const q4 = 'SELECT mail.upsert_email($1::jsonb);';
  // ok: mailhub.sql-concatenado
  const texto = `Asunto: ${$json.subject}`;
  // ok: mailhub.sql-concatenado
  const q5 = `SELECT * FROM mail.emails LIMIT ${Number($json.limite)}`;
  // ok: mailhub.sql-concatenado
  const q6 = `SELECT * FROM mail.emails WHERE id = ${'1'}`;
  return [q1, q2, q3, q4, q5, q6, texto];
}
