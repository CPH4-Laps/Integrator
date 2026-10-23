import { api } from '../api';
import { Barra, CajaError, Cargando, Chip, Vacio, useConfirmar } from '../comunes';
import { duracion, fecha, hace, n } from '../formato';
import type { Carpetas, ColaIa, Concurrencia, Contador, Cuenta, Estado as TEstado } from '../tipos';

const ESPERAS: Record<string, string> = {
  reglas_pausado: 'esperando: reglas pausadas',
  reglas_simulacro: 'esperando: reglas en simulacro',
  cuenta_desactivada: 'esperando: cuenta desactivada',
  reintento: 'esperando: reintento tras errores',
  lote_en_curso: 'lote en curso',
  tope_24h: 'esperando: freno de 300 en 24 h',
};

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

function TarjetaReglas({ estado, pedir }: { estado: TEstado; pedir: ReturnType<typeof useConfirmar>['pedir'] }) {
  const r = estado.reglas;
  if (!r) return null;
  const tono = r.modo === 'activo' ? 'ok' : r.modo === 'pausado' ? 'error' : 'aviso';
  return (
    <section className="tarjeta" aria-labelledby="t-reglas">
      <h2 id="t-reglas">Reglas de 03</h2>
      <p className="grande">
        <Chip tono={tono}>{r.modo === 'activo' ? 'Activas' : r.modo === 'pausado' ? 'Pausadas' : 'Simulacro'}</Chip>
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
              texto: <p>Las reglas de 03 dejarán de aplicar etiquetas, alertas y acciones: solo anotarán lo que harían. El histórico de Gmail también espera. Es lo mismo que <code>scripts\reglas-modo.ps1 -Pausar</code>.</p>,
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

const PROVEEDORES: Record<string, string> = { gmail: 'Gmail', outlook: 'Outlook' };

function TarjetaContador({ k, cuentas }: { k: Contador | undefined; cuentas: Cuenta[] }) {
  if (!k) return null;
  const direccion = new Map(cuentas.map((c) => [c.id, c.direccion]));
  return (
    <section className="tarjeta contador" aria-labelledby="t-contador">
      <h2 id="t-contador">Correos guardados</h2>
      {k.error || k.total === undefined ? (
        <p className="nota aviso-texto">Contador no disponible{k.error ? `: ${k.error}` : ''}.</p>
      ) : (
        <>
          <p className="contador-total" aria-describedby="t-contador-nota">{n(k.total)}</p>
          <p id="t-contador-nota" className="nota">En local, de todas las cuentas{k.sin_cuenta ? ` (${n(k.sin_cuenta)} de cuentas ya no configuradas)` : ''}.</p>
          <dl className="cifras">
            <div><dt>Ingeridos (24 h)</dt><dd>{n(k.ingeridos_24h)}</dd></div>
            <div><dt>Histórico pendiente</dt><dd>{n(k.historico_pendiente)}</dd></div>
            <div><dt>Borrados en Gmail, conservados</dt><dd>{n(k.borrados_en_gmail)}</dd></div>
          </dl>
          {k.por_cuenta?.length ? (
            <ul className="contador-cuentas">
              {k.por_cuenta.map((c) => (
                <li key={c.id}>
                  <span>
                    <strong>{PROVEEDORES[c.proveedor] ?? c.proveedor}</strong> #{c.id}{' '}
                    <span className="sutil direccion">{direccion.get(c.id) ?? ''}</span>
                  </span>
                  <span className="contador-n">{n(c.correos)}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </>
      )}
    </section>
  );
}

function TarjetaCuenta({ c, pedir }: { c: Cuenta; pedir: ReturnType<typeof useConfirmar>['pedir'] }) {
  const h = c.historico;
  const e = c.etiquetas;
  const total = h ? Math.max(h.listados, h.estimado ?? 0) : 0;
  return (
    <section className="tarjeta cuenta" aria-labelledby={`t-cuenta-${c.id}`}>
      <h2 id={`t-cuenta-${c.id}`}>
        Cuenta #{c.id} <span className="sutil">· {c.proveedor}{c.tipo !== 'personal' ? ` (${c.tipo})` : ''}</span>
      </h2>
      <p className="direccion">{c.direccion}</p>
      <p>
        {!c.activa && <Chip tono="aviso">desactivada</Chip>} {n(c.correos)} correos · último {hace(c.ultimo_correo)}
        {c.borrados_en_gmail > 0 && <> · {n(c.borrados_en_gmail)} {c.proveedor === 'outlook' ? 'ya no están en la Bandeja de entrada' : 'ya borrados en Gmail'}</>}
      </p>

      <h3>Histórico</h3>
      {h ? (
        <>
          <p>
            <Chip tono={h.estado === 'terminado' ? 'ok' : h.errores_seguidos > 0 ? 'aviso' : 'info'}>{h.estado}</Chip>{' '}
            {h.estado === 'terminado' ? `el ${fecha(h.terminado)}` : h.espera ? (ESPERAS[h.espera] ?? `esperando: ${h.espera}`) : ''}
            {h.ultimo_paso && h.estado !== 'terminado' && <span className="sutil"> · último paso {hace(h.ultimo_paso)}</span>}
          </p>
          <Barra valor={h.importados} maximo={total || h.importados || 1} etiqueta="Importados" aviso={2} />
          <p className="nota">
            Pendientes {n(h.pendientes)} · en curso {n(h.en_curso)} · omitidos {n(h.omitidos)} · páginas {n(h.paginas)}
            {h.estimado !== null && <> · estimado {n(h.estimado)}</>}
          </p>
          {h.errores_seguidos > 0 && (
            <p className="nota aviso-texto">
              {n(h.errores_seguidos)} errores seguidos{h.reintento_en_min !== null && <>, reintento en {h.reintento_en_min} min</>}
              {h.ultimo_error_en && <> · último el {fecha(h.ultimo_error_en)}</>}
              {h.ultimo_error && <>: {h.ultimo_error}</>}
            </p>
          )}
          {h.estado !== 'terminado' && (
            <button
              type="button"
              disabled={h.errores_seguidos === 0 && h.reintento_en_min === null}
              onClick={() =>
                pedir({
                  titulo: `Reintentar histórico de la cuenta #${c.id}`,
                  texto: <p>Quita la espera tras errores (errores seguidos a 0, sin reintento programado): el 00 lo vuelve a intentar en su siguiente vuelta. No toca el cursor, los ids ni el freno.</p>,
                  boton: 'Reintentar',
                  accion: () => api.post(`/api/cuentas/${c.id}/historico/reintentar`, {}),
                })
              }
            >
              Reintentar histórico
            </button>
          )}
        </>
      ) : (
        <p className="nota">Sin importación de histórico.</p>
      )}

      {e && (
        <>
          <h3>{c.proveedor === 'outlook' ? 'Categorías en Outlook' : 'Etiquetas en Gmail'}</h3>
          <dl className="cifras">
            <div><dt>Por encolar</dt><dd>{n(e.por_encolar)}</dd></div>
            <div><dt>Por quitar</dt><dd>{n(e.por_quitar)}</dd></div>
            <div><dt>Pendientes</dt><dd>{n(e.pendientes)}</dd></div>
            <div><dt>Hechas</dt><dd>{n(e.hechas)}</dd></div>
            <div><dt>Con error</dt><dd className={e.con_error ? 'aviso-texto' : ''}>{n(e.con_error)}</dd></div>
            <div><dt>Correos etiquetados</dt><dd>{n(e.correos_etiquetados)}</dd></div>
          </dl>
          <Barra valor={e.usadas_24h} maximo={e.tope_24h} etiqueta={c.proveedor === 'outlook' ? 'Tope de categorías (24 h)' : 'Tope de etiquetas (24 h)'} />
        </>
      )}
      <Barra valor={c.freno.usadas_24h} maximo={c.freno.tope_24h} etiqueta="Freno de reglas (24 h)" />
      <p className="nota">
        Otras acciones: {n(c.acciones.pendientes)} pendientes · {n(c.acciones.con_error)} con error
      </p>

      {c.carpetas && <CarpetasOutlook k={c.carpetas} />}

      {c.papelera !== null && (
        <div className="fila-control">
          <span>
            Candidato a papelera en Gmail: <Chip tono={c.papelera ? 'ok' : 'info'}>{c.papelera ? 'activado' : 'desactivado'}</Chip>
          </span>
          <button
            type="button"
            onClick={() =>
              pedir({
                titulo: `${c.papelera ? 'Desactivar' : 'Activar'} candidato a papelera en la cuenta #${c.id}`,
                texto: c.papelera ? (
                  <p>mailhub dejará de poner «10 ARCHIVO Y CONTROL/Candidato a papelera» y la quitará de los correos donde la puso (la etiqueta local se conserva para los informes). Se aplica en la siguiente vuelta de 04, dentro del tope de 24 h.</p>
                ) : (
                  <p>mailhub creará en Gmail «10 ARCHIVO Y CONTROL/Candidato a papelera» y la pondrá a promociones, redes y avisos de apps sin adjuntos y a webinars vencidos, también en el histórico. Nunca borra ni archiva. Se aplica en la siguiente vuelta de 04, dentro del tope de 24 h.</p>
                ),
                boton: c.papelera ? 'Desactivar' : 'Activar',
                accion: () => api.post(`/api/cuentas/${c.id}/papelera`, { activar: !c.papelera }),
              })
            }
          >
            {c.papelera ? 'Desactivar' : 'Activar'}
          </button>
        </div>
      )}
    </section>
  );
}

const CONOCIDAS: Record<string, string> = {
  inbox: 'Bandeja de entrada', drafts: 'Borradores', outbox: 'Bandeja de salida', sentitems: 'Enviados',
  deleteditems: 'Elementos eliminados', junkemail: 'Correo no deseado', archive: 'Archivo',
};

// Carpetas de Outlook (#902, migración 051): mailhub solo las lee; nunca mueve, crea, renombra ni borra.
function CarpetasOutlook({ k }: { k: Carpetas }) {
  return (
    <>
      <h3>
        Carpetas: <Chip tono="ok">solo lectura</Chip>
      </h3>
      <p className="nota">
        mailhub nunca mueve, archiva, copia, borra ni reenvía en Outlook: solo pone o quita sus categorías 01–10 en la Bandeja de entrada.
        Otras carpetas: no se copia ningún correo
        {' · '}marcar como leído: {k.marcar_leido ? 'permitido en la Bandeja de entrada' : 'desactivado'}
        {k.acciones_bloqueadas > 0 && <span className="aviso-texto"> · {n(k.acciones_bloqueadas)} acciones bloqueadas por la lista blanca</span>}
      </p>
      <p className="nota">
        Inventario: {n(k.total)} carpetas{k.leidas_en ? ` · leído el ${fecha(k.leidas_en)}` : k.estado ? ' · leyendo…' : ' · aún sin leer'}
        {k.errores_seguidos > 0 && <span className="aviso-texto"> · {n(k.errores_seguidos)} errores seguidos{k.ultimo_error ? `: ${k.ultimo_error}` : ''}</span>}
      </p>
      {k.indice && (
        <p className="nota">
          Índice remitente→carpeta: {k.indice.activo ? 'activo' : 'desactivado'} · {n(k.indice.carpetas_indexadas)} de {n(k.indice.carpetas_indexables)} carpetas
          {' · '}{n(k.indice.remitentes_unicos)} remitentes · {n(k.indice.correos_indexados)} correos contados (sin copiar ninguno)
          {' · '}{n(k.indice.carpetas_con_categoria)} carpetas con categoría · {n(k.indice.correos_con_sugerencia)} correos con carpeta sugerida
        </p>
      )}
      {k.inventario.length > 0 && (
        <details>
          <summary>Ver carpetas</summary>
          <div className="tabla-envoltura">
          <table>
            <thead>
              <tr><th scope="col">Carpeta</th><th scope="col">Correos</th><th scope="col">Sin leer</th></tr>
            </thead>
            <tbody>
              {k.inventario.map((f, i) => (
                <tr key={i}>
                  <td>{f.conocida ? CONOCIDAS[f.conocida] ?? f.ruta : f.ruta ?? '…'}</td>
                  <td>{f.total === null ? '—' : n(f.total)}</td>
                  <td>{f.no_leidos === null ? '—' : n(f.no_leidos)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        </details>
      )}
    </>
  );
}

function FilaIa({ nombre, cola }: { nombre: string; cola: ColaIa }) {
  const eta = cola.hechos_1h > 0 ? (cola.pendientes / cola.hechos_1h) * 60 : null;
  return (
    <tr>
      <th scope="row">
        {nombre} <span className="sutil">({cola.version})</span>
      </th>
      <td>{n(cola.pendientes)}</td>
      <td>{n(cola.en_curso)}</td>
      <td className={cola.con_error ? 'aviso-texto' : ''}>{n(cola.con_error)}</td>
      <td>{n(cola.hechos_1h)}</td>
      <td>{cola.seg_por_correo === null ? '—' : `${String(cola.seg_por_correo).replace('.', ',')} s`}</td>
      <td>{cola.pendientes === 0 ? 'al día' : eta === null ? 'sin ritmo en la última hora' : duracion(eta)}</td>
    </tr>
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

export function VistaEstado({ estado, error, recargar }: { estado: TEstado | null; error: unknown; recargar: () => void }) {
  const { pedir, dialogo } = useConfirmar(recargar);
  if (!estado) return error ? <CajaError error={error} reintentar={recargar} /> : <Cargando texto="Calculando el estado (tarda unos segundos)…" />;
  const adj = estado.lote13?.adjuntos ?? {};
  const cola13 = (adj.pending ?? 0) + (adj.scanning ?? 0) + (adj.clean ?? 0) + (adj.extracting ?? 0);
  return (
    <>
      {dialogo}
      {error ? <CajaError error={error} reintentar={recargar} /> : null}
      {estado.error && <CajaError error={new Error(`Postgres: ${estado.error}`)} reintentar={recargar} />}
      <TarjetaContador k={estado.contador} cuentas={estado.cuentas ?? []} />
      <div className="rejilla">
        <TarjetaReglas estado={estado} pedir={pedir} />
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
      </div>

      <TarjetaConcurrencia c={estado.concurrencia} />

      <h2 className="titulo-seccion">Cuentas</h2>
      {estado.cuentas?.length ? (
        <div className="rejilla">
          {estado.cuentas.map((c) => (
            <TarjetaCuenta key={c.id} c={c} pedir={pedir} />
          ))}
        </div>
      ) : (
        <Vacio>Todavía no hay cuentas.</Vacio>
      )}

      <div className="rejilla">
        {estado.ia && (
          <section className="tarjeta ancha" aria-labelledby="t-ia">
            <h2 id="t-ia">IA local</h2>
            <div className="tabla-envoltura">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Cola</th>
                    <th scope="col">Pendientes</th>
                    <th scope="col">En curso</th>
                    <th scope="col">Con error</th>
                    <th scope="col">Hechos (1 h)</th>
                    <th scope="col">s/correo</th>
                    <th scope="col">Tiempo estimado</th>
                  </tr>
                </thead>
                <tbody>
                  <FilaIa nombre="Intereses (16)" cola={estado.ia.intereses} />
                  <FilaIa nombre="Taxonomía (tramo 17)" cola={estado.ia.taxonomia} />
                </tbody>
              </table>
            </div>
            <p className="nota">El tiempo estimado sale del ritmo de la última hora.</p>
          </section>
        )}
        {estado.lote13 && (
          <section className="tarjeta" aria-labelledby="t-lote">
            <h2 id="t-lote">Lote 13 (adjuntos y embeddings)</h2>
            <dl className="cifras">
              <div><dt>Adjuntos en cola</dt><dd>{n(cola13)}</dd></div>
              <div><dt>Embeddings pendientes</dt><dd>{n(estado.lote13.embeddings_pendientes)}</dd></div>
              <div><dt>Extraídos</dt><dd>{n(adj.extracted ?? 0)}</dd></div>
              <div><dt>Con error</dt><dd className={adj.error ? 'aviso-texto' : ''}>{n(adj.error ?? 0)}</dd></div>
            </dl>
            <p className="nota">
              Último lote: {fecha(estado.lote13.ultimo_fin)}
              {estado.lote13.ultimo_duracion_s && ` (${estado.lote13.ultimo_duracion_s} s)`}
            </p>
            {Object.keys(adj).length > 0 && (
              <p className="nota">
                Por estado:{' '}
                {Object.entries(adj)
                  .map(([k, v]) => `${k} ${n(v)}`)
                  .join(' · ')}
              </p>
            )}
          </section>
        )}
      </div>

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
