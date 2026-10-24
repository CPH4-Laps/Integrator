import { useState } from 'react';
import { api } from '../api';
import { CajaError, Cargando, Chip, EnlaceCorreo, Vacio, useCarga, useConfirmar } from '../comunes';
import { fecha, n } from '../formato';
import type { Clasificacion, Cuenta, RecursoClasificado } from '../tipos';
import { ClasificacionMlVista } from './ClasificacionMl';

const METODO: Record<string, string> = {
  'terminos+similitud': 'términos y similitud',
  terminos: 'términos',
  similitud: 'similitud',
  modelo: 'modelo local con cita',
  usuario: 'corrección tuya',
  regla_remitente: 'regla tuya por remitente',
  provisional: 'provisional',
  emergente: 'tema detectado',
  sin_tema: 'sin tema',
};

type Filtros = { tema: string; cuenta: string; revision: string };

function consulta(f: Filtros, pagina: number): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(f)) if (v) p.set(k, v);
  if (pagina) p.set('pagina', String(pagina));
  return p.toString();
}

// Dos partes, solo en local: temas del informe por temas (#925) y categoría / educativo del clasificador clásico (#976).
export function VistaClasificacion({ cuentas, alNoAutorizado }: { cuentas: Cuenta[]; alNoAutorizado: () => void }) {
  const [parte, setParte] = useState<'temas' | 'ml'>('temas');
  return (
    <>
      <div className="botones" role="group" aria-label="Qué revisar">
        <button type="button" className={parte === 'temas' ? 'principal' : undefined} aria-pressed={parte === 'temas'} onClick={() => setParte('temas')}>
          Temas
        </button>
        <button type="button" className={parte === 'ml' ? 'principal' : undefined} aria-pressed={parte === 'ml'} onClick={() => setParte('ml')}>
          Categoría y educativo
        </button>
      </div>
      {parte === 'temas' ? (
        <ClasificacionTemas cuentas={cuentas} alNoAutorizado={alNoAutorizado} />
      ) : (
        <ClasificacionMlVista cuentas={cuentas} alNoAutorizado={alNoAutorizado} />
      )}
    </>
  );
}

// Revisión del informe por temas (#925): el usuario marca el tema correcto de un recurso (o confirma el asignado).
// La corrección manda en el siguiente informe, sirve de ejemplo para los recursos parecidos y es la verdad con la que
// scripts\informe-temas.ps1 -Metricas mide la precisión por tema. Solo en local.
function ClasificacionTemas({ cuentas, alNoAutorizado }: { cuentas: Cuenta[]; alNoAutorizado: () => void }) {
  const [filtros, setFiltros] = useState<Filtros>({ tema: '', cuenta: '', revision: 'sin_revisar' });
  const [pagina, setPagina] = useState(0);
  const [eleccion, setEleccion] = useState<Record<number, string>>({});
  const datos = useCarga(() => api.get<Clasificacion>(`/api/clasificacion?${consulta(filtros, pagina)}`), [filtros, pagina], undefined, alNoAutorizado);
  const { pedir, dialogo } = useConfirmar(datos.recargar);
  const d = datos.datos;
  const nombre = (id: string) => d?.temas.find((t) => t.id === id)?.nombre ?? id;
  const cambiar = (k: keyof Filtros, v: string) => {
    setFiltros({ ...filtros, [k]: v });
    setPagina(0);
  };

  const guardar = (r: RecursoClasificado, tema: string | null) => {
    const principal = r.asignados[0]?.tema;
    const titulo = tema === null ? 'Quitar corrección' : tema === principal ? 'Confirmar tema' : 'Corregir tema';
    pedir({
      titulo,
      texto:
        tema === null ? (
          <p>El recurso volverá a clasificarse solo en el próximo informe.</p>
        ) : (
          <p>
            Asignado: <strong>{r.asignados.map((a) => nombre(a.tema)).join(', ') || 'Otros'}</strong>. Tema correcto: <strong>{nombre(tema)}</strong>. Se
            aplicará al regenerar el informe y servirá de ejemplo para recursos parecidos.
          </p>
        ),
      boton: titulo,
      accion: () => api.post('/api/clasificacion/corregir', { correo: r.id, tema, confirmacion: 'CORREGIR' }),
    });
  };

  return (
    <>
      {dialogo}
      <section className="tarjeta" aria-labelledby="t-clasificacion">
        <h2 id="t-clasificacion">Clasificación del informe por temas</h2>
        <p className="nota">
          Marca el tema correcto de los recursos mal clasificados (o confirma los que están bien). Las correcciones se aplican al regenerar el informe con{' '}
          <code>.\scripts\informe-temas.ps1</code>, sirven de ejemplo al modelo para recursos parecidos y permiten medir la precisión por tema con{' '}
          <code>-Metricas</code>. Solo en local.
        </p>
        {d && (
          <p className="nota">
            Asignación {d.version ?? '—'} del {fecha(d.generado)} · {n(d.correcciones)} correcciones guardadas.
          </p>
        )}
        <div className="filtros">
          <label className="campo">
            Tema asignado
            <select value={filtros.tema} onChange={(e) => cambiar('tema', e.target.value)}>
              <option value="">Todos</option>
              {(d?.temas ?? []).map((t) => (
                <option key={t.id} value={t.id}>
                  {t.nombre}
                </option>
              ))}
            </select>
          </label>
          <label className="campo">
            Cuenta
            <select value={filtros.cuenta} onChange={(e) => cambiar('cuenta', e.target.value)}>
              <option value="">Todas</option>
              {cuentas.map((c) => (
                <option key={c.id} value={String(c.id)}>
                  #{c.id} · {c.direccion}
                </option>
              ))}
            </select>
          </label>
          <label className="campo">
            Revisión
            <select value={filtros.revision} onChange={(e) => cambiar('revision', e.target.value)}>
              <option value="sin_revisar">Sin revisar</option>
              <option value="revisados">Revisados</option>
              <option value="todos">Todos</option>
            </select>
          </label>
        </div>
      </section>

      {datos.error ? <CajaError error={datos.error} reintentar={datos.recargar} /> : null}
      {!d ? (
        datos.error ? null : <Cargando />
      ) : d.recursos.length === 0 ? (
        <Vacio>{d.version ? 'No hay recursos con esos filtros.' : 'Aún no hay asignaciones: genera el informe con .\\scripts\\informe-temas.ps1.'}</Vacio>
      ) : (
        <>
          <p className="nota" aria-live="polite">
            {datos.cargando ? 'Cargando…' : `Recursos ${n(d.desde_fila + 1)}–${n(d.desde_fila + d.recursos.length)} de ${n(d.total)}`}
          </p>
          <div className="tabla-envoltura">
            <table>
              <thead>
                <tr>
                  <th scope="col">Fecha</th>
                  <th scope="col">Cuenta</th>
                  <th scope="col">Recurso</th>
                  <th scope="col">Tema asignado</th>
                  <th scope="col">Tema correcto</th>
                </tr>
              </thead>
              <tbody>
                {d.recursos.map((r) => {
                  const actual = eleccion[r.id] ?? r.correccion?.tema ?? r.asignados[0]?.tema ?? 'otros';
                  return (
                    <tr key={r.id}>
                      <td>{fecha(r.recibido)}</td>
                      <td>#{r.cuenta_id}</td>
                      <td>
                        <EnlaceCorreo id={r.id}>{r.asunto || '(sin asunto)'}</EnlaceCorreo>
                        {r.tema_est && <div className="extracto">{r.tema_est}</div>}
                      </td>
                      <td>
                        {r.asignados.map((a) => (
                          <div key={a.tema}>
                            {nombre(a.tema)}{' '}
                            <span className="sutil">
                              · {METODO[a.metodo] ?? a.metodo}
                              {a.confianza ? ` · confianza ${a.confianza}` : ''}
                            </span>
                          </div>
                        ))}
                      </td>
                      <td>
                        {r.correccion && (
                          <Chip tono={r.correccion.tema === r.asignados[0]?.tema ? 'ok' : 'info'}>
                            {r.correccion.tema === r.asignados[0]?.tema ? 'confirmado' : `corregido: ${nombre(r.correccion.tema)}`}
                          </Chip>
                        )}
                        <label className="campo">
                          <span className="sr-only">Tema correcto</span>
                          <select value={actual} onChange={(e) => setEleccion({ ...eleccion, [r.id]: e.target.value })}>
                            {d.temas.map((t) => (
                              <option key={t.id} value={t.id}>
                                {t.nombre}
                              </option>
                            ))}
                          </select>
                        </label>
                        <div className="botones">
                          <button type="button" className="principal" onClick={() => guardar(r, actual)}>
                            {actual === r.asignados[0]?.tema ? 'Confirmar' : 'Corregir'}
                          </button>
                          {r.correccion && (
                            <button type="button" onClick={() => guardar(r, null)}>
                              Quitar
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="botones paginacion">
            <button type="button" disabled={pagina === 0} onClick={() => setPagina(pagina - 1)}>
              Anteriores
            </button>
            <button type="button" disabled={d.desde_fila + d.recursos.length >= d.total} onClick={() => setPagina(pagina + 1)}>
              Siguientes
            </button>
          </div>
        </>
      )}
    </>
  );
}
