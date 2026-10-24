export type Servicio = { nombre: string; ok: boolean; ms: number | null; detalle: string | null };

export type Historico = {
  estado: 'listando' | 'importando' | 'terminado';
  espera: string | null;
  paginas: number;
  estimado: number | null;
  errores_seguidos: number;
  reintento_en_min: number | null;
  ultimo_error: string | null;
  /** Sin la migración 044 no llega. */
  ultimo_error_en?: string | null;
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
    /** Calculados aparte por el servidor (migración 061): null hasta que termina el primer plan de la cuenta. */
    por_encolar: number | null;
    por_quitar: number | null;
    pendientes: number;
    hechas: number;
    con_error: number;
    correos_etiquetados: number;
    usadas_24h: number;
    tope_24h: number;
  } | null;
  freno: { usadas_24h: number; tope_24h: number };
  acciones: { pendientes: number; con_error: number };
  /** Solo cuentas outlook, con la migración 051. */
  carpetas?: Carpetas | null;
};

export type Carpetas = {
  modo: 'solo_lectura';
  marcar_leido: boolean;
  importar_otras: boolean;
  estado: 'carpetas' | 'mensajes' | 'terminado' | null;
  leidas_en: string | null;
  errores_seguidos: number;
  ultimo_error: string | null;
  total: number;
  /** En el acceso remoto, cada nombre de la ruta llega enmascarado. */
  inventario: { ruta: string | null; conocida: string | null; total: number | null; no_leidos: number | null }[];
  otras_importados: number;
  otras_pendientes: number;
  acciones_bloqueadas: number;
  /** Índice remitente→carpeta (053): solo números, nunca remitentes. */
  indice?: {
    activo: boolean;
    carpetas_indexables: number;
    carpetas_indexadas: number;
    remitentes_unicos: number;
    correos_indexados: number;
    carpetas_con_categoria: number;
    correos_con_sugerencia: number;
  };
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

export type Disparador = {
  nombre: string;
  en_curso: number;
  ejecuciones_1h: number;
  solapes_1h: number;
  media_s: number | null;
  p95_s: number | null;
  errores_1h: number;
  ultima: string | null;
  en_curso_desde_s: number | null;
};

export type Concurrencia = {
  error?: string;
  generado?: string;
  n8n?: {
    error?: string;
    en_curso?: number;
    ejecuciones_1h?: number;
    solapes_1h?: number;
    concurrencia_max_1h?: number;
    workflows?: { id: string; nombre: string; cuenta_id: number | null; concurrencia_max_1h: number; disparadores: Disparador[] }[];
  };
  ollama?: {
    consumidores: { nombre: string; activo: boolean; desde: string | null; reservados: number }[];
    a_la_vez: number;
    en_cola: number;
    errores_1h: number;
    reintentos_1h: number;
    hechos_1h: number;
  };
  dobles?: { acciones: number; ia_caducadas: number; adjuntos_caducados: number; mismo_correo_16_y_17: number };
  semaforo?: { color: 'verde' | 'ambar' | 'rojo'; motivos: string[] };
};

/** Migración 056: solo números; la dirección de cada cuenta sale de `cuentas`. */
export type Contador = {
  error?: string;
  generado?: string;
  total?: number;
  sin_cuenta?: number;
  ingeridos_24h?: number;
  historico_pendiente?: number;
  borrados_en_gmail?: number;
  por_cuenta?: { id: number; proveedor: string; correos: number; borrados_en_gmail: number | null; historico_pendiente: number }[];
};

export type ConteoAntivirus = {
  adjuntos: number;
  limpio: number;
  infectado: number;
  bloqueado: number;
  no_analizable: number;
  pendiente: number;
  en_error: number;
  agotado: number;
  omitido: number;
};

/** Migración 064: solo números y códigos de motivo; nunca nombres de archivo, firmas ni direcciones. */
export type Antivirus = {
  error?: string;
  generado?: string;
  total?: ConteoAntivirus;
  ultimas_24h?: ConteoAntivirus;
  analizados_24h?: number;
  ultimo_analisis?: string | null;
  fuera_de_copia?: { adjuntos: number; archivos: number };
  motivos?: Record<string, number>;
  por_cuenta?: (ConteoAntivirus & { id: number; proveedor: string })[];
  servicio?: { disponible: boolean; caido_desde: string | null; fallos_seguidos: number } | null;
};

export type Par = { total: number; ultimas_24h: number };
export type MetricasCuenta = {
  correos: Par;
  borrados_en_buzon: Par;
  etiquetas_puestas: Par;
  correos_etiquetados: Par;
  acciones_reglas: Par;
  acciones_hechas: Par;
  acciones_error: Par;
};

/** Migración 064: totales de todos los tiempos y de 24 h; el servidor los calcula en segundo plano (null mientras tanto). */
export type Totales = {
  error?: string;
  generado?: string;
  metricas?: MetricasCuenta & {
    ia_intereses: Par;
    ia_intereses_error: Par;
    ia_taxonomia: Par;
    ia_taxonomia_error: Par;
    embeddings: Par;
    adjuntos_extraidos: Par;
    adjuntos_analizados: Par;
    adjuntos_con_virus: Par;
  };
  por_cuenta?: (MetricasCuenta & { id: number; proveedor: string })[];
};

export type Estado = {
  generado: string;
  error?: string;
  servicios: Servicio[];
  concurrencia?: Concurrencia;
  contador?: Contador;
  antivirus?: Antivirus;
  totales?: Totales | null;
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
  acceso?: { remoto: boolean; correos: boolean; informes: boolean };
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
  archivos: { id?: number; nombre: string | null; tipo: string | null; bytes: number; estado: string; en_linea: boolean; descargable?: boolean }[];
  /** Migración 065 (#981); sin ella no llegan. */
  cuerpo_estado?: 'completo' | 'cortado' | 'sin_texto';
  borrado_en_buzon?: boolean;
  borrado_motivo?: 'gmail_barrido' | 'gmail_404' | 'outlook_404' | 'no_encontrado' | null;
  borrado_desde?: string | null;
  temas?: { tema: string; nombre: string }[];
  tema_corregido?: string | null;
};

export type Informe = { ruta: string; nombre: string; carpeta: string; bytes: number; modificado: string; tipo: string };
export type Informes = { carpeta: string; disponible: boolean; remoto?: boolean; archivos: Informe[] };

export type RecursoClasificado = {
  id: number;
  cuenta_id: number;
  recibido: string;
  asunto: string | null;
  tema_est: string | null;
  asignados: { tema: string; metodo: string; confianza: string | null }[];
  correccion: { tema: string; antes: string; fecha: string } | null;
};
export type CorreoMl = {
  id: number;
  cuenta_id: number;
  recibido: string;
  asunto: string | null;
  prediccion: { clase: string; p: number } | null;
  vigente: { etiqueta: string; fuente: 'usuario' | 'regla' | 'llm' } | null;
  correccion: { etiqueta: string; fecha: string } | null;
};
export type ClasificacionMl = {
  tarea: 'tax17' | 'educativo';
  vista: 'dudosos' | 'corregidos' | 'todos';
  modelo: { version: string; creado: string; umbral: number | null; acuerdo_pct: number | null; cobertura_pct: number | null } | null;
  correcciones: number;
  total: number;
  desde_fila: number;
  correos: CorreoMl[];
};
export type Clasificacion = {
  temas: { id: string; nombre: string }[];
  version: string | null;
  generado: string | null;
  correcciones: number;
  total: number;
  desde_fila: number;
  recursos: RecursoClasificado[];
};
