#!/usr/bin/env node
// Comprueba scripts/reglas-tema-remitente.ps1 (#960) contra una base de prueba con la migración 058 y correos
// sintéticos (example.test): crear, listar, pausar y activar; los conteos cuadran y la consola nunca muestra la
// dirección ni el dominio del remitente. Nunca toca el stack real (usa -Contenedor con el cliente de la prueba).
//   node tests/sql/probar-reglas-tema-ps1-058.js
'use strict';

const { spawnSync } = require('child_process');
const path = require('path');
const P = require('./base-prueba');

const RAIZ = path.resolve(__dirname, '..', '..');
let fallos = 0;
const ok = (cond, texto, detalle) => {
  if (!cond) fallos++;
  console.log(`${cond ? 'ok   ' : 'FALLO'} ${texto}${!cond && detalle ? ` -> ${detalle}` : ''}`);
};
const SECRETO = /maestra|boletin-magia|@/i;

(async () => {
  const pg = await P.prepararBase('reglas-tema-ps1-058', { migraciones: 'todas' });
  const script = (...args) => {
    const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(RAIZ, 'scripts', 'reglas-tema-remitente.ps1'),
      '-Contenedor', pg.contenedor, ...args], { encoding: 'utf8', windowsHide: true });
    return { status: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
  };
  try {
    pg.valor(`INSERT INTO mail.accounts (provider, address, kind) VALUES ('gmail', 'ps1.a@example.test', 'personal');
INSERT INTO mail.tema_catalogo (tema_id, nombre, version) VALUES ('magia', 'Magia', 'prueba'), ('otros', 'Otros', 'prueba');
INSERT INTO mail.emails (provider, account, message_id, from_addr, subject, body_text, received_at, ingested_at, labels, tags, raw)
SELECT 'gmail', 'ps1.a@example.test', 'p58-' || g, CASE WHEN g <= 4 THEN 'maestra@boletin-magia.example.test' ELSE 'otro@otro.example.test' END,
       'Asunto ' || g, 'Texto', now() - interval '3 days', now() - interval '3 days', ARRAY['INBOX','CATEGORY_PROMOTIONS'], ARRAY['promocion'], '{}'
  FROM generate_series(1, 6) g;
INSERT INTO mail.study_extractions (email_id, prompt_version, prefilter_version, status, motivo)
SELECT id, 'est-v4', 'pre-v1', 'descartado', 'sin_senal_amplio' FROM mail.emails;`);

    let r = script('-Crear', '-Remitente', 'Maestra@Boletin-Magia.example.test', '-Tema', 'magia');
    ok(r.status === 0, '-Crear termina bien', r.out);
    ok(/Regla \d+ activa \(remitente [0-9a-f]{8}, tema magia, etiqueta .*Lectura pendiente, todas las cuentas\)/.test(r.out), '-Crear: id, hash corto, tema y etiqueta', r.out);
    ok(/Temas: 4 correos con regla, 4 asignados/.test(r.out), '-Crear: 4 correos asignados a magia', r.out);
    ok(/4 descartados pasan a pendientes/.test(r.out), '-Crear: 4 correos pasan a pendientes de la guía', r.out);
    ok(/Etiquetas Gmail: 4 de 4 correos cambiaran/.test(r.out), '-Crear: 4 correos cambiarán de etiquetas en Gmail', r.out);
    ok(!SECRETO.test(r.out), '-Crear: la consola no muestra la dirección ni el dominio', r.out);
    ok(pg.valor("SELECT count(*) FROM mail.tema_asignaciones WHERE tema_id = 'magia' AND metodo = 'regla_remitente';") === '4', 'base: 4 filas magia/regla_remitente');

    r = script('-Listar');
    ok(r.status === 0 && /direccion/.test(r.out) && /magia/.test(r.out) && /activa/.test(r.out), '-Listar: tipo, tema y estado', r.out);
    ok(!SECRETO.test(r.out), '-Listar: sin dirección ni dominio', r.out);

    const id = pg.valor('SELECT id FROM mail.sender_topic_rules;');
    r = script('-Pausar', '-Id', id);
    ok(r.status === 0 && /pausada: 1/.test(r.out), '-Pausar: regla pausada', r.out);
    ok(pg.valor("SELECT count(*) FROM mail.tema_asignaciones WHERE metodo = 'regla_remitente';") === '0', '-Pausar: se quitan los temas por regla');
    r = script('-Activar', '-Id', id);
    ok(r.status === 0 && /activa: 1/.test(r.out) && /4 asignados/.test(r.out), '-Activar: vuelven los 4', r.out);
    ok(!SECRETO.test(r.out), '-Pausar/-Activar: sin dirección ni dominio', r.out);

    r = script('-Crear', '-Remitente', 'x@y.example.test', '-Tema', 'magia', '-Etiqueta', 'No existe');
    ok(r.status !== 0 && /ninguna etiqueta/.test(r.out), 'etiqueta inexistente: error claro', r.out);

    // Guía (scripts/guia-estudio.js): los correos con regla se reservan antes que pendientes más recientes sin regla.
    pg.valor(`INSERT INTO mail.emails (provider, account, message_id, from_addr, subject, body_text, received_at, labels, tags, raw)
SELECT 'gmail', 'ps1.a@example.test', 'p58-n' || g, 'nuevo@otro.example.test', 'Nuevo ' || g, 'Texto', now(), ARRAY['INBOX'], '{}', '{}' FROM generate_series(1, 3) g;
INSERT INTO mail.study_extractions (email_id, prompt_version, prefilter_version, status, motivo)
SELECT id, 'est-v4', 'pre-v1', 'pendiente', 'tema_amplio' FROM mail.emails WHERE message_id LIKE 'p58-n%';`);
    const G = require(path.join(RAIZ, 'scripts', 'guia-estudio.js'));
    G.configurar({ contenedor: pg.contenedor });
    const reglas = G.reglasTema();
    ok(reglas.size === 4 && [...reglas.values()].every((t) => t === 'magia'), 'guía: reglasTema da los 4 correos en magia', reglas.size);
    const reservados = G.reservar(4, [...reglas.keys()]).correos.map((c) => c.email_id);
    ok(reservados.length === 4 && reservados.every((x) => reglas.has(x)), 'guía: se reservan primero los 4 con regla (antes que 3 pendientes más recientes)', reservados.join(','));
    ok(G.reservar(4, []).correos.every((c) => !reglas.has(c.email_id)), 'guía: después, los demás');
  } finally {
    const { quedan } = await pg.retirar();
    ok(!quedan.length, 'la base y el cliente de la prueba se retiran', quedan.join('; '));
  }
  console.log(fallos ? `${fallos} FALLOS` : 'todo ok');
  process.exitCode = fallos ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
