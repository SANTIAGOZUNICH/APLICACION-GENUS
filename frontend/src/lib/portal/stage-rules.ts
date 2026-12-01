/**
 * Etapas del Portal de Clientes (y estado productivo de GENUS OS): traducción PURA de los EVENTOS REALES de producción al estado.
 * Sin E/S. Todo lo que no se puede verificar queda en null: NUNCA se inventan fechas, estados ni cantidades.
 *
 * ASIGNAR NO ES ENTREGAR. Un trabajo asignado/programado a un sector (work_items, planificación semanal, orden de envasado) es
 * PLANIFICACIÓN: no mueve el estado. Solo lo mueven las entregas registradas entre sectores:
 *
 *  - ENVASADO   Elaboración registró la entrega a Envasado Masivo/Premium (evento SENT_TO_ENVASADO / RECEIVED_FROM_ELABORACION).
 *               Producto SIN Elaboración (ningún trabajo de Elaboración): ingreso real = el sector ya ejecutó (avance, entrega o
 *               traspaso); nunca la asignación.
 *  - LISTO      el ÚLTIMO sector registró su entrega final (work_item_deliveries / líneas de entrega) por TODO lo pedido.
 *               Circuito A (sin Codificado): Elaboración → Envasado → Listo (entrega final de Envasado).
 *               Circuito B (con Codificado):  Elaboración → Envasado → Codificado → Listo (entrega final de Codificado).
 *               Envasado → Codificado es un traspaso interno: NO es listo. El circuito se determina por los trabajos y
 *               relaciones reales (sector CODIFICADO, vía Codificado, traspasos), nunca por el nombre del producto.
 *  - ENTREGADO  entrega efectiva al cliente (estado del pedido «ENTREGADO», registrado por Producción) sobre un producto LISTO.
 *
 * EN ELABORACIÓN POR FECHA: dentro de la etapa Elaboración, el producto figura «en elaboración» (y no «Pedido programado») cuando llega la
 * fecha programada (work_items.planned_date) de algún lote (hoy >= fecha, día calendario de Buenos Aires), o cuando ya hay avance real
 * (ver `scheduleReached` y `resolveProductGroup`). No es una etapa nueva: no hay botones ni acciones manuales.
 *
 * Codificado es una etapa INTERNA (EN CODIFICADO en GENUS OS); para el cliente sigue «En envasado» hasta que Codificado entrega.
 *
 * Reglas (por producto = conjunto de trabajos vivos de un mismo pedido-producto):
 *  1. Con varios trabajos de Elaboración (lotes) se avanza recién cuando TODOS entregaron a Envasado (etapa menos avanzada).
 *  2. «Rehacer» sobre Elaboración retira la entrega a Envasado: el producto vuelve a Elaboración.
 *  3. Entregas parciales: lo que el último sector ya entregó queda como DISPONIBLE (available); el producto NO es LISTO hasta
 *     cubrir todo lo pedido. Un trabajo de Envasado cuyo total ya pasó a Codificado (traspaso) es «de tránsito»: no cuenta de
 *     nuevo, su cantidad la cubre el trabajo de Codificado.
 *  4. Cantidades: solicitada, disponible (entregada por el último sector, aún no entregada al cliente), entregada al cliente y
 *     pendiente (solicitada − lo que el último sector entregó, nunca negativa).
 */
import { parseQuantity } from "@/lib/entregas/rules";

export type PortalStageId = "ELABORACION" | "ENVASADO" | "LISTO" | "ENTREGADO";
/** FINALIZACION = en Codificado (o ya con todo traspasado a Codificado). */
export type PortalSubstage = "FINALIZACION" | "TERMINADA_EN_TRASPASO" | null;
export type PortalWorkSector = "ELABORACION" | "ENVASADO_MASIVO" | "ENVASADO_PREMIUM" | "CODIFICADO";
/** Etapa interna (GENUS OS): Codificado se ve acá, no para el cliente. */
export type InternalStageId = "ELABORACION" | "ENVASADO" | "CODIFICADO" | "LISTO" | "ENTREGADO";
/** A = sin Codificado (Envasado entrega al final); B = con Codificado (Codificado entrega al final). */
export type ProductionCircuit = "A" | "B";

export const STAGE_ORDER: readonly PortalStageId[] = ["ELABORACION", "ENVASADO", "LISTO", "ENTREGADO"];
/** Días hábiles estimados por etapa (solo orientativos; no son una fecha de entrega comprometida). */
export const STAGE_ESTIMATE_DAYS: Partial<Record<PortalStageId, number>> = { ELABORACION: 10, ENVASADO: 5 };

export type DeliveryFact = {
  /** `line:<id>` (entrega física registrada por el último sector) o `delivery:<id>` (registro histórico sin líneas). Único por entrega. */
  key: string;
  at: string;
  quantity: number | null;
  unit: string | null;
};

export type WorkFact = {
  id: string;
  sector: PortalWorkSector;
  /** operational_status del trabajo. */
  status: string;
  /** 'native' | 'import_sheets' | null */
  source: string | null;
  createdAt: string | null;
  /** Evento ITEM_ASSIGNED (asignación por Producción: PLANIFICACIÓN, nunca cambia el estado). */
  assignedAt: string | null;
  /** Evento RECEIVED_FROM_ELABORACION (ingreso real a Envasado por la entrega de Elaboración). */
  receivedFromElaboracionAt: string | null;
  /** Evento SENT_TO_ENVASADO (en el trabajo de Elaboración): Elaboración registró su entrega a Envasado. */
  sentToEnvasadoAt?: string | null;
  completedAt: string | null;
  progressUpdatedAt: string | null;
  sentToCodificadoAt: string | null;
  viaCodificado: boolean;
  /** Fecha PROGRAMADA del trabajo (work_items.planned_date, YYYY-MM-DD, calendario de Buenos Aires). null/ausente = sin fecha. */
  plannedDate?: string | null;
  /** «Rehacer» pedido y todavía sin volver a terminar (work_items.rework_requested_at). */
  reworkOpen?: boolean;
  /** Existe un trabajo vivo de Codificado vinculado a este (traspasos parciales de Envasado a Codificado). */
  hasCodificadoChild?: boolean;
  plannedQuantity: string | null;
  unit: string | null;
  finishedQty: string | null;
  deliverableUnits: number | null;
  packagingTotalUnits: number | null;
  /** Entregas finales vigentes (no anuladas) de este trabajo, registradas por el último sector. */
  deliveries: DeliveryFact[];
  /** Informativo: ya NO determinan el estado (la disponibilidad es la entrega final del último sector). */
  marks?: MarkFact[];
  markBase?: number | null;
};

export type MarkFact = { id: string; quantity: number; at: string };

export type StartSource = "asignacion" | "ingreso_envasado" | "carga_nativa" | "entrega_elaboracion";

/** Fechas REALES verificables de cada hito (null = sin dato verificable: no se inventa). */
export type Milestones = { elaboracion: string | null; envasado: string | null; listo: string | null; entregado: string | null };

export type ProductStage = {
  stage: PortalStageId;
  substage: PortalSubstage;
  /** Etapa interna de GENUS OS (igual a `stage`, salvo EN CODIFICADO). */
  internalStage: InternalStageId;
  /** Circuito real del producto (null si todavía no entró a Envasado). */
  circuit: ProductionCircuit | null;
  /** Ingreso REAL verificable a la etapa actual (null = no hay dato verificable: no se inventa). */
  stageStartedAt: string | null;
  stageStartSource: StartSource | null;
  quantities: {
    unit: string | null;
    /** Cantidad solicitada (suma de lo planificado en los trabajos de la etapa vigente). */
    requested: number | null;
    /** Entregado EFECTIVAMENTE al cliente (solo cuando el pedido está entregado). */
    delivered: number;
    /** Lo que falta producir o entregar por el último sector: solicitado − entregado por el último sector (nunca negativo). */
    pending: number | null;
    /** Lo que el último sector ya entregó (entrega final registrada) y todavía no se entregó al cliente. */
    available: number;
    /** true si hay trabajos con unidades distintas: no se suma entre unidades. */
    mixedUnits: boolean;
  };
  partialDelivery: boolean;
  /** Fecha de la última entrega final registrada por el último sector. */
  lastDeliveryAt: string | null;
  milestones: Milestones;
  /** Entregas finales aún no entregadas al cliente (disparan el aviso interno «listo», una vez por entrega). */
  readyWorks: Array<{ workItemId: string; markId: string; available: number; readySince: string }>;
  /** Fecha y hora de la primera entrega final vigente aún no entregada al cliente (null si no hay). */
  availableSince: string | null;
  /**
   * Elaboración por FECHA PROGRAMADA: true si algún lote de Elaboración con fecha ya llegó a ella (hoy >= planned_date); false si hay
   * lotes con fecha y ninguno llegó; null si no aplica (sin `today`, sin lotes con fecha, o el producto ya salió de Elaboración).
   */
  scheduleReached: boolean | null;
};

export const BA_TIME_ZONE = "America/Argentina/Buenos_Aires";
const baFormat = new Intl.DateTimeFormat("en-CA", { timeZone: BA_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" });
/** Fecha calendario «hoy» (YYYY-MM-DD) en Buenos Aires para un instante: nunca la fecha UTC (23:59 BA ≠ 02:59 UTC del día siguiente). */
export function buenosAiresToday(now: Date): string {
  return baFormat.format(now);
}

/**
 * ¿Algún lote de Elaboración CON fecha programada ya llegó a ella? null si ningún lote tiene fecha (se conserva la regla anterior:
 * lo decide el envío del pedido a Elaboración) o no hay «hoy». Los lotes sin fecha no cuentan cuando otros sí tienen.
 */
export function elaboracionScheduleReached(elab: readonly Pick<WorkFact, "plannedDate">[], today: string | undefined): boolean | null {
  if (!today) return null;
  const dates = elab.map((w) => (w.plannedDate ?? "").slice(0, 10)).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
  if (dates.length === 0) return null;
  return dates.some((d) => d <= today);
}

/** Evidencia a nivel producto que no está en los trabajos. */
export type StageContext = {
  /** Fecha «hoy» (YYYY-MM-DD, calendario de America/Argentina/Buenos_Aires; ver `buenosAiresToday`). Inyectable en pruebas. */
  today?: string;
  /** Entrega efectiva al cliente registrada (estado del pedido ENTREGADO, sin reproceso abierto). */
  clientDelivered?: boolean;
  clientDeliveredAt?: string | null;
  /** Finalización productiva real (entregas finales del último sector, sin tránsitos ni Elaboración). Default: suma de entregas aguas abajo. */
  producedQty?: number;
  /** Entregas EFECTIVAS al cliente registradas (suma de las vigentes) y fecha de la última. */
  clientDeliveredQty?: number;
  /** Regularización de producción terminada (suma al finalizado; declara que Producción terminó lo que los registros no reflejan). */
  producedAdjustQty?: number;
  lastClientDeliveryAt?: string | null;
  /** Cantidad solicitada del pedido original (para saber si queda fabricación pendiente). */
  pedidoQ?: number | null;
};

const FINISHED = new Set(["completo", "revision", "entregado"]);
const EXECUTED = new Set(["en_curso", "revision", "completo", "entregado"]);
const EPS = 1e-6;

const num = (raw: string | null | undefined): number | null => {
  const n = parseQuantity(raw);
  return typeof n === "number" ? n : null;
};

/**
 * Cantidad total a entregar de un trabajo. Terminado: unidades entregables → embaladas → final declarada → planificada
 * (misma regla que la entrega). En curso: lo PEDIDO (planificada) manda: «Guardar avance» informa lo realizado hasta ahora,
 * no el total que pidió el cliente.
 */
export function workTarget(w: Pick<WorkFact, "deliverableUnits" | "packagingTotalUnits" | "finishedQty" | "plannedQuantity"> & { status?: string }): number | null {
  const inProgress = w.status != null && !FINISHED.has(w.status);
  const candidates = [
    inProgress ? num(w.plannedQuantity) : null,
    w.deliverableUnits != null && Number.isFinite(w.deliverableUnits) ? w.deliverableUnits : null,
    w.packagingTotalUnits != null && Number.isFinite(w.packagingTotalUnits) ? w.packagingTotalUnits : null,
    num(w.finishedQty),
    num(w.plannedQuantity),
  ];
  for (const c of candidates) if (c != null && c > 0) return c;
  return null;
}

const sumDelivered = (w: WorkFact) => w.deliveries.reduce((s, d) => s + (d.quantity ?? 0), 0);
const hasDelivery = (w: WorkFact) => w.deliveries.length > 0;

function isDeliveredComplete(w: WorkFact): boolean {
  if (w.status !== "entregado") return false;
  // Marcado entregado pero sin ninguna entrega real registrada: no hay prueba de entrega física.
  if (!hasDelivery(w)) return false;
  const target = workTarget(w);
  const delivered = sumDelivered(w);
  return target == null || delivered + EPS >= target || w.deliveries.every((d) => d.quantity == null);
}

/**
 * Trabajo de Envasado cuyo total ya pasó a Codificado por traspasos parciales (existe un trabajo de Codificado vinculado y el
 * propio trabajo terminó): es de TRÁNSITO. No cuenta como pendiente ni como cantidad: la cubre el trabajo de Codificado.
 */
export const isTransit = (w: WorkFact): boolean => w.hasCodificadoChild === true && (w.status === "completo" || w.status === "entregado");

/**
 * Trabajo de Codificado que es SOLO planificación (asignado por Producción, sin avance, sin entregas ni traspasos) mientras otro trabajo
 * de Codificado del mismo producto ya recibió el traspaso real de Envasado: es un duplicado de planificación y no bloquea el «Listo».
 * Sin ese otro trabajo (nadie recibió nada todavía) sigue contando como pendiente.
 */
export const isPlanningStub = (w: WorkFact, all: readonly WorkFact[]): boolean =>
  w.sector === "CODIFICADO" && !w.viaCodificado && w.sentToCodificadoAt == null && w.status === "pendiente" && w.progressUpdatedAt == null && !hasDelivery(w) &&
  all.some((o) => o !== w && o.sector === "CODIFICADO" && (o.viaCodificado || o.sentToCodificadoAt != null));

/** El trabajo del último sector ya hizo algo REAL (nunca la asignación): avance, entrega o traspaso. */
const workExecuted = (w: WorkFact): boolean =>
  EXECUTED.has(w.status) || w.progressUpdatedAt != null || hasDelivery(w) || w.sentToCodificadoAt != null || w.hasCodificadoChild === true;

const earliest = (values: Array<string | null | undefined>): string | null => {
  const v = values.filter((x): x is string => Boolean(x) && !Number.isNaN(new Date(x as string).getTime())).sort();
  return v[0] ?? null;
};
const latest = (values: Array<string | null | undefined>): string | null => {
  const v = values.filter((x): x is string => Boolean(x) && !Number.isNaN(new Date(x as string).getTime())).sort();
  return v.at(-1) ?? null;
};

/** Ingreso a Elaboración (informativo: fecha de asignación/carga; NO cambia el estado). */
function elaboracionStart(w: WorkFact): { at: string | null; source: StartSource | null } {
  if (w.assignedAt) return { at: w.assignedAt, source: "asignacion" };
  // Un trabajo cargado en el sistema nativo se crea al asignarlo; uno importado de una hoja no tiene fecha real.
  if (w.source === "native" && w.createdAt) return { at: w.createdAt, source: "carga_nativa" };
  return { at: null, source: null };
}

/** Ingreso REAL a Envasado: la entrega de Elaboración; sin Elaboración, el primer avance real del sector (nunca la asignación). */
function envasadoEntry(elab: readonly WorkFact[], down: readonly WorkFact[]): { at: string | null; source: StartSource | null } {
  const received = earliest(down.map((w) => w.receivedFromElaboracionAt));
  if (received) return { at: received, source: "ingreso_envasado" };
  const sent = latest(elab.map((w) => w.sentToEnvasadoAt));
  if (sent) return { at: sent, source: "entrega_elaboracion" };
  const progress = earliest(down.map((w) => w.progressUpdatedAt));
  return progress ? { at: progress, source: "carga_nativa" } : { at: null, source: null };
}

/** ¿Elaboración ya entregó TODO a Envasado? (evidencia real; la asignación o la fecha planificada no cuentan). */
function elaboracionHandedOff(elab: readonly WorkFact[], down: readonly WorkFact[]): boolean {
  if (elab.some((w) => w.reworkOpen)) return false; // «Rehacer»: la entrega queda sin efecto hasta volver a entregar
  if (elab.length === 0) return down.some(workExecuted); // producto sin Elaboración: ingreso real = el sector ya ejecutó
  if (elab.every((w) => Boolean(w.sentToEnvasadoAt))) return true;
  // Registros anteriores al evento SENT_TO_ENVASADO: ingresaron a Envasado por el circuito y Elaboración terminó.
  // Solo si NINGÚN lote registró el evento nuevo: con eventos SENT_TO_ENVASADO en algunos lotes, los demás lotes terminados pero sin entregar siguen en Elaboración.
  if (!elab.some((w) => w.sentToEnvasadoAt) && down.some((w) => w.receivedFromElaboracionAt) && elab.every((w) => FINISHED.has(w.status))) return true;
  // Aguas abajo ya hubo entregas o traspasos reales: el producto ya salió de Elaboración.
  return down.some((w) => hasDelivery(w) || w.sentToCodificadoAt != null || w.hasCodificadoChild === true);
}

/** Circuito REAL: B si algún trabajo pasó por Codificado (sector, vía Codificado o traspasos); si no, A. */
function circuitOf(down: readonly WorkFact[]): ProductionCircuit {
  return down.some((w) => w.sector === "CODIFICADO" || w.viaCodificado || w.sentToCodificadoAt != null || w.hasCodificadoChild === true) ? "B" : "A";
}

function milestonesOf(elab: readonly WorkFact[], entryAt: string | null, listoAt: string | null, entregadoAt: string | null): Milestones {
  return { elaboracion: earliest(elab.map((w) => elaboracionStart(w).at)), envasado: entryAt, listo: listoAt, entregado: entregadoAt };
}

/**
 * Etapa de un producto a partir de sus trabajos VIVOS (sin cancelados ni borrados). null si no hay trabajos.
 * Sin reloj propio: la única regla temporal es la fecha programada de Elaboración, con «hoy» recibido por `ctx.today`.
 */
export function deriveProductStage(works: readonly WorkFact[], ctx: StageContext = {}): ProductStage | null {
  if (works.length === 0) return null;
  const elab = works.filter((w) => w.sector === "ELABORACION");
  const down = works.filter((w) => w.sector !== "ELABORACION");

  const units = new Set((down.length ? down : elab).map((w) => (w.unit ?? "").trim().toLowerCase().replace(/\.$/, "")).filter(Boolean));
  const mixedUnits = units.size > 1;
  const unit = units.size === 1 ? ((down.length ? down : elab).find((w) => w.unit)?.unit ?? null) : null;

  // ── Todavía en Elaboración: ninguna entrega real a Envasado (aunque ya haya trabajos asignados a Envasado/Codificado) ──
  if (down.length === 0 || !elaboracionHandedOff(elab, down)) {
    const base = elab.length ? elab : down;
    const active = elab.filter((w) => !FINISHED.has(w.status) || w.reworkOpen);
    const starts = base.map(elaboracionStart).filter((s) => s.at);
    const start = starts.sort((a, b) => (a.at! < b.at! ? -1 : 1))[0] ?? { at: null, source: null };
    const requested = sumKnown(base.map((w) => num(w.plannedQuantity)));
    return {
      stage: "ELABORACION",
      // Elaboración terminó pero todavía no registró la entrega a Envasado.
      substage: elab.length > 0 && active.length === 0 ? "TERMINADA_EN_TRASPASO" : null,
      internalStage: "ELABORACION",
      circuit: null,
      stageStartedAt: start.at,
      stageStartSource: start.source,
      quantities: { unit, requested: mixedUnits ? null : requested, delivered: 0, pending: mixedUnits ? null : requested, available: 0, mixedUnits },
      partialDelivery: false,
      lastDeliveryAt: null,
      milestones: milestonesOf(elab, null, null, null),
      readyWorks: [],
      availableSince: null,
      scheduleReached: elaboracionScheduleReached(elab, ctx.today),
    };
  }

  // ── Envasado / Codificado: ya entró por una entrega real. Manda el ÚLTIMO sector del circuito real ───────────────────
  const circuit = circuitOf(down);
  const entry = envasadoEntry(elab, down);
  const final = down.filter((w) => !isTransit(w) && !isPlanningStub(w, down));
  const produced = ctx.producedQty ?? down.reduce((s, w) => s + sumDelivered(w), 0);
  const clientQty = Math.max(0, ctx.clientDeliveredQty ?? 0);
  /** DISPONIBLE PARA RETIRAR = finalización productiva − entregas efectivas al cliente (nunca negativa). */
  const availableQty = Math.max(0, produced - clientQty);
  const lastDeliveryAt = latest(down.flatMap((w) => w.deliveries.map((d) => d.at)));
  const requestedRaw = sumKnown(final.map((w) => num(w.plannedQuantity)));
  const targetSum = sumKnown(final.map((w) => workTarget(w)));
  const requested = mixedUnits ? null : (targetSum ?? requestedRaw);
  const adjusted = (ctx.producedAdjustQty ?? 0) > EPS;
  const allFinalDelivered = final.length > 0 && (final.every(isDeliveredComplete) || (adjusted && final.every((w) => w.status === "entregado" && hasDelivery(w))));
  const reworkDown = down.some((w) => w.reworkOpen);

  // ENTREGADO derivado: el cliente retiró todo lo producido y no hay fabricación pendiente (sin cierre manual de Producción).
  const manufacturingPending = ctx.pedidoQ != null && ctx.pedidoQ - produced > EPS;
  const allTaken = clientQty > EPS && availableQty <= EPS && !manufacturingPending;
  if (allFinalDelivered && !reworkDown && (ctx.clientDelivered || allTaken || availableQty > EPS || clientQty <= EPS)) {
    const listoAt = lastDeliveryAt;
    if (ctx.clientDelivered || allTaken) {
      return {
        stage: "ENTREGADO",
        substage: null,
        internalStage: "ENTREGADO",
        circuit,
        stageStartedAt: null,
        stageStartSource: null,
        quantities: { unit, requested, delivered: ctx.clientDelivered ? Math.max(clientQty, produced) : clientQty, pending: 0, available: 0, mixedUnits },
        partialDelivery: false,
        lastDeliveryAt,
        milestones: milestonesOf(elab, entry.at, listoAt, (ctx.clientDelivered ? ctx.clientDeliveredAt : null) ?? ctx.lastClientDeliveryAt ?? ctx.clientDeliveredAt ?? lastDeliveryAt),
        readyWorks: [],
        availableSince: null,
        scheduleReached: null,
      };
    }
    const readyWorks = readyOf(down);
    return {
      stage: "LISTO",
      substage: null,
      internalStage: "LISTO",
      circuit,
      stageStartedAt: null,
      stageStartSource: null,
      quantities: { unit, requested, delivered: clientQty, pending: 0, available: availableQty, mixedUnits },
      partialDelivery: false,
      lastDeliveryAt,
      milestones: milestonesOf(elab, entry.at, listoAt, null),
      readyWorks,
      availableSince: readyWorks.map((r) => r.readySince).sort()[0] ?? null,
      scheduleReached: null,
    };
  }

  // Todavía hay algo por producir, traspasar o entregar por el último sector. Con Codificado, mientras lo que falta está en
  // Codificado (o ya traspasado a él) la etapa INTERNA es «En Codificado»; para el cliente sigue «En envasado».
  const open = final.filter((w) => !isDeliveredComplete(w));
  const inCodificado = circuit === "B" && open.length > 0 && open.every((w) => w.sector === "CODIFICADO" || w.viaCodificado || w.sentToCodificadoAt != null);
  const pending = requested == null ? null : Math.max(0, requested - produced);
  const readyWorks = availableQty > EPS ? readyOf(down) : [];
  return {
    stage: "ENVASADO",
    substage: inCodificado ? "FINALIZACION" : null,
    internalStage: inCodificado ? "CODIFICADO" : "ENVASADO",
    circuit,
    stageStartedAt: entry.at,
    stageStartSource: entry.source,
    quantities: { unit, requested, delivered: clientQty, pending, available: availableQty, mixedUnits },
    partialDelivery: produced > EPS,
    lastDeliveryAt,
    milestones: milestonesOf(elab, entry.at, null, null),
    readyWorks,
    availableSince: readyWorks.map((r) => r.readySince).sort()[0] ?? null,
    scheduleReached: null,
  };
}

/** Entregas finales registradas (una por línea de entrega) = lo que el último sector ya entregó y el cliente aún no recibió. */
function readyOf(down: readonly WorkFact[]): ProductStage["readyWorks"] {
  return down.flatMap((w) =>
    w.deliveries.filter((d) => (d.quantity ?? 0) > EPS).map((d) => ({ workItemId: w.id, markId: d.key, available: d.quantity as number, readySince: d.at }))
  );
}

function sumKnown(values: Array<number | null>): number | null {
  const known = values.filter((v): v is number => v != null);
  return known.length ? known.reduce((a, b) => a + b, 0) : null;
}

/** Mensaje del cliente por etapa (textos acordados con el laboratorio). */
export const STAGE_MESSAGES: Record<PortalStageId, string> = {
  ELABORACION: "Estamos elaborando tu producto en nuestro laboratorio.",
  ENVASADO: "Tu producto finalizó la elaboración y se encuentra en proceso de envasado.",
  LISTO: "¡Tu producto está listo! Podés coordinar la entrega con nuestro equipo.",
  ENTREGADO: "Tu producto fue entregado. ¡Gracias por confiar en Laboratorio Genus!",
};

export const FINALIZATION_MESSAGE = "Tu producto está en proceso de finalización.";
export const PARTIAL_READY_MESSAGE = "Una parte de tu pedido ya está lista para entregar; el resto sigue en proceso.";
export const ESTIMATE_DISCLAIMER = "Los tiempos son estimativos y pueden variar según las características de cada producción.";

export const STAGE_LABELS: Record<PortalStageId, string> = {
  ELABORACION: "Elaboración",
  ENVASADO: "Envasado",
  LISTO: "Listo para entregar",
  ENTREGADO: "Entregado",
};

export function stageIndex(stage: PortalStageId): number {
  return STAGE_ORDER.indexOf(stage);
}
