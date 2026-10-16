#!/usr/bin/env node
// Prueba de #766: mail.upsert_email rechaza plantillas y dominios reservados salvo allow_reserved_accounts=on.
// Solo datos fake. Uso: node tests/sql/probar-upsert-ejemplo.js
'use strict';

const P = require('./base-prueba');

let fallos = 0;
function ok(c, t, d) {
  if (!c) fallos++;
  console.log(`${c ? 'ok   ' : 'FALLO'} ${t}${!c && d ? `\n      ${String(d).trim().replace(/\n/g, '\n      ')}` : ''}`);
}

const lit = (o) => `$j$${JSON.stringify(o)}$j$`;
const correo = (account, mid = 'm1') => ({
  provider: 'gmail', account, message_id: mid, subject: 'fake', from_addr: 'remitente@example.test',
  received_at: new Date().toISOString(), account_kind: 'personal',
});

(async () => {
  const pg = await P.prepararBase('upsert-766', { migraciones: 'todas', log: (x) => console.log(`      ${x}`) });
  try {
    ok(pg.valor("SELECT value FROM mail.settings WHERE key = 'allow_reserved_accounts';") === 'on',
      'base de prueba deja allow_reserved_accounts=on');

    const conOn = pg.psql(`SELECT email_id FROM mail.upsert_email(${lit(correo('fake.ok@example.test'))});`, 'mail_app');
    ok(conOn.status === 0 && /^\d+$/.test(conOn.out.trim()), 'con on: example.test inserta', conOn.err || conOn.out);

    pg.valor("UPDATE mail.settings SET value = 'off' WHERE key = 'allow_reserved_accounts';");
    ok(pg.valor("SELECT value FROM mail.settings WHERE key = 'allow_reserved_accounts';") === 'off', 'ajuste a off (como stack real)');

    for (const account of ['tu.cuenta@gmail.com', 'tu@outlook.com', 'tu@empresa.com', 'alguien@correo.example.test', 'a@example.com']) {
      const r = pg.psql(`SELECT email_id FROM mail.upsert_email(${lit(correo(account, `x-${account}`))});`, 'mail_app');
      ok(r.status !== 0 && /no se ha guardado nada/i.test(r.err)
        && !r.err.toLowerCase().includes(account)
        && !r.err.toLowerCase().includes(account.split('@')[0] + '@'),
        `off: rechaza plantilla/reservado (error sin parte local)`, r.err);
    }

    const real = pg.psql(`SELECT email_id FROM mail.upsert_email(${lit(correo('buzon.propio@correo-propio.mailhub', 'real-1'))});`, 'mail_app');
    ok(real.status === 0 && /^\d+$/.test(real.out.trim()), 'off: deja pasar dominio no reservado', real.err || real.out);

    ok(pg.valor("SELECT count(*) FROM mail.accounts WHERE address IN ('tu.cuenta@gmail.com','tu@outlook.com','tu@empresa.com');") === '0',
      'off: no crea cuentas plantilla');
  } catch (e) {
    fallos++;
    console.log(`FALLO ${e.stack || e.message}`);
  } finally {
    const { quedan } = await pg.retirar();
    ok(!quedan.length, 'sin restos', quedan.join(', '));
    console.log(`\n${fallos ? `${fallos} FALLO(S)` : 'Todo correcto'}`);
    process.exitCode = fallos ? 1 : 0;
  }
})();
