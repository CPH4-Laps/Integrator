import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { api, clave, guardarClave, olvidarClave, pedirClaveAOtraPestana, remoto } from './api';
import { Cargando, Chip, useCarga } from './comunes';
import { hace, soloHora } from './formato';
import type { Estado } from './tipos';
import { FILTROS_VACIOS, VistaCorreos, type Filtros } from './vistas/Correos';
import { VistaEstado } from './vistas/Estado';
import { VistaEtiquetas } from './vistas/Etiquetas';
import { VistaClasificacion } from './vistas/Clasificacion';
import { VistaInformes } from './vistas/Informes';
import { RUTA_CORREO, VistaCorreoLocal } from './vistas/CorreoLocal';
import { VistaSistema } from './vistas/Sistema';

const PESTANAS = [
  { id: 'estado', nombre: 'Estado' },
  { id: 'etiquetas', nombre: 'Etiquetas' },
  { id: 'correos', nombre: 'Correos' },
  { id: 'informes', nombre: 'Informes' },
  { id: 'clasificacion', nombre: 'Clasificación' },
  { id: 'sistema', nombre: 'Sistema' },
] as const;
type Pestana = (typeof PESTANAS)[number]['id'];
const REFRESCO_MS = 20_000;

function Acceso({ alEntrar, motivo }: { alEntrar: () => void; motivo: string | null }) {
  const [valor, setValor] = useState('');
  const enviar = (e: FormEvent) => {
    e.preventDefault();
    if (!valor.trim()) return;
    guardarClave(valor);
    alEntrar();
  };
  return (
    <main className="acceso" id="contenido">
      <h1>Panel de mailhub</h1>
      <form onSubmit={enviar} className="tarjeta">
        {remoto ? (
          <>
            <p>
              Introduce la clave del panel (<code>PANEL_TOKEN</code>). En el acceso remoto no se envía: se queda en la memoria de esta pestaña (al recargar
              hay que volver a escribirla) y de ella salen las claves que firman las peticiones y cifran las respuestas.
            </p>
            <p className="nota">
              Protege contra la lectura pasiva del túnel (el relay de Microsoft termina el HTTPS), pero este JavaScript también llega por el túnel: un
              intermediario activo podría cambiarlo para capturar la clave al escribirla. La protección completa es Tailscale (#883).
            </p>
          </>
        ) : (
          <p>
            Introduce la clave del panel (<code>PANEL_TOKEN</code> de <code>.env</code>) o ábrelo con <code>.\scripts\panel.ps1 -Abrir</code>, que ya la
            incluye. Se guarda solo en esta pestaña.
          </p>
        )}
        {motivo && (
          <p className="caja-error" role="alert">
            {motivo}
          </p>
        )}
        <label className="campo">
          Clave
          <input type="password" value={valor} onChange={(e) => setValor(e.target.value)} autoComplete="off" autoFocus spellCheck={false} />
        </label>
        <button type="submit" className="principal">
          Entrar
        </button>
      </form>
    </main>
  );
}

function usarTema(): [string, () => void] {
  const [tema, setTema] = useState(() => localStorage.getItem('mailhub-panel-tema') ?? 'sistema');
  useEffect(() => {
    document.documentElement.dataset.tema = tema;
    localStorage.setItem('mailhub-panel-tema', tema);
  }, [tema]);
  const siguiente = () => setTema((t) => (t === 'sistema' ? 'oscuro' : t === 'oscuro' ? 'claro' : 'sistema'));
  return [tema, siguiente];
}

function Panel({ salir }: { salir: (motivo: string | null) => void }) {
  const [pestana, setPestana] = useState<Pestana>('estado');
  const [filtros, setFiltros] = useState<Filtros>(FILTROS_VACIOS);
  const [tema, cambiarTema] = usarTema();
  const noAutorizado = useCallback(() => salir(remoto ? 'Clave incorrecta o sesión caducada.' : 'La clave no es correcta o ha cambiado.'), [salir]);
  const estado = useCarga(() => api.get<Estado>('/api/estado'), [], REFRESCO_MS, noAutorizado);
  const botones = useRef<(HTMLButtonElement | null)[]>([]);
  // Hasta saber lo que dice el servidor, en remoto se asume lo mas restrictivo.
  const conCorreos = estado.datos?.acceso?.correos ?? !remoto;
  const conInformes = estado.datos?.acceso?.informes ?? !remoto;
  // Clasificación escribe correcciones: solo en local (el servidor también la rechaza en remoto).
  const enLocal = !remoto && estado.datos?.acceso?.remoto !== true;
  const pestanas = PESTANAS.filter(
    (p) => (p.id !== 'correos' || conCorreos) && (p.id !== 'informes' || conInformes) && (p.id !== 'clasificacion' || enLocal),
  );
  const actual = pestanas.some((p) => p.id === pestana) ? pestana : 'estado';

  const teclas = (e: KeyboardEvent, i: number) => {
    const total = pestanas.length;
    const destino = e.key === 'ArrowRight' ? (i + 1) % total : e.key === 'ArrowLeft' ? (i - 1 + total) % total : e.key === 'Home' ? 0 : e.key === 'End' ? total - 1 : -1;
    if (destino < 0) return;
    e.preventDefault();
    setPestana(pestanas[destino]!.id);
    botones.current[destino]?.focus();
  };

  const modo = estado.datos?.reglas?.modo;
  const rutaCorreo = RUTA_CORREO.exec(window.location.pathname)?.[1] ?? null;
  // En local los correos siempre se ven; en remoto, lo que diga el servidor (y nada mientras no conteste).
  const visorConCorreos = !remoto ? true : estado.datos?.acceso ? estado.datos.acceso.correos : estado.error ? false : null;
  return (
    <>
      <a href="#contenido" className="saltar">
        Saltar al contenido
      </a>
      <header className="cabecera">
        <h1>mailhub</h1>
        {(estado.datos?.acceso?.remoto ?? remoto) && <Chip tono="aviso">Acceso remoto{conCorreos ? '' : ' · sin correos'}</Chip>}
        {remoto && estado.datos && <Chip tono="ok">Cifrado de extremo a extremo de aplicación: activo</Chip>}
        {modo && (
          <Chip tono={modo === 'activo' ? 'ok' : modo === 'pausado' ? 'error' : 'aviso'}>
            Reglas {modo === 'activo' ? 'activas' : modo === 'pausado' ? 'pausadas' : 'en simulacro'}
          </Chip>
        )}
        <span className="sutil" aria-live="polite">
          {estado.cargando ? 'Actualizando…' : estado.actualizado ? `Actualizado a las ${soloHora(estado.actualizado)}` : ''}
          {estado.datos?.generado && !estado.cargando ? ` (datos ${hace(estado.datos.generado)})` : ''}
        </span>
        <span className="espacio" />
        <button type="button" onClick={estado.recargar} disabled={estado.cargando}>
          Actualizar
        </button>
        <button type="button" onClick={cambiarTema} aria-label={`Tema: ${tema}. Cambiar tema`}>
          Tema: {tema}
        </button>
        <button type="button" onClick={() => salir(null)}>
          Salir
        </button>
      </header>
      {rutaCorreo !== null ? (
        <main id="contenido" tabIndex={-1}>
          <p className="nota">
            Copia guardada en mailhub: no se abre Gmail ni Outlook. <a href="/">Ir al panel</a>
          </p>
          <VistaCorreoLocal ruta={rutaCorreo} conCorreos={visorConCorreos} alNoAutorizado={noAutorizado} />
        </main>
      ) : (
        <>
      <nav className="pestanas" role="tablist" aria-label="Secciones">
        {pestanas.map((p, i) => (
          <button
            key={p.id}
            ref={(el) => {
              botones.current[i] = el;
            }}
            type="button"
            role="tab"
            id={`pestana-${p.id}`}
            aria-selected={actual === p.id}
            aria-controls="contenido"
            tabIndex={actual === p.id ? 0 : -1}
            onClick={() => setPestana(p.id)}
            onKeyDown={(e) => teclas(e, i)}
          >
            {p.nombre}
          </button>
        ))}
      </nav>
      <main id="contenido" role="tabpanel" aria-labelledby={`pestana-${actual}`} tabIndex={-1}>
        {actual === 'estado' && <VistaEstado estado={estado.datos} error={estado.error} recargar={estado.recargar} />}
        {actual === 'etiquetas' && (
          <VistaEtiquetas
            alNoAutorizado={noAutorizado}
            alBuscar={
              conCorreos
                ? (cuenta, etiqueta) => {
                    setFiltros({ ...FILTROS_VACIOS, cuenta: String(cuenta), etiqueta });
                    setPestana('correos');
                  }
                : null
            }
          />
        )}
        {actual === 'correos' && <VistaCorreos cuentas={estado.datos?.cuentas ?? []} inicial={filtros} alNoAutorizado={noAutorizado} />}
        {actual === 'informes' && <VistaInformes alNoAutorizado={noAutorizado} />}
        {actual === 'clasificacion' && <VistaClasificacion cuentas={estado.datos?.cuentas ?? []} alNoAutorizado={noAutorizado} />}
        {actual === 'sistema' && <VistaSistema estado={estado.datos} error={estado.error} recargar={estado.recargar} />}
      </main>
        </>
      )}
    </>
  );
}

export function App() {
  const [dentro, setDentro] = useState(() => clave() !== null);
  const [motivo, setMotivo] = useState<string | null>(null);
  // Pestaña nueva (un enlace /correo/<id>): primero se pide la clave a otra pestaña del panel abierta en local.
  const [buscando, setBuscando] = useState(() => !remoto && clave() === null);
  useEffect(() => {
    if (!buscando) return;
    void pedirClaveAOtraPestana().then((ok) => {
      if (ok) setDentro(true);
      setBuscando(false);
    });
  }, [buscando]);
  const salir = useCallback((m: string | null) => {
    olvidarClave();
    setMotivo(m);
    setDentro(false);
  }, []);
  if (buscando) return <Cargando texto="Buscando la sesión del panel…" />;
  if (!dentro)
    return (
      <Acceso
        motivo={motivo}
        alEntrar={() => {
          setMotivo(null);
          setDentro(true);
        }}
      />
    );
  return <Panel salir={salir} />;
}
