#!/usr/bin/env node
// Prueba scripts/reglas-modo.ps1 (#670) en Windows PowerShell 5.1 sobre una base de tests/sql/base-prueba.js (por
// defecto, el Postgres compartido de mailhub-pruebas), con datos fake example.test:
//   1. -Informe termina sin error (#754: el separador -F " | " perdia las comillas al pasar por sh -c) y saca las tres
//      secciones con las columnas separadas por " | ", con los conteos de las filas fake de mail.rule_log;
//   2. sin parametros, -Simulacro y -Pausar consultan y cambian el modo como antes.
// Nunca toca el stack real.
// Uso: scripts\turno-prueba.ps1 -- node tests/sql/probar-reglas-modo.js [--efimero]
'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const P = require('./base-prueba');

const RAIZ = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(RAIZ, 'scripts', 'reglas-modo.ps1');
const CTA = { gmail: 'fake.gmail754@example.test', outlook: 'fake.outlook754@example.test' };
const ASUNTO = 'ASUNTO-FAKE-754 que no debe salir en el informe';
let fallos = 0;

function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  console.log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}
const lit = (o) => `$j$${JSON.stringify(o)}$j$`;

function reglasModo(pg, ...args) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-Container', pg.contenedor, ...args],
    { encoding: 'utf8', windowsHide: true, timeout: 120000 });
  return { status: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}

function estatico() {
  console.log('\n## reglas-modo.ps1 en el repo');
  const ps1 = fs.readFileSync(SCRIPT, 'utf8');
  const codigo = ps1.split(/\r?\n/).filter((l) => !l.trim().startsWith('#')).join('\n');
  ok(!/-F\s*["']/.test(codigo) && /\\pset fieldsep ' \| '/.test(codigo) && /"@ '-A' \| Write-Host/.test(codigo),
    'el separador del informe va en el SQL (\\pset fieldsep), no en la linea de sh -c');
  ok(!/[^\x00-\x7F]/.test(ps1), 'el script es solo ASCII (PowerShell 5.1)');
}

function sembrar(pg) {
  let n = 0;
  const correo = (cuenta, provider, dominio) => {
    n++;
    return Number(pg.valor(`SELECT email_id FROM mail.upsert_email(${lit({ provider, account: cuenta, account_kind: 'personal',
      message_id: `rm754-${n}@example.test`, subject: `${ASUNTO} ${n}`, from_addr: `avisos@${dominio}`, body_text: 'cuerpo fake',
      has_attachments: false, received_at: new Date(Date.now() - 3600000).toISOString() })}::jsonb);`, 'mail_app'));
  };
  const filas = [
    [correo(CTA.gmail, 'gmail', 'banco.example.test'), 'gmail', CTA.gmail, 'banco', 'simulacro', '[{"type":"add_labels"}]'],
    [correo(CTA.gmail, 'gmail', 'banco.example.test'), 'gmail', CTA.gmail, 'banco', 'simulacro', '[]'],
    [correo(CTA.outlook, 'outlook', 'tienda.example.test'), 'outlook', CTA.outlook, 'promociones', 'activo', '[{"type":"add_labels"},{"type":"mark_read"}]'],
  ];
  pg.valor(`INSERT INTO mail.rule_log (email_id, provider, account, rule, mode, batch, batch_size, actions) VALUES
${filas.map(([id, p, c, r, m, a]) => `(${id}, '${p}', '${c}', '${r}', '${m}', 'lote-754', 3, '${a}'::jsonb)`).join(',\n')};`);
}

(async () => {
  estatico();
  console.log('\n## Base de prueba con todas las migraciones');
  const pg = await P.prepararBase('reglas-modo-754', { migraciones: 'todas', log: (x) => console.log(`      ${x}`) });
  try {
    sembrar(pg);

    console.log('\n## -Informe en PowerShell 5.1 (#754)');
    const inf = reglasModo(pg, '-Informe');
    ok(inf.status === 0, '-Informe termina con codigo 0', `status ${inf.status}\n${inf.out}`);
    ok(!/option requires an argument/.test(inf.out), 'sin "psql: option requires an argument: F"', inf.out);
    ok(!/Field separator/i.test(inf.out), 'el \\pset no escribe nada (psql -q)', inf.out);
    const secciones = ['== Correos por regla, cuenta y modo', '== Dominios de remitente por regla', '== Freno:'];
    ok(secciones.every((s) => inf.out.includes(s)), 'salen las tres secciones del informe', inf.out);
    const lineas = inf.out.split(/\r?\n/);
    ok(lineas.includes('regla | cuenta | modo | correos | con_acciones | acciones | desde | hasta'),
      'cabecera de la primera seccion con las columnas separadas por " | "', inf.out);
    const banco = lineas.find((l) => l.startsWith(`banco | ${CTA.gmail} | simulacro | `));
    ok(!!banco && /^banco \| \S+ \| simulacro \| 2 \| 1 \| 1 \| \d{4}-\d{2}-\d{2} \| \d{4}-\d{2}-\d{2}$/.test(banco),
      'banco en simulacro: 2 correos, 1 con acciones, 1 accion', banco || inf.out);
    const promo = lineas.find((l) => l.startsWith(`promociones | ${CTA.outlook} | activo | `));
    ok(!!promo && /\| 1 \| 1 \| 2 \|/.test(promo), 'promociones en activo: 1 correo, 1 con acciones, 2 acciones', promo || inf.out);
    ok(lineas.includes('banco | banco.example.test | 2') && lineas.includes('promociones | tienda.example.test | 1'),
      'dominios de remitente por regla con sus conteos', inf.out);
    ok(!inf.out.includes('ASUNTO-FAKE-754') && !inf.out.includes('cuerpo fake') && !inf.out.includes('avisos@'),
      'sin asuntos, cuerpos ni direcciones de remitente', inf.out);

    console.log('\n## Sin regresion: estado, -Simulacro y -Pausar');
    const est = reglasModo(pg);
    ok(est.status === 0 && /Reglas de 03: activas/.test(est.out), 'sin parametros: activas (sin fila rules_mode)', est.out);
    const sim = reglasModo(pg, '-Simulacro', '-Dias', '2');
    ok(sim.status === 0 && /Reglas de 03: SIMULACRO hasta/.test(sim.out), '-Simulacro -Dias 2: SIMULACRO', sim.out);
    ok(pg.valor("SELECT value FROM mail.settings WHERE key = 'rules_mode';") === 'simulacro', 'rules_mode = simulacro en mail.settings');
    const pau = reglasModo(pg, '-Pausar');
    ok(pau.status === 0 && /Reglas de 03: PAUSADAS/.test(pau.out), '-Pausar: PAUSADAS', pau.out);
    ok(pg.valor('SELECT mail.rules_mode();') === 'pausado', 'mail.rules_mode() = pausado');
    const inf2 = reglasModo(pg, '-Informe', '-Dias', '1');
    ok(inf2.status === 0 && /Reglas de 03: PAUSADAS/.test(inf2.out) && inf2.out.includes('== Freno:'), '-Informe con las reglas pausadas', inf2.out);
  } catch (e) {
    ok(false, e.message.split('\n')[0], e.stack);
  } finally {
    const { quedan } = await pg.retirar();
    ok(!quedan.length, 'sin restos (contenedor cliente, base y roles)', quedan.join(', '));
  }
  console.log(`\n${fallos ? `${fallos} FALLO(S)` : 'Todo correcto'}`);
  process.exitCode = fallos ? 1 : 0;
})();
