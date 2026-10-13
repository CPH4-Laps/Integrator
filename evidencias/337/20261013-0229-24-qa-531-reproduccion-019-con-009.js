'use strict';
// QA #531: reproducción del fallo de integración de la 019 con la 009 (#363). En la fusión con develop, 09 no puede
// cerrar como infected/unscannable un adjunto cuyo correo tiene un forward pending/error: finish_attachment corre como
// mail_av y el trigger actions_m365_guard de la 009 lee mail.accounts y mail.emails. Datos fake example.test.
// Uso: scripts\turno-prueba.ps1 -Agente qa-mailhub-531 -- node %TEMP%\qa531\qa531-repro.js <raiz-del-worktree>
const fs = require('fs');
const path = require('path');

const RAIZ = path.resolve(process.argv[2]);
const E = require(path.join(RAIZ, 'tests', 'lib', 'entorno-compartido'));
const CUENTA = 'qa.repro531@example.test';
let fallos = 0;
const ok = (c, t, d) => { if (!c) fallos++; console.log(`${c ? 'ok   ' : 'FALLO'} ${t}${!c && d ? `\n      ${String(d).trim().replace(/\n/g, '\n      ')}` : ''}`); };
const err1 = (e) => (e || '').split('\n').find((l) => /ERROR/.test(l))?.replace(/^psql:<stdin>:\d+: /, '') || (e || '').trim();
const lit = (v) => `$j$${JSON.stringify(v)}$j$`;
const cerrar09 = JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', '09-antivirus-adjuntos.json'), 'utf8'))
  .nodes.find((n) => n.name === 'Cerrar adjunto').parameters.query.trim().replace(/;\s*$/, '');

async function caso(db, etiqueta, { forward, veredicto }) {
  const mid = `repro531-${etiqueta}`;
  const e = Number(await db.valor(`SELECT email_id FROM mail.upsert_email(${lit({ provider: 'gmail', account: CUENTA, message_id: mid, subject: `Fake ${mid}`,
    from_addr: 'envios@proveedor.example.test', has_attachments: true, received_at: new Date().toISOString() })}::jsonb);`, 'mail_app'));
  await db.valor(`SELECT mail.register_attachments(${lit({ email_id: e, parts: 1, attachments: [{ part_index: 0, filename: 'fake.zip', size_bytes: 68,
    sha256: require('crypto').createHash('sha256').update(mid).digest('hex'), storage_path: `${mid}.bin` }] })}::jsonb);`, 'mail_app');
  if (forward) await db.valor(`INSERT INTO mail.actions (provider, account, email_id, action, payload, source, rule) VALUES ('gmail', '${CUENTA}', ${e}, 'forward', '{"to":["conta@empresa.example.test"]}', 'rule', 'qa-531');`);
  const id = Number(await db.valor(`SELECT id FROM mail.claim_attachments('pending', 'scanning', 50) c WHERE c.email_id = ${e};`, 'mail_app'));
  const p = { id, status: veredicto, av_engine: 'ClamAV 1.5.4/27800/Fake', ...(veredicto === 'infected' ? { av_signature: 'Eicar-Test-Signature' } : { reason: 'cifrado' }) };
  const r = await db.sql(`${cerrar09.replace(/\$1\b/g, `${lit(p)}::text`)};`, 'mail_app');
  const estado = await db.valor(`SELECT a.status || ' | alertas antivirus: ' || (SELECT count(*) FROM mail.notifications n WHERE n.email_id = a.email_id AND n.rule = 'antivirus')
    || ' | forward: ' || coalesce((SELECT x.status || '/' || x.attempts || '/' || coalesce(x.last_error, '-') FROM mail.actions x WHERE x.email_id = a.email_id), 'sin forward')
    FROM mail.attachments a WHERE a.id = ${id};`);
  return { r, estado };
}

(async () => {
  const t = Date.now();
  const bases = [];
  try {
    const con = await E.crearBase('qa531-repro', { migraciones: 'todas' });
    bases.push(con);
    const sin = await E.crearBase('qa531-repro-sin019', { migraciones: con.migraciones.filter((m) => !m.startsWith('019')) });
    bases.push(sin);
    for (const db of [con, sin]) await db.valor(`INSERT INTO mail.accounts (provider, address, kind) VALUES ('gmail', '${CUENTA}', 'personal');`);
    console.log(`base con la 019: ${con.migraciones.map((m) => m.slice(0, 3)).join(', ')}`);
    console.log(`base sin la 019: ${sin.migraciones.map((m) => m.slice(0, 3)).join(', ')}\n`);

    console.log('## Con la 019 (fusión de develop con #531): 09 "Cerrar adjunto" como mail_app');
    for (const v of ['infected', 'unscannable']) {
      const x = await caso(con, `con-fwd-${v}`, { forward: true, veredicto: v });
      ok(x.r.ok, `${v} en un correo CON forward pending: ${x.r.ok ? 'cierra' : err1(x.r.err)} -> ${x.estado}`, x.r.err);
      const y = await caso(con, `sin-fwd-${v}`, { forward: false, veredicto: v });
      ok(y.r.ok, `${v} en un correo SIN forward: ${y.r.ok ? 'cierra' : err1(y.r.err)} -> ${y.estado}`, y.r.err);
    }
    console.log('\n## Sin la 019 (develop actual): mismo caso');
    for (const v of ['infected', 'unscannable']) {
      const x = await caso(sin, `con-fwd-${v}`, { forward: true, veredicto: v });
      ok(x.r.ok, `${v} en un correo CON forward pending: ${x.r.ok ? 'cierra' : err1(x.r.err)} -> ${x.estado}`, x.r.err);
    }
  } catch (e) {
    fallos++;
    console.log(`FALLO ${e.stack || e.message}`);
  } finally {
    for (const b of bases) { const n = await E.borrarBase(b).catch(() => null); if (n) console.log(`      base ${n} borrada`); }
    console.log(`\nResultado: ${fallos === 0 ? 'ok' : `${fallos} fallos`} (${((Date.now() - t) / 1000).toFixed(1)} s)`);
    process.exitCode = fallos ? 1 : 0;
  }
})();
