export type Servicio = { nombre: string; ok: boolean; ms: number | null; detalle: string | null };

export type Historico = {
  estado: 'listando' | 'importando' | 'terminado';
  espera: string | null;
  paginas: number;
  estimado: number | null;
  errores_seguidos: number;
  reintento_en_min: number | null;
  ultimo_error: string | null;
  ultimo_paso: string | null;
  terminado: string | null;
  listados: number;
  importados: number;
  pendientes: number;
  en_curso: number;
  omitidos: number;
};

export type Cuenta = {
  id: number;
  proveedor: string;
  tipo: string;
  activa: boolean;
  direccion: string;
  papelera: boolean | null;
  correos: number;
  ultimo_correo: string | null;
  borrados_en_gmail: number;
  historico: Historico | null;
  etiquetas: {
    por_encolar: number;
    por_quitar: number;
    pendientes: number;
    hechas: number;
    con_error: number;
    correos_etiquetados: number;
    usadas_24h: number;
    tope_24h: number;
  } | null;
  freno: { usadas_24h: number; tope_24h: number };
  acciones: { pendientes: number; con_error: number };
};

export type ColaIa = {
  version: string;
  pendientes: number;
  en_curso: number;
  con_error: number;
  clasificados: number;
  hechos_1h: number;
  seg_por_correo: number | null;
};

export type ErrorTecnico = {
  cuando: string;
  origen: string;
  cuenta_id: number | null;
  regla: string | null;
  intentos: number | null;
  error: string;
};

export type Auditoria = {
  creado: string;
  accion: string;
  cuenta_id: number | null;
  antes: string | null;
  despues: string | null;
  cambio: boolean;
};

export type Estado = {
  generado: string;
  error?: string;
  servicios: Servicio[];
  reglas?: { modo: 'activo' | 'simulacro' | 'pausado'; ajuste: string | null; simulacro_hasta: string | null };
  cuentas?: Cuenta[];
  ia?: { intereses: ColaIa; taxonomia: ColaIa };
  lote13?: {
    adjuntos: Record<string, number>;
    embeddings_pendientes: number;
    ultimo_fin: string | null;
    ultimo_duracion_s: string | null;
  };
  n8n?: {
    error?: string;
    publicados?: number;
    errores_24h?: number;
    colgadas_10m?: number;
    ultimos_errores?: { workflow: string | null; cuando: string; modo: string }[];
  };
  errores?: ErrorTecnico[];
  auditoria?: Auditoria[];
};

export type Etiqueta = { nombre: string; categoria: string; subetiqueta: boolean; bg: string | null; fg: string | null; auto: boolean };

export type Etiquetas = {
  etiquetas: Etiqueta[];
  cuentas: {
    id: number;
    proveedor: string;
    direccion: string;
    correos: number;
    por_etiqueta: Record<string, number>;
    por_categoria: Record<string, number>;
  }[];
};

export type FilaCorreo = {
  id: number;
  cuenta_id: number;
  recibido: string;
  de_nombre: string | null;
  de: string | null;
  asunto: string | null;
  extracto: string | null;
  adjuntos: boolean;
  leido: boolean | null;
  borrado_en_gmail: boolean;
  etiquetas: string[];
};

export type Busqueda = { filas: FilaCorreo[]; hay_mas: boolean; desde_fila: number; limite: number };

export type Correo = {
  id: number;
  cuenta_id: number;
  cuenta: string;
  proveedor: string;
  recibido: string;
  de_nombre: string | null;
  de: string | null;
  para: string[];
  cc: string[];
  asunto: string | null;
  cuerpo: string;
  cuerpo_cortado: boolean;
  adjuntos: boolean;
  leido: boolean | null;
  etiquetas_locales: string[];
  borrado_en_gmail: boolean;
  etiquetas: string[];
  archivos: { nombre: string | null; tipo: string | null; bytes: number; estado: string; en_linea: boolean }[];
};

export type Informe = { ruta: string; nombre: string; carpeta: string; bytes: number; modificado: string; tipo: string };
export type Informes = { carpeta: string; disponible: boolean; archivos: Informe[] };
