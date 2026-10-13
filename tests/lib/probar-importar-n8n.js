#!/usr/bin/env node
// Prueba de la importación en bloque del n8n de prueba (#556): arrancarN8n importa credenciales y workflows y publica
// los de "publicar" con un solo docker exec (un import:credentials, un import:workflow --separate y la publicación en
// una transacción, como publish:workflow), deja lo mismo que el método anterior (uno-a-uno: una invocación de la CLI por archivo y por
// publish:workflow) y rechaza ids de workflow inválidos, archivos que no existen e ids de "publicar" ajenos antes de
// tomar turno. Compara las dos importaciones en dos bases clonadas de la plantilla (#465), comprueba que al devolver
// arrancarN8n el reconciliador de n8n ya ha registrado lo publicado (#718), y las columnas de todas las tablas de n8n que
// cambian al publicar con publish:workflow y con PUBLICAR_JS (#675). Solo datos fake.
// Uso: .\scripts\turno-prueba.ps1 -- node tests/lib/probar-importar-n8n.js [--salida <archivo.txt>]
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const E = require('./entorno-compartido');
const { sqlEstado } = require('./publicacion-n8n');

const RAIZ = path.resolve(__dirname, '..', '..');
const argumento = (n) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : null; };
const SALIDA = argumento('--salida');

let fallos = 0;
const lineas = [];
const log = (t = '') => { const l = String(t).split(RAIZ).join('<repo>'); lineas.push(l); console.log(l); };
const ok = (c, texto, detalle) => {
  if (!c) fallos++;
  log(`${c ? 'ok   ' : 'FALLO'} ${texto}${detalle !== undefined && detalle !== '' ? `: ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
};
const s = (ms) => (ms / 1000).toFixed(1);

// Workflow fake: su JSON trae active: true, pero no está en PUBLICAR, así que debe quedar sin publicar en los dos modos.
const WF = {
  id: 'mhPruebaImpor556', name: 'Prueba importar 556', active: true, settings: {},
  connections: { Inicio: { main: [[{ node: 'Consultar', type: 'main', index: 0 }]] } },
  nodes: [
    { id: 'p556-inicio', name: 'Inicio', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} },
    { id: 'p556-consulta', name: 'Consultar', type: 'n8n-nodes-base.postgres', typeVersion: 2.5, position: [240, 0],
      parameters: { operation: 'executeQuery', query: 'SELECT current_user AS usuario, count(*)::int AS cuentas FROM mail.accounts;', options: {} },
      credentials: { postgres: { id: 'mailhubPgRead001', name: 'Postgres mailhub (lectura)' } } },
  ],
};
const ARCHIVOS = ['02-normalizar-y-guardar.json', '03-reglas.json', '08-guardar-adjuntos.json', '09-antivirus-adjuntos.json',
  '10-extraer-contenido.json', '13-orquestador-lotes.json', '14-retencion-adjuntos.json', '90-prueba-sin-cuentas.json',
  '91-prueba-adjuntos.json', '92-cargar-correos-fake.json'];
const WORKFLOWS = [...ARCHIVOS, WF];
const PUBLICAR = ['mhNormalizarGua2', 'mhReglasCorreo03', 'mhAdjGuardar0008', 'mhAntivirusAdj09', 'mhExtraerConte10', 'mhOrquestaLote13'];

const SQL_WORKFLOWS = `SELECT w.id, w.name, w.active, w."activeVersionId" IS NOT NULL AS con_version_publicada,
  coalesce(w."activeVersionId" = w."versionId", false) AS publicada_la_actual,
  coalesce(p."publishedVersionId" = w."versionId", false) AS en_published_version, w."isArchived" AS archivado, sw.role AS rol
  FROM workflow_entity w LEFT JOIN workflow_published_version p ON p."workflowId" = w.id
  LEFT JOIN shared_workflow sw ON sw."workflowId" = w.id ORDER BY w.id`;
const SQL_CREDENCIALES = `SELECT c.id, c.name, c.type, sc.role AS rol FROM credentials_entity c
  LEFT JOIN shared_credentials sc ON sc."credentialsId" = c.id ORDER BY c.id`;

async function validaciones() {
  log('\n## Criterio 4: entradas invalidas, rechazadas antes de tomar turno');
  const falsa = { base: 't_falsa_556_000000', roles: {} };
  const casos = [
    ['un id de 15 caracteres', { workflows: [{ ...WF, id: 'mhCorto15carac1' }] }, /no son 16 caracteres/],
    ['un id con guion', { workflows: [{ ...WF, id: 'mh-Prueba-556-01' }] }, /no son 16 caracteres/],
    ['un archivo que no existe', { workflows: ['99-no-existe.json'] }, /no existe workflows\/99-no-existe\.json/],
    ['una ruta en vez de un nombre', { workflows: ['../package.json'] }, /no existe workflows/],
    ['un id repetido', { workflows: ['09-antivirus-adjuntos.json', { ...WF, id: 'mhAntivirusAdj09' }] }, /repetido/],
    ['un id de publicar que no se importa', { workflows: ['09-antivirus-adjuntos.json'], publicar: ['mhExtraerConte10'] }, /no esta entre los workflows/],
    ['un modo de importacion que no existe', { importacion: 'paralelo' }, /no existe/],
  ];
  for (const [texto, o, patron] of casos) {
    const t = Date.now();
    const error = await E.arrancarN8n({ base: falsa, ...o }).then(() => null, (e) => e.message);
    ok(error && patron.test(error) && Date.now() - t < 2000, `rechaza ${texto} en ${s(Date.now() - t)} s`, error || 'no fallo');
  }
}

async function importar(modo) {
  const db = await E.crearBase(`importar ${modo}`, { migraciones: [], log: (x) => log(`   ${x}`) });
  let n8n;
  try {
    n8n = await E.arrancarN8n({ base: db, workflows: WORKFLOWS, publicar: PUBLICAR, importacion: modo, log: (x) => log(`   ${x}`) });
    // Sin espera propia: arrancarN8n ya ha esperado al reconciliador, que es quien escribe workflow_published_version (#718).
    const estado = JSON.parse(String(await db.valor(sqlEstado(PUBLICAR))).trim().split('\n').pop());
    const pendientes = estado.filter((x) => !x.activa || x.publicada !== x.activa).map((x) => x.id);
    ok(!pendientes.length, `${modo}: al devolver arrancarN8n, los ${PUBLICAR.length} publicados ya estan en workflow_published_version`
      + ` (espero ${s(n8n.importacion.msEspera)} s al reconciliador)`, pendientes.join(', '));
    const activos = await n8n.exec(['n8n', 'list:workflow', '--active=true', '--onlyId'], { tiempo: 180000 });
    const e = await n8n.ejecutarWorkflow(WF.id);
    const fila = e.runData?.Consultar?.[0]?.data?.main?.[0]?.[0]?.json;
    const workflows = await db.filas(SQL_WORKFLOWS);
    const credenciales = await db.filas(SQL_CREDENCIALES);
    return {
      importacion: n8n.importacion, workflows, credenciales, fila, error: e.error, reader: db.roles.mail_reader.usuario,
      activosCli: activos.out.split('\n').map((x) => x.trim()).filter((x) => /^[A-Za-z0-9]{16}$/.test(x)).sort(),
    };
  } finally {
    if (n8n) await n8n.parar();
    await E.borrarBase(db);
  }
}

async function comparar() {
  log(`\n## Criterios 1 y 3: ${WORKFLOWS.length} workflows (${PUBLICAR.length} publicados) con los dos metodos, en dos bases clonadas`);
  const antes = await importar('uno-a-uno');
  const despues = await importar('bloque');
  const n = 1 + WORKFLOWS.length + PUBLICAR.length;
  ok(antes.importacion.cli === n, `uno-a-uno: ${antes.importacion.cli} arranques de la CLI de n8n (1 + ${WORKFLOWS.length} + ${PUBLICAR.length}) en ${s(antes.importacion.ms)} s`);
  ok(despues.importacion.execs === 1 && despues.importacion.cli === 2,
    `bloque: ${despues.importacion.execs} docker exec y ${despues.importacion.cli} arranques de la CLI en ${s(despues.importacion.ms)} s`);
  ok(despues.importacion.ms * 2 <= antes.importacion.ms, 'importar y publicar tarda como mucho la mitad',
    `${s(antes.importacion.ms)} s -> ${s(despues.importacion.ms)} s (${Math.round(100 - (100 * despues.importacion.ms) / antes.importacion.ms)} % menos)`);

  const esperados = [...WORKFLOWS.map((w) => (typeof w === 'string' ? JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', w), 'utf8')).id : w.id))].sort();
  for (const [modo, r] of [['uno-a-uno', antes], ['bloque', despues]]) {
    ok(JSON.stringify(r.workflows.map((w) => w.id)) === JSON.stringify(esperados), `${modo}: estan los ${esperados.length} workflows con sus ids de 16 caracteres`);
    const publicados = r.workflows.filter((w) => w.active && w.publicada_la_actual).map((w) => w.id).sort();
    ok(JSON.stringify(publicados) === JSON.stringify([...PUBLICAR].sort()), `${modo}: publicados justo los de publicar (la version actual)`, publicados.join(', '));
    ok(JSON.stringify(r.activosCli) === JSON.stringify([...PUBLICAR].sort()), `${modo}: n8n list:workflow --active=true da la misma lista`, r.activosCli.join(', '));
    const fake = r.workflows.find((w) => w.id === WF.id);
    ok(fake && !fake.active && !fake.con_version_publicada, `${modo}: el workflow fake con active: true en su JSON queda sin publicar`);
    ok(JSON.stringify(r.credenciales.map((c) => c.id)) === JSON.stringify(['mailhubPgApp0001', 'mailhubPgRead001']),
      `${modo}: credenciales fijas`, r.credenciales.map((c) => `${c.id} (${c.type}, ${c.rol})`).join(', '));
    ok(!r.error && r.fila?.usuario === r.reader, `${modo}: el workflow fake se ejecuta con mailhubPgRead001 (<base>_reader)`, r.error || JSON.stringify(r.fila));
  }
  const sinBase = (r) => JSON.stringify({ w: r.workflows, c: r.credenciales, a: r.activosCli });
  ok(sinBase(antes) === sinBase(despues), 'los dos metodos dejan las mismas filas de workflows, publicacion, credenciales y proyecto',
    sinBase(antes) === sinBase(despues) ? `${antes.workflows.length} workflows y ${antes.credenciales.length} credenciales` : `${sinBase(antes)}\n!=\n${sinBase(despues)}`);
}

// Todas las filas de todas las tablas de n8n (esquema public), con todas sus columnas.
const SQL_FOTO = `CREATE FUNCTION pg_temp.foto() RETURNS jsonb LANGUAGE plpgsql AS $f$
DECLARE r record; salida jsonb := '{}'; v jsonb;
BEGIN
  FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1 LOOP
    EXECUTE format('SELECT coalesce(jsonb_agg(to_jsonb(t)), ''[]'') FROM public.%I t', r.tablename) INTO v;
    salida := salida || jsonb_build_object(r.tablename, v);
  END LOOP;
  RETURN salida;
END $f$;
SELECT pg_temp.foto();`;
const claveFila = (f) => String(f.id ?? f.workflowId ?? f.versionId ?? f.key ?? JSON.stringify(f));
// { tabla: { clave: 'nueva' | 'borrada' | [columnas que cambian] } }
function cambios(a, b) {
  const res = {};
  for (const t of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const A = new Map((a[t] || []).map((f) => [claveFila(f), f]));
    const B = new Map((b[t] || []).map((f) => [claveFila(f), f]));
    for (const k of new Set([...A.keys(), ...B.keys()])) {
      let c;
      if (!A.has(k)) c = 'nueva';
      else if (!B.has(k)) c = 'borrada';
      else {
        c = [...new Set([...Object.keys(A.get(k)), ...Object.keys(B.get(k))])]
          .filter((col) => JSON.stringify(A.get(k)[col]) !== JSON.stringify(B.get(k)[col])).sort();
        if (!c.length) continue;
      }
      (res[t] ||= {})[k] = c;
    }
  }
  return res;
}
// Los cambios con las claves de fila sustituidas por su papel (manual, sin publicar...), para comparar CLI y SQL.
const ordenadas = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
const forma = (d, papeles) => JSON.stringify(ordenadas(Object.fromEntries(Object.entries(d).map(([t, filas]) => [t,
  ordenadas(Object.fromEntries(Object.entries(filas).map(([k, v]) => [papeles[k] || k, v])))]))));

const wfFake = (id, nombre) => ({
  id, name: nombre, active: false, settings: {}, connections: { Inicio: { main: [[{ node: 'Fijar', type: 'main', index: 0 }]] } },
  nodes: [
    { id: `${id}-i`, name: 'Inicio', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 0], parameters: {} },
    { id: `${id}-f`, name: 'Fijar', type: 'n8n-nodes-base.set', typeVersion: 3.4, position: [240, 0],
      parameters: { assignments: { assignments: [{ id: `${id}-a`, name: 'cuenta', value: 'fake@example.test', type: 'string' }] }, options: {} } },
  ],
});

async function columnas() {
  log('\n## Criterio 3: columnas que cambian al publicar con publish:workflow y con PUBLICAR_JS (#675)');
  const CLI = ['mhPub556Cli00001', 'mhPub556Cli00002'];
  const SQL = ['mhPub556Sql00001', 'mhPub556Sql00002'];
  const QUIETO = 'mhPub556Quieto01';
  const papeles = { [CLI[0]]: 'primero', [CLI[1]]: 'segundo', [SQL[0]]: 'primero', [SQL[1]]: 'segundo' };
  const db = await E.crearBase('importar columnas', { migraciones: [], log: (x) => log(`   ${x}`) });
  let n8n;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-556-'));
  try {
    // Sin el servicio de publicación, su reconciliador (cada 10 s) no escribe a la vez y el diff solo ve lo que hace cada método.
    n8n = await E.arrancarN8n({ base: db, workflows: [...CLI, ...SQL, QUIETO].map((id, i) => wfFake(id, `Prueba publicar 556 ${i + 1}`)),
      publicar: [], env: { N8N_USE_WORKFLOW_PUBLICATION_SERVICE: 'false' }, log: (x) => log(`   ${x}`) });
    const foto = async () => JSON.parse(await db.valor(SQL_FOTO));
    const f0 = await foto();
    for (const id of CLI) {
      const r = await n8n.exec(['n8n', 'publish:workflow', `--id=${id}`], { tiempo: 180000 });
      if (r.status !== 0) throw new Error(`publish:workflow ${id}: ${r.err || r.out}`);
    }
    const f1 = await foto();
    fs.writeFileSync(path.join(tmp, 'publicar.js'), E.PUBLICAR_JS);
    fs.writeFileSync(path.join(tmp, 'publicar.json'), JSON.stringify(SQL));
    const remoto = `/tmp/${path.basename(tmp)}`;
    if ((await n8n.copiar(tmp, remoto)).status !== 0) throw new Error('docker cp de PUBLICAR_JS');
    const r = await n8n.exec(['node', `${remoto}/publicar.js`, `${remoto}/publicar.json`]);
    ok(r.status === 0, 'PUBLICAR_JS publica los suyos', (r.out || r.err).trim());
    const f2 = await foto();
    const dCli = cambios(f0, f1);
    const dSql = cambios(f1, f2);
    log(`   CLI: ${JSON.stringify(dCli)}`);
    log(`   SQL: ${JSON.stringify(dSql)}`);
    const fCli = forma(dCli, papeles);
    const fSql = forma(dSql, papeles);
    ok(fCli === fSql, 'publish:workflow y PUBLICAR_JS cambian las mismas tablas, filas y columnas', `CLI ${fCli}\n SQL ${fSql}`);
    const cols = (d, id) => JSON.stringify(d.workflow_entity?.[id] || []);
    for (const id of [...CLI, ...SQL]) {
      const d = CLI.includes(id) ? dCli : dSql;
      ok(['active', 'activeVersionId', 'updatedAt'].every((c) => (d.workflow_entity?.[id] || []).includes(c)),
        `${id} (${CLI.includes(id) ? 'CLI' : 'SQL'}): cambian active, activeVersionId y updatedAt`, cols(d, id));
    }
    ok(!dCli.workflow_entity?.[QUIETO] && !dSql.workflow_entity?.[QUIETO], `${QUIETO}, sin publicar, no cambia con ninguno de los dos`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    if (n8n) await n8n.parar();
    await E.borrarBase(db);
  }
}

(async () => {
  const t0 = Date.now();
  log('# Prueba de la importacion en bloque del n8n de prueba (#556)');
  log(`# ${new Date().toISOString()} | rama ${RAIZ.split(path.sep).pop()}`);
  try {
    await validaciones();
    await comparar();
    await columnas();
  } catch (e) {
    ok(false, 'excepcion', e.stack || e.message);
  }
  log(`\nResultado: ${fallos ? `${fallos} fallos` : 'ok'} (${s(Date.now() - t0)} s)`);
  if (SALIDA) fs.writeFileSync(SALIDA, `${lineas.join('\n')}\n`, 'utf8');
  process.exit(fallos ? 1 : 0);
})();
