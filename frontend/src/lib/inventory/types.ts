/** Tipos de dominio inventario ME / MP (Neon). */

/**
 * Marca de «anterior al reinicio de inventario ME» (ver docs/inventario-me-reinicio.md). El movimiento se conserva como historial
 * pero YA NO forma stock. `cantidad` = lo que ese movimiento aportaba en el momento del reinicio (0 si estaba anulado).
 */
export type MeReinicioMark = { id: string; cantidad: number };

export type MeIngresoRow = {
  reinicio?: MeReinicioMark | null;
  id: string;
  fecha: string;
  ingresoNro: string;
  proveedor: string;
  cliente: string;
  /** Producto para el que se usa el material (opcional; registros anteriores no lo tienen). */
  producto?: string;
  /** Pedido activo vinculado (referencia estable); null/ausente = sin vincular. */
  pedidoId?: string | null;
  /** Resultado de DIFERENCIA del momento en que se pudo calcular (no se reescribe en silencio; ver me-diferencia.ts). */
  difSnapshot?: import("./me-diferencia").IngresoDifSnapshot | null;
  remitoNro: string;
  codigo: string;
  descripcionInsumo: string;
  bultos: number | null;
  cantidad: number | null;
  /** TOTAL = BULTOS × CANTIDAD (unidades). */
  total: number | null;
  ubicacion: string;
  materialId: string | null;
  /** Solo lectura: unidad de medida del material (la calcula el servidor al listar el historial; no se guarda en el ingreso). */
  unidad?: string;
  /** Soft-anulado: conserva fila y revierte stock. */
  anulado?: boolean;
  anuladoAt?: string | null;
  anuladoReason?: string | null;
  /** Última recuperación (reactivación) de un ingreso anulado: quién, cuándo y por qué. El historial completo queda en la auditoría. */
  recoveredAt?: string | null;
  recoveredBy?: string | null;
  recoveredReason?: string | null;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
};

export type MeSalidaOrigen = "MANUAL" | "OA";

export type MeSalidaRow = {
  reinicio?: MeReinicioMark | null;
  id: string;
  fecha: string;
  egresoNro: string;
  cliente: string;
  remitoNro: string;
  descripcion: string;
  bultos: number | null;
  cantidad: number | null;
  total: number | null;
  control: boolean;
  entregado: boolean;
  comentarios: string;
  materialId: string | null;
  /** Código funcional del material (clave de conciliación). */
  codigo: string;
  unidad: string;
  /**
   * OA: descuentan siempre (se generan solas al entregar la OA). MANUAL: descuentan SOLO si `descuentaStock`
   * es true (devolución, descarte, traslado…); una salida manual que corresponde a una OA nunca descuenta
   * (la OA ya lo hace). Las manuales históricas (sin el campo) no descuentan.
   */
  origen: MeSalidaOrigen;
  /** Etapa 2 — salida MANUAL que descuenta stock (elección explícita; nunca para consumos de una OA). */
  descuentaStock?: boolean;
  /** Etapa 2 — motivo de la salida manual (ver ME_SALIDA_MOTIVOS). */
  motivoSalida?: string | null;
  /** Entrega de Producción (deposito_despachos) que originó esta salida: su cantidad/código se corrigen desde esa planilla (una sola fila por despacho). */
  despachoId?: string | null;
  oaId: string | null;
  oaNumber: string | null;
  oaVersion: number | null;
  materialLineId: string | null;
  /** oaId + oaVersion + materialLineId */
  idempotencyKey: string | null;
  reverted: boolean;
  revertedAt: string | null;
  revertReason: string | null;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
};

export type MeMaterial = {
  /** Archivado por un reinicio de inventario: si vuelve a ingresar, arranca limpio con la misma identidad. */
  reinicio?: { id: string } | null;
  id: string;
  /**
   * Código funcional único por material (clave de inventario).
   * Normalizado: trim + colapso de espacios + mayúsculas.
   */
  codigo: string;
  descripcion: string;
  cliente: string;
  /** Producto para el que se usa el material; el pedido se vincula por cliente + producto (ver me-diferencia-db). */
  producto?: string;
  pedidoId?: string | null;
  ubicacion: string;
  unidad: string;
  /** Cantidad escrita en la planilla antes de tener CÓDIGO: se aplica como ajuste auditado cuando se asigna el código. */
  stockPendiente?: number | null;
  /** Código del que se quitó el material con movimientos: sus ingresos/egresos quedan sin código y se re-vinculan al escribir uno. */
  codigoDesvinculado?: string | null;
  /** Unidades por bulto cerrado; null = no calcular bultos. */
  cantidadPorBulto: number | null;
  /** STOCK = ingresos − salidas OA (recalculado). */
  stockActual: number;
  stockMinimo: number | null;
  puntoReposicion: number | null;
  responsable: string;
  observacion: string;
  updatedAt: string;
  /** Archivo lógico: oculto del listado activo; no hard-delete del historial. */
  archived?: boolean;
  archivedAt?: string | null;
  archivedBy?: string | null;
  archivedReason?: string | null;
};

/** Fila visible de Inventario ME (una fila por CÓDIGO). */
export type MeInventarioViewRow = {
  materialId: string;
  codigo: string;
  cliente: string;
  producto?: string;
  insumo: string;
  bultosDisplay: string;
  cantidadTotal: number;
  ubicacion: string;
  updatedAt: string;
  /** Etapa 2 — datos del material editables en la planilla (umbrales de aviso y presentación). */
  unidad?: string;
  cantidadPorBulto?: number | null;
  stockMinimo?: number | null;
  puntoReposicion?: number | null;
};

export const ME_INVENTARIO_COLUMNS = [
  "CÓDIGO",
  "CLIENTE",
  "PRODUCTO",
  "INSUMO",
  "BULTOS",
  "CANTIDAD TOTAL",
  "UBICACIÓN",
] as const;

export type MeAlertStatus =
  | "STOCK_OK"
  | "STOCK_BAJO"
  | "STOCK_CRITICO"
  | "SIN_STOCK"
  | "COMPRA_SOLICITADA"
  | "RESUELTO"
  | "STOCK_RECUPERADO"
  | "ARCHIVADO";

export type MeAlert = {
  id: string;
  materialId: string;
  materialDescripcion: string;
  codigo: string;
  stockActual: number;
  stockMinimo: number | null;
  cantidadSugerida: number | null;
  ubicacion: string;
  status: MeAlertStatus;
  autoGenerated: boolean;
  observaciones: string;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
};

export type MeAlertRead = {
  alertId: string;
  actorEmail: string;
  readAt: string;
  dismissedAt: string | null;
};

export type MpIngresoStatus = "BORRADOR" | "CONFIRMADO" | "ANULADO";

export type MpStockRow = {
  id: string;
  proveedor: string;
  cliente: string;
  descripcion: string;
  cantidadKg: number | null;
  ubicacion: string;
  lote: string;
  vencimiento: string;
  estadoStock: string;
  diasAlVence: number | null;
  estadoVencimiento: string;
  origen: string;
  codigo: string;
  /**
   * true cuando el código es identidad interna (INT-MP-{id}) porque el ingreso
   * no traía código de proveedor. Visible en Stock con advertencia.
   */
  codigoPendiente?: boolean;
  /** Productos destino asociados (ingresos CONFIRMADO del mismo código), unidos por " · ". */
  productosAsociados: string;
  /**
   * PRODUCTO escrito por Materia Prima en la planilla (dato administrativo). Si está vacío, la columna PRODUCTO
   * muestra `productosAsociados`. Se guarda en el payload JSONB: no requiere migración.
   */
  producto?: string;
  /** Estado de stock / de vencimiento fijado a mano en la planilla (vacío = calculado). Nunca cambia kg ni libro mayor. */
  estadoStockManual?: string;
  /** Códigos que tuvo el lote antes de una corrección de código (un ingreso nuevo con el código viejo cae acá). */
  codigosAnteriores?: string[];
  estadoVencimientoManual?: string;
  /** Columnas calculadas que el usuario vació a propósito (estadoStock / diasAlVence / estadoVencimiento): quedan en blanco y NO se recalculan. */
  columnasVaciadas?: string[];
  /** Stock real del CÓDIGO según el libro mayor (solo lectura; lo agrega la API al listar). */
  stockLibroMayor?: number | null;
  /** Archivo lógico: oculto del listado activo; no hard-delete del historial. */
  archived?: boolean;
  archivedAt?: string | null;
  archivedBy?: string | null;
  archivedReason?: string | null;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
};

export type MpIngresoRow = {
  id: string;
  fecha: string;
  ingresoNro: string;
  proveedor: string;
  cliente: string;
  remitoNro: string;
  /** PCC-ME N.º (opcional, HereLabel / trazabilidad). Persistido en payload JSONB. */
  pccMeNro?: string;
  codigo: string;
  /** Código con el que se RECIBIÓ (si después se corrigió el código del lote en Stock MP). Trazabilidad. */
  codigoRecibido?: string;
  /** true si codigo es identidad interna INT-MP-{id}. */
  codigoPendiente?: boolean;
  /** Producto destino opcional; no parte saldos de stock. */
  producto: string;
  descripcion: string;
  bultos: number | null;
  cantidad: number | null;
  total: number | null;
  ubicacion: string;
  lote: string;
  vencimiento: string;
  stockLotId: string | null;
  status: MpIngresoStatus;
  stockImpacted: boolean;
  stockMessage?: string;
  /** Pasó a borrador porque la planilla le vació la cantidad (stock revertido): al volver a cargar la cantidad se reconfirma solo. */
  confirmadoPrevio?: boolean;
  /** Última recuperación (reactivación) de un ingreso anulado: quién, cuándo y por qué (el historial completo queda en la auditoría). */
  recoveredAt?: string | null;
  recoveredBy?: string | null;
  recoveredReason?: string | null;
  /** Al anular: true si el ingreso estaba CONFIRMADO con stock aplicado (anular lo revirtió). Recuperar solo re-aplica stock si es true. */
  anuladoDeConfirmado?: boolean;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
};

/** Prefijo de identidad interna estable para ingresos sin código de proveedor. */
export const MP_INTERNAL_CODIGO_PREFIX = "INT-MP-";

export function isMpInternalCodigo(codigo: string): boolean {
  return codigo
    .trim()
    .replace(/\s+/g, " ")
    .toUpperCase()
    .startsWith(MP_INTERNAL_CODIGO_PREFIX);
}

export function mpInternalCodigoForIngreso(ingresoId: string): string {
  return `${MP_INTERNAL_CODIGO_PREFIX}${ingresoId}`;
}

export type MpControlRow = {
  id: string;
  semanaLabel: string;
  productoElaborar: string;
  materiaPrima: string;
  cantNecesaria: number | null;
  enInventario: number | null;
  falta: number | null;
  estado: string;
  observacion: string;
  inventarioOrigen: "STOCK" | "MANUAL" | "";
  stockLotId: string | null;
  archived: boolean;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
};

export type MpCompraEstado =
  | ""
  | "Pendiente de definir"
  | "Solicitada"
  | "Cotizando"
  | "Comprada"
  | "En camino"
  | "Entrega demorada"
  | "En planta"
  | "Aporta cliente"
  | "Cancelada";

export type MpCompraRow = {
  id: string;
  fecha: string;
  materiaPrima: string;
  cantidad: number | null;
  unidad: string;
  proveedor: string;
  fechaEntrega: string;
  produccionesAfecta: string;
  estado: MpCompraEstado | string;
  nota: string;
  linkedIngresoId: string | null;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
};

export type InventoryAudit = {
  id: string;
  module: string;
  entityId: string;
  action: string;
  actor: string;
  actorSector: string;
  reason: string | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  createdAt: string;
};

export const ME_INGRESO_COLUMNS = [
  "FECHA",
  "INGRESO Nº",
  "PROVEEDOR",
  "CLIENTE",
  "PRODUCTO",
  "REMITO Nº",
  "CÓDIGO",
  "DESCRIPCIÓN INSUMO",
  "BULTOS",
  "CANTIDAD",
  "TOTAL",
  "UBICACIÓN",
] as const;

export const ME_SALIDA_COLUMNS = [
  "FECHA",
  "EGRESO N.º",
  "CLIENTE",
  "REMITO N.º",
  "DESCRIPCIÓN",
  "BULTOS",
  "CANTIDAD",
  "TOTAL",
  "CONTROL",
  "ENTREGADO",
  "COMENTARIOS",
] as const;

export const MP_STOCK_COLUMNS = [
  "CÓDIGO",
  "PRODUCTO",
  "PROVEEDOR",
  "CLIENTE",
  "DESCRIPCIÓN MATERIA PRIMA",
  "CANTIDAD (KG)",
  "UBICACIÓN",
  "LOTE",
  "VENCIMIENTO",
  "ESTADO STOCK",
  "DÍAS AL VENCE",
  "ESTADO VENCIMIENTO",
  "ORIGEN",
] as const;

export const MP_INGRESO_COLUMNS = [
  "FECHA",
  "INGRESO Nº",
  "PROVEEDOR",
  "CLIENTE",
  "REMITO Nº",
  "CÓDIGO",
  "PRODUCTO",
  "DESCRIPCIÓN MATERIA PRIMA",
  "BULTOS",
  "CANTIDAD (kg/u)",
  "TOTAL",
  "UBICACIÓN",
  "LOTE",
  "VENCIMIENTO",
] as const;

export const MP_CONTROL_COLUMNS = [
  "PRODUCTO A ELABORAR",
  "MATERIA PRIMA",
  "CANT. NECESARIA",
  "EN INVENTARIO",
  "FALTA",
  "ESTADO",
  "OBSERVACIÓN",
] as const;

export const MP_COMPRA_COLUMNS = [
  "FECHA",
  "MATERIA PRIMA",
  "CANTIDAD",
  "UNIDAD",
  "PROVEEDOR",
  "FECHA ENTREGA",
  "QUÉ PRODUCCIONES AFECTA",
  "ESTADO",
  "NOTA",
] as const;

export const MP_TABS = [
  "Stock",
  "Ingresos MP",
  "Control semanal",
  "Control semanal total",
  "Compras MP",
  "COA'S",
  /** Planificación semanal de Elaboración (solo lectura): mismos trabajos y estados reales que ve Elaboración. */
  "Semana de Elaboración",
] as const;
