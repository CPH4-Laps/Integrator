import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { api, clave, guardarClave, olvidarClave } from './api';
import { Chip, useCarga } from './comunes';
import { hace, soloHora } from './formato';
import type { Estado } from './tipos';
import { FILTROS_VACIOS, VistaCorreos, type Filtros } from './vistas/Correos';
import { VistaEstado } from './vistas/Estado';
import { VistaEtiquetas } from './vistas/Etiquetas';
import { VistaInformes } from './vistas/Informes';

const PESTANAS = [
  { id: 'estado', nombre: 'Estado' },
  { id: 'etiquetas', nombre: 'Etiquetas' },
  { id: 'correos', nombre: 'Correos' },
  { id: 'informes', nombre: 'Informes' },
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
        <p>
          Introduce la clave del panel (<code>PANEL_TOKEN</code> de <code>.env</code>) o ábrelo con <code>.\scripts\panel.ps1 -Abrir</code>, que ya la
          incluye. Se guarda solo en esta pestaña.
        </p>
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
  const noAutorizado = useCallback(() => salir('La clave no es correcta o ha cambiado.'), [salir]);
  const estado = useCarga(() => api.get<Estado>('/api/estado'), [], REFRESCO_MS, noAutorizado);
  const botones = useRef<(HTMLButtonElement | null)[]>([]);

  const teclas = (e: KeyboardEvent, i: number) => {
    const total = PESTANAS.length;
    const destino = e.key === 'ArrowRight' ? (i + 1) % total : e.key === 'ArrowLeft' ? (i - 1 + total) % total : e.key === 'Home' ? 0 : e.key === 'End' ? total - 1 : -1;
    if (destino < 0) return;
    e.preventDefault();
    setPestana(PESTANAS[destino]!.id);
    botones.current[destino]?.focus();
  };

  const modo = estado.datos?.reglas?.modo;
  return (
    <>
      <a href="#contenido" className="saltar">
        Saltar al contenido
      </a>
      <header className="cabecera">
        <h1>mailhub</h1>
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
      <nav className="pestanas" role="tablist" aria-label="Secciones">
        {PESTANAS.map((p, i) => (
          <button
            key={p.id}
            ref={(el) => {
              botones.current[i] = el;
            }}
            type="button"
            role="tab"
            id={`pestana-${p.id}`}
            aria-selected={pestana === p.id}
            aria-controls="contenido"
            tabIndex={pestana === p.id ? 0 : -1}
            onClick={() => setPestana(p.id)}
            onKeyDown={(e) => teclas(e, i)}
          >
            {p.nombre}
          </button>
        ))}
      </nav>
      <main id="contenido" role="tabpanel" aria-labelledby={`pestana-${pestana}`} tabIndex={-1}>
        {pestana === 'estado' && <VistaEstado estado={estado.datos} error={estado.error} recargar={estado.recargar} />}
        {pestana === 'etiquetas' && (
          <VistaEtiquetas
            alNoAutorizado={noAutorizado}
            alBuscar={(cuenta, etiqueta) => {
              setFiltros({ ...FILTROS_VACIOS, cuenta: String(cuenta), etiqueta });
              setPestana('correos');
            }}
          />
        )}
        {pestana === 'correos' && <VistaCorreos cuentas={estado.datos?.cuentas ?? []} inicial={filtros} alNoAutorizado={noAutorizado} />}
        {pestana === 'informes' && <VistaInformes alNoAutorizado={noAutorizado} />}
      </main>
    </>
  );
}

export function App() {
  const [dentro, setDentro] = useState(() => clave() !== null);
  const [motivo, setMotivo] = useState<string | null>(null);
  const salir = useCallback((m: string | null) => {
    olvidarClave();
    setMotivo(m);
    setDentro(false);
  }, []);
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
