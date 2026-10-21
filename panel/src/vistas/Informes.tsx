import { useEffect, useState } from 'react';
import { api } from '../api';
import { CajaError, Cargando, Vacio, useCarga } from '../comunes';
import { bytes, fecha } from '../formato';
import { Markdown } from '../Markdown';
import type { Informes } from '../tipos';

const url = (ruta: string) => `/informes/${ruta.split('/').map(encodeURIComponent).join('/')}`;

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

function MarkdownRemoto({ ruta }: { ruta: string }) {
  const [texto, setTexto] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    let vivo = true;
    fetch(url(ruta), { credentials: 'omit', cache: 'no-store' })
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((t) => vivo && setTexto(t), (e: unknown) => vivo && setError(e));
    return () => {
      vivo = false;
    };
  }, [ruta]);
  if (error) return <CajaError error={error} />;
  if (texto === null) return <Cargando />;
  return <Markdown texto={texto} />;
}

export function VistaInformes({ alNoAutorizado }: { alNoAutorizado: () => void }) {
  const { datos, error, recargar } = useCarga(() => api.get<Informes>('/api/informes'), [], 60_000, alNoAutorizado);
  const [abierto, setAbierto] = useState<string | null>(null);
  if (!datos) return error ? <CajaError error={error} reintentar={recargar} /> : <Cargando />;
  const vigilancia = datos.archivos.find((a) => a.ruta === 'vigilancia-mailhub.md');
  return (
    <>
      {error ? <CajaError error={error} reintentar={recargar} /> : null}
      {!datos.disponible && <CajaError error={new Error('La carpeta de informes no está montada en el contenedor (PANEL_INFORMES_DIR).')} />}
      {vigilancia && (
        <section className="tarjeta" aria-labelledby="t-vigilancia">
          <h2 id="t-vigilancia">Vigilancia de mailhub</h2>
          <p className="nota">Actualizado el {fecha(vigilancia.modificado)}.</p>
          <MarkdownRemoto ruta={vigilancia.ruta} />
        </section>
      )}
      <section className="tarjeta" aria-labelledby="t-informes">
        <h2 id="t-informes">Archivos de informes-mailhub</h2>
        <p className="nota">Solo lectura. Los HTML se abren aislados (sin acceso al panel ni a Internet); el resto se descarga.</p>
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
                      {['html', 'pdf', 'txt', 'log', 'json'].includes(a.tipo) && (
                        <a href={url(a.ruta)} target="_blank" rel="noopener noreferrer">
                          Abrir
                        </a>
                      )}
                      <a href={`${url(a.ruta)}?descargar=1`} download>
                        Descargar
                      </a>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {abierto && (
        <section className="tarjeta" aria-labelledby="t-md">
          <h2 id="t-md">{abierto}</h2>
          <MarkdownRemoto ruta={abierto} />
        </section>
      )}
    </>
  );
}
