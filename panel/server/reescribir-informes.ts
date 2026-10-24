// Reescribe en disco los enlaces al correo de los informes ya generados (#981), para que un .html, .md o .xlsx abierto
// fuera del panel (doble clic) lleve a http://127.0.0.1:<puerto>/correo/<id> y nunca a Gmail ni a Outlook. Corre dentro
// de la imagen del panel (rol mail_panel, panel.ids_por_mensaje) con la carpeta montada con escritura; sin --escribir
// solo cuenta. Cada archivo se escribe aparte y se renombra encima (nunca queda a medias). Solo imprime nombres y numeros.
//   docker compose --profile panel run --rm --no-deps -v <carpeta>:/informes-rw panel node dist/server/reescribir-informes.js /informes-rw [--escribir]
import { readdir, readFile, rename, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { llamar } from './db.js';
import { reescribirArchivo, type Encontrado, type Resolver } from './enlaces.js';
import { PANEL_LOCAL } from './informes.js';

const resolver: Resolver = async (mensajes) =>
  (await llamar<Encontrado[] | null>('SELECT panel.ids_por_mensaje($1::jsonb) AS j', [JSON.stringify(mensajes)])) ?? [];

async function* archivos(dir: string, nivel: number): AsyncGenerator<string> {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.') || e.name.startsWith('~$')) continue;
    const ruta = path.join(dir, e.name);
    if (e.isDirectory() && nivel < 2) yield* archivos(ruta, nivel + 1);
    else if (e.isFile() && /\.(?:html|md|xlsx)$/i.test(e.name)) yield ruta;
  }
}

async function main(): Promise<void> {
  const [dir, ...opciones] = process.argv.slice(2);
  if (!dir) throw new Error('Uso: reescribir-informes.js <carpeta> [--escribir]');
  const escribir = opciones.includes('--escribir');
  const total = { archivos: 0, cambiados: 0, enlaces: 0, resueltos: 0, sinCopia: 0 };
  for await (const archivo of archivos(path.resolve(dir), 0)) {
    total.archivos++;
    const st = await stat(archivo);
    if (st.size > 32 * 1024 * 1024) continue;
    const r = await reescribirArchivo(path.extname(archivo).slice(1).toLowerCase(), await readFile(archivo), resolver, PANEL_LOCAL);
    if (!r) continue;
    if (r.r.error) throw new Error('No se pudieron resolver los ids (falta la migracion 065 o la base no responde): no se ha escrito nada mas');
    total.cambiados++;
    total.enlaces += r.r.cambiados;
    total.resueltos += r.r.resueltos;
    total.sinCopia += r.r.sinCopia;
    console.log(`${path.relative(path.resolve(dir), archivo)}\tenlaces=${r.r.cambiados}\tal_visor=${r.r.resueltos}\tsin_copia=${r.r.sinCopia}`);
    if (escribir) {
      const temporal = `${archivo}.reescribiendo`;
      await writeFile(temporal, r.datos);
      await rename(temporal, archivo);
      // La pestana Informes ordena por fecha: se conserva la del informe.
      await utimes(archivo, st.atime, st.mtime);
    }
  }
  console.log(`${escribir ? 'escrito' : 'simulacion (sin --escribir no se cambia nada)'}: ${JSON.stringify(total)}`);
}

main().then(
  () => process.exit(0),
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : 'Error');
    process.exit(1);
  },
);
