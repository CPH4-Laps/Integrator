import pg from 'pg';
import { config } from './config.js';

// El rol mail_panel solo puede ejecutar las funciones del esquema panel (migracion 037): ni una tabla directa.
const pool = new pg.Pool({
  ...config.db,
  max: 3,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
  application_name: 'mailhub-panel',
  options: `-c timezone=${config.zonaHoraria}`,
});
pool.on('error', (e: Error & { code?: string }) => {
  console.error(JSON.stringify({ nivel: 'error', evento: 'pool', codigo: e.code ?? 'desconocido' }));
});

export class ErrorBd extends Error {
  constructor(
    public readonly estado: number,
    mensaje: string,
  ) {
    super(mensaje);
  }
}

// Errores de las funciones del panel (RAISE con mensaje 'panel: ...') y de validacion: se muestran al usuario.
// El resto se queda en un mensaje generico y solo su codigo va al registro.
function traducir(e: unknown): ErrorBd {
  const err = e as { code?: string; message?: string };
  const propio = typeof err.message === 'string' && err.message.startsWith('panel: ');
  switch (err.code) {
    case '22023':
    case '22007':
    case '22008':
      return new ErrorBd(400, propio ? err.message!.slice(7) : 'Valor no valido');
    case 'P0002':
      return new ErrorBd(404, propio ? err.message!.slice(7) : 'No encontrado');
    case '57014':
      return new ErrorBd(504, 'La base de datos tardo demasiado');
    case '42501':
      return new ErrorBd(500, 'Permisos de base de datos insuficientes (falta la migracion 037?)');
    case '42883':
      return new ErrorBd(500, 'Falta una funcion del panel: aplica las migraciones (038 para Concurrencia y carga)');
    default:
      console.error(JSON.stringify({ nivel: 'error', evento: 'bd', codigo: err.code ?? 'desconocido' }));
      return new ErrorBd(503, 'Base de datos no disponible');
  }
}

export async function llamar<T>(sql: string, valores: unknown[] = []): Promise<T> {
  try {
    const r = await pool.query<{ j: T }>(sql, valores);
    return r.rows[0]?.j as T;
  } catch (e) {
    throw traducir(e);
  }
}
