import path from 'node:path';
import { fileURLToPath } from 'node:url';

function texto(nombre: string, porDefecto?: string): string {
  const valor = process.env[nombre];
  if (valor !== undefined && valor !== '') return valor;
  if (porDefecto !== undefined) return porDefecto;
  throw new Error(`Falta la variable de entorno ${nombre}`);
}

function puerto(nombre: string, porDefecto: string): number {
  const n = Number(texto(nombre, porDefecto));
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${nombre} no es un puerto valido`);
  return n;
}

const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const config = {
  escucha: puerto('PANEL_PORT', '8080'),
  puertoPublico: puerto('PANEL_PUBLIC_PORT', '5680'),
  token: texto('PANEL_TOKEN'),
  db: {
    host: texto('PANEL_DB_HOST', 'postgres'),
    port: puerto('PANEL_DB_PORT', '5432'),
    database: texto('PANEL_DB_NAME'),
    user: texto('PANEL_DB_USER', 'mail_panel'),
    password: texto('PANEL_DB_PASSWORD'),
  },
  zonaHoraria: texto('TZ', 'America/Bogota'),
  informes: path.resolve(texto('PANEL_INFORMES_DIR', '/informes')),
  web: path.resolve(texto('PANEL_WEB_DIR', path.join(raiz, 'web'))),
  servicios: {
    n8n: texto('PANEL_N8N_URL', 'http://n8n:5678'),
    ollama: texto('PANEL_OLLAMA_URL', 'http://ollama:11434'),
    tika: texto('PANEL_TIKA_URL', 'http://tika:9998'),
    clamav: texto('PANEL_CLAMAV_URL', 'http://clamav-rest:8080'),
  },
};

if (config.token.length < 32 || !/^[A-Za-z0-9_-]+$/.test(config.token)) {
  throw new Error('PANEL_TOKEN debe tener al menos 32 caracteres [A-Za-z0-9_-] (scripts/panel.ps1 -Preparar lo genera)');
}
