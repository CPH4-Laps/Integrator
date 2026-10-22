// Las horas de mailhub son las de Bogotá, sea cual sea la zona del navegador o del sistema.
const timeZone = 'America/Bogota';
const numero = new Intl.NumberFormat('es-CO');
const fechaHora = new Intl.DateTimeFormat('es-CO', { dateStyle: 'medium', timeStyle: 'short', timeZone });
const hora = new Intl.DateTimeFormat('es-CO', { timeStyle: 'medium', timeZone });

export const n = (v: number | null | undefined): string => (v === null || v === undefined ? '—' : numero.format(v));

export function fecha(v: string | null | undefined): string {
  if (!v) return '—';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? v : fechaHora.format(d);
}

export function soloHora(v: string | Date): string {
  return hora.format(typeof v === 'string' ? new Date(v) : v);
}

export function hace(v: string | null | undefined): string {
  if (!v) return '—';
  const s = Math.round((Date.now() - new Date(v).getTime()) / 1000);
  if (Number.isNaN(s)) return '—';
  if (s < 60) return 'hace un momento';
  if (s < 3600) return `hace ${Math.round(s / 60)} min`;
  if (s < 86400) return `hace ${Math.round(s / 3600)} h`;
  return `hace ${Math.round(s / 86400)} d`;
}

export function duracion(minutos: number | null): string {
  if (minutos === null || !Number.isFinite(minutos)) return '—';
  if (minutos < 1) return 'menos de 1 min';
  if (minutos < 90) return `${Math.round(minutos)} min`;
  const h = Math.floor(minutos / 60);
  const m = Math.round(minutos % 60);
  return m ? `${h} h ${m} min` : `${h} h`;
}

export function bytes(v: number): string {
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1).replace('.', ',')} KB`;
  return `${(v / 1024 / 1024).toFixed(1).replace('.', ',')} MB`;
}
