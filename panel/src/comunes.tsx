import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ErrorApi } from './api';
import { n } from './formato';

export function Barra({ valor, maximo, etiqueta, aviso = 0.8 }: { valor: number; maximo: number; etiqueta: string; aviso?: number }) {
  const fraccion = maximo > 0 ? Math.min(valor / maximo, 1) : 0;
  const nivel = fraccion >= 1 ? 'lleno' : fraccion >= aviso ? 'alto' : 'normal';
  return (
    <div className="barra-bloque">
      <div className="barra-texto">
        <span>{etiqueta}</span>
        <span>
          {n(valor)} de {n(maximo)} ({Math.round(fraccion * 100)} %)
        </span>
      </div>
      <div
        className={`barra barra-${nivel}`}
        role="progressbar"
        aria-label={etiqueta}
        aria-valuemin={0}
        aria-valuemax={maximo}
        aria-valuenow={Math.min(valor, maximo)}
      >
        <div className="barra-relleno" style={{ width: `${fraccion * 100}%` }} />
      </div>
    </div>
  );
}

export function Cargando({ texto = 'Cargando…' }: { texto?: string }) {
  return (
    <p className="estado-vista" role="status" aria-live="polite">
      <span className="girando" aria-hidden="true" /> {texto}
    </p>
  );
}

export function CajaError({ error, reintentar }: { error: unknown; reintentar?: () => void }) {
  const mensaje = error instanceof Error ? error.message : 'Error desconocido';
  return (
    <div className="caja-error" role="alert">
      <p>{mensaje}</p>
      {reintentar && (
        <button type="button" onClick={reintentar}>
          Reintentar
        </button>
      )}
    </div>
  );
}

export function Vacio({ children }: { children: ReactNode }) {
  return <p className="estado-vista vacio">{children}</p>;
}

export function Chip({ tono, children }: { tono: 'ok' | 'aviso' | 'error' | 'info'; children: ReactNode }) {
  return <span className={`chip chip-${tono}`}>{children}</span>;
}

// La copia local del correo en el visor del panel (#981), en otra pestaña: nunca el correo en Gmail u Outlook.
export function EnlaceCorreo({ id, children }: { id: number; children: ReactNode }) {
  return (
    <a href={`/correo/${id}`} target="_blank" rel="noopener noreferrer" title="Abrir la copia guardada en mailhub">
      {children}
    </a>
  );
}

type Carga<T> = { datos: T | null; error: unknown; cargando: boolean; recargar: () => void; actualizado: Date | null };

// Carga una ruta y, si se pide, la repite cada `cadaMs` mientras la pestana esta visible.
export function useCarga<T>(cargar: () => Promise<T>, deps: unknown[], cadaMs?: number, alNoAutorizado?: () => void): Carga<T> {
  const [datos, setDatos] = useState<T | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [cargando, setCargando] = useState(true);
  const [actualizado, setActualizado] = useState<Date | null>(null);
  const turno = useRef(0);
  const fn = useCallback(cargar, deps);

  const recargar = useCallback(() => {
    const mio = ++turno.current;
    setCargando(true);
    fn().then(
      (d) => {
        if (mio !== turno.current) return;
        setDatos(d);
        setError(null);
        setActualizado(new Date());
        setCargando(false);
      },
      (e: unknown) => {
        if (mio !== turno.current) return;
        setError(e);
        setCargando(false);
        if (e instanceof ErrorApi && e.estado === 401) alNoAutorizado?.();
      },
    );
  }, [fn, alNoAutorizado]);

  useEffect(() => {
    recargar();
    if (!cadaMs) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') recargar();
    }, cadaMs);
    const alVolver = () => {
      if (document.visibilityState === 'visible') recargar();
    };
    document.addEventListener('visibilitychange', alVolver);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', alVolver);
    };
  }, [recargar, cadaMs]);

  return { datos, error, cargando, recargar, actualizado };
}

type Confirmacion = {
  titulo: string;
  texto: ReactNode;
  boton: string;
  peligro?: boolean;
  palabra?: string;
  accion: () => Promise<unknown>;
};

// Dialogo modal nativo (<dialog>): atrapa el foco, Escape cancela y devuelve el foco al boton que lo abrio.
export function useConfirmar(alTerminar: () => void) {
  const [pendiente, setPendiente] = useState<Confirmacion | null>(null);
  const [escrito, setEscrito] = useState('');
  const [enCurso, setEnCurso] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [aviso, setAviso] = useState<string | null>(null);
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (pendiente && !d.open) d.showModal();
    if (!pendiente && d.open) d.close();
  }, [pendiente]);

  const pedir = useCallback((c: Confirmacion) => {
    setEscrito('');
    setError(null);
    setPendiente(c);
  }, []);

  const cerrar = () => {
    if (!enCurso) setPendiente(null);
  };

  const confirmar = async () => {
    if (!pendiente) return;
    setEnCurso(true);
    setError(null);
    try {
      await pendiente.accion();
      setAviso(`Hecho: ${pendiente.titulo.toLowerCase()}.`);
      setPendiente(null);
      alTerminar();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'No se pudo hacer el cambio');
    } finally {
      setEnCurso(false);
    }
  };

  const bloqueado = enCurso || (pendiente?.palabra !== undefined && escrito !== pendiente.palabra);
  const dialogo = (
    <>
      <dialog ref={ref} className="dialogo" aria-labelledby="dialogo-titulo" onClose={() => setPendiente(null)} onCancel={(e) => enCurso && e.preventDefault()}>
        {pendiente && (
          <form
            method="dialog"
            onSubmit={(e) => {
              e.preventDefault();
              if (!bloqueado) void confirmar();
            }}
          >
            <h2 id="dialogo-titulo">{pendiente.titulo}</h2>
            <div className="dialogo-texto">{pendiente.texto}</div>
            {pendiente.palabra && (
              <label className="campo">
                Escribe <strong>{pendiente.palabra}</strong> para confirmar
                <input value={escrito} onChange={(e) => setEscrito(e.target.value)} autoComplete="off" spellCheck={false} autoFocus />
              </label>
            )}
            {error && (
              <p className="caja-error" role="alert">
                {error}
              </p>
            )}
            <div className="dialogo-botones">
              <button type="button" onClick={cerrar} disabled={enCurso} autoFocus={!pendiente.palabra}>
                Cancelar
              </button>
              <button type="submit" className={pendiente.peligro ? 'peligro' : 'principal'} disabled={bloqueado}>
                {enCurso ? 'Aplicando…' : pendiente.boton}
              </button>
            </div>
          </form>
        )}
      </dialog>
      <div className="aviso-vivo" role="status" aria-live="polite">
        {aviso && (
          <p className="aviso-ok">
            {aviso}{' '}
            <button type="button" className="enlace" onClick={() => setAviso(null)}>
              Cerrar
            </button>
          </p>
        )}
      </div>
    </>
  );
  return { pedir, dialogo };
}
