import { useEffect, useRef, useState } from 'react';
import { api, ErrorApi, remoto } from '../api';
import { CajaError, Cargando, Vacio, useCarga } from '../comunes';
import { bytes, fecha } from '../formato';
import { Markdown } from '../Markdown';
import type { Informe, Informes } from '../tipos';

const url = (a: Informe, descargar = false) => `/informes/${a.ruta.split('/').map(encodeURIComponent).join('/')}${descargar ? '?descargar=1' : ''}`;

const MIME: Record<string, string> = {
  html: 'text/html;charset=utf-8',
  md: 'text/markdown;charset=utf-8',
  csv: 'text/csv;charset=utf-8',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

const DESCRIPCION: [RegExp, string][] = [
  [/^guia-estudio-.*\.html$/, 'Guía de estudio'],
  [/^guia-estudio-.*\.md$/, 'Guía de estudio (Markdown)'],
  [/^flashcards-/, 'Tarjetas de estudio'],
  [/^informe-temas-/, 'Informe por temas'],
  [/^remitente-/, 'Análisis por remitente'],
  [/^filtros-gmail-/, 'Filtros de Gmail (XML para importar)'],
  [/^interesantes-/, 'Correos interesantes'],
  [/^vigilancia-mailhub\.md$/, 'Vigilancia de mailhub'],
];

// En remoto (#915) el archivo llega cifrado por la API y se descifra aqui; en local, directo de /informes/.
async function leerTexto(a: Informe): Promise<string> {
  if (remoto) return new TextDecoder().decode(await api.archivo(a.ruta));
  const r = await fetch(url(a), { credentials: 'omit', cache: 'no-store', redirect: 'manual' });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
}

async function descargarDescifrado(a: Informe): Promise<void> {
  const datos = await api.archivo(a.ruta);
  const enlace = document.createElement('a');
  enlace.href = URL.createObjectURL(new Blob([datos as BlobPart], { type: MIME[a.tipo] ?? 'application/octet-stream' }));
  enlace.download = a.nombre;
  document.body.append(enlace);
  enlace.click();
  enlace.remove();
  setTimeout(() => URL.revokeObjectURL(enlace.href), 60_000);
}

function MarkdownInforme({ archivo, alNoAutorizado }: { archivo: Informe; alNoAutorizado: () => void }) {
  const [texto, setTexto] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    let vivo = true;
    leerTexto(archivo).then(
      (t) => vivo && setTexto(t),
      (e: unknown) => {
        if (!vivo) return;
        setError(e);
        if (e instanceof ErrorApi && e.estado === 401) alNoAutorizado();
      },
    );
    return () => {
      vivo = false;
    };
  }, [archivo.ruta, archivo.modificado, alNoAutorizado]);
  if (error) return <CajaError error={error} />;
  if (texto === null) return <Cargando />;
  return <Markdown texto={texto} />;
}

// HTML descifrado en un marco del propio panel (/visor-informe.html) con la CSP aislada de los informes: origen
// opaco y sin red. Recibe el HTML por postMessage cuando avisa de que esta listo.
function VisorInforme({ archivo, cerrar, alNoAutorizado }: { archivo: Informe; cerrar: () => void; alNoAutorizado: () => void }) {
  const marco = useRef<HTMLIFrameElement>(null);
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    let vivo = true;
    leerTexto(archivo).then(
      (t) => vivo && setHtml(t),
      (e: unknown) => {
        if (!vivo) return;
        setError(e);
        if (e instanceof ErrorApi && e.estado === 401) alNoAutorizado();
      },
    );
    return () => {
      vivo = false;
    };
  }, [archivo.ruta, alNoAutorizado]);
  useEffect(() => {
    if (html === null) return;
    const alMensaje = (e: MessageEvent) => {
      const ventana = marco.current?.contentWindow;
      if (!ventana || e.source !== ventana || (e.data as { tipo?: string } | null)?.tipo !== 'mailhub-visor-listo') return;
      ventana.postMessage({ tipo: 'mailhub-informe', html }, '*');
    };
    window.addEventListener('message', alMensaje);
    return () => window.removeEventListener('message', alMensaje);
  }, [html]);
  return (
    <div className="visor" role="dialog" aria-modal="true" aria-label={archivo.nombre}>
      <div className="visor-barra">
        <strong>{archivo.nombre}</strong>
        <span className="espacio" />
        <button type="button" onClick={cerrar} autoFocus>
          Cerrar
        </button>
      </div>
      {error ? <CajaError error={error} /> : html === null ? <Cargando texto="Descifrando…" /> : null}
      {html !== null && <iframe ref={marco} src="/visor-informe.html" sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox" title={archivo.nombre} />}
    </div>
  );
}

export function VistaInformes({ alNoAutorizado }: { alNoAutorizado: () => void }) {
  const { datos, error, recargar } = useCarga(() => api.get<Informes>('/api/informes'), [], 60_000, alNoAutorizado);
  const [abierto, setAbierto] = useState<string | null>(null);
  const [visor, setVisor] = useState<Informe | null>(null);
  const [errorDescarga, setErrorDescarga] = useState<unknown>(null);
  if (!datos) return error ? <CajaError error={error} reintentar={recargar} /> : <Cargando />;
  const vigilancia = datos.archivos.find((a) => a.ruta === 'vigilancia-mailhub.md');
  const mdAbierto = datos.archivos.find((a) => a.ruta === abierto);
  const descargar = (a: Informe) => {
    setErrorDescarga(null);
    descargarDescifrado(a).catch((e: unknown) => {
      setErrorDescarga(e);
      if (e instanceof ErrorApi && e.estado === 401) alNoAutorizado();
    });
  };
  return (
    <>
      {error ? <CajaError error={error} reintentar={recargar} /> : null}
      {!datos.disponible && <CajaError error={new Error('La carpeta de informes no está montada en el contenedor (PANEL_INFORMES_DIR).')} />}
      {vigilancia && (
        <section className="tarjeta" aria-labelledby="t-vigilancia">
          <h2 id="t-vigilancia">Vigilancia de mailhub</h2>
          <p className="nota">Actualizado el {fecha(vigilancia.modificado)}.</p>
          <MarkdownInforme archivo={vigilancia} alNoAutorizado={alNoAutorizado} />
        </section>
      )}
      <section className="tarjeta" aria-labelledby="t-informes">
        <h2 id="t-informes">Archivos de informes-mailhub</h2>
        <p className="nota">Solo lectura. Los HTML se abren aislados (sin acceso al panel ni a Internet); el resto se descarga.</p>
        {datos.remoto && (
          <p className="nota">
            Acceso remoto: solo guías, informes y tarjetas de estudio (HTML, Markdown, Excel y CSV de tarjetas), cifrados por el panel y descifrados en este
            navegador. Los CSV de remitentes, los XML de filtros de Gmail y el resto de archivos solo se ven en local.
          </p>
        )}
        {errorDescarga ? <CajaError error={errorDescarga} /> : null}
        {datos.archivos.length === 0 ? (
          <Vacio>La carpeta está vacía.</Vacio>
        ) : (
          <div className="tabla-envoltura">
            <table>
              <thead>
                <tr>
                  <th scope="col">Archivo</th>
                  <th scope="col">Qué es</th>
                  <th scope="col" className="num">Tamaño</th>
                  <th scope="col">Modificado</th>
                  <th scope="col">Abrir</th>
                </tr>
              </thead>
              <tbody>
                {datos.archivos.map((a) => (
                  <tr key={a.ruta}>
                    <td>
                      {a.carpeta && <span className="sutil">{a.carpeta}/</span>}
                      {a.nombre}
                    </td>
                    <td>{DESCRIPCION.find(([p]) => p.test(a.nombre))?.[1] ?? a.tipo.toUpperCase()}</td>
                    <td className="num">{bytes(a.bytes)}</td>
                    <td>{fecha(a.modificado)}</td>
                    <td className="acciones-archivo">
                      {a.tipo === 'md' && (
                        <button type="button" className="enlace" onClick={() => setAbierto(abierto === a.ruta ? null : a.ruta)} aria-expanded={abierto === a.ruta}>
                          {abierto === a.ruta ? 'Ocultar' : 'Ver'}
                        </button>
                      )}
                      {remoto
                        ? a.tipo === 'html' && (
                            <button type="button" className="enlace" onClick={() => setVisor(a)}>
                              Abrir
                            </button>
                          )
                        : ['html', 'pdf', 'txt', 'log', 'json'].includes(a.tipo) && (
                            <a href={url(a)} target="_blank" rel="noopener noreferrer">
                              Abrir
                            </a>
                          )}
                      {remoto ? (
                        <button type="button" className="enlace" onClick={() => descargar(a)}>
                          Descargar
                        </button>
                      ) : (
                        <a href={url(a, true)} download>
                          Descargar
                        </a>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {mdAbierto && (
        <section className="tarjeta" aria-labelledby="t-md">
          <h2 id="t-md">{mdAbierto.ruta}</h2>
          <MarkdownInforme archivo={mdAbierto} alNoAutorizado={alNoAutorizado} />
        </section>
      )}
      {visor && <VisorInforme archivo={visor} cerrar={() => setVisor(null)} alNoAutorizado={alNoAutorizado} />}
    </>
  );
}
