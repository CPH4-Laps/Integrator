import { api } from '../api';
import { Barra, CajaError, Cargando, Chip, Vacio, useConfirmar } from '../comunes';
import { duracion, fecha, hace, n } from '../formato';
import type { Antivirus, ConteoAntivirus, Carpetas, ColaIa, Contador, Cuenta, Estado as TEstado, MetricasCuenta, Par, Totales } from '../tipos';

const ESPERAS: Record<string, string> = {
  reglas_pausado: 'esperando: reglas pausadas',
  reglas_simulacro: 'esperando: reglas en simulacro',
  cuenta_desactivada: 'esperando: cuenta desactivada',
  reintento: 'esperando: reintento tras errores',
  lote_en_curso: 'lote en curso',
  tope_24h: 'esperando: freno de 300 en 24 h',
};

const PROVEEDORES: Record<string, string> = { gmail: 'Gmail', outlook: 'Outlook' };

// Igual que enmascararDireccion del servidor (y aplicarla dos veces no cambia nada): en la tabla de cuentas la
// dirección va siempre enmascarada, también en local.
const enmascarar = (d: string) => {
  const m = /^([^@]{0,2})[^@]*@(.+)$/.exec(d);
  return m ? `${m[1]}…@${m[2]}` : '…';
};

function TarjetaContador({ k }: { k: Contador | undefined }) {
  if (!k) return null;
  return (
    <section className="tarjeta contador" aria-labelledby="t-contador">
      <h2 id="t-contador">Total correos guardados</h2>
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
        </>
      )}
    </section>
  );
}

function TablaCuentas({ cuentas, k }: { cuentas: Cuenta[]; k: Contador | undefined }) {
  const correos = new Map((k?.por_cuenta ?? []).map((c) => [c.id, c.correos]));
  return (
    <section className="tarjeta" aria-labelledby="t-cuentas">
      <h2 id="t-cuentas">Cuentas</h2>
      {cuentas.length ? (
        <div className="tabla-envoltura">
          <table className="tabla-cuentas">
            <thead>
              <tr>
                <th scope="col">Cuenta</th>
                <th scope="col">Dirección</th>
                <th scope="col">Correos</th>
                <th scope="col">Último correo</th>
                <th scope="col">Histórico</th>
                <th scope="col">Estado</th>
              </tr>
            </thead>
            <tbody>
              {cuentas.map((c) => {
                const h = c.historico;
                const total = h ? Math.max(h.listados, h.estimado ?? 0) : 0;
                const avisos = (h?.errores_seguidos ?? 0) + (c.etiquetas?.con_error ?? 0) + c.acciones.con_error;
                return (
                  <tr key={c.id}>
                    <th scope="row">
                      #{c.id} <span className="sutil">· {PROVEEDORES[c.proveedor] ?? c.proveedor}{c.tipo !== 'personal' ? ` (${c.tipo})` : ''}</span>
                    </th>
                    <td className="direccion">{enmascarar(c.direccion)}</td>
                    <td className="contador-n">{n(correos.get(c.id) ?? c.correos)}</td>
                    <td>{hace(c.ultimo_correo)}</td>
                    <td>
                      {h ? (
                        <>
                          <Chip tono={h.estado === 'terminado' ? 'ok' : h.errores_seguidos > 0 ? 'aviso' : 'info'}>{h.estado}</Chip>
                          {h.estado !== 'terminado' && total > 0 && <span className="sutil"> {Math.floor((h.importados / total) * 100)} %</span>}
                        </>
                      ) : (
                        <span className="sutil">—</span>
                      )}
                    </td>
                    <td>
                      {!c.activa ? (
                        <Chip tono="aviso">desactivada</Chip>
                      ) : avisos > 0 ? (
                        <Chip tono="aviso">activa · {n(avisos)} con error</Chip>
                      ) : (
                        <Chip tono="ok">activa</Chip>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <Vacio>Todavía no hay cuentas.</Vacio>
      )}
      <p className="nota">Con error: errores seguidos del histórico, etiquetas y otras acciones con error. El detalle de cada cuenta está más abajo.</p>
    </section>
  );
}

const FILAS_TOTALES: { clave: keyof NonNullable<Totales['metricas']>; nombre: string; aviso?: boolean }[] = [
  { clave: 'correos', nombre: 'Correos guardados' },
  { clave: 'borrados_en_buzon', nombre: 'Borrados en el buzón (conservados en local)' },
  { clave: 'etiquetas_puestas', nombre: 'Etiquetas o categorías puestas en el buzón' },
  { clave: 'correos_etiquetados', nombre: 'Correos con etiqueta de mailhub en Gmail' },
  { clave: 'acciones_reglas', nombre: 'Acciones creadas por las reglas' },
  { clave: 'acciones_hechas', nombre: 'Acciones de las reglas hechas' },
  { clave: 'acciones_error', nombre: 'Acciones con error', aviso: true },
  { clave: 'ia_intereses', nombre: 'IA: intereses clasificados (16)' },
  { clave: 'ia_intereses_error', nombre: 'IA: intereses con error (16)', aviso: true },
  { clave: 'ia_taxonomia', nombre: 'IA: taxonomía clasificados (tramo 17)' },
  { clave: 'ia_taxonomia_error', nombre: 'IA: taxonomía con error (tramo 17)', aviso: true },
  { clave: 'embeddings', nombre: 'Trozos con embedding para la búsqueda (12)' },
  { clave: 'adjuntos_extraidos', nombre: 'Adjuntos con texto extraído (13)' },
  { clave: 'adjuntos_analizados', nombre: 'Adjuntos analizados por el antivirus' },
  { clave: 'adjuntos_con_virus', nombre: 'Adjuntos con virus', aviso: true },
];

const COLUMNAS_CUENTA: { clave: keyof MetricasCuenta; nombre: string }[] = [
  { clave: 'correos', nombre: 'Correos' },
  { clave: 'borrados_en_buzon', nombre: 'Borrados en el buzón' },
  { clave: 'etiquetas_puestas', nombre: 'Etiquetas puestas' },
  { clave: 'acciones_reglas', nombre: 'Acciones de reglas' },
  { clave: 'acciones_hechas', nombre: 'Hechas' },
  { clave: 'acciones_error', nombre: 'Con error' },
];

const par = (p: Par | undefined) => (p ? `${n(p.total)} (${n(p.ultimas_24h)} en 24 h)` : '—');

function TarjetaTotales({ t, cuentas }: { t: Totales | null | undefined; cuentas: Cuenta[] }) {
  const tipo = new Map(cuentas.map((c) => [c.id, PROVEEDORES[c.proveedor] ?? c.proveedor]));
  return (
    <section className="tarjeta ancha" aria-labelledby="t-totales">
      <h2 id="t-totales">Totales de todos los tiempos</h2>
      {!t ? (
        <p className="nota">Calculando los totales (se recalculan cada 5 min)…</p>
      ) : t.error || !t.metricas ? (
        <p className="nota aviso-texto">Totales no disponibles{t.error ? `: ${t.error}` : ''}.</p>
      ) : (
        <>
          <div className="tabla-envoltura">
            <table>
              <thead>
                <tr>
                  <th scope="col">Métrica</th>
                  <th scope="col">Todos los tiempos</th>
                  <th scope="col">Últimas 24 h</th>
                </tr>
              </thead>
              <tbody>
                {FILAS_TOTALES.map((f) => {
                  const p = t.metricas![f.clave];
                  return (
                    <tr key={f.clave}>
                      <th scope="row">{f.nombre}</th>
                      <td className={`contador-n${f.aviso && p.total > 0 ? ' aviso-texto' : ''}`}>{n(p.total)}</td>
                      <td className={f.aviso && p.ultimas_24h > 0 ? 'aviso-texto' : ''}>{n(p.ultimas_24h)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {t.por_cuenta?.length ? (
            <details>
              <summary>Ver por cuenta</summary>
              <div className="tabla-envoltura">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Cuenta</th>
                      {COLUMNAS_CUENTA.map((c) => (
                        <th key={c.clave} scope="col">{c.nombre}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {t.por_cuenta.map((c) => (
                      <tr key={c.id}>
                        <th scope="row">#{c.id} · {tipo.get(c.id) ?? PROVEEDORES[c.proveedor] ?? c.proveedor}</th>
                        {COLUMNAS_CUENTA.map((k) => (
                          <td key={k.clave}>{par(c[k.clave])}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          ) : null}
          <p className="nota">
            Todos los tiempos: lo que hay en la base local (mailhub no purga estos registros; al borrar un correo de mailhub se van con él). Calculado {hace(t.generado)}; se
            recalcula como mucho cada 5 min, en segundo plano.
          </p>
        </>
      )}
    </section>
  );
}

const GRUPOS_AV: { clave: keyof ConteoAntivirus; nombre: string; aviso?: boolean }[] = [
  { clave: 'limpio', nombre: 'Limpios' },
  { clave: 'infectado', nombre: 'Con virus', aviso: true },
  { clave: 'bloqueado', nombre: 'Bloqueados' },
  { clave: 'no_analizable', nombre: 'No analizables' },
  { clave: 'pendiente', nombre: 'Sin analizar aún' },
  { clave: 'en_error', nombre: 'En error (se reintenta)', aviso: true },
  { clave: 'agotado', nombre: 'Reintentos agotados', aviso: true },
  { clave: 'omitido', nombre: 'Omitidos sin análisis' },
];

const MOTIVOS_AV: Record<string, string> = {
  'blocked:blocked_type': 'bloqueados por tipo peligroso',
  'blocked:mime_mismatch': 'bloqueados por extensión engañosa',
  'unscannable:too_large': 'demasiado grandes para analizar',
  'unscannable:missing_binary': 'sin archivo que analizar',
  'unscannable:save_failed': 'no se pudieron guardar',
  'unscannable:encrypted': 'cifrados o con contraseña',
  'unscannable:limits_exceeded': 'superan los límites del antivirus (comprimidos muy grandes o anidados)',
};

function TarjetaAntivirus({ av, cuentas }: { av: Antivirus | undefined; cuentas: Cuenta[] }) {
  if (!av) return null;
  if (av.error || !av.total) {
    return (
      <section className="tarjeta ancha" aria-labelledby="t-antivirus">
        <h2 id="t-antivirus">Antivirus de adjuntos</h2>
        <p className="nota aviso-texto">Datos del antivirus no disponibles{av.error ? `: ${av.error}` : ''}.</p>
      </section>
    );
  }
  const t = av.total;
  const tipo = new Map(cuentas.map((c) => [c.id, PROVEEDORES[c.proveedor] ?? c.proveedor]));
  const s = av.servicio;
  const motivos = Object.entries(av.motivos ?? {}).filter(([, v]) => v > 0);
  const filas: { id: string; nombre: string; c: ConteoAntivirus }[] = [
    { id: 'total', nombre: 'Total', c: t },
    ...(av.ultimas_24h ? [{ id: '24h', nombre: 'Últimas 24 h', c: av.ultimas_24h }] : []),
    ...(av.por_cuenta ?? []).map((c) => ({ id: `c${c.id}`, nombre: `#${c.id} · ${tipo.get(c.id) ?? PROVEEDORES[c.proveedor] ?? c.proveedor}`, c })),
  ];
  return (
    <section className="tarjeta ancha" aria-labelledby="t-antivirus">
      <h2 id="t-antivirus">Antivirus de adjuntos</h2>
      {s && (
        <p>
          {s.disponible ? (
            <Chip tono="ok">ClamAV disponible</Chip>
          ) : (
            <Chip tono="error">ClamAV no disponible desde {hace(s.caido_desde)} ({n(s.fallos_seguidos)} fallos seguidos)</Chip>
          )}
          <span className="sutil"> · {n(av.analizados_24h)} analizados en 24 h · último análisis {hace(av.ultimo_analisis)}</span>
        </p>
      )}
      <dl className="cifras">
        <div><dt>Adjuntos</dt><dd>{n(t.adjuntos)}</dd></div>
        {GRUPOS_AV.map((g) => (
          <div key={g.clave}>
            <dt>{g.nombre}</dt>
            <dd className={g.aviso && t[g.clave] > 0 ? 'aviso-texto' : ''}>{n(t[g.clave])}</dd>
          </div>
        ))}
      </dl>
      {av.fuera_de_copia && (
        <p className="nota">
          Fuera de la copia diaria: <strong>{n(av.fuera_de_copia.adjuntos)}</strong> adjuntos ({n(av.fuera_de_copia.archivos)} archivos) con virus, bloqueados o no analizables.
          La copia no guarda archivos potencialmente peligrosos en el disco de Windows.
        </p>
      )}
      {motivos.length > 0 && (
        <p className="nota">
          Motivos: {motivos.map(([m, v]) => `${n(v)} ${MOTIVOS_AV[m] ?? (m.startsWith('blocked:') ? 'bloqueados por otra política' : 'no analizables por otro motivo')}`).join(' · ')}
        </p>
      )}
      <details>
        <summary>Ver por cuenta y últimas 24 h</summary>
        <div className="tabla-envoltura">
          <table>
            <thead>
              <tr>
                <th scope="col">Adjuntos de</th>
                <th scope="col">Total</th>
                {GRUPOS_AV.map((g) => (
                  <th key={g.clave} scope="col">{g.nombre}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {filas.map((f) => (
                <tr key={f.id}>
                  <th scope="row">{f.nombre}</th>
                  <td>{n(f.c.adjuntos)}</td>
                  {GRUPOS_AV.map((g) => (
                    <td key={g.clave} className={g.aviso && f.c[g.clave] > 0 ? 'aviso-texto' : ''}>{n(f.c[g.clave])}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
      <p className="nota">
        Con virus: el antivirus encontró una firma y el archivo se vació. Bloqueados: tipo peligroso o extensión engañosa, no se guardan. No analizables: demasiado
        grandes, cifrados, por encima de los límites del antivirus, sin archivo o sin poder guardarse. Sin analizar aún: en cola del antivirus. Reintentos agotados: fallaron 3 veces y ya no se reintentan. Solo
        números: ningún nombre de archivo ni correo. Las últimas 24 h cuentan por la hora en que llegó el adjunto.
      </p>
    </section>
  );
}

function TarjetaCuenta({ c, m, pedir }: { c: Cuenta; m: MetricasCuenta | undefined; pedir: ReturnType<typeof useConfirmar>['pedir'] }) {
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
      {m && (
        <p className="nota">
          Todos los tiempos: {par(m.etiquetas_puestas)} {c.proveedor === 'outlook' ? 'categorías puestas' : 'etiquetas puestas'} · {par(m.acciones_reglas)} acciones de
          reglas · {par(m.acciones_hechas)} hechas · {par(m.acciones_error)} con error
        </p>
      )}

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

function FilaIa({ nombre, cola, total }: { nombre: string; cola: ColaIa; total: Par | undefined }) {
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
      <td>{total ? n(total.ultimas_24h) : '—'}</td>
      <td>{n(total ? total.total : cola.clasificados)}</td>
      <td>{cola.seg_por_correo === null ? '—' : `${String(cola.seg_por_correo).replace('.', ',')} s`}</td>
      <td>{cola.pendientes === 0 ? 'al día' : eta === null ? 'sin ritmo en la última hora' : duracion(eta)}</td>
    </tr>
  );
}

// Pestaña principal (#980): total de correos, cuentas y procesamiento del correo. Lo técnico está en Sistema.
export function VistaEstado({ estado, error, recargar }: { estado: TEstado | null; error: unknown; recargar: () => void }) {
  const { pedir, dialogo } = useConfirmar(recargar);
  if (!estado) return error ? <CajaError error={error} reintentar={recargar} /> : <Cargando texto="Calculando el estado (tarda unos segundos)…" />;
  const adj = estado.lote13?.adjuntos ?? {};
  const cola13 = (adj.pending ?? 0) + (adj.scanning ?? 0) + (adj.clean ?? 0) + (adj.extracting ?? 0);
  const cuentas = estado.cuentas ?? [];
  const metricas = estado.totales?.metricas;
  const porCuenta = new Map((estado.totales?.por_cuenta ?? []).map((c) => [c.id, c]));
  return (
    <>
      {dialogo}
      {error ? <CajaError error={error} reintentar={recargar} /> : null}
      {estado.error && <CajaError error={new Error(`Postgres: ${estado.error}`)} reintentar={recargar} />}
      <TarjetaContador k={estado.contador} />
      <TablaCuentas cuentas={cuentas} k={estado.contador} />

      <h2 className="titulo-seccion">Procesamiento del correo</h2>
      <div className="rejilla">
        <TarjetaTotales t={estado.totales} cuentas={cuentas} />
        <TarjetaAntivirus av={estado.antivirus} cuentas={cuentas} />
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
                    <th scope="col">Clasificados (24 h)</th>
                    <th scope="col">Clasificados (todos los tiempos)</th>
                    <th scope="col">s/correo</th>
                    <th scope="col">Tiempo estimado</th>
                  </tr>
                </thead>
                <tbody>
                  <FilaIa nombre="Intereses (16)" cola={estado.ia.intereses} total={metricas?.ia_intereses} />
                  <FilaIa nombre="Taxonomía (tramo 17)" cola={estado.ia.taxonomia} total={metricas?.ia_taxonomia} />
                </tbody>
              </table>
            </div>
            <p className="nota">El tiempo estimado sale del ritmo de la última hora.</p>
          </section>
        )}
        {estado.lote13 && (
          <section className="tarjeta" aria-labelledby="t-lote">
            <h2 id="t-lote">Texto y búsqueda de adjuntos (lote 13)</h2>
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

      <h2 className="titulo-seccion">Detalle por cuenta</h2>
      {cuentas.length ? (
        <div className="rejilla">
          {cuentas.map((c) => (
            <TarjetaCuenta key={c.id} c={c} m={porCuenta.get(c.id)} pedir={pedir} />
          ))}
        </div>
      ) : (
        <Vacio>Todavía no hay cuentas.</Vacio>
      )}
    </>
  );
}
