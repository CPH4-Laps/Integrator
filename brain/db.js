import pg from 'pg';
import { config } from './config.js';

const pool = new pg.Pool({
  ...config.db,
  max: 3,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
  application_name: 'mailhub-brain',
  options: '-c timezone=UTC -c default_transaction_read_only=on',
});

pool.on('error', (e) => {
  console.error(JSON.stringify({ nivel: 'error', evento: 'pool', codigo: e.code ?? 'desconocido' }));
});

export class ErrorBd extends Error {
  constructor(estado, mensaje) {
    super(mensaje);
    this.estado = estado;
  }
}

function traducir(e) {
  const err = e;
  const propio = typeof err.message === 'string' && err.message.startsWith('brain: ');
  switch (err.code) {
    case '22023':
    case '22007':
    case '22008':
      return new ErrorBd(400, propio ? err.message.slice(7) : 'Valor no valido');
    case 'P0002':
      return new ErrorBd(404, propio ? err.message.slice(7) : 'No encontrado');
    case '57014':
      return new ErrorBd(504, 'La base de datos tardo demasiado');
    case '42501':
      return new ErrorBd(500, 'Permisos de base de datos insuficientes');
    case '42883':
      return new ErrorBd(500, 'Falta una funcion brain: aplica la migracion 069');
    default:
      console.error(JSON.stringify({ nivel: 'error', evento: 'bd', codigo: err.code ?? 'desconocido' }));
      return new ErrorBd(503, 'Base de datos no disponible');
  }
}

export async function llamar(sql, valores = []) {
  try {
    const r = await pool.query(sql, valores);
    return r.rows[0]?.j;
  } catch (e) {
    throw traducir(e);
  }
}

export async function ping() {
  await pool.query('SELECT 1');
}

export async function cerrar() {
  await pool.end();
}
