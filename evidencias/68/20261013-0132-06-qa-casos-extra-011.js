'use strict';
// QA #376: casos adicionales de la migración 011 sobre la fusión con develop, en el entorno de pruebas compartido
// (tests/sql/base-prueba.js: base t_* propia en el Postgres de mailhub-pruebas, migrate.ps1 -Container). Solo datos fake.
// Uso: scripts\turno-prueba.ps1 -- node %TEMP%\qa376\qa376-extra-c.js <raiz-del-worktree>
const { spawnSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const RAIZ = path.resolve(process.argv[2]);
const P = require(path.join(RAIZ, 'tests', 'sql', 'base-prueba'));
let fallos = 0;
let pg = null;
const ok = (c, t, d) => { if (!c) fallos++; console.log(`${c ? 'ok   ' : 'FALLO'} ${t}${!c && d ? `\n      ${d}` : ''}`); };
const nota = (t) => console.log(`INFO  ${t}`);
function sql(q, rol, permitirError) {
  const r = pg.psql(q, rol);
  if (r.status !== 0 && !permitirError) throw new Error(`SQL fallo: ${q}\n${r.err}`);
  return permitirError ? r : r.out;
}
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
let correo = 0;
// Adjunto fake con estado, motivo, edad y archivo; el trigger de transiciones de la 001 se salta solo para preparar datos.
function adj({ estado, dias, ruta = null, texto = null, horas = 0, motivo = null }) {
  correo++;
  const e = sql(`INSERT INTO mail.emails (provider, account, message_id, received_at, has_attachments)
    VALUES ('gmail', 'qa.gmail@example.test', 'qa376-${correo}', now(), true) RETURNING id;`).split('\n').pop();
  return Number(sql(`SET session_replication_role = replica;
    INSERT INTO mail.attachments (email_id, part_index, filename, size_bytes, sha256, status, status_reason, storage_path, extracted_text, created_at, updated_at)
    VALUES (${e}, 0, 'adj-${correo}.pdf', 10, '${ruta ? ruta : sha('x' + correo)}', '${estado}', ${motivo ? `'${motivo}'` : 'NULL'}, ${ruta ? `'${ruta}'` : 'NULL'},
            ${texto ? `'${texto}'` : 'NULL'}, now() - make_interval(days => ${dias}, hours => ${horas}), now() - make_interval(days => ${dias}, hours => ${horas})) RETURNING id;`).split('\n').pop());
}
const vencidos = (args = '200, 30, 7') => JSON.parse(sql(`SELECT coalesce(json_agg(t), '[]') FROM mail.expired_attachment_files(${args}) t;`, 'mail_app'));
const rutas = (v) => v.map((x) => x.storage_path).sort();
const limpiar = () => sql('DELETE FROM mail.attachments; DELETE FROM mail.emails;');

(async () => {
  try {
    pg = await P.prepararBase('qa376-extra');
    console.log(`base: ${pg.descripcion.replace(/cliente \S+/, 'cliente <efimero>')}`);
    const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(RAIZ, 'scripts', 'migrate.ps1'), '-Container', pg.contenedor, '-NoBackup'], { encoding: 'utf8' });
    const aplicadas = (r.stdout.match(/Aplicada[^\r\n]*/g) || []).map((l) => (l.match(/\d{3}-[a-z0-9-]+/) || [l])[0].slice(0, 3));
    ok(r.status === 0 && aplicadas.includes('011'), `migrate.ps1 -Container sobre la fusión: aplica ${aplicadas.join(', ')}`, r.stdout + r.stderr);
    ok(aplicadas.join(',') === [...aplicadas].sort().join(','), 'en orden de nombre (la 011 entre la 010 y la 012, antes de la 016 y la 018)');
    sql(`INSERT INTO mail.accounts (provider, address, kind) VALUES ('gmail', 'qa.gmail@example.test', 'personal');`);

    console.log('\n## Plazos y estados (D8)');
    const tabla = [
      ['clean', 31, true], ['extracted', 31, true], ['skipped', 31, true], ['clean', 29, false],
      ['unscannable', 8, true], ['unscannable', 6, false], ['pending', 90, false], ['scanning', 90, false],
      ['extracting', 90, false], ['error', 90, false], ['infected', 90, false], ['blocked', 90, false],
    ];
    for (const [estado, dias, vence] of tabla) {
      limpiar(); adj({ estado, dias, ruta: sha(`${estado}-${dias}`) });
      const v = vencidos();
      ok((v.length === 1) === vence, `${estado} con ${dias} dias: ${vence ? 'vence' : 'no vence'} (${v.length})`);
    }
    limpiar(); adj({ estado: 'clean', dias: 30, horas: -1, ruta: sha('borde') });
    ok(vencidos().length === 0, 'clean con 30 dias menos 1 hora: no vence (plazo estricto)');

    console.log('\n## Estados del OCR (016, #502, ya en develop)');
    limpiar(); adj({ estado: 'extracting', motivo: 'ocr_en_curso', dias: 40, ruta: sha('ocr-curso') });
    ok(vencidos().length === 0, 'extracting/ocr_en_curso de 40 dias: no vence');
    limpiar(); adj({ estado: 'error', motivo: 'ocr_fallido', dias: 40, ruta: sha('ocr-fallido') });
    ok(vencidos().length === 0, 'error/ocr_fallido de 40 dias: no vence');
    limpiar(); const rOcr = sha('ocr-pend'); const idOcr = adj({ estado: 'clean', motivo: 'pending_ocr', dias: 31, ruta: rOcr });
    const vOcr = vencidos();
    nota(`clean/pending_ocr de 31 dias (en cola de OCR): ${vOcr.length === 1 ? 'VENCE: 14 vaciaría su binario antes del OCR' : 'no vence'}`);
    if (vOcr.length === 1) {
      sql(`SELECT mail.attachment_file_purged('{"storage_path":"${rOcr}","ids":[${idOcr}]}');`, 'mail_app');
      const cl = JSON.parse(sql(`SELECT coalesce(json_agg(json_build_object('id', c.id, 'storage_path', c.storage_path, 'status', c.status, 'reason', c.status_reason)), '[]') FROM mail.claim_ocr(5, 40, 20, 5) c;`, 'mail_app'));
      nota(`tras el vaciado, claim_ocr la reserva igual: ${JSON.stringify(cl)} (el workflow 10 la cerraría como error/sin_binario)`);
    }
    limpiar(); adj({ estado: 'clean', dias: 31, ruta: sha('tika-cola') });
    nota('clean sin motivo (cola de Tika del 10) de 31 dias: vence igual que un clean ya extraído; el diseño D8 no distingue la cola');

    console.log('\n## Archivo compartido');
    limpiar(); const comp = sha('compartido');
    adj({ estado: 'extracted', dias: 40, ruta: comp }); adj({ estado: 'unscannable', dias: 10, ruta: comp });
    let v = vencidos();
    ok(v.length === 1 && v[0].ids.length === 2, `extracted 40 d + unscannable 10 d con el mismo archivo: vence con sus 2 ids (${JSON.stringify(v)})`);
    adj({ estado: 'pending', dias: 0, ruta: comp });
    ok(vencidos().length === 0, 'si llega una fila pending nueva con el mismo archivo, ya no vence');
    limpiar(); adj({ estado: 'clean', dias: 31, ruta: comp }); adj({ estado: 'error', dias: 31, ruta: comp });
    ok(vencidos().length === 0, 'compartido con una fila en error: no se toca');

    console.log('\n## Anotar el vaciado');
    limpiar();
    const rA = sha('A'); const rB = sha('B');
    const a1 = adj({ estado: 'extracted', dias: 31, ruta: rA, texto: 'texto extraido fake' });
    const b1 = adj({ estado: 'clean', dias: 31, ruta: rB });
    let n = sql(`SELECT mail.attachment_file_purged('{"storage_path":"${rA}","ids":[${b1}]}');`, 'mail_app');
    ok(n === '0', `ids de otra ruta: no anota nada (${n})`);
    n = sql(`SELECT mail.attachment_file_purged('{"storage_path":"${rA}"}');`, 'mail_app');
    ok(n === '0', `sin ids: no anota nada (${n})`);
    n = sql(`SELECT mail.attachment_file_purged('{"storage_path":"${rA}","ids":[${a1}]}');`, 'mail_app');
    const fila = JSON.parse(sql(`SELECT row_to_json(t) FROM (SELECT status, storage_path, binary_purged_at IS NOT NULL AS anotado, extracted_text FROM mail.attachments WHERE id = ${a1}) t;`));
    ok(n === '1' && fila.status === 'extracted' && fila.storage_path === null && fila.anotado && fila.extracted_text === 'texto extraido fake',
      `anota 1 fila: estado y texto extraido intactos, storage_path NULL y binary_purged_at: ${JSON.stringify(fila)}`);
    n = sql(`SELECT mail.attachment_file_purged('{"storage_path":"${rA}","ids":[${a1}]}');`, 'mail_app');
    ok(n === '0', 'repetir el anotado no cambia nada');
    ok(rutas(vencidos()).join() === rB, 'la ruta vaciada ya no sale en la siguiente busqueda');
    const wf8 = JSON.parse(fs.readFileSync(path.join(RAIZ, 'workflows', '08-guardar-adjuntos.json'), 'utf8'));
    const q8 = wf8.nodes.find((x) => x.name === 'Consultar historial').parameters.query.replace(/\$1/g, `'{"sha256":"${rA}","email_id":0,"ruta":"${rA}"}'`);
    const enDisco = sql(`SELECT en_disco FROM (${q8.replace(/;\s*$/, '')}) t;`, 'mail_app');
    ok(enDisco === 'f', `la consulta de 08 (de develop) ve el archivo vaciado como no guardado (en_disco=${enDisco})`);

    console.log('\n## Limites');
    limpiar(); for (let i = 0; i < 5; i++) adj({ estado: 'clean', dias: 40 + i, ruta: sha('lim' + i) });
    ok(vencidos('0, 30, 7').length === 1, 'p_limit 0 se acota a 1');
    ok(vencidos('NULL, NULL, NULL').length === 5, 'parametros NULL: valores por defecto');
    ok(vencidos('2, 30, 7').length === 2, 'p_limit 2: lote de 2, del mas antiguo al mas nuevo');
    ok(vencidos('200, 50, 7').length === 0, 'p_clean_days 50: nada vence');
    ok(vencidos('200, -3, -3').length === 5, 'dias negativos se acotan a 1');

    console.log('\n## Permisos (con mail_reader y mail_ai de la 018)');
    let p = sql('SELECT * FROM mail.expired_attachment_files();', 'mail_reader', true);
    ok(p.status !== 0 && /permission denied/i.test(p.err), `mail_reader no puede listar vencidos: ${p.err.split('\n')[0]}`);
    p = sql(`SELECT mail.attachment_file_purged('{}');`, 'mail_reader', true);
    ok(p.status !== 0 && /permission denied/i.test(p.err), `mail_reader no puede anotar: ${p.err.split('\n')[0]}`);
    p = sql('SELECT binary_purged_at FROM mail.attachments LIMIT 1;', 'mail_reader', true);
    ok(p.status !== 0 && /permission denied/i.test(p.err), `mail_reader no lee binary_purged_at: ${p.err.split('\n')[0]}`);
    for (const [t, q] of [['listar vencidos', 'SELECT * FROM mail.expired_attachment_files();'], ['anotar', `SELECT mail.attachment_file_purged('{}');`],
      ['leer binary_purged_at', 'SELECT binary_purged_at FROM mail.attachments LIMIT 1;']]) {
      p = sql(`SET ROLE mail_ai;\n${q}`, null, true);
      ok(p.status !== 0 && /permission denied/i.test(p.err), `mail_ai no puede ${t}: ${p.err.split('\n')[0]}`);
    }
    p = sql('SET ROLE mail_ai;\nSELECT count(*) FROM (SELECT id, email_id, part_index, filename, declared_mime, detected_mime, status, status_reason, extracted_text, updated_at FROM mail.attachments) x;', null, true);
    ok(p.status === 0, `mail_ai sigue leyendo sus columnas de attachments con la 011 aplicada (${p.out || p.err})`);
    p = sql('SELECT prosecdef::text || coalesce(array_to_string(proconfig, \',\'), \'\') FROM pg_proc WHERE proname IN (\'expired_attachment_files\', \'attachment_file_purged\') ORDER BY proname;');
    nota(`las dos funciones de la 011 son SECURITY INVOKER (las ejecuta mail_app con sus permisos): ${p.split('\n').join(' | ')}`);
  } catch (e) { fallos++; console.log(`FALLO ${e.stack || e.message}`); } finally {
    if (pg) { const r = await pg.retirar(); ok(r.quedan.length === 0, 'base, roles y cliente de la prueba retirados', r.quedan.join(', ')); }
    console.log(`\nResultado: ${fallos ? fallos + ' fallos' : 'ok'}`);
    process.exitCode = fallos ? 1 : 0;
  }
})();
