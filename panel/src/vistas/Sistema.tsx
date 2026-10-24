import { api } from '../api';
import { CajaError, Cargando, Chip, Vacio, useConfirmar } from '../comunes';
import { duracion, fecha, hace, n } from '../formato';
import type { Concurrencia, Estado as TEstado } from '../tipos';

const ACCIONES: Record<string, string> = {
  reglas_pausar: 'Pausar reglas',
  reglas_activar: 'Activar reglas',
  papelera_activar: 'Activar candidato a papelera',
  papelera_desactivar: 'Desactivar candidato a papelera',
  historico_reintentar: 'Reintentar histórico',
  tema_corregir: 'Corregir tema de un recurso',
  tema_confirmar: 'Confirmar tema de un recurso',
  tema_quitar: 'Quitar corrección de tema',
};

// La antigua tarjeta «Reglas de 03»: el modo de las reglas automáticas del workflow 03 de n8n.
function TarjetaReglas({ estado, pedir }: { estado: TEstado; pedir: ReturnType<typeof useConfirmar>['pedir'] }) {
  const r = estado.reglas;
  if (!r) return null;
  const tono = r.modo === 'activo' ? 'ok' : r.modo === 'pausado' ? 'error' : 'aviso';
  return (
    <section className="tarjeta" aria-labelledby="t-reglas">
      <h2 id="t-reglas">Reglas automáticas</h2>
      <p className="grande">
        <Chip tono={tono}>{r.modo === 'activo' ? 'Activas' : r.modo === 'pausado' ? 'Pausadas' : 'Simulacro'}</Chip>
      </p>
      <p className="nota">
        Son las reglas que revisan cada correo que llega y le ponen etiquetas y alertas (las ejecuta el flujo 03 de n8n).
      </p>
      <p className="nota">
        {r.modo === 'activo' && 'Ponen etiquetas y alertas y encolan sus acciones (50 correos por ejecución; freno de 300 en 24 h o 50 % de un lote).'}
        {r.modo === 'pausado' && 'Solo se anota lo que harían (mail.rule_log). La pausa la pone el freno automático o un usuario.'}
        {r.modo === 'simulacro' && `Simulacro hasta ${fecha(r.simulacro_hasta)}: solo se anota lo que harían.`}
      </p>
      <div className="botones">
        <button
          type="button"
          className="peligro"
          disabled={r.modo === 'pausado'}
          onClick={() =>
            pedir({
              titulo: 'Pausar reglas',
              texto: <p>Las reglas automáticas dejarán de aplicar etiquetas, alertas y acciones: solo anotarán lo que harían. El histórico de Gmail también espera. Es lo mismo que <code>scripts\reglas-modo.ps1 -Pausar</code>.</p>,
              boton: 'Pausar',
              peligro: true,
              accion: () => api.post('/api/reglas', { modo: 'pausado' }),
            })
          }
        >
          Pausar reglas
        </button>
        <button
          type="button"
          className="principal"
          disabled={r.modo === 'activo'}
          onClick={() =>
            pedir({
              titulo: 'Activar reglas',
              texto: (
                <>
                  <p>Desde ese momento las reglas ponen etiquetas y alertas y encolan sus acciones en el buzón (con el límite de 50 correos por ejecución y el freno de 300 acciones en 24 h o el 50 % de un lote).</p>
                  <p>Lo anotado durante el simulacro o la pausa <strong>no</strong> se aplica. Es lo mismo que <code>scripts\reglas-modo.ps1 -Activar</code>.</p>
                </>
              ),
              boton: 'Activar',
              palabra: 'ACTIVAR',
              accion: () => api.post('/api/reglas', { modo: 'activo', confirmacion: 'ACTIVAR' }),
            })
          }
        >
          Activar reglas
        </button>
      </div>
    </section>
  );
}

function TarjetaServicios({ estado }: { estado: TEstado }) {
  return (
    <section className="tarjeta" aria-labelledby="t-servicios">
      <h2 id="t-servicios">Servicios</h2>
      <ul className="lista-servicios">
        {estado.servicios.map((s) => (
          <li key={s.nombre}>
            <Chip tono={s.ok ? 'ok' : 'error'}>{s.ok ? 'responde' : 'no responde'}</Chip> <strong>{s.nombre}</strong>
            {s.detalle && <span className="sutil"> · {s.detalle}</span>}
            {s.ms !== null && <span className="sutil"> · {s.ms} ms</span>}
          </li>
        ))}
      </ul>
      {estado.n8n && !estado.n8n.error && (
        <p className="nota">
          n8n: {n(estado.n8n.publicados)} workflows publicados · {n(estado.n8n.errores_24h)} ejecuciones con error en 24 h ·{' '}
          <span className={estado.n8n.colgadas_10m ? 'aviso-texto' : ''}>{n(estado.n8n.colgadas_10m)} en curso hace más de 10 min</span>
        </p>
      )}
      <p className="nota">Señal indirecta por la red de compose (el panel no ve Docker).</p>
    </section>
  );
}

const SEMAFORO = {
  verde: { tono: 'ok', texto: 'Verde: sin sobrecarga' },
  ambar: { tono: 'aviso', texto: 'Ámbar: vigilar' },
  rojo: { tono: 'error', texto: 'Rojo: sobrecarga o trabajo repetido' },
} as const;

const segundos = (v: number | null) => (v === null ? '—' : `${String(v).replace('.', ',')} s`);

function TarjetaConcurrencia({ c }: { c: Concurrencia | undefined }) {
  if (!c) return null;
  const x = c.n8n;
  const o = c.ollama;
  const d = c.dobles;
  const s = c.semaforo;
  return (
    <section className="tarjeta ancha" aria-labelledby="t-concurrencia">
      <h2 id="t-concurrencia">Concurrencia y carga</h2>
      {c.error && <p className="nota aviso-texto">{c.error}</p>}
      {s && (
        <>
          <p className="grande">
            <Chip tono={SEMAFORO[s.color].tono}>{SEMAFORO[s.color].texto}</Chip>
          </p>
          {s.motivos.length ? (
            <ul className="nota">
              {s.motivos.map((m) => (
                <li key={m}>{m}</li>
              ))}
            </ul>
          ) : (
            <p className="nota">Ningún disparador ha arrancado mientras seguía su ejecución anterior, Ollama atiende a un solo consumidor y ningún correo está reservado dos veces.</p>
          )}
        </>
      )}
      {d && d.acciones > 0 && (
        <p className="caja-error" role="alert">
          {n(d.acciones)} {d.acciones === 1 ? 'correo tiene' : 'correos tienen'} la misma acción reservada por dos ejecuciones a la vez.
        </p>
      )}
      <p className="nota">
        Normal: disparadores distintos a la vez (la cola de acciones, el histórico y la IA son tramos distintos del mismo workflow). Sobrecarga: un disparador que
        arranca cuando el anterior sigue (solape), dos consumidores de Ollama a la vez o un mismo correo reservado dos veces.
      </p>

      {x?.error ? (
        <p className="nota aviso-texto">n8n: {x.error}</p>
      ) : (
        x && (
          <>
            <h3>Ejecuciones de n8n</h3>
            <dl className="cifras">
              <div><dt>En curso ahora</dt><dd>{n(x.en_curso)}</dd></div>
              <div><dt>Ejecuciones (1 h)</dt><dd>{n(x.ejecuciones_1h)}</dd></div>
              <div><dt>Solapes (1 h)</dt><dd className={x.solapes_1h ? 'aviso-texto' : ''}>{n(x.solapes_1h)}</dd></div>
              <div><dt>Máximo a la vez (1 h)</dt><dd>{n(x.concurrencia_max_1h)}</dd></div>
            </dl>
            <div className="tabla-envoltura">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Cuenta · disparador</th>
                    <th scope="col">En curso</th>
                    <th scope="col">Ejecuciones (1 h)</th>
                    <th scope="col">Solapes (1 h)</th>
                    <th scope="col">Duración media</th>
                    <th scope="col">p95</th>
                    <th scope="col">Con error (1 h)</th>
                    <th scope="col">Última</th>
                  </tr>
                </thead>
                <tbody>
                  {(x.workflows ?? []).flatMap((w) =>
                    w.disparadores.map((t) => (
                      <tr key={`${w.id}-${t.nombre}`}>
                        <th scope="row">
                          {w.cuenta_id !== null ? `#${w.cuenta_id}` : w.nombre} <span className="sutil">· {t.nombre}</span>
                        </th>
                        <td>
                          {n(t.en_curso)}
                          {t.en_curso_desde_s !== null && <span className="sutil"> (desde hace {duracion(t.en_curso_desde_s / 60)})</span>}
                        </td>
                        <td>{n(t.ejecuciones_1h)}</td>
                        <td className={t.solapes_1h ? 'aviso-texto' : ''}>{n(t.solapes_1h)}</td>
                        <td>{segundos(t.media_s)}</td>
                        <td>{segundos(t.p95_s)}</td>
                        <td className={t.errores_1h ? 'aviso-texto' : ''}>{n(t.errores_1h)}</td>
                        <td>{hace(t.ultima)}</td>
                      </tr>
                    )),
                  )}
                </tbody>
              </table>
            </div>
          </>
        )
      )}

      {o && (
        <>
          <h3>Ollama</h3>
          <dl className="cifras">
            <div><dt>Consumidores a la vez</dt><dd className={o.a_la_vez > 1 ? 'aviso-texto' : ''}>{n(o.a_la_vez)}</dd></div>
            <div><dt>En cola (reservados)</dt><dd>{n(o.en_cola)}</dd></div>
            <div><dt>Reintentos y errores (1 h)</dt><dd className={o.reintentos_1h >= 3 ? 'aviso-texto' : ''}>{n(o.reintentos_1h)}</dd></div>
            <div><dt>Correos hechos (1 h)</dt><dd>{n(o.hechos_1h)}</dd></div>
          </dl>
          <ul className="lista-servicios">
            {o.consumidores.map((k) => (
              <li key={k.nombre}>
                <Chip tono={k.activo ? 'info' : 'ok'}>{k.activo ? 'trabajando' : 'en espera'}</Chip> <strong>{k.nombre}</strong>
                {k.activo && <span className="sutil"> · desde {hace(k.desde)} · {n(k.reservados)} reservados</span>}
              </li>
            ))}
          </ul>
          <p className="nota">
            Ollama atiende una petición a la vez con un solo modelo cargado: lo reservado por un tramo espera en su cola. Reintentos y errores: correos de 16 y 17 que
            fallaron o se volvieron a reservar en la última hora (por ejemplo, un HTTP 500 de Ollama).
          </p>
        </>
      )}
      {d && (
        <p className="nota">
          Reservas dobles: {n(d.acciones)} acciones · reservas caducadas de IA {n(d.ia_caducadas)} y de adjuntos {n(d.adjuntos_caducados)} · mismo correo en 16 y 17
          a la vez {n(d.mismo_correo_16_y_17)} (tramos distintos: no es duplicado, pero suma carga).
        </p>
      )}
    </section>
  );
}

// Pestaña técnica (#980): reglas automáticas, servicios, concurrencia y carga, errores técnicos y auditoría del panel.
export function VistaSistema({ estado, error, recargar }: { estado: TEstado | null; error: unknown; recargar: () => void }) {
  const { pedir, dialogo } = useConfirmar(recargar);
  if (!estado) return error ? <CajaError error={error} reintentar={recargar} /> : <Cargando texto="Calculando el estado (tarda unos segundos)…" />;
  return (
    <>
      {dialogo}
      {error ? <CajaError error={error} reintentar={recargar} /> : null}
      {estado.error && <CajaError error={new Error(`Postgres: ${estado.error}`)} reintentar={recargar} />}
      <div className="rejilla">
        <TarjetaReglas estado={estado} pedir={pedir} />
        <TarjetaServicios estado={estado} />
      </div>

      <TarjetaConcurrencia c={estado.concurrencia} />

      <section className="tarjeta" aria-labelledby="t-errores">
        <h2 id="t-errores">Últimos errores técnicos</h2>
        <p className="nota">Redactados: sin direcciones ni identificadores largos.</p>
        {estado.errores?.length || estado.n8n?.ultimos_errores?.length ? (
          <div className="tabla-envoltura">
            <table>
              <thead>
                <tr>
                  <th scope="col">Cuándo</th>
                  <th scope="col">Origen</th>
                  <th scope="col">Cuenta</th>
                  <th scope="col">Detalle</th>
                </tr>
              </thead>
              <tbody>
                {(estado.n8n?.ultimos_errores ?? []).map((x, i) => (
                  <tr key={`n${i}`}>
                    <td>{fecha(x.cuando)}</td>
                    <td>n8n ({x.modo})</td>
                    <td>—</td>
                    <td>Ejecución con error: {x.workflow ?? '?'}</td>
                  </tr>
                ))}
                {(estado.errores ?? []).map((x, i) => (
                  <tr key={`e${i}`}>
                    <td>{fecha(x.cuando)}</td>
                    <td>
                      {x.origen}
                      {x.regla && <span className="sutil"> · {x.regla}</span>}
                    </td>
                    <td>{x.cuenta_id !== null ? `#${x.cuenta_id}` : '—'}</td>
                    <td className="error-texto">
                      {x.error}
                      {x.intentos !== null && <span className="sutil"> ({x.intentos} intentos)</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Vacio>Sin errores técnicos recientes.</Vacio>
        )}
      </section>

      <section className="tarjeta" aria-labelledby="t-auditoria">
        <h2 id="t-auditoria">Cambios hechos desde el panel</h2>
        {estado.auditoria?.length ? (
          <div className="tabla-envoltura">
            <table>
              <thead>
                <tr>
                  <th scope="col">Cuándo</th>
                  <th scope="col">Acción</th>
                  <th scope="col">Cuenta</th>
                  <th scope="col">Antes → después</th>
                </tr>
              </thead>
              <tbody>
                {estado.auditoria.map((a, i) => (
                  <tr key={i}>
                    <td>{fecha(a.creado)}</td>
                    <td>{ACCIONES[a.accion] ?? a.accion}</td>
                    <td>{a.cuenta_id !== null ? `#${a.cuenta_id}` : '—'}</td>
                    <td>
                      {a.antes ?? '—'} → {a.despues ?? '—'}
                      {!a.cambio && <span className="sutil"> (sin cambio)</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Vacio>Todavía no se ha cambiado nada desde el panel.</Vacio>
        )}
      </section>
    </>
  );
}
