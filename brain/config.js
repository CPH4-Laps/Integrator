import { readFileSync } from 'node:fs';

function texto(nombre, porDefecto) {
  const valor = process.env[nombre];
  if (valor !== undefined && valor !== '') return valor;
  if (porDefecto !== undefined) return porDefecto;
  throw new Error(`Falta la variable de entorno ${nombre}`);
}

function puerto(nombre, porDefecto) {
  const n = Number(texto(nombre, porDefecto));
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${nombre} no es un puerto valido`);
  return n;
}

function cargarArchivo(ruta) {
  if (!ruta) return {};
  const raw = readFileSync(ruta, 'utf8');
  const j = JSON.parse(raw);
  if (!j || typeof j !== 'object') throw new Error('config json invalido');
  return j;
}

const archivo = process.env.MAILHUB_BRAIN_CONFIG
  || 'C:\\Code\\Davi\\mailhub-brain\\config.json';

let desdeArchivo = {};
try {
  desdeArchivo = cargarArchivo(archivo);
} catch (e) {
  if (e && e.code !== 'ENOENT') throw e;
}

function de(nombreEnv, clave, porDefecto) {
  if (process.env[nombreEnv] !== undefined && process.env[nombreEnv] !== '') return process.env[nombreEnv];
  if (desdeArchivo[clave] !== undefined && desdeArchivo[clave] !== '') return String(desdeArchivo[clave]);
  if (porDefecto !== undefined) return porDefecto;
  throw new Error(`Falta ${nombreEnv} o ${clave} en la config local`);
}

const token = de('MAILHUB_BRAIN_TOKEN', 'token');
if (token.length < 32 || !/^[A-Za-z0-9_-]+$/.test(token)) {
  throw new Error('MAILHUB_BRAIN_TOKEN debe tener al menos 32 caracteres [A-Za-z0-9_-]');
}

const scopesTxt = de('MAILHUB_BRAIN_SCOPES', 'scopes', 'brain.meta,brain.messages');
const scopes = new Set(scopesTxt.split(',').map((s) => s.trim()).filter(Boolean));
for (const s of scopes) {
  if (!['brain.meta', 'brain.messages', 'brain.body'].includes(s)) {
    throw new Error(`alcance desconocido: ${s}`);
  }
}

const bodyEnabled = String(de('MAILHUB_BRAIN_BODY', 'body_enabled', 'false')).toLowerCase() === 'true';
if (bodyEnabled) scopes.add('brain.body');

export const config = {
  host: '127.0.0.1',
  puerto: puerto('MAILHUB_BRAIN_PORT', String(desdeArchivo.port || 5690)),
  token,
  scopes,
  bodyEnabled,
  db: {
    host: de('MAILHUB_BRAIN_DB_HOST', 'db_host', '127.0.0.1'),
    port: Number(de('MAILHUB_BRAIN_DB_PORT', 'db_port', '5433')),
    database: de('MAILHUB_BRAIN_DB_NAME', 'db_name', 'n8n'),
    user: 'mail_brain',
    password: de('MAILHUB_BRAIN_DB_PASSWORD', 'db_password'),
  },
  revisiones: de(
    'MAILHUB_BRAIN_REVISIONES',
    'revisiones',
    'C:\\Code\\Davi\\informes-mailhub\\candidatos-borrado-gmail-revision.jsonl',
  ),
  configPath: archivo,
};
