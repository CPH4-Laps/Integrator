#!/usr/bin/env node
// Comprueba la migración 063 (#976) y el contenedor ml de punta a punta: rol mail_ml de mínimo privilegio, tablas y
// funciones del clasificador, entrenar / predecir --sombra / exportar-dudosos / importar-etiquetas / actualizar /
// evaluar / modelos / activar, las funciones del panel y el deshacer. Base efímera del entorno compartido con init.sql y
// todas las migraciones, una cuenta y 150 correos inventados (example.test) con embeddings sintéticos. Nunca toca el
// stack real ni Ollama. Necesita la imagen mailhub-ml:0.1.0 (.\scripts\ml.ps1 -Construir).
//   node tests/sql/probar-ml-063.js
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const E = require(path.join(__dirname, '..', 'lib', 'entorno-compartido'));

const RAIZ = path.resolve(__dirname, '..', '..');
const IMAGEN = process.env.ML_IMAGEN || 'mailhub-ml:0.1.0';
let fallos = 0;
const ok = (cond, texto, detalle) => {
  if (!cond) fallos++;
  console.log(`${cond ? 'ok   ' : 'FALLO'} ${texto}${!cond && detalle ? ` -> ${String(detalle).slice(0, 400)}` : ''}`);
};

const CLASES = [
  { cat: '03 EDUCACIÓN/Universidad', palabras: 'curso universidad clase tarea examen profesor semestre', dom: 'campus.example.test' },
  { cat: '08 INFORMACIÓN Y SUSCRIPCIONES/Boletines', palabras: 'boletín novedades suscripción oferta descuento promoción tienda', dom: 'tienda.example.test' },
  { cat: '05 FINANZAS/Facturas', palabras: 'factura pago banco tarjeta extracto saldo transferencia', dom: 'banco.example.test' },
];

(async () => {
  if (spawnSync('docker', ['image', 'inspect', IMAGEN], { windowsHide: true }).status !== 0) {
    console.log(`FALLO falta la imagen ${IMAGEN}: .\\scripts\\ml.ps1 -Construir`);
    process.exit(1);
  }
  await E.asegurarEntorno({ servicios: ['postgres'] });
  const db = await E.crearBase('ml-063', { migraciones: 'todas' });
  const rolMl = `${db.base}_ml`;
  const clave = crypto.randomBytes(18).toString('base64url');
  const datos = fs.mkdtempSync(path.join(os.tmpdir(), 'ml-063-'));
  const ml = (...args) => {
    const r = spawnSync('docker', ['run', '--rm', '--network', 'mailhub-pruebas-net', '--read-only', '--tmpfs', '/tmp:size=64m', '--memory', '1g',
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true', '-e', `ML_DB_NAME=${db.base}`, '-e', `ML_DB_USER=${rolMl}`, '-e', `ML_DB_PASSWORD=${clave}`,
      '-v', `${datos}:/datos`, '-v', `${path.join(RAIZ, 'prompts')}:/app/prompts:ro`, IMAGEN, ...args], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    let json = null;
    try { json = JSON.parse((r.stdout || '').trim().split('\n').pop()); } catch { /* sin JSON */ }
    return { status: r.status, json, err: (r.stderr || '').trim() };
  };
  try {
    ok(await db.valor("SELECT count(*) FROM mail.schema_migrations WHERE version = '063-ml-clasificador';") === '1', '063 aplicada');
    const repetir = await db.sql(fs.readFileSync(path.join(RAIZ, 'sql', 'migrations', '063-ml-clasificador.sql'), 'utf8'));
    ok(repetir.ok, 'volver a aplicar la 063 no falla', repetir.err);
    const auditoria = async () => (await db.sql(`BEGIN;
INSERT INTO panel.auditoria (accion, cambio) VALUES ('tema_corregir', false), ('reglas_pausar', false), ('historico_reintentar', false);
ROLLBACK;`)).ok;
    ok(await auditoria(), 'tras reaplicarla, la auditoría sigue aceptando las acciones anteriores');
    ok(!(await db.sql("BEGIN; INSERT INTO panel.auditoria (accion, cambio) VALUES ('inventada', false); ROLLBACK;")).ok, 'y rechaza acciones desconocidas');
    ok(await db.valor("SELECT rolcanlogin::text FROM pg_roles WHERE rolname = 'mail_ml';") === 'false', 'mail_ml nace sin LOGIN');

    // Datos fake: cuenta, 150 correos de 3 categorías con trozos y embeddings, etiquetas del LLM, una regla y temas.
    const sql = `\\set ON_ERROR_STOP on
INSERT INTO mail.tema_catalogo (tema_id, nombre, version) VALUES ('magia', 'Magia', 'tema-asig-v3'), ('otros', 'Otros', 'tema-asig-v3');
INSERT INTO mail.accounts (provider, address, kind) VALUES ('gmail', 'lectora@cuenta.example.test', 'personal');
INSERT INTO mail.emails (provider, account, message_id, from_addr, subject, body_text, labels, received_at, raw)
SELECT 'gmail', 'lectora@cuenta.example.test', 'ml-063-' || g, 'avisos@' || (ARRAY['${CLASES[0].dom}','${CLASES[1].dom}','${CLASES[2].dom}'])[1 + g % 3],
       'Mensaje ficticio ' || g, (ARRAY['${CLASES[0].palabras}','${CLASES[1].palabras}','${CLASES[2].palabras}'])[1 + g % 3] || ' número ' || g || ' de la prueba 063',
       CASE WHEN g % 3 = 1 THEN ARRAY['CATEGORY_PROMOTIONS'] ELSE '{}'::text[] END, now() - g * interval '1 hour',
       CASE WHEN g % 3 = 1 THEN '{"headers": {"list-unsubscribe": "<mailto:baja@tienda.example.test>"}}'::jsonb ELSE '{}'::jsonb END
  FROM generate_series(1, 150) g;
INSERT INTO mail.chunks (email_id, account, received_at, source, chunk_index, content, content_sha256, embedding, model)
SELECT e.id, '', now(), 'body', 0, 'trozo fake ' || e.id, repeat('0', 64),
       (SELECT array_agg((sin((1 + (substring(e.message_id from 8)::int % 3)) * k) + 0.3 * sin(e.id * k * 0.01))::real ORDER BY k)
          FROM generate_series(1, 1024) k)::halfvec(1024), 'qwen3-embedding:0.6b'
  FROM mail.emails e WHERE e.message_id LIKE 'ml-063-%' AND substring(e.message_id from 8)::int % 5 <> 0;
INSERT INTO mail.taxonomy_results (email_id, prompt_version, status, labels)
SELECT e.id, 'tax-v4', 'clasificado', ARRAY[(ARRAY['${CLASES[0].cat}','${CLASES[1].cat}','${CLASES[2].cat}'])[1 + substring(e.message_id from 8)::int % 3]]
  FROM mail.emails e WHERE e.message_id LIKE 'ml-063-%';
INSERT INTO mail.study_extractions (email_id, prompt_version, prefilter_version, status, motivo, es_educativo)
SELECT e.id, 'est-v4', 'pre-v1', 'extraido', 'prueba', substring(e.message_id from 8)::int % 3 = 0
  FROM mail.emails e WHERE e.message_id LIKE 'ml-063-%';
INSERT INTO mail.sender_topic_rules (domain, tema_id, label) VALUES ('${CLASES[0].dom}', 'magia', '${CLASES[0].cat}');
CREATE ROLE ${rolMl} LOGIN INHERIT PASSWORD '${clave}' IN ROLE mail_ml;
GRANT CONNECT ON DATABASE ${db.base} TO ${rolMl};
`;
    const r0 = await db.sql(sql);
    ok(r0.ok, 'datos fake sembrados', r0.err);

    // Mínimo privilegio de mail_ml.
    const priv = async (q) => (await db.sql(`SET ROLE mail_ml;\n${q}`)).ok;
    ok(await priv('SELECT id, subject, body_text, from_addr, labels FROM mail.emails LIMIT 1;'), 'mail_ml lee asunto, cuerpo, remitente y etiquetas');
    ok(!(await priv('SELECT raw FROM mail.emails LIMIT 1;')), 'mail_ml no lee el JSON crudo');
    ok(!(await priv('SELECT to_addrs FROM mail.emails LIMIT 1;')), 'mail_ml no lee los destinatarios');
    ok(!(await priv('SELECT content FROM mail.chunks LIMIT 1;')), 'mail_ml no lee el texto de los trozos');
    ok(!(await priv('SELECT address FROM mail.sender_topic_rules LIMIT 1;')), 'mail_ml no lee las direcciones de las reglas');
    ok(!(await priv("UPDATE mail.taxonomy_results SET labels = '{}' WHERE false;")), 'mail_ml no escribe en taxonomy_results');
    ok(!(await priv("UPDATE mail.emails SET subject = subject WHERE false;")), 'mail_ml no escribe en mail.emails');
    ok(!(await priv("INSERT INTO mail.tema_correcciones (email_id, tema_asignado, tema_correcto) SELECT 1, 'x', 'magia' WHERE false;")), 'mail_ml no escribe en tema_correcciones');
    ok(!(await priv('SELECT 1 FROM mail.actions LIMIT 1;')), 'mail_ml no ve mail.actions');
    const reglas = await db.valor("SET ROLE mail_ml;\nSELECT count(*) || '/' || count(*) FILTER (WHERE categoria = '03') FROM mail.ml_reglas_correos();");
    ok(reglas === '50/50', 'ml_reglas_correos: solo id, tema y categoría 03 de la regla', reglas);
    const sen = await db.valor("SET ROLE mail_ml;\nSELECT count(*) FILTER (WHERE lista) FROM mail.ml_senales((SELECT array_agg(id) FROM mail.emails));");
    ok(sen === '50', 'ml_senales: cabecera List-Unsubscribe sin leer el JSON', sen);

    // Entrenar, predecir en sombra, dudosos, importar, actualizar, evaluar, activar.
    let r = ml('entrenar', '--tarea', 'tax17');
    const v1 = r.json && r.json.version;
    ok(r.status === 0 && v1 && r.json.activo === true, 'entrenar tax17: versión nueva y activa', r.err || JSON.stringify(r.json));
    ok(r.json && r.json.metricas.validacion.n > 0 && r.json.metricas.validacion.acuerdo_pct >= 90, 'acuerdo en validación >= 90 %', r.json && r.json.metricas.validacion.acuerdo_pct);
    ok(r.json && r.json.datos.fuentes.entrenamiento.regla > 0 && r.json.datos.fuentes.entrenamiento.llm > 0, 'usa reglas por remitente y etiquetas del LLM', r.json && JSON.stringify(r.json.datos.fuentes));
    ok(fs.existsSync(path.join(datos, 'modelos', 'tax17', `${v1}.joblib`)), 'artefacto en la carpeta de modelos');
    const sha = await db.valor(`SELECT sha256 FROM mail.ml_modelos WHERE version = '${v1}';`);
    ok(sha === crypto.createHash('sha256').update(fs.readFileSync(path.join(datos, 'modelos', 'tax17', `${v1}.joblib`))).digest('hex'), 'sha256 del artefacto en mail.ml_modelos');
    ok(!/example\.test|Mensaje ficticio|curso universidad/.test(JSON.stringify(r.json) + r.err), 'la salida no lleva direcciones ni contenido');
    r = ml('predecir', '--tarea', 'tax17', '--sombra');
    ok(r.status === 0 && r.json.guardadas === 150, 'predecir --sombra guarda 150 predicciones', r.err || JSON.stringify(r.json));
    ok(await db.valor(`SELECT count(*) FROM mail.ml_predicciones WHERE modelo_version = '${v1}' AND etiqueta_actual IS NOT NULL;`) === '150', 'con la etiqueta vigente');
    ok(await db.valor("SELECT count(*) FROM mail.taxonomy_results WHERE labels[1] !~ '^0[358] ';") === '0', 'no cambia taxonomy_results');
    r = ml('exportar-dudosos', '--tarea', 'tax17', '--n', '5');
    const csv = r.json && fs.readFileSync(path.join(datos, 'intercambio', r.json.archivo), 'utf8');
    ok(r.status === 0 && csv && csv.split('\n')[0] === 'email_id,tarea,etiqueta_propuesta,confianza,etiqueta_correcta' && csv.trim().split('\n').length === 6,
      'exportar-dudosos: 5 filas con solo ids, propuesta y confianza', r.err || csv);
    ok(csv && !/example|ficticio/.test(csv), 'el CSV de dudosos no lleva contenido');
    const ids = (await db.valor("SELECT string_agg(id::text, ',' ORDER BY id) FROM (SELECT id FROM mail.emails ORDER BY id LIMIT 12) x;")).split(',');
    fs.writeFileSync(path.join(datos, 'intercambio', 'lote.csv'), `email_id;tarea;etiqueta\n${ids.map((i) => `${i};tax17;10`).join('\n')}\n${ids[0]};educativo;sí\n999999;tax17;03\n${ids[1]};tax17;99\n`);
    r = ml('importar-etiquetas', 'lote.csv');
    ok(r.status === 0 && r.json.nuevas === 13 && r.json.descartes.correo_inexistente === 1 && r.json.descartes.etiqueta_no_valida === 1, 'importar-etiquetas valida y guarda', r.err || JSON.stringify(r.json));
    ok(await db.valor("SELECT count(*) || '/' || count(*) FILTER (WHERE origen = 'csv') FROM mail.ml_correcciones;") === '13/13', 'en mail.ml_correcciones con origen csv');
    r = ml('actualizar', '--tarea', 'tax17', '--activar');
    const v2 = r.json && r.json.version;
    ok(r.status === 0 && v2 && r.json.padre === v1 && r.json.datos.nuevos > 0, 'actualizar: versión hija con los ejemplos nuevos', r.err || JSON.stringify(r.json));
    r = ml('actualizar', '--tarea', 'tax17');
    ok(r.status === 0 && r.json.nada_nuevo === true, 'actualizar sin nada nuevo no crea versión', r.err || JSON.stringify(r.json));
    r = ml('evaluar', '--tarea', 'tax17');
    ok(r.status === 0 && r.json.version === v2 && r.json.validacion.por_fuente && r.json.validacion.matriz_confusion.filas_real_columnas_prediccion.length >= 3,
      'evaluar: por clase, por fuente y matriz de confusión agregada', r.err || JSON.stringify(r.json));
    r = ml('activar', v1);
    ok(r.status === 0 && await db.valor("SELECT string_agg(version, ',') FROM mail.ml_modelos WHERE activo;") === v1, 'activar vuelve a la versión anterior', r.err);
    r = ml('modelos', '--tarea', 'tax17');
    ok(r.status === 0 && Array.isArray(r.json) && r.json.length === 2 && r.json.every((m) => m.artefacto_presente), 'modelos lista las dos versiones', r.err);
    fs.appendFileSync(path.join(datos, 'modelos', 'tax17', `${v1}.joblib`), 'x');
    r = ml('evaluar', '--tarea', 'tax17');
    ok(r.status !== 0 && /sha256/.test(r.err), 'un artefacto alterado no se carga', r.err);
    r = ml('entrenar', '--tarea', 'educativo');
    const usuarioEdu = r.json ? Object.values(r.json.datos.fuentes).reduce((a, p) => a + (p.usuario || 0), 0) : -1;
    ok(r.status === 0 && r.json.metricas.validacion.n > 0 && usuarioEdu === 1 && 'umbral' in r.json.parametros,
      'entrenar educativo (est-v4 + la corrección del usuario del CSV)', r.err || JSON.stringify(r.json && r.json.datos));

    // Panel: dudosos y corrección de categoría / educativo con auditoría.
    ok((await db.sql(`SELECT mail.ml_activar('${v2}');`)).ok, 'mail.ml_activar cambia la versión activa');
    r = ml('predecir', '--tarea', 'tax17', '--sombra');
    const pan = JSON.parse(await db.valor("SET ROLE mail_panel;\nSELECT panel.ml_clasificacion('{\"tarea\": \"tax17\", \"vista\": \"dudosos\"}')::text;"));
    ok(pan.modelo && pan.modelo.version === v2 && pan.correos.length === 25 && pan.total === 150 - 12, 'panel.ml_clasificacion: dudosos sin corrección, de 25 en 25', JSON.stringify({ t: pan.total, n: pan.correos.length }));
    ok(pan.correos.every((c, i, a) => i === 0 || a[i - 1].prediccion.p <= c.prediccion.p), 'dudosos ordenados de menor a mayor confianza');
    const corr = JSON.parse(await db.valor(`SET ROLE mail_panel;\nSELECT panel.ml_corregir(${pan.correos[0].id}, 'tax17', '05', '127.0.0.1', 'prueba')::text;`));
    ok(corr.accion === 'ml_corregir' && corr.ahora === '05', 'panel.ml_corregir guarda la categoría', JSON.stringify(corr));
    ok(!(await db.sql(`SET ROLE mail_panel;\nSELECT panel.ml_corregir(${pan.correos[0].id}, 'tax17', '11', '127.0.0.1', 'prueba');`)).ok, 'panel.ml_corregir rechaza una categoría no válida');
    ok(!(await db.sql("SET ROLE mail_panel;\nSELECT count(*) FROM mail.ml_correcciones;")).ok, 'mail_panel no lee las tablas directamente');
    const aud = await db.valor("SELECT count(*) FROM panel.auditoria WHERE accion = 'ml_corregir';");
    ok(aud === '1', 'auditoría ml_corregir', aud);
    const quitar = JSON.parse(await db.valor(`SET ROLE mail_panel;\nSELECT panel.ml_corregir(${pan.correos[0].id}, 'tax17', '', '127.0.0.1', 'prueba')::text;`));
    ok(quitar.accion === 'ml_quitar' && quitar.antes === '05', 'panel.ml_corregir quita la corrección');
    // Deshacer.
    const d = await db.sql(fs.readFileSync(path.join(RAIZ, 'sql', 'deshacer', '063-ml-clasificador.sql'), 'utf8'));
    ok(d.ok, 'el deshacer se aplica', d.err);
    ok(await db.valor("SELECT count(*) FROM pg_tables WHERE tablename LIKE 'ml\\_%';") === '0' && await db.valor("SELECT count(*) FROM mail.schema_migrations WHERE version = '063-ml-clasificador';") === '0',
      'sin tablas ml_* ni fila en schema_migrations');
    ok(await auditoria(), 'tras deshacer, la auditoría sigue aceptando las acciones anteriores');
    ok(!(await db.sql("BEGIN; INSERT INTO panel.auditoria (accion, cambio) VALUES ('ml_corregir', false); ROLLBACK;")).ok, 'y ya no acepta ml_corregir');
  } finally {
    await db.borrar().catch(() => {});
    spawnSync('docker', ['exec', '-i', E.contenedor('postgres'), 'psql', '-X', '-q', '-At', '-U', E.SUPERUSUARIO, '-d', 'postgres'],
      { input: `DROP ROLE IF EXISTS ${rolMl};\n`, windowsHide: true });
    fs.rmSync(datos, { recursive: true, force: true });
  }
  console.log(fallos ? `${fallos} FALLOS` : 'todo ok');
  process.exit(fallos ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
