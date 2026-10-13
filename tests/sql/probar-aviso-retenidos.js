#!/usr/bin/env node
// Prueba del aviso de reenvíos retenidos (#335, tarea #70): migración 010 y workflow 14 en un proyecto efímero
// (mailhub-prueba-335-<hex>) levantado desde el docker-compose.yml real, solo con postgres y n8n y sin puertos
// publicados. Siembra correos, adjuntos y forward fake (example.test) con fechas simuladas y ejecuta 14 con la CLI de
// n8n. Comprueba: una alerta con la cuenta y el correo, visible con la consulta de alertas_recientes (05) como
// mail_reader y sin el cuerpo ni los adjuntos; que no avisa de los retenidos hace menos de 1 h, los enviados, los de
// correos aptos, los de cuentas desactivadas ni los ya bloqueados; que no repite el aviso antes de 24 h; que 30
// retenidos dan una sola alerta con 20 correos listados; que ningún forward cambia; y que 90 sigue pasando sin que
// 14 avise de sus cuentas demo (desactivadas). Al terminar elimina
// contenedores, redes y volúmenes del proyecto.
// Uso (Windows, Docker Desktop): node tests/sql/probar-aviso-retenidos.js [--salida <archivo.txt>]
//   [--workflow-05 <05-servidor-mcp.json>]  consulta de alertas_recientes alternativa (p. ej. la de otra rama)
'use strict';

const { execFile, spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const RAIZ = path.resolve(__dirname, '..', '..');
const COMPOSE = path.join(RAIZ, 'docker-compose.yml');
const PROYECTO = `mailhub-prueba-335-${crypto.randomBytes(3).toString('hex')}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mailhub-prueba-335-'));
const ENV = path.join(TMP, 'prueba.env');
const OVERRIDE = path.join(TMP, 'sin-puertos.yml');
const C = { pg: `${PROYECTO}-postgres-1`, n8n: `${PROYECTO}-n8n-1` };
const ID14 = 'mhRetencionAdj14';
const NODO = 'Avisar reenvíos retenidos';
const W14 = JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', '14-retencion-adjuntos.json'), 'utf8'));
const MIGRACION = fs.readFileSync(path.join(RAIZ, 'sql', 'migrations', '010-aviso-reenvios-retenidos.sql'), 'utf8');
const CUENTA = 'fake.retenidos@example.test';
const CUENTA2 = 'fake.retenidos2@example.test';
const DESACTIVADA = 'fake.desactivada@example.test';
const CUERPO = 'CUERPO-PRIVADO-335';
const ADJUNTO = 'adjunto-privado-335.pdf';

const argumento = (nombre) => { const i = process.argv.indexOf(nombre); return i > 0 ? process.argv[i + 1] : null; };
const SALIDA = argumento('--salida');
const consulta05 = (archivo) => JSON.parse(fs.readFileSync(archivo, 'utf8').replace(/^\uFEFF/, ''))
  .nodes.find((n) => n.name === 'alertas_recientes').parameters.query;
const Q05 = consulta05(path.join(RAIZ, 'workflows', '05-servidor-mcp.json'));
const Q05_ALT = argumento('--workflow-05') ? consulta05(argumento('--workflow-05')) : null;

let fallos = 0;
const lineas = [];
function log(texto = '') {
  const limpio = String(texto).split(TMP).join('<tmp>').split(RAIZ).join('<repo>');
  lineas.push(limpio);
  console.log(limpio);
}
function ok(condicion, texto, detalle) {
  if (!condicion) fallos++;
  log(`${condicion ? 'ok   ' : 'FALLO'} ${texto}${detalle !== undefined && detalle !== '' ? `: ${String(detalle).trim().replace(/\n/g, '\n      ')}` : ''}`);
}
const segundos = (t) => ((Date.now() - t) / 1000).toFixed(1);

function ejecutar(cmd, args, { entrada, tiempo = 0 } = {}) {
  return new Promise((resolver) => {
    const hijo = execFile(cmd, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: tiempo, windowsHide: true },
      (error, stdout, stderr) => resolver({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, out: stdout || '', err: stderr || '' }));
    if (entrada !== undefined) hijo.stdin.end(entrada);
  });
}
const docker = (args, opciones) => ejecutar('docker', args, opciones);
const compose = (args, opciones) => docker(['compose', '--project-directory', RAIZ, '-f', COMPOSE, '-f', OVERRIDE,
  '--env-file', ENV, '-p', PROYECTO, ...args], opciones);

async function valor(texto, rol) {
  const r = await docker(['exec', '-i', C.pg, 'psql', '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-U', 'prueba', '-d', 'prueba'],
    { entrada: (rol ? `SET ROLE ${rol};\n` : '') + texto });
  if (r.status !== 0) throw new Error(`SQL (${rol || 'prueba'}): ${r.err}\n${texto}`);
  return r.out.trim();
}
const filas = async (texto, rol) => JSON.parse(await valor(`SELECT coalesce(json_agg(x), '[]') FROM (${texto}) x;`, rol));
async function falla(texto, rol) {
  try { await valor(texto, rol); return ''; } catch (error) { return String(error.message).split('\n')[0]; }
}

async function ejecutar14() {
  const r = await docker(['exec', '-e', 'N8N_RUNNERS_BROKER_PORT=5690', C.n8n, 'n8n', 'execute', `--id=${ID14}`, '--rawOutput'], { tiempo: 300000 });
  const i = r.out.indexOf('{');
  let datos = null;
  try { datos = i >= 0 ? JSON.parse(r.out.slice(i)) : null; } catch { datos = null; }
  const error = datos?.data?.resultData?.error?.message ?? (datos ? null : (r.err || r.out).trim().slice(-800));
  const salida = datos?.data?.resultData?.runData?.[NODO]?.[0]?.data?.main?.[0]?.[0]?.json?.aviso ?? null;
  return { error, aviso: typeof salida === 'string' ? JSON.parse(salida) : salida };
}

// Correo fake con un adjunto (sin veredicto, scanning o limpio) o sin adjuntos, y un forward en el estado y con la
// antigüedad pedidos. Solo existe en la base efímera de la prueba.
const AYUDANTE = `
CREATE FUNCTION public.prueba_correo(p_provider text, p_cuenta text, p_mid text, p_adjunto text, p_forward text, p_min int)
RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE v_email bigint; v_att bigint;
BEGIN
    INSERT INTO mail.emails (provider, account, message_id, subject, body_text, from_addr, has_attachments, received_at)
    VALUES (p_provider, p_cuenta, p_mid, 'Factura fake ' || p_mid, '${CUERPO} ' || p_mid, 'facturas@proveedor.example.test',
            p_adjunto IS NOT NULL, now() - make_interval(mins => p_min + 5))
    RETURNING id INTO v_email;
    IF p_adjunto IS NOT NULL THEN
        INSERT INTO mail.attachments (email_id, part_index, filename, declared_mime, size_bytes, sha256, status)
        VALUES (v_email, 0, '${ADJUNTO}', 'application/pdf', 1234, encode(sha256(convert_to(p_mid, 'UTF8')), 'hex'), 'pending')
        RETURNING id INTO v_att;
        IF p_adjunto IN ('scanning', 'clean') THEN UPDATE mail.attachments SET status = 'scanning' WHERE id = v_att; END IF;
        IF p_adjunto = 'clean' THEN UPDATE mail.attachments SET status = 'clean', av_scanned_at = now() WHERE id = v_att; END IF;
    END IF;
    INSERT INTO mail.actions (provider, account, email_id, action, payload, source, rule, status, attempts, last_error, created_at, updated_at)
    VALUES (p_provider, p_cuenta, v_email, 'forward', '{"to": "destino@example.test"}', 'rule', 'reenvio-prueba-335', p_forward,
            CASE p_forward WHEN 'error' THEN 99 WHEN 'done' THEN 1 ELSE 0 END,
            CASE WHEN p_forward = 'error' THEN 'bloqueado por antivirus' END,
            now() - make_interval(mins => p_min), now() - make_interval(mins => p_min));
    RETURN v_email;
END $$;
INSERT INTO mail.accounts (provider, address, kind, enabled) VALUES
    ('gmail', '${CUENTA}', 'personal', true), ('outlook', '${CUENTA2}', 'personal', true),
    ('gmail', '${DESACTIVADA}', 'personal', false);
`;
const correo = async (provider, cuenta, mid, adjunto, forward, min) =>
  Number(await valor(`SELECT public.prueba_correo('${provider}', '${cuenta}', '${mid}', ${adjunto ? `'${adjunto}'` : 'NULL'}, '${forward}', ${min});`));
const forwards = () => valor(`SELECT md5(coalesce(string_agg(concat_ws('|', id, status, attempts, last_error, result, executed_at, updated_at), ',' ORDER BY id), ''))
  || ' ' || count(*) FROM mail.actions;`);
const avisos = () => filas(`SELECT id, email_id, rule, message FROM mail.notifications ORDER BY id`);
const nuevas = (antes, despues) => despues.filter((n) => !antes.some((a) => a.id === n.id));

const E = {};
const pasos = {
  async preparar() {
    log(`# Prueba del aviso de reenvíos retenidos (#335, #70): proyecto ${PROYECTO}`);
    fs.writeFileSync(ENV, ['POSTGRES_USER=prueba', 'POSTGRES_PASSWORD=prueba-no-secreta', 'POSTGRES_DB=prueba',
      'MAIL_APP_PASSWORD=prueba-no-secreta-app', 'MAIL_READER_PASSWORD=prueba-no-secreta-reader',
      `N8N_ENCRYPTION_KEY=${'0'.repeat(32)}`, 'EXECUTIONS_DATA_SAVE_ON_SUCCESS=all', ''].join('\n'));
    fs.writeFileSync(OVERRIDE, 'services:\n  postgres:\n    ports: !reset []\n  n8n:\n    ports: !reset []\n');
    const config = await compose(['config', '--format', 'json']);
    const publicados = Object.entries(JSON.parse(config.out).services).filter(([, s]) => (s.ports || []).length).map(([n]) => n);
    ok(config.status === 0 && publicados.length === 0, 'proyecto sin puertos publicados', publicados.join(', '));
  },

  async estructura() {
    log('\n## workflows/14-retencion-adjuntos.json y sql/migrations/010-aviso-reenvios-retenidos.sql');
    ok(W14.id === ID14 && /^[A-Za-z0-9]{16}$/.test(W14.id) && W14.name === '14 Retención de adjuntos', `id ${W14.id} y nombre «${W14.name}»`);
    const horario = W14.nodes.find((n) => n.type === 'n8n-nodes-base.scheduleTrigger');
    const intervalo = horario?.parameters.rule.interval[0];
    const consulta = W14.nodes.find((n) => n.name === NODO);
    const creds = [...new Set(W14.nodes.flatMap((n) => Object.values(n.credentials || {}).map((c) => c.id)))];
    ok(intervalo?.field === 'hours' && intervalo?.hoursInterval === 1 && W14.connections[horario.name].main[0][0].node === NODO,
      'Schedule «Cada hora» conectado al aviso', JSON.stringify(intervalo));
    ok(/^SELECT mail\.alert_held_forwards\(60, 24, 20\) AS aviso;$/.test(consulta?.parameters.query) && JSON.stringify(creds) === '["mailhubPgApp0001"]',
      'llama a mail.alert_held_forwards(60, 24, 20) con la credencial fija mailhubPgApp0001', `${consulta?.parameters.query} ${creds}`);
    ok(!/UPDATE\s+mail\.actions|DELETE\s+FROM\s+mail\.actions|INSERT\s+INTO\s+mail\.actions/i.test(MIGRACION) && /mail\.attachments_safe\(a\.email_id\)/.test(MIGRACION),
      'la 010 no escribe en mail.actions y usa mail.attachments_safe por su nombre');
  },

  async levantar() {
    log('\n## Arranque (postgres y n8n)');
    const t = Date.now();
    const up = await compose(['up', '-d', '--wait', '--wait-timeout', '300', 'postgres', 'n8n'], { tiempo: 400000 });
    ok(up.status === 0, `stack efimero healthy en ${segundos(t)} s`, up.status === 0 ? '' : up.err.slice(-1500));
    if (up.status !== 0) throw new Error('no arranco');
  },

  async migrar() {
    log('\n## Migraciones con scripts/migrate.ps1 -Container');
    const r = await ejecutar('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(RAIZ, 'scripts', 'migrate.ps1'),
      '-Container', C.pg, '-NoBackup'], { tiempo: 180000 });
    const aplicadas = r.out.split('\n').filter((l) => l.startsWith('Aplicada')).map((l) => l.trim());
    ok(r.status === 0 && aplicadas.some((l) => l.includes('010-aviso-reenvios-retenidos')), 'migraciones del repo aplicadas, la 010 incluida',
      r.status ? r.out + r.err : aplicadas.join(', '));
    if (r.status !== 0) throw new Error('migrate.ps1');
  },

  async permisos() {
    log('\n## Permisos');
    const lector = await falla('SELECT count(*) FROM mail.held_forward_alerts;', 'mail_reader');
    const lectorFn = await falla('SELECT mail.alert_held_forwards(60, 24, 20);', 'mail_reader');
    ok(/permission denied/.test(lector) && /permission denied/.test(lectorFn), 'mail_reader no lee mail.held_forward_alerts ni ejecuta el aviso',
      `${lector} | ${lectorFn}`);
    const priv = await valor(`SELECT has_function_privilege('mail_app', 'mail.alert_held_forwards(int,int,int)', 'EXECUTE')
      || ' ' || has_table_privilege('mail_app', 'mail.held_forward_alerts', 'DELETE')
      || ' ' || has_function_privilege('public', 'mail.alert_held_forwards(int,int,int)', 'EXECUTE');`);
    ok(priv === 'true false false', 'mail_app ejecuta el aviso, no puede borrar avisos y PUBLIC no ejecuta la función', priv);
  },

  async prepararN8n() {
    log('\n## n8n: credencial de mail_app y workflow 14 del repo');
    const creds = path.join(TMP, 'creds.json');
    fs.writeFileSync(creds, JSON.stringify([{ id: 'mailhubPgApp0001', name: 'Postgres mailhub (escritura)', type: 'postgres',
      data: { host: 'postgres', port: 5432, database: 'prueba', user: 'mail_app', password: 'prueba-no-secreta-app', ssl: 'disable' } }]));
    await docker(['cp', creds, `${C.n8n}:/tmp/creds-335.json`]);
    let r = await docker(['exec', C.n8n, 'n8n', 'import:credentials', '--input=/tmp/creds-335.json']);
    ok(r.status === 0, 'credencial Postgres mailhub (escritura) importada', r.status ? r.err : '');
    await docker(['exec', C.n8n, 'rm', '-f', '/tmp/creds-335.json']);
    r = await docker(['exec', C.n8n, 'n8n', 'import:workflow', '--input=/import/workflows/14-retencion-adjuntos.json']);
    ok(r.status === 0, '14 importado del repo (se publica al final, para que el Schedule no corra a mitad de la prueba)', r.status ? r.err : '');
    if (r.status !== 0) throw new Error('import 14');
    const vacio = await ejecutar14();
    ok(!vacio.error && vacio.aviso?.held === 0 && (await avisos()).length === 0, 'sin reenvíos en la base, 14 termina sin alertas',
      vacio.error || JSON.stringify(vacio.aviso));
  },

  async criterios1y2() {
    log('\n## Criterios 1, 2 y 5: retenido de más de 1 h frente a los que no cuentan');
    await valor(AYUDANTE);
    E.a = await correo('gmail', CUENTA, 'mh335-a', 'pending', 'pending', 120);
    const otros = {
      'retenido hace 30 min': await correo('gmail', CUENTA, 'mh335-b', 'pending', 'pending', 30),
      'ya enviado (done)': await correo('gmail', CUENTA, 'mh335-c', 'scanning', 'done', 120),
      'correo apto (adjunto clean)': await correo('gmail', CUENTA, 'mh335-d', 'clean', 'pending', 120),
      'correo apto (sin adjuntos)': await correo('outlook', CUENTA2, 'mh335-d2', null, 'pending', 120),
      'cuenta desactivada': await correo('gmail', DESACTIVADA, 'mh335-e', 'pending', 'pending', 120),
      'ya bloqueado (error, attempts 99)': await correo('gmail', CUENTA, 'mh335-f', 'pending', 'error', 120),
    };
    log(`      sembrados: retenido 2 h = correo ${E.a}; ${Object.entries(otros).map(([k, v]) => `${k} = correo ${v}`).join('; ')}`);
    E.forwards = await forwards();
    const antes = await avisos();
    const r = await ejecutar14();
    const n = nuevas(antes, await avisos());
    const alerta = n[0];
    ok(!r.error && r.aviso?.held === 1 && n.length === 1 && alerta.rule === 'reenvios_retenidos' && Number(alerta.email_id) === E.a,
      `una alerta reenvios_retenidos del correo ${E.a} (salida de 14: ${JSON.stringify(r.aviso)})`, r.error || JSON.stringify(n));
    ok(alerta && alerta.message.includes(CUENTA) && alerta.message.includes(`correo ${E.a} `) && !alerta.message.includes(CUERPO) && !alerta.message.includes(ADJUNTO),
      'la alerta lleva la cuenta y el correo, sin el cuerpo ni el nombre del adjunto', alerta?.message);
    const otrosEnAlerta = Object.entries(otros).filter(([, id]) => alerta?.message.includes(`correo ${id} `)).map(([k]) => k);
    ok(otrosEnAlerta.length === 0, 'no avisa de: ' + Object.keys(otros).join(', '), otrosEnAlerta.join(', '));
    const mcp = await filas(Q05.replace(/;\s*$/, ''), 'mail_reader');
    const visible = mcp.find((x) => Number(x.id) === Number(alerta?.id));
    ok(visible && visible.account === CUENTA && Number(visible.email_id) === E.a,
      'alertas_recientes (consulta de workflows/05-servidor-mcp.json, como mail_reader) la muestra con la cuenta y el correo', JSON.stringify(visible));
    ok(await forwards() === E.forwards, 'ningún forward cambia (id, estado, intentos, error, resultado, fechas) ni hay acciones nuevas', E.forwards);
  },

  async criterio3() {
    log('\n## Criterio 3: no repite el aviso antes de 24 h');
    let antes = await avisos();
    let r = await ejecutar14();
    ok(!r.error && r.aviso?.held === 0 && nuevas(antes, await avisos()).length === 0, 'otra ejecución enseguida: ninguna alerta nueva', r.error || JSON.stringify(r.aviso));
    await valor(`UPDATE mail.held_forward_alerts SET alerted_at = now() - interval '23 hours';`);
    antes = await avisos();
    r = await ejecutar14();
    ok(!r.error && r.aviso?.held === 0 && nuevas(antes, await avisos()).length === 0, 'avisado hace 23 h: ninguna alerta nueva', r.error || JSON.stringify(r.aviso));
    E.g = await correo('outlook', CUENTA2, 'mh335-g', 'pending', 'pending', 90);
    E.forwards = await forwards();
    antes = await avisos();
    r = await ejecutar14();
    let n = nuevas(antes, await avisos());
    ok(!r.error && r.aviso?.held === 1 && n.length === 1 && Number(n[0].email_id) === E.g && !n[0].message.includes(`correo ${E.a} `),
      `un retenido nuevo (correo ${E.g}) se avisa solo; el del correo ${E.a} no se repite`, r.error || JSON.stringify(n));
    await valor(`UPDATE mail.held_forward_alerts h SET alerted_at = now() - interval '25 hours' FROM mail.actions a WHERE a.id = h.action_id AND a.email_id = ${E.a};`);
    antes = await avisos();
    r = await ejecutar14();
    n = nuevas(antes, await avisos());
    ok(!r.error && r.aviso?.held === 1 && n.length === 1 && Number(n[0].email_id) === E.a, `avisado hace 25 h y sigue retenido: se vuelve a avisar (correo ${E.a})`,
      r.error || JSON.stringify(n));
    ok(await forwards() === E.forwards, 'ningún forward cambia', E.forwards);
  },

  async criterio4() {
    log('\n## Criterio 4: 30 retenidos a la vez (antivirus caído) dan una sola alerta');
    for (let i = 1; i <= 30; i++) {
      await correo(i % 2 ? 'gmail' : 'outlook', i % 2 ? CUENTA : CUENTA2, `mh335-lote-${String(i).padStart(2, '0')}`, 'pending', 'pending', 70 + i);
    }
    E.forwards = await forwards();
    const antes = await avisos();
    let r = await ejecutar14();
    const n = nuevas(antes, await avisos());
    const m = n[0]?.message || '';
    const listados = m.split('\n').filter((l) => l.startsWith('- '));
    ok(!r.error && r.aviso?.held === 30 && r.aviso?.listed === 20 && n.length === 1 && n[0].email_id === null,
      `una sola alerta, sin correo concreto (email_id NULL), salida de 14: ${JSON.stringify(r.aviso)}`, r.error || JSON.stringify(n.map((x) => x.id)));
    ok(m.startsWith('30 reenvíos retenidos más de 1 h') && listados.length === 20 && m.trimEnd().endsWith('... y 10 más.')
      && listados.every((l) => l.includes(CUENTA) || l.includes(CUENTA2)) && !m.includes(CUERPO),
      'dice cuántos son, lista 20 correos con su cuenta y termina con «... y 10 más.»', m.split('\n').slice(0, 3).join('\n') + '\n...\n' + m.split('\n').slice(-2).join('\n'));
    const registrados = await valor(`SELECT count(*) FROM mail.held_forward_alerts h JOIN mail.emails e ON e.id = (SELECT email_id FROM mail.actions WHERE id = h.action_id)
      WHERE e.message_id LIKE 'mh335-lote-%';`);
    ok(registrados === '30', 'los 30 quedan anotados en mail.held_forward_alerts (también los 10 que no se listan)', registrados);
    const antes2 = await avisos();
    r = await ejecutar14();
    ok(!r.error && r.aviso?.held === 0 && nuevas(antes2, await avisos()).length === 0, 'otra ejecución: ninguna alerta nueva', r.error || JSON.stringify(r.aviso));
    const ver = async (consulta) => (await filas(consulta.replace(/;\s*$/, ''), 'mail_reader')).find((x) => Number(x.id) === Number(n[0]?.id));
    const enRepo = await ver(Q05);
    if (/LEFT JOIN mail\.emails/i.test(Q05)) {
      ok(enRepo && enRepo.account === null, 'alertas_recientes del repo (con LEFT JOIN, #199) muestra la alerta resumen con account null', JSON.stringify(enRepo));
    } else {
      ok(!enRepo, 'alertas_recientes del repo aún usa JOIN: la alerta resumen no sale hasta que se fusione #199 (PR #342); la cuenta y el correo van en el texto');
    }
    if (Q05_ALT) {
      const enAlt = await ver(Q05_ALT);
      ok(enAlt && enAlt.account === null && enAlt.message === m, 'con la consulta de --workflow-05 (LEFT JOIN de #342) la alerta resumen sale, con account null y el texto completo',
        JSON.stringify(enAlt)?.slice(0, 300));
    }
    ok(await forwards() === E.forwards, 'ningún forward cambia', E.forwards);
    const otras = await valor(`SELECT count(*) FROM mail.notifications WHERE rule <> 'reenvios_retenidos';`);
    ok(otras === '0', 'en toda la prueba 14 solo crea alertas reenvios_retenidos', otras);
  },

  async regresion90() {
    log('\n## 90 Prueba sin cuentas');
    const errores = [];
    for (const archivo of ['02-normalizar-y-guardar.json', '03-reglas.json', '90-prueba-sin-cuentas.json']) {
      const r = await docker(['exec', C.n8n, 'n8n', 'import:workflow', `--input=/import/workflows/${archivo}`]);
      if (r.status !== 0) errores.push(`${archivo}: ${r.err}`);
    }
    for (const id of ['mhNormalizarGua2', 'mhReglasCorreo03']) {
      const r = await docker(['exec', C.n8n, 'n8n', 'publish:workflow', `--id=${id}`]);
      if (r.status !== 0) errores.push(`${id}: ${r.err}`);
    }
    const r = await docker(['exec', '-e', 'N8N_RUNNERS_BROKER_PORT=5690', C.n8n, 'n8n', 'execute', '--id=mhPruebaSinCta90', '--rawOutput'], { tiempo: 300000 });
    const demo = await valor(`SELECT count(*) FROM mail.emails WHERE account LIKE 'demo.%@example.test';`);
    ok(errores.length === 0 && r.status === 0 && Number(demo) > 0, `90 sin errores: ${demo} correos de ejemplo guardados`, errores.join('\n') || (r.status ? r.err.slice(-800) : ''));
    await valor(`UPDATE mail.actions SET created_at = now() - interval '3 hours' WHERE account LIKE 'demo.%@example.test';`);
    const antes = await avisos();
    const a = await ejecutar14();
    ok(!a.error && a.aviso?.held === 0 && nuevas(antes, await avisos()).length === 0,
      '14 no avisa de las acciones de las cuentas demo de 90 (desactivadas), aunque tengan 3 h', a.error || JSON.stringify(a.aviso));
  },

  async publicar() {
    log('\n## Publicación de 14 (como en bootstrap.ps1)');
    const r = await docker(['exec', C.n8n, 'n8n', 'publish:workflow', `--id=${ID14}`]);
    const lista = await docker(['exec', C.n8n, 'n8n', 'list:workflow', '--active=true']);
    ok(r.status === 0 && lista.out.includes(ID14), '14 se publica con la CLI y queda activo', r.status ? r.err : lista.out.trim());
    // La lista esta en publicar-workflows.ps1 desde #367; antes, en bootstrap.ps1.
    const reglas = ['publicar-workflows.ps1', 'bootstrap.ps1'].find((s) => fs.existsSync(path.join(RAIZ, 'scripts', s)));
    const boot = fs.readFileSync(path.join(RAIZ, 'scripts', reglas), 'utf8');
    ok(/\$autoPublishIds = [^\n]*\n?[^\n]*'mhRetencionAdj14'/.test(boot), `${reglas} lo incluye en $autoPublishIds`);
  },
};

async function limpiar() {
  log('\n## Limpieza');
  const contenedores = (await docker(['ps', '-aq', '--filter', `name=${PROYECTO}`])).out.split('\n').filter(Boolean);
  const montados = new Set();
  for (const c of contenedores) {
    const r = await docker(['inspect', '-f', '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}', c]);
    for (const v of r.out.trim().split(/\s+/).filter(Boolean)) montados.add(v);
  }
  if (contenedores.length) await docker(['rm', '-f', '-v', ...contenedores]);
  const down = await compose(['down', '--remove-orphans', '--timeout', '10'], { tiempo: 300000 });
  const vols = (await docker(['volume', 'ls', '-q', '--filter', `label=com.docker.compose.project=${PROYECTO}`])).out.split('\n')
    .filter((v) => v.startsWith(`${PROYECTO}_`));
  for (const v of vols) await docker(['volume', 'rm', v]);
  const existentes = new Set((await docker(['volume', 'ls', '-q'])).out.split('\n').filter(Boolean));
  const anonimos = [...montados].filter((v) => !v.startsWith(`${PROYECTO}_`) && existentes.has(v));
  const quedan = [
    ...(await docker(['ps', '-a', '--format', '{{.Names}}', '--filter', `name=${PROYECTO}`])).out.split('\n'),
    ...(await docker(['volume', 'ls', '--format', '{{.Name}}', '--filter', `name=${PROYECTO}`])).out.split('\n'),
    ...(await docker(['network', 'ls', '--format', '{{.Name}}', '--filter', `name=${PROYECTO}`])).out.split('\n'),
    ...anonimos,
  ].filter(Boolean);
  ok(down.status === 0 && quedan.length === 0,
    `sin contenedores, redes ni volumenes de ${PROYECTO} (${vols.length} volumenes con nombre borrados; ${montados.size - vols.length} anonimos montados, ninguno queda)`,
    quedan.join(', '));
  fs.rmSync(TMP, { recursive: true, force: true });
}

async function main() {
  const t = Date.now();
  let interrumpido = false;
  process.on('SIGINT', () => { interrumpido = true; log('Interrumpido: limpiando...'); });
  try {
    for (const [nombre, paso] of Object.entries(pasos)) {
      if (interrumpido) break;
      try { await paso(); } catch (error) {
        ok(false, `paso ${nombre}`, error.stack || error);
        if (['preparar', 'levantar', 'migrar', 'prepararN8n'].includes(nombre)) break;
      }
    }
  } finally {
    await limpiar();
  }
  log(`\nResultado: ${fallos === 0 ? 'ok' : `${fallos} fallos`} (${segundos(t)} s)`);
  if (SALIDA) fs.writeFileSync(SALIDA, `${lineas.join('\n')}\n`, 'utf8');
  process.exit(fallos === 0 ? 0 : 1);
}

if (spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { encoding: 'utf8' }).status !== 0) {
  console.error('Docker no responde');
  process.exit(1);
}
main();
