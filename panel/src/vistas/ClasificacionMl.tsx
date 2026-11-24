import { useState } from 'react';
import { api } from '../api';
import { CajaError, Cargando, Chip, EnlaceCorreo, Vacio, useCarga, useConfirmar } from '../comunes';
import { fecha, n } from '../formato';
import type { ClasificacionMl, CorreoMl, Cuenta } from '../tipos';

export const CATEGORIAS: Record<string, string> = {
  '01': '01 Acción',
  '02': '02 Trabajo',
  '03': '03 Educación',
  '04': '04 Personal',
  '05': '05 Finanzas',
  '06': '06 Compras y servicios',
  '07': '07 Cuentas y seguridad',
  '08': '08 Información y suscripciones',
  '09': '09 Trámites y documentos',
  '10': '10 Archivo y control',
};
const EDUCATIVO: Record<string, string> = { si: 'Educativo', no: 'No educativo' };
const FUENTE: Record<string, string> = { usuario: 'corrección tuya', regla: 'regla tuya por remitente', llm: 'modelo local (LLM)' };

type Filtros = { tarea: 'tax17' | 'educativo'; vista: 'dudosos' | 'corregidos' | 'todos'; cuenta: string };

function consulta(f: Filtros, pagina: number): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(f)) if (v) p.set(k, v);
  if (pagina) p.set('pagina', String(pagina));
  return p.toString();
}

// Clasificador clásico en sombra (#976): los correos en los que el modelo duda, para que el usuario diga la categoría
// (01-10) o si es educativo. Las correcciones se usan en el siguiente .\scripts\ml.ps1 actualizar / entrenar y
// mandan sobre la regla por remitente y sobre el LLM. No cambian nada en Gmail ni en Outlook. Solo en local.
export function ClasificacionMlVista({ cuentas, alNoAutorizado }: { cuentas: Cuenta[]; alNoAutorizado: () => void }) {
  const [filtros, setFiltros] = useState<Filtros>({ tarea: 'tax17', vista: 'dudosos', cuenta: '' });
  const [pagina, setPagina] = useState(0);
  const [eleccion, setEleccion] = useState<Record<number, string>>({});
  const datos = useCarga(() => api.get<ClasificacionMl>(`/api/clasificacion/ml?${consulta(filtros, pagina)}`), [filtros, pagina], undefined, alNoAutorizado);
  const { pedir, dialogo } = useConfirmar(datos.recargar);
  const d = datos.datos;
  const opciones = filtros.tarea === 'tax17' ? CATEGORIAS : EDUCATIVO;
  const nombre = (v: string | undefined | null) => (v ? opciones[v] ?? v : '—');
  const cambiar = <K extends keyof Filtros>(k: K, v: Filtros[K]) => {
    setFiltros({ ...filtros, [k]: v });
    setPagina(0);
    setEleccion({});
  };

  const guardar = (c: CorreoMl, etiqueta: string | null) => {
    pedir({
      titulo: etiqueta === null ? 'Quitar corrección' : 'Guardar corrección',
      texto:
        etiqueta === null ? (
          <p>El correo volverá a entrenarse con la regla por remitente o la etiqueta del LLM.</p>
        ) : (
          <p>
            El modelo propone <strong>{nombre(c.prediccion?.clase)}</strong>. Correcto: <strong>{nombre(etiqueta)}</strong>. Se usará en el siguiente
            entrenamiento; no cambia nada en el buzón.
          </p>
        ),
      boton: etiqueta === null ? 'Quitar' : 'Guardar',
      accion: () => api.post('/api/clasificacion/ml/corregir', { correo: c.id, tarea: filtros.tarea, etiqueta, confirmacion: 'CORREGIR' }),
    });
  };

  return (
    <>
      {dialogo}
      <section className="tarjeta" aria-labelledby="t-clasificacion-ml">
        <h2 id="t-clasificacion-ml">Categoría y educativo (clasificador clásico, en sombra)</h2>
        <p className="nota">
          Corrige los correos en los que el modelo duda. Tus correcciones mandan sobre la regla por remitente y sobre el LLM en el siguiente{' '}
          <code>.\scripts\ml.ps1 actualizar --tarea {filtros.tarea}</code>. No cambian etiquetas ni categorías del buzón. Solo en local.
        </p>
        {d && (
          <p className="nota">
            {d.modelo
              ? `Modelo ${d.modelo.version} del ${fecha(d.modelo.creado)} · acuerdo en validación ${d.modelo.acuerdo_pct ?? '—'} % · confianza alta en el ${d.modelo.cobertura_pct ?? '—'} %`
              : 'Aún no hay modelo activo para esta tarea: .\\scripts\\ml.ps1 entrenar'}{' '}
            · {n(d.correcciones)} correcciones guardadas.
          </p>
        )}
        <div className="filtros">
          <label className="campo">
            Qué corregir
            <select value={filtros.tarea} onChange={(e) => cambiar('tarea', e.target.value as Filtros['tarea'])}>
              <option value="tax17">Categoría 01-10</option>
              <option value="educativo">Educativo</option>
            </select>
          </label>
          <label className="campo">
            Correos
            <select value={filtros.vista} onChange={(e) => cambiar('vista', e.target.value as Filtros['vista'])}>
              <option value="dudosos">Dudosos (menor confianza primero)</option>
              <option value="corregidos">Corregidos por ti</option>
              <option value="todos">Todos con predicción</option>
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
        </div>
      </section>

      {datos.error ? <CajaError error={datos.error} reintentar={datos.recargar} /> : null}
      {!d ? (
        datos.error ? null : <Cargando />
      ) : d.correos.length === 0 ? (
        <Vacio>{d.modelo ? 'No hay correos con esos filtros.' : 'Entrena primero el modelo y ejecuta .\\scripts\\ml.ps1 predecir --tarea todas --sombra.'}</Vacio>
      ) : (
        <>
          <p className="nota" aria-live="polite">
            {datos.cargando ? 'Cargando…' : `Correos ${n(d.desde_fila + 1)}–${n(d.desde_fila + d.correos.length)} de ${n(d.total)}`}
          </p>
          <div className="tabla-envoltura">
            <table>
              <thead>
                <tr>
                  <th scope="col">Fecha</th>
                  <th scope="col">Cuenta</th>
                  <th scope="col">Correo</th>
                  <th scope="col">Propuesta del modelo</th>
                  <th scope="col">Etiqueta vigente</th>
                  <th scope="col">Correcta</th>
                </tr>
              </thead>
              <tbody>
                {d.correos.map((c) => {
                  const actual = eleccion[c.id] ?? c.correccion?.etiqueta ?? c.prediccion?.clase ?? (filtros.tarea === 'tax17' ? '10' : 'no');
                  return (
                    <tr key={c.id}>
                      <td>{fecha(c.recibido)}</td>
                      <td>#{c.cuenta_id}</td>
                      <td>
                        <EnlaceCorreo id={c.id}>{c.asunto || '(sin asunto)'}</EnlaceCorreo>
                        <div className="sutil">id {c.id}</div>
                      </td>
                      <td>
                        {nombre(c.prediccion?.clase)}
                        {c.prediccion && <span className="sutil"> · confianza {Math.round(c.prediccion.p * 100)} %</span>}
                      </td>
                      <td>
                        {c.vigente ? (
                          <>
                            {nombre(c.vigente.etiqueta)} <span className="sutil">· {FUENTE[c.vigente.fuente] ?? c.vigente.fuente}</span>
                          </>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td>
                        {c.correccion && <Chip tono="info">corregido: {nombre(c.correccion.etiqueta)}</Chip>}
                        <label className="campo">
                          <span className="sr-only">Etiqueta correcta</span>
                          <select value={actual} onChange={(e) => setEleccion({ ...eleccion, [c.id]: e.target.value })}>
                            {Object.entries(opciones).map(([v, t]) => (
                              <option key={v} value={v}>
                                {t}
                              </option>
                            ))}
                          </select>
                        </label>
                        <div className="botones">
                          <button type="button" className="principal" onClick={() => guardar(c, actual)}>
                            Guardar
                          </button>
                          {c.correccion && (
                            <button type="button" onClick={() => guardar(c, null)}>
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
            <button type="button" disabled={d.desde_fila + d.correos.length >= d.total} onClick={() => setPagina(pagina + 1)}>
              Siguientes
            </button>
          </div>
        </>
      )}
    </>
  );
}
