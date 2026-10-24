import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, descargarAdjunto, remoto } from '../api';
import { CajaError, Cargando, Chip, Vacio, useCarga } from '../comunes';
import { bytes, fecha, n } from '../formato';
import type { Busqueda, Correo, Cuenta, Etiquetas } from '../tipos';

export type Filtros = { cuenta: string; etiqueta: string; desde: string; hasta: string; q: string };
export const FILTROS_VACIOS: Filtros = { cuenta: '', etiqueta: '', desde: '', hasta: '', q: '' };

function consulta(f: Filtros, pagina: number): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(f)) if (v) p.set(k, v);
  if (pagina) p.set('pagina', String(pagina));
  return p.toString();
}

const BORRADO: Record<string, string> = {
  gmail_barrido: 'ya no aparece en Gmail (barrido)',
  gmail_404: 'Gmail responde que no existe',
  outlook_404: 'Outlook responde que no existe',
  no_encontrado: 'no se encontró en el buzón al recuperar el cuerpo',
};

function Adjunto({ correo, a }: { correo: number; a: Correo['archivos'][number] }) {
  const [error, setError] = useState<string | null>(null);
  const nombre = a.nombre ?? '(sin nombre)';
  const puede = !remoto && a.descargable === true && a.id !== undefined;
  return (
    <li>
      {puede ? (
        <button
          type="button"
          className="enlace"
          onClick={() => {
            setError(null);
            descargarAdjunto(correo, a.id!, nombre).catch((e: unknown) => setError(e instanceof Error ? e.message : 'No se pudo descargar'));
          }}
        >
          {nombre}
        </button>
      ) : (
        nombre
      )}{' '}
      <span className="sutil">
        · {a.tipo ?? '?'} · {bytes(a.bytes)} · {a.estado}
        {a.en_linea ? ' · en línea' : ''}
        {a.descargable === false ? (['infected', 'blocked'].includes(a.estado) ? ' · no se descarga' : ' · sin binario limpio') : ''}
        {a.descargable && remoto ? ' · descarga solo en local' : ''}
      </span>
      {error && <span className="caja-error"> {error}</span>}
    </li>
  );
}

// Detalle de un correo guardado en mailhub: el de la pestaña Correos y el del visor /correo/<id> (#981). Todo sale de la
// copia local: funciona aunque el correo ya no esté en Gmail ni en Outlook. El texto se muestra como texto.
export function DetalleCorreo({ id, cerrar, alNoAutorizado }: { id: number; cerrar?: () => void; alNoAutorizado: () => void }) {
  const { datos, error, recargar } = useCarga(() => api.get<Correo>(`/api/correos/${id}`), [id], undefined, alNoAutorizado);
  const titulo = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (datos) titulo.current?.focus();
  }, [datos]);
  const categorias = datos?.etiquetas.filter((e) => /^[0-9]{2} /.test(e)) ?? [];
  const borrado = datos ? (datos.borrado_en_buzon ?? datos.borrado_en_gmail) : false;
  return (
    <section className="tarjeta detalle" aria-labelledby="t-detalle">
      <div className="fila-control">
        <h2 id="t-detalle" ref={titulo} tabIndex={-1}>
          {datos ? datos.asunto || '(sin asunto)' : 'Correo'}
        </h2>
        {cerrar && (
          <>
            <a href={`/correo/${id}`} target="_blank" rel="noopener noreferrer">
              Abrir en otra pestaña
            </a>
            <button type="button" onClick={cerrar}>
              Cerrar
            </button>
          </>
        )}
      </div>
      {!datos ? (
        error ? <CajaError error={error} reintentar={recargar} /> : <Cargando />
      ) : (
        <>
          <dl className="cabeceras-correo">
            <dt>De</dt>
            <dd>
              {datos.de_nombre ? `${datos.de_nombre} <${datos.de ?? ''}>` : datos.de}
            </dd>
            <dt>Para</dt>
            <dd>{datos.para.join(', ') || '—'}</dd>
            {datos.cc.length > 0 && (
              <>
                <dt>CC</dt>
                <dd>{datos.cc.join(', ')}</dd>
              </>
            )}
            <dt>Fecha</dt>
            <dd>{fecha(datos.recibido)}</dd>
            <dt>Cuenta</dt>
            <dd>
              #{datos.cuenta_id} · {datos.cuenta}
            </dd>
            <dt>Categoría</dt>
            <dd>{categorias.length ? categorias.join(' · ') : '—'}</dd>
            {datos.temas && datos.temas.length > 0 && (
              <>
                <dt>Tema</dt>
                <dd>
                  {datos.temas.map((t) => t.nombre).join(' · ')}
                  {datos.tema_corregido ? ` (corregido: ${datos.tema_corregido})` : ''}
                </dd>
              </>
            )}
            <dt>Etiquetas</dt>
            <dd>{datos.etiquetas.length ? datos.etiquetas.join(' · ') : '—'}</dd>
            {datos.etiquetas_locales.length > 0 && (
              <>
                <dt>Etiquetas locales</dt>
                <dd>{datos.etiquetas_locales.join(' · ')}</dd>
              </>
            )}
          </dl>
          {borrado && (
            <p>
              <Chip tono="aviso">ya no está en el buzón: copia local</Chip>{' '}
              <span className="sutil">
                {datos.borrado_motivo ? BORRADO[datos.borrado_motivo] : ''}
                {datos.borrado_desde ? ` · desde ${fecha(datos.borrado_desde)}` : ''}
              </span>
            </p>
          )}
          {datos.archivos.length > 0 && (
            <>
              <h3>Adjuntos</h3>
              <ul>
                {datos.archivos.map((a, i) => (
                  <Adjunto key={a.id ?? i} correo={datos.id} a={a} />
                ))}
              </ul>
            </>
          )}
          <h3>Texto</h3>
          {datos.cuerpo_estado === 'cortado' && (
            <p className="nota">
              Texto incompleto: se guardó cortado y el buzón ya no lo tenía cuando se intentó recuperar entero.
            </p>
          )}
          {datos.cuerpo_estado === 'sin_texto' && <p className="nota">Este correo no tiene texto (en el buzón tampoco: solo imágenes o HTML sin texto).</p>}
          <pre className="cuerpo-correo">{datos.cuerpo || '(vacío)'}</pre>
          {datos.cuerpo_cortado && <p className="nota">Texto cortado a 200 000 caracteres.</p>}
        </>
      )}
    </section>
  );
}

export function VistaCorreos({ cuentas, inicial, alNoAutorizado }: { cuentas: Cuenta[]; inicial: Filtros; alNoAutorizado: () => void }) {
  const [borrador, setBorrador] = useState<Filtros>(inicial);
  const [filtros, setFiltros] = useState<Filtros>(inicial);
  const [pagina, setPagina] = useState(0);
  const [abierto, setAbierto] = useState<number | null>(null);
  const etiquetas = useCarga(() => api.get<Etiquetas>('/api/etiquetas'), [], undefined, alNoAutorizado);
  const resultado = useCarga(() => api.get<Busqueda>(`/api/correos?${consulta(filtros, pagina)}`), [filtros, pagina], undefined, alNoAutorizado);

  useEffect(() => {
    setBorrador(inicial);
    setFiltros(inicial);
    setPagina(0);
    setAbierto(null);
  }, [inicial]);

  const buscar = (e: FormEvent) => {
    e.preventDefault();
    setFiltros({ ...borrador });
    setPagina(0);
    setAbierto(null);
  };
  const campo = (k: keyof Filtros) => ({ value: borrador[k], onChange: (e: { target: { value: string } }) => setBorrador({ ...borrador, [k]: e.target.value }) });

  return (
    <>
      <p className="nota">
        Esta vista muestra el contenido real de tus correos: solo se ve en este navegador. El texto se muestra como texto, nunca como HTML.
      </p>
      <form className="filtros" onSubmit={buscar} role="search" aria-label="Buscar correos">
        <label className="campo">
          Texto
          <input type="search" maxLength={200} placeholder="asunto, remitente o texto" {...campo('q')} />
        </label>
        <label className="campo">
          Cuenta
          <select {...campo('cuenta')}>
            <option value="">Todas</option>
            {cuentas.map((c) => (
              <option key={c.id} value={String(c.id)}>
                #{c.id} · {c.direccion}
              </option>
            ))}
          </select>
        </label>
        <label className="campo">
          Etiqueta
          <select {...campo('etiqueta')}>
            <option value="">Cualquiera</option>
            {(etiquetas.datos?.etiquetas ?? []).map((e) => (
              <option key={e.nombre} value={e.nombre}>
                {e.subetiqueta ? `\u00a0\u00a0\u00a0${e.nombre.slice(e.nombre.indexOf('/') + 1)}` : e.nombre}
              </option>
            ))}
          </select>
        </label>
        <label className="campo">
          Desde
          <input type="date" {...campo('desde')} />
        </label>
        <label className="campo">
          Hasta
          <input type="date" {...campo('hasta')} />
        </label>
        <div className="botones">
          <button type="submit" className="principal">
            Buscar
          </button>
          <button
            type="button"
            onClick={() => {
              setBorrador(FILTROS_VACIOS);
              setFiltros(FILTROS_VACIOS);
              setPagina(0);
              setAbierto(null);
            }}
          >
            Limpiar
          </button>
        </div>
      </form>

      {abierto !== null && <DetalleCorreo id={abierto} cerrar={() => setAbierto(null)} alNoAutorizado={alNoAutorizado} />}

      {resultado.error ? <CajaError error={resultado.error} reintentar={resultado.recargar} /> : null}
      {!resultado.datos ? (
        resultado.error ? null : <Cargando />
      ) : resultado.datos.filas.length === 0 ? (
        <Vacio>No hay correos con esos filtros.</Vacio>
      ) : (
        <>
          <p className="nota" aria-live="polite">
            {resultado.cargando ? 'Buscando…' : `Correos ${n(resultado.datos.desde_fila + 1)}–${n(resultado.datos.desde_fila + resultado.datos.filas.length)}`}
          </p>
          <div className="tabla-envoltura">
            <table className="tabla-correos">
              <thead>
                <tr>
                  <th scope="col">Fecha</th>
                  <th scope="col">Cuenta</th>
                  <th scope="col">De</th>
                  <th scope="col">Asunto</th>
                  <th scope="col">Etiquetas</th>
                </tr>
              </thead>
              <tbody>
                {resultado.datos.filas.map((f) => (
                  <tr key={f.id} className={abierto === f.id ? 'seleccionada' : ''}>
                    <td>{fecha(f.recibido)}</td>
                    <td>#{f.cuenta_id}</td>
                    <td>{f.de_nombre || f.de}</td>
                    <td>
                      <button type="button" className="enlace" onClick={() => setAbierto(f.id)}>
                        {f.asunto || '(sin asunto)'}
                      </button>
                      {f.adjuntos && <span className="sutil"> · adjuntos</span>}
                      {f.borrado_en_gmail && <span className="sutil"> · ya no está en el buzón (copia local)</span>}
                      {f.extracto && <div className="extracto">{f.extracto}</div>}
                    </td>
                    <td className="sutil">{f.etiquetas.map((e) => e.slice(e.indexOf('/') + 1)).join(' · ')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="botones paginacion">
            <button type="button" disabled={pagina === 0} onClick={() => setPagina(pagina - 1)}>
              Anteriores
            </button>
            <button type="button" disabled={!resultado.datos.hay_mas} onClick={() => setPagina(pagina + 1)}>
              Siguientes
            </button>
          </div>
        </>
      )}
    </>
  );
}
