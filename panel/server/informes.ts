import { createReadStream } from 'node:fs';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { ServerResponse } from 'node:http';
import { config } from './config.js';
import { llamar } from './db.js';
import { reescribirArchivo, type Encontrado, type Resolver } from './enlaces.js';
import { CSP_INFORME } from './seguridad.js';

type Tipo = { mime: string; descarga: boolean };

// Lista blanca: lo demas ni se lista ni se sirve.
const TIPOS: Record<string, Tipo> = {
  '.html': { mime: 'text/html; charset=utf-8', descarga: false },
  '.md': { mime: 'text/plain; charset=utf-8', descarga: false },
  '.txt': { mime: 'text/plain; charset=utf-8', descarga: false },
  '.log': { mime: 'text/plain; charset=utf-8', descarga: false },
  '.json': { mime: 'application/json; charset=utf-8', descarga: false },
  '.pdf': { mime: 'application/pdf', descarga: false },
  '.csv': { mime: 'text/csv; charset=utf-8', descarga: true },
  '.xml': { mime: 'application/xml; charset=utf-8', descarga: true },
  '.xlsx': { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', descarga: true },
};
const MAX_ARCHIVOS = 500;
const MAX_PROFUNDIDAD = 2;

// En remoto (PANEL_REMOTO_INFORMES=true), solo guias, informes y tarjetas de estudio. Fuera: los CSV de dominios de
// remitentes (reglas-remitente-*.csv) y cualquier otro CSV, los XML de filtros de Gmail (llevan dominios) y el resto
// de extensiones (.txt, .log, .json, .pdf...). Se decide por el nombre, exista o no el archivo.
const REMOTO: RegExp[] = [/\.(?:html|md|xlsx)$/i, /^flashcards-[A-Za-z0-9-]{1,120}\.csv$/i];

export function permitidoEnRemoto(relativa: string): boolean {
  const nombre = relativa.split('/').pop() ?? '';
  return REMOTO.some((p) => p.test(nombre));
}

export type Informe = { ruta: string; nombre: string; carpeta: string; bytes: number; modificado: string; tipo: string };

export async function listarInformes(remoto: boolean): Promise<{ carpeta: string; disponible: boolean; remoto: boolean; archivos: Informe[] }> {
  const archivos: Informe[] = [];
  let disponible = true;
  async function recorrer(dir: string, relativa: string, nivel: number): Promise<void> {
    let entradas;
    try {
      entradas = await readdir(dir, { withFileTypes: true });
    } catch {
      if (nivel === 0) disponible = false;
      return;
    }
    for (const e of entradas) {
      if (archivos.length >= MAX_ARCHIVOS || e.name.startsWith('.') || e.name.startsWith('~$')) continue;
      const rel = relativa ? `${relativa}/${e.name}` : e.name;
      if (e.isDirectory() && nivel < MAX_PROFUNDIDAD) {
        await recorrer(path.join(dir, e.name), rel, nivel + 1);
      } else if (e.isFile()) {
        const ext = path.extname(e.name).toLowerCase();
        if (!TIPOS[ext] || (remoto && !permitidoEnRemoto(rel))) continue;
        const st = await lstat(path.join(dir, e.name));
        archivos.push({ ruta: rel, nombre: e.name, carpeta: relativa, bytes: st.size, modificado: st.mtime.toISOString(), tipo: ext.slice(1) });
      }
    }
  }
  await recorrer(config.informes, '', 0);
  archivos.sort((a, b) => b.modificado.localeCompare(a.modificado));
  return { carpeta: 'informes-mailhub', disponible, remoto, archivos };
}

// Resuelve /informes/<ruta> dentro de la carpeta montada: sin .., sin barras invertidas, sin enlaces simbolicos y
// solo extensiones de la lista. Cualquier otra cosa es 404 (no se distingue "no existe" de "no permitido").
async function resolver(relativa: string): Promise<{ archivo: string; tipo: Tipo; bytes: number } | null> {
  if (relativa.length === 0 || relativa.length > 400 || /[\\\0]/.test(relativa)) return null;
  const partes = relativa.split('/');
  if (partes.length > MAX_PROFUNDIDAD + 1 || partes.some((p) => p === '' || p === '.' || p === '..' || p.startsWith('.'))) return null;
  const tipo = TIPOS[path.extname(relativa).toLowerCase()];
  if (!tipo) return null;
  const base = config.informes;
  const archivo = path.resolve(base, ...partes);
  if (!archivo.startsWith(base + path.sep)) return null;
  try {
    const st = await lstat(archivo);
    if (!st.isFile()) return null;
    const real = await realpath(archivo);
    const baseReal = await realpath(base);
    if (!real.startsWith(baseReal + path.sep)) return null;
    return { archivo: real, tipo, bytes: st.size };
  } catch {
    return null;
  }
}

// Archivo entero en memoria para cifrarlo (acceso remoto, #915) o para cambiar sus enlaces al correo (#981). El
// contenedor tiene 256 MB: los mayores son de ~2 MB.
const MAX_CIFRADO = 32 * 1024 * 1024;
const CON_ENLACES = new Set(['.html', '.md', '.xlsx']);
export const PANEL_LOCAL = `http://127.0.0.1:${config.puertoPublico}`;

const idsPorMensaje: Resolver = async (mensajes) =>
  (await llamar<Encontrado[] | null>('SELECT panel.ids_por_mensaje($1::jsonb) AS j', [JSON.stringify(mensajes)])) ?? [];

// Los enlaces de Gmail y Outlook de los informes antiguos, al visor local. Relativos si el informe se ve en el panel;
// absolutos (127.0.0.1) si sale del panel: descarga o Excel.
async function conEnlacesLocales(archivo: string, datos: Buffer, absolutos: boolean): Promise<Buffer> {
  const ext = path.extname(archivo).toLowerCase();
  if (!CON_ENLACES.has(ext)) return datos;
  const base = absolutos || ext === '.xlsx' ? PANEL_LOCAL : '';
  const r = await reescribirArchivo(ext.slice(1), datos, idsPorMensaje, base);
  if (r?.r.error) {
    console.log(JSON.stringify({ nivel: 'aviso', evento: 'enlaces-informe', motivo: 'sin-resolver' }));
  }
  return r ? r.datos : datos;
}

export async function leerInforme(relativa: string, absolutos = false): Promise<Buffer | null> {
  const r = await resolver(relativa);
  if (!r || r.bytes > MAX_CIFRADO) return null;
  return conEnlacesLocales(r.archivo, await readFile(r.archivo), absolutos);
}

export async function servirInforme(relativa: string, descargar: boolean, res: ServerResponse, soloCabeceras: boolean): Promise<boolean> {
  const r = await resolver(relativa);
  if (!r) return false;
  const nombre = path.basename(r.archivo);
  const enMemoria = CON_ENLACES.has(path.extname(r.archivo).toLowerCase()) && r.bytes <= MAX_CIFRADO;
  const datos = enMemoria && !soloCabeceras ? await conEnlacesLocales(r.archivo, await readFile(r.archivo), descargar || r.tipo.descarga) : null;
  res.statusCode = 200;
  res.setHeader('Content-Type', r.tipo.mime);
  if (datos || !enMemoria) res.setHeader('Content-Length', String(datos ? datos.length : r.bytes));
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', CSP_INFORME);
  const ascii = nombre.replace(/[^A-Za-z0-9._-]/g, '_');
  const disposicion = descargar || r.tipo.descarga ? 'attachment' : 'inline';
  res.setHeader('Content-Disposition', `${disposicion}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(nombre)}`);
  if (soloCabeceras) {
    res.end();
    return true;
  }
  if (datos) {
    res.end(datos);
    return true;
  }
  await new Promise<void>((resolve) => {
    const flujo = createReadStream(r.archivo);
    flujo.on('error', () => {
      res.destroy();
      resolve();
    });
    flujo.on('end', () => resolve());
    flujo.pipe(res);
  });
  return true;
}
