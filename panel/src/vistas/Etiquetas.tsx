import { api } from '../api';
import { CajaError, Cargando, Vacio, useCarga } from '../comunes';
import { n } from '../formato';
import type { Etiqueta, Etiquetas as TEtiquetas } from '../tipos';

export function Muestra({ e }: { e: Pick<Etiqueta, 'bg' | 'fg'> }) {
  return <span className="muestra" aria-hidden="true" style={{ background: e.bg ?? 'transparent', borderColor: e.bg ?? 'currentColor' }} />;
}

export function VistaEtiquetas({ alNoAutorizado, alBuscar }: { alNoAutorizado: () => void; alBuscar: ((cuenta: number, etiqueta: string) => void) | null }) {
  const { datos, error, cargando, recargar } = useCarga(() => api.get<TEtiquetas>('/api/etiquetas'), [], 60_000, alNoAutorizado);
  if (!datos) return error ? <CajaError error={error} reintentar={recargar} /> : <Cargando />;
  if (datos.cuentas.length === 0) return <Vacio>No hay cuentas Gmail.</Vacio>;
  const categorias = datos.etiquetas.filter((e) => !e.subetiqueta);
  return (
    <>
      {error ? <CajaError error={error} reintentar={recargar} /> : null}
      <p className="nota">
        Correos con cada etiqueta de la taxonomía 01–10 que mailhub ha puesto en Gmail (la categoría cuenta cada correo una vez
        aunque tenga varias subetiquetas). Se actualiza cada minuto{cargando ? '…' : '.'}
      </p>
      <div className="tabla-envoltura">
        <table className="tabla-etiquetas">
          <caption className="solo-lectores">Correos por etiqueta y cuenta</caption>
          <thead>
            <tr>
              <th scope="col">Etiqueta</th>
              {datos.cuentas.map((c) => (
                <th key={c.id} scope="col" className="num">
                  #{c.id}
                  <br />
                  <span className="sutil">{c.direccion}</span>
                </th>
              ))}
            </tr>
          </thead>
          {categorias.map((cat) => {
            const subs = datos.etiquetas.filter((e) => e.subetiqueta && e.categoria === cat.categoria);
            return (
              <tbody key={cat.nombre}>
                <tr className="fila-categoria" style={{ background: cat.bg ?? undefined, color: cat.fg ?? undefined }}>
                  <th scope="row">{cat.nombre}</th>
                  {datos.cuentas.map((c) => (
                    <td key={c.id} className="num">
                      {n(c.por_categoria[cat.categoria] ?? 0)}
                    </td>
                  ))}
                </tr>
                {subs.map((s) => (
                  <tr key={s.nombre}>
                    <th scope="row" className="subetiqueta">
                      <Muestra e={s} /> {s.nombre.slice(s.nombre.indexOf('/') + 1)}
                      {!s.auto && <span className="sutil"> (manual)</span>}
                    </th>
                    {datos.cuentas.map((c) => {
                      const v = c.por_etiqueta[s.nombre] ?? 0;
                      return (
                        <td key={c.id} className="num">
                          {v > 0 && !alBuscar ? (
                            n(v)
                          ) : v > 0 && alBuscar ? (
                            <button type="button" className="enlace" onClick={() => alBuscar?.(c.id, s.nombre)} aria-label={`Ver los ${v} correos de ${s.nombre} en la cuenta ${c.id}`}>
                              {n(v)}
                            </button>
                          ) : (
                            <span className="sutil">0</span>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            );
          })}
        </table>
      </div>
    </>
  );
}
