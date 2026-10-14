#!/usr/bin/env node
// Prueba de sql/diagnostico-n8n.sql y su paso por scripts/diagnostico.ps1 (#755) en una base de tests/sql/base-prueba.js
// (por defecto, el Postgres compartido de mailhub-pruebas) sin la plantilla de n8n y con todas las migraciones:
//   1. sin tablas de n8n: una fila INFO;
//   2. con una public.workflow_entity minima (id, active, activeVersionId, nodes) y sin el 00: INFO "no importado";
//   3. el 00 del repo tal cual (dirección de ejemplo y sin credenciales): AVISO en la credencial y en _account;
//   4. variantes con credencial en uno o en los dos nodos, con una dirección configurada que coincide o no con
//      «04 · Por cuenta», con una expresión y publicado: cada fila con su estado;
// y en todas: la salida nunca trae la dirección configurada ni el nombre o el id de la credencial, diagnostico.ps1 sale
// con 0 (sin FALLO) y la huella de workflow_entity no cambia (solo lectura). Datos fake; nunca toca el stack real.
// Uso: scripts\turno-prueba.ps1 -- node tests/sql/probar-diagnostico-n8n.js [--efimero]
'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const P = require('./base-prueba');

const RAIZ = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(RAIZ, 'scripts', 'diagnostico.ps1');
const W00 = JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', '00-mailhub-gmail-completo.json'), 'utf8'));
const CONFIGURADA = 'buzon.propio755@correo-propio.mailhub';
const CRED = { id: 'credFake755Gmail', name: 'Gmail fake 755' };
let fallos = 0;

function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  console.log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${!condicion && detalle ? `\n      ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}
const lit = (o) => `$j$${JSON.stringify(o)}$j$`;

function diagnostico(pg) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-Container', pg.contenedor, '-Plano'],
    { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout: 120000 });
  const out = r.stdout || '';
  const filas = out.split(/\r?\n/).filter((l) => l.split('|').length === 5).map((l) => {
    const [seccion, comprobacion, valor, estado, ver] = l.split('|');
    return { seccion, comprobacion, valor, estado, ver };
  });
  return { status: r.status, out: `${out}${r.stderr || ''}`, n8n: filas.filter((f) => f.seccion === 'n8n') };
}
const texto = (fs_) => fs_.map((f) => `${f.comprobacion} | ${f.valor} | ${f.estado}`).join('\n');
const fila = (d, patron) => d.n8n.find((f) => patron.test(f.comprobacion));

// Variante del 00: credencial en los nodos indicados, _account y salida de «04 · Por cuenta».
function variante({ credEn = [], cuenta, salida }) {
  const w = JSON.parse(JSON.stringify(W00));
  for (const n of w.nodes) {
    if (credEn.includes(n.name)) n.credentials = { gmailOAuth2: CRED };
    if (cuenta !== undefined && n.name === 'Cuenta: Gmail') n.parameters.assignments.assignments.find((a) => a.name === '_account').value = cuenta;
    if (salida !== undefined && n.name === '04 · Por cuenta') {
      const v = n.parameters.rules.values.find((x) => x.outputKey !== 'invalida');
      v.outputKey = salida;
      v.conditions.conditions[0].rightValue = salida;
    }
  }
  return w.nodes;
}

function comun(d, contexto) {
  ok(d.status === 0, `${contexto}: diagnostico.ps1 sale con 0 (ningun FALLO)`, `status ${d.status}\n${d.out.slice(-1500)}`);
  ok(!d.out.includes(CONFIGURADA) && !d.out.includes('buzon.propio755') && !d.out.includes(CRED.id) && !d.out.includes(CRED.name),
    `${contexto}: sin la direccion configurada ni el nombre o el id de la credencial`);
  ok(d.n8n.every((f) => ['OK', 'AVISO', 'INFO'].includes(f.estado)), `${contexto}: filas n8n solo OK, AVISO o INFO`, texto(d.n8n));
}

(async () => {
  const sql = fs.readFileSync(path.join(RAIZ, 'sql', 'diagnostico-n8n.sql'), 'utf8');
  console.log('\n## sql/diagnostico-n8n.sql en el repo');
  ok(!/[^\x00-\x7F]/.test(sql), 'solo ASCII (se pasa por stdin)');
  ok(/^BEGIN TRANSACTION READ ONLY;$/m.test(sql) && /\nROLLBACK;\s*$/.test(sql), 'una transaccion READ ONLY que acaba en ROLLBACK');
  const codigo = sql.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
  ok(!/\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE|GRANT|COPY)\b/i.test(codigo), 'ninguna sentencia de escritura ni DDL');

  console.log('\n## Base de prueba sin plantilla de n8n, con todas las migraciones');
  const pg = await P.prepararBase('diag-n8n-755', { migraciones: 'todas', plantillaN8n: false, log: (x) => console.log(`      ${x}`) });
  try {
    let d = diagnostico(pg);
    comun(d, 'sin tablas de n8n');
    ok(d.n8n.length === 1 && d.n8n[0].estado === 'INFO' && /sin tablas de n8n/.test(d.n8n[0].valor), 'sin tablas de n8n: una fila INFO', texto(d.n8n));

    pg.valor('CREATE TABLE public.workflow_entity (id varchar(36) PRIMARY KEY, active boolean NOT NULL DEFAULT false, "activeVersionId" varchar(36), nodes json NOT NULL);');
    d = diagnostico(pg);
    comun(d, 'sin el 00');
    ok(d.n8n.length === 1 && d.n8n[0].estado === 'INFO' && d.n8n[0].valor === 'no importado', 'sin el 00: INFO no importado', texto(d.n8n));

    const poner = (nodos, { publicado = false } = {}) => pg.valor(`DELETE FROM public.workflow_entity;
INSERT INTO public.workflow_entity (id, active, "activeVersionId", nodes) VALUES ('mhGmailCompleto0', ${publicado}, ${publicado ? "'v1'" : 'NULL'}, ${lit(nodos)}::json);`);
    const huella = () => pg.valor("SELECT md5(string_agg(id || active::text || coalesce(\"activeVersionId\", '') || nodes::text, ',')) FROM public.workflow_entity;");

    poner(W00.nodes);
    const antes = huella();
    d = diagnostico(pg);
    comun(d, '00 del repo');
    ok(fila(d, /publicado$/)?.valor === 'importado, sin publicar' && fila(d, /publicado$/)?.estado === 'INFO', '00 del repo: INFO importado, sin publicar', texto(d.n8n));
    ok(fila(d, /credencial/)?.estado === 'AVISO' && fila(d, /credencial/)?.valor === 'sin credencial en: Gmail, 04 HTTP Gmail, Historico Listar pagina, Historico Obtener mensaje',
      '00 del repo: AVISO sin credencial en Gmail, 04 HTTP Gmail ni los dos nodos del historico (#759)', texto(d.n8n));
    ok(fila(d, /_account/)?.estado === 'AVISO' && /^de ejemplo \(@example\.test\)/.test(fila(d, /_account/)?.valor ?? ''),
      '00 del repo: AVISO _account de ejemplo (@example.test)', texto(d.n8n));
    ok(huella() === antes, 'workflow_entity no cambia (solo lectura)');

    poner(variante({ credEn: ['Gmail'] }));
    d = diagnostico(pg);
    comun(d, 'credencial solo en Gmail');
    ok(fila(d, /credencial/)?.estado === 'AVISO' && fila(d, /credencial/)?.valor === 'sin credencial en: 04 HTTP Gmail, Historico Listar pagina, Historico Obtener mensaje',
      'credencial solo en el trigger: AVISO sin credencial en 04 HTTP Gmail ni en el historico (el caso del 00 importado sin tocar el nodo HTTP)', texto(d.n8n));

    poner(variante({ credEn: ['Gmail', '04 · HTTP: Gmail'], cuenta: CONFIGURADA, salida: CONFIGURADA }));
    d = diagnostico(pg);
    comun(d, 'sin credencial en el historico');
    ok(fila(d, /credencial/)?.estado === 'AVISO' && fila(d, /credencial/)?.valor === 'sin credencial en: Historico Listar pagina, Historico Obtener mensaje',
      'credencial en Gmail y 04 pero no en el historico: AVISO (#759)', texto(d.n8n));
    poner(W00.nodes.filter((x) => !x.name.startsWith('Hist')).map((x) => (['Gmail', '04 · HTTP: Gmail'].includes(x.name) ? { ...x, credentials: { gmailOAuth2: CRED } } : x)));
    d = diagnostico(pg);
    ok(fila(d, /credencial/)?.estado === 'OK' && fila(d, /credencial/)?.valor === 'todas con credencial',
      'un 00 importado antes de #759 (sin nodos del historico) con las dos credenciales: OK', texto(d.n8n));

    poner(variante({ credEn: ['Gmail', '04 · HTTP: Gmail', 'Histórico · Listar página', 'Histórico · Obtener mensaje'], cuenta: CONFIGURADA, salida: CONFIGURADA }), { publicado: true });
    d = diagnostico(pg);
    comun(d, 'configurado y publicado');
    ok(fila(d, /publicado$/)?.valor === 'publicado', 'configurado: INFO publicado', texto(d.n8n));
    ok(fila(d, /credencial/)?.estado === 'OK' && fila(d, /credencial/)?.valor === 'todas con credencial', 'configurado: OK todas con credencial', texto(d.n8n));
    ok(fila(d, /_account/)?.estado === 'OK' && fila(d, /_account/)?.valor === 'configurada y con su salida en 04 Por cuenta',
      'configurado: OK _account con su salida en 04 Por cuenta', texto(d.n8n));

    poner(variante({ credEn: ['Gmail', '04 · HTTP: Gmail'], cuenta: CONFIGURADA }));
    d = diagnostico(pg);
    comun(d, 'salida de 04 sin cambiar');
    ok(fila(d, /_account/)?.estado === 'AVISO' && /^configurada, pero 04 Por cuenta no tiene/.test(fila(d, /_account/)?.valor ?? ''),
      'cuenta configurada pero 04 · Por cuenta con la de ejemplo: AVISO', texto(d.n8n));

    poner(variante({ cuenta: '={{ $json.cuenta }}' }));
    d = diagnostico(pg);
    comun(d, 'expresion');
    ok(fila(d, /_account/)?.estado === 'INFO' && /expresion/.test(fila(d, /_account/)?.valor ?? ''), '_account con una expresion: INFO, no se comprueba', texto(d.n8n));

    poner(variante({ cuenta: '' }));
    d = diagnostico(pg);
    comun(d, 'sin direccion');
    ok(fila(d, /_account/)?.estado === 'AVISO' && fila(d, /_account/)?.valor === 'sin direccion', '_account vacio: AVISO sin direccion', texto(d.n8n));
  } catch (e) {
    ok(false, e.message.split('\n')[0], e.stack);
  } finally {
    const { quedan } = await pg.retirar();
    ok(!quedan.length, 'sin restos (contenedor cliente, base y roles)', quedan.join(', '));
  }
  console.log(`\n${fallos ? `${fallos} FALLO(S)` : 'Todo correcto'}`);
  process.exitCode = fallos ? 1 : 0;
})();
