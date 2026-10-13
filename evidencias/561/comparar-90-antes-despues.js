// Uso: node tests/lib/turnos.js ejecutar --agente <agente> -- node evidencias/561/comparar-90-antes-despues.js
// #561: ejecuta el 90 de develop 3cce37c (antes de #561) y el de esta rama sobre la misma base t_<id> del Postgres
// compartido de mailhub-pruebas, con un n8n de prueba (02 y 03 de la rama, publicados), y compara correos, etiquetas,
// acciones, notificaciones y cuentas. Entre una ejecución y otra vacía las tablas de correo de su propia base.
// Normaliza ids y fechas; la única diferencia esperada es @news.example -> @news.example.test.
'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const E = require('../../tests/lib/entorno-compartido');

const RAIZ = path.resolve(__dirname, '..', '..');
const ID90 = 'mhPruebaSinCta90';
let fallos = 0;
function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  console.log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}

const FECHA = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}(?::?\d{2})?)?/g;
const limpiar = (fila) => {
  const f = { ...fila };
  for (const k of Object.keys(f)) if (k === 'id' || (/_id$/.test(k) && !/message_id$/.test(k)) || /_at$/.test(k)) delete f[k];
  return JSON.parse(JSON.stringify(f).replace(FECHA, '<fecha>'));
};

async function foto(db) {
  const q = async (sql) => (await db.filas(sql)).map((x) => limpiar(x.f));
  return {
    correos: await q('SELECT to_jsonb(e) AS f FROM mail.emails e ORDER BY e.provider, e.account, e.message_id'),
    acciones: await q(`SELECT jsonb_build_object('correo', e.message_id) || to_jsonb(x) AS f FROM mail.actions x
      JOIN mail.emails e ON e.id = x.email_id ORDER BY e.message_id, x.action, x.id`),
    notificaciones: await q(`SELECT jsonb_build_object('correo', e.message_id) || to_jsonb(n) AS f FROM mail.notifications n
      LEFT JOIN mail.emails e ON e.id = n.email_id ORDER BY e.message_id, n.rule, n.id`),
    cuentas: await q('SELECT to_jsonb(a) AS f FROM mail.accounts a ORDER BY a.address'),
  };
}

const resumen = (f) => `${f.correos.length} correos, ${f.acciones.length} acciones, ${f.notificaciones.length} notificaciones, ${f.cuentas.length} cuentas`;

async function main() {
  const antes = spawnSync('git', ['show', '3cce37c:workflows/90-prueba-sin-cuentas.json'], { cwd: RAIZ, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (antes.status !== 0) throw new Error(`git show: ${antes.stderr}`);
  const versiones = [
    ['develop 3cce37c', JSON.parse(antes.stdout)],
    ['rama #561', JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', '90-prueba-sin-cuentas.json'), 'utf8'))],
  ];
  const [a, b] = versiones.map((v) => v[1]);
  ok(a.id === ID90 && b.id === ID90 && a.name === b.name, `mismo id (${b.id}) y nombre (${b.name})`);
  const forma = (wf) => JSON.stringify({ nodos: wf.nodes.map((n) => [n.id, n.name, n.type, n.typeVersion]), conexiones: wf.connections });
  ok(forma(a) === forma(b), `mismos nodos (${b.nodes.map((n) => n.name).join(', ')}) y conexiones`);
  const sinDominio = (wf) => JSON.stringify(wf).replace(/@news\.example\.test/g, '@news.example');
  ok(sinDominio(a) === sinDominio(b), 'el JSON solo cambia en @news.example -> @news.example.test');

  const db = await E.crearBase('noventa-561', { migraciones: 'todas', log: (t) => console.log(`      ${t}`) });
  let n8n = null;
  try {
    n8n = await E.arrancarN8n({ base: db, workflows: ['02-normalizar-y-guardar.json', '03-reglas.json'], publicar: ['mhNormalizarGua2', 'mhReglasCorreo03'],
      agente: process.env.MAILHUB_AGENTE || 'desarrollador-5', log: (t) => console.log(`      ${t}`) });
    const fotos = [];
    for (const [nombre, wf] of versiones) {
      console.log(`\n## 90 de ${nombre}`);
      await db.valor('TRUNCATE mail.accounts, mail.emails RESTART IDENTITY CASCADE;');
      await n8n.importarWorkflow(wf);
      const r = await n8n.ejecutarWorkflow(ID90, { tiempo: 300000 });
      const f = await foto(db);
      fotos.push(f);
      ok(!r.error && f.correos.length > 0, `se ejecuta sin errores en ${(r.ms / 1000).toFixed(1)} s: ${resumen(f)}`, r.error);
      for (const c of f.correos) {
        console.log(`      ${c.account} | ${c.message_id} | ${c.subject} | de ${c.from_addr} | etiquetas ${JSON.stringify(c.labels ?? c.tags ?? null)}`);
      }
      for (const x of f.acciones) console.log(`      accion ${x.correo}: ${x.action}=${x.status}`);
      for (const x of f.notificaciones) console.log(`      notificacion ${x.correo}: ${x.rule}`);
      for (const x of f.cuentas) console.log(`      cuenta ${x.address}: ${JSON.stringify(Object.fromEntries(Object.entries(x).filter(([k]) => k !== 'address')))}`);
    }
    console.log('\n## Comparación');
    const [fa, fb] = fotos;
    for (const parte of ['acciones', 'notificaciones', 'cuentas']) {
      ok(JSON.stringify(fa[parte]) === JSON.stringify(fb[parte]), `${parte}: idénticas (${fb[parte].length})`, `${JSON.stringify(fa[parte])}\n${JSON.stringify(fb[parte])}`);
    }
    const correos = (f) => JSON.stringify(f.correos).replace(/@news\.example\.test/g, '@news.example');
    ok(correos(fa) === correos(fb), `correos (cuenta, message_id, asunto, etiquetas y el resto de columnas): idénticos salvo el dominio del boletín (${fb.correos.length})`,
      `${JSON.stringify(fa.correos)}\n${JSON.stringify(fb.correos)}`);
    const boletin = fb.correos.find((c) => /news\.example\.test/.test(c.from_addr || ''));
    ok(boletin && JSON.stringify(fb.correos).includes('demo-2@news.example.test') && !/@news\.example(?![.\w])/.test(JSON.stringify(fb)),
      `con la rama, el boletín es de ${boletin?.from_addr} y ya no queda ningún @news.example`);
  } finally {
    const n8nParado = n8n ? await n8n.parar() : true;
    await E.borrarBase(db);
    const r = spawnSync('docker', ['exec', E.contenedor('postgres'), 'psql', '-X', '-At', '-U', 'prueba', '-d', 'postgres', '-c',
      `SELECT (SELECT count(*) FROM pg_database WHERE datname = '${db.base}') + (SELECT count(*) FROM pg_roles WHERE rolname LIKE '${db.base}\\_%');`],
      { encoding: 'utf8' });
    const contenedor = n8n ? spawnSync('docker', ['ps', '-aq', '--filter', `name=^${n8n.contenedor}$`], { encoding: 'utf8' }).stdout.trim() : '';
    ok(n8nParado && r.status === 0 && r.stdout.trim() === '0' && !contenedor, `sin restos: ni la base ${db.base}, ni sus roles, ni el n8n de la prueba`,
      `${r.stdout}${r.stderr} ${contenedor}`);
  }
}

main().catch((e) => { fallos++; console.log(`FALLO ${e.stack || e.message}`); })
  .finally(() => { console.log(`\nResultado: ${fallos === 0 ? 'ok' : `${fallos} fallos`}`); process.exitCode = fallos ? 1 : 0; });
