/**
 * Vista del cliente (PURA, sin E/S): convierte filas operativas de GENUS OS en lo que el portal muestra.
 *
 * Seguridad por construcción: este módulo SOLO produce campos de una lista blanca (producto, número de pedido, cantidades,
 * etapa, fechas de hitos, entregas). No existe ningún camino para que salgan fórmulas, materias primas, observaciones,
 * usuarios internos, líneas, lotes ni identificadores internos: los ids que se devuelven son opacos y por cliente.
 */
import { clientKey } from "@/lib/entregas/rules";
import {
  commercialStatus,
  deriveClientOrderStatus,
  deriveClientProductStatus,
  orderProgressText,
  type CommercialStatus,
  type OrderStatus,
} from "./order-status";
import { stageCountdown, type BusinessCalendarOptions, type Countdown } from "./business-days";
import { hmac } from "./security";
import { pedidoEstadoOverride, pedidoPastElaboracion, pedidoSentToElaboracion, type ManualStage } from "./client-link-rules";
import {
  ESTIMATE_DISCLAIMER,
  FINALIZATION_MESSAGE,
  PARTIAL_READY_MESSAGE,
  STAGE_ESTIMATE_DAYS,
  STAGE_LABELS,
  STAGE_MESSAGES,
  applyClientVisibilityGate,
  deriveProductStage,
  stageIndex,
  type DeliveryFact,
  type Milestones,
  buenosAiresToday,
  type PortalStageId,
  type PortalSubstage,
  type PortalWorkSector,
  type ProductStage,
  type WorkFact,
} from "./stage-rules";
import { finalDeliveriesOf, pedidoQuantity, resolvePortalQuantities, sumAdjustments, sumClientDeliveries, sumDeliveries, type ClientDeliveryFact, type ProductionAdjustmentFact } from "./quantities";

export type RawWorkRow = {
  id: string;
  client: string;
  product: string;
  sector: PortalWorkSector;
  operationalStatus: string;
  source: string | null;
  createdAt: string | null;
  completedAt: string | null;
  progressUpdatedAt: string | null;
  sentToCodificadoAt: string | null;
  viaCodificado: boolean;
  /** work_items.planned_date (YYYY-MM-DD): fecha programada del trabajo. En Elaboración decide cuándo pasa a «En elaboración». */
  plannedDate?: string | null;
  /** work_items.parent_work_item_id: trabajo de Envasado del que Codificado recibe traspasos parciales (solo para detectar tránsito). */
  /** Ya traspasó a Codificado todo lo asignado (aunque el trabajo siga abierto: finalizarlo es explícito). */
  handedOffAll?: boolean;
  /** Último evento de cierre vigente del trabajo es «finalizado» (WORK_CLOSED). */
  explicitlyClosed?: boolean;
  parentWorkItemId?: string | null;
  plannedQuantity: string | null;
  unit: string | null;
  finishedQty: string | null;
  deliverableUnits: number | null;
  packagingTotalUnits: number | null;
  productionPedidoId: string | null;
  /** production_pedidos.op (número de pedido visible). */
  pedidoOp: string | null;
  /** production_pedidos.producto (nombre del producto tal como lo pidió el cliente). */
  pedidoProducto: string | null;
  /** production_pedidos.fecha (YYYY-MM-DD). */
  pedidoFecha?: string | null;
  /** production_pedidos.q: cantidad vigente del pedido original (unidades). Fuente única de «solicitado». */
  pedidoQ?: number | null;
  /** Decisión de Calidad (solo para derivar «reproceso»; NUNCA sale del servidor). */
  qualityStatus?: string | null;
  /** «Rehacer» pedido por Producción y todavía sin volver a terminar (work_items.rework_requested_at): reproceso abierto. NUNCA sale del servidor. */
  reworkOpen?: boolean;
  /** «ENTREGADO» solo por el cierre automático histórico, sin entregas al cliente (`isClosureWithoutEvidence`): el estado se respeta, pero sin fecha de entrega. */
  closureUnconfirmed?: boolean;
  /** production_pedidos.estado: el pedido ya fue ENVIADO a un sector por Producción (NUNCA sale del servidor). */
  pedidoEstado?: string | null;
  /** production_pedidos.updated_at: cuándo se registró el último estado del pedido (fecha de «Listo»/«Entregado» manual). */
  pedidoEstadoAt?: string | null;
};
/** Renglón de pedido (un producto) SIN trabajos vivos: recién recibido, o con todos sus trabajos cancelados. */
export type RawPedidoRow = {
  id: string;
  op: string | null;
  producto: string | null;
  estado: string | null;
  cancelledWorks: number;
  /** Estado manual de Producción de un pedido vinculado por ID y todavía SIN trabajos: lo que el cliente ve mientras no haya trabajos. */
  manualStage?: ManualStage | null;
  /** Fecha y hora del último cambio del pedido (para fechar un «Listo»/«Entregado» manual). */
  estadoAt?: string | null;
  /** Fecha del pedido (YYYY-MM-DD) y cantidad pedida (Q, en unidades): lo que ve el cliente de un pedido sin trabajos. */
  fecha?: string | null;
  q?: number | null;
};
export type RawMarkRow = { id: string; workItemId: string; quantity: number; at: string; /** Entregado al confirmar (base). */ deliveredBefore?: number; retracted?: boolean };
export type RawDeliveryRow = { key: string; workItemId: string; at: string; quantity: number | null; unit: string | null; /** Renglón de entrega propio (no registro histórico sin renglones). */ line?: boolean };
/** Entrega efectiva al cliente registrada (`production_pedido_client_deliveries`, no anulada). */
export type RawClientDeliveryRow = { id: string; pedidoId: string; quantity: number; at: string; unit?: string | null; origin?: string; partialNo?: number | null; lot?: string | null };
/** Regularización de producción terminada vigente (`production_pedido_production_adjustments`). */
export type RawProductionAdjustmentRow = { id: string; pedidoId: string; quantity: number };
export type RawEventRow = { workItemId: string; type: string; at: string };
export type ConfirmationInfo = { at: string; by: string };

export type PortalDeliveryView = {
  id: string;
  product: string;
  orderRef: string | null;
  deliveredAt: string;
  quantity: number | null;
  unit: string | null;
  confirmation: ConfirmationInfo | null;
  /** Se puede confirmar la recepción: hay una entrega física final registrada y todavía no se confirmó. */
  canConfirm: boolean;
  /** Número de parcial correlativo dentro del pedido (solo entregas al cliente registradas) y lote, si aplica. */
  partialNo?: number | null;
  lot?: string | null;
};

export type PortalCountdownView = {
  totalDays: number;
  remainingDays: number;
  elapsedDays: number;
  /** Fecha estimada de fin de etapa (orientativa; NO es una fecha de entrega comprometida). */
  estimatedDate: string;
  overdue: boolean;
  progressPct: number;
  startedDate: string;
};

export type PortalTimelineStep = { stage: PortalStageId; label: string; state: "done" | "current" | "upcoming"; date: string | null };

export type PortalProductView = {
  id: string;
  /** Pedido al que pertenece (id opaco; ver `orders`). */
  orderId: string;
  /** Estado comercial simplificado (1 a 6; 0 = cancelado). La etapa de abajo es la del circuito de 4 pasos. */
  commercial: PortalCommercialView;
  product: string;
  orderRef: string | null;
  /** Fecha del pedido (YYYY-MM-DD) cargada por Producción; null si no tiene. */
  orderedAt: string | null;
  stage: PortalStageId;
  stageLabel: string;
  substage: PortalSubstage;
  stageIndex: number;
  message: string;
  quantities: ProductStage["quantities"];
  partialDelivery: boolean;
  countdown: PortalCountdownView | null;
  /** Avance visual de 0 a 100. */
  progressPct: number;
  lastDeliveryAt: string | null;
  /** Fecha en que quedó ENTREGADO (última entrega registrada o, si lo cerró Producción a mano, la fecha del estado). null si no está entregado. */
  deliveredAt: string | null;
  /** Fecha y hora en que un usuario autorizado confirmó la primera disponibilidad vigente (null = nada confirmado). */
  availableSince: string | null;
  timeline: PortalTimelineStep[];
  /** Parciales que quedaron listos para retirar, en orden cronológico. */
  availabilityHistory?: Array<{ at: string; quantity: number }>;
  deliveries: PortalDeliveryView[];
};

/** Estado comercial visible (id 0 = cancelado, fuera de los 6 estados del circuito). */
export type PortalCommercialView = { id: 0 | CommercialStatus["id"]; key: CommercialStatus["key"] | "CANCELADO"; label: string };
const CANCELLED_VIEW: PortalCommercialView = { id: 0, key: "CANCELADO", label: "Cancelado" };

export type PortalOrderView = {
  id: string;
  orderRef: string | null;
  status: PortalCommercialView;
  cancelled: boolean;
  todoListo: boolean;
  partial: boolean;
  message: string;
  progress: OrderStatus["progress"];
  progressText: string;
  productIds: string[];
  /** Fecha de entrega del pedido completo (la más reciente de sus productos); null si todavía no está entregado. */
  deliveredAt: string | null;
};

export type PortalSummary = {
  /** Productos que todavía no se entregaron (incluye los listos para entregar; sin cancelados). */
  inProcess: number;
  recibidos: number;
  programados: number;
  elaboracion: number;
  envasado: number;
  listos: number;
  entregados: number;
  pedidos: number;
};

export type PortalOverviewData = {
  orders: PortalOrderView[];
  products: PortalProductView[];
  deliveries: PortalDeliveryView[];
  summary: PortalSummary;
  disclaimer: string;
  /** Marcas de disponibilidad con cantidad aún sin entregar (insumo del aviso «listo»). No se envía al navegador. */
  ready: Array<{ productId: string; product: string; workItemId: string; markId: string; available: number; unit: string | null; readySince: string }>;
};

export const opaque = (clientId: string, label: string, value: string) => hmac(label, `${clientId}:${value}`).slice(0, 24);

/** Etapa → avance visual base; la cuenta regresiva suma hasta 28 puntos dentro de Elaboración y Envasado. */
function visualProgress(stage: PortalStageId, substage: PortalSubstage, countdown: PortalCountdownView | null): number {
  const within = countdown ? Math.min(1, Math.max(0, countdown.progressPct / 100)) : 0;
  switch (stage) {
    case "ELABORACION":
      return Math.round(substage === "TERMINADA_EN_TRASPASO" ? 36 : 8 + 28 * within);
    case "ENVASADO":
      return Math.round(substage === "FINALIZACION" ? 74 : 40 + 28 * within);
    case "LISTO":
      return 90;
    default:
      return 100;
  }
}

function timelineOf(stage: PortalStageId, m: Milestones): PortalTimelineStep[] {
  const cur = stageIndex(stage);
  const dates: Record<PortalStageId, string | null> = { ELABORACION: m.elaboracion, ENVASADO: m.envasado, LISTO: m.listo, ENTREGADO: m.entregado };
  return (["ELABORACION", "ENVASADO", "LISTO", "ENTREGADO"] as PortalStageId[]).map((s, i) => ({
    stage: s,
    label: STAGE_LABELS[s],
    // ENTREGADO es el último paso: cuando se alcanza queda completo.
    state: i < cur || (stage === "ENTREGADO" && i === cur) ? "done" : i === cur ? "current" : "upcoming",
    date: dates[s],
  }));
}

function messageFor(stage: PortalStageId, substage: PortalSubstage, available: number): string {
  if (stage === "ELABORACION" && substage === "TERMINADA_EN_TRASPASO") return "Finalizó la elaboración de tu producto. Estamos preparando el paso a envasado.";
  if (stage === "ENVASADO" && substage === "FINALIZACION") return FINALIZATION_MESSAGE;
  if (stage === "ENVASADO" && available > 0) return PARTIAL_READY_MESSAGE;
  return STAGE_MESSAGES[stage];
}

const firstEvent = (events: RawEventRow[] | undefined, type: string) => (events ?? []).filter((e) => e.type === type).map((e) => e.at).sort()[0] ?? null;

/** Trabajos de Envasado que ya tienen un trabajo vivo de Codificado vinculado (traspasos parciales). */
export const codificadoChildren = (works: readonly RawWorkRow[], deliveries: readonly RawDeliveryRow[] = []): Set<string> => {
  // Salida MIXTA (renglones de entrega propios además del traspaso): no es tránsito, sus entregas cuentan.
  const ownLines = new Set(deliveries.filter((d) => d.line).map((d) => d.workItemId));
  return new Set(works.filter((w) => w.sector === "CODIFICADO" && w.parentWorkItemId && !ownLines.has(w.parentWorkItemId)).map((w) => w.parentWorkItemId as string));
};

/** Hecho de un trabajo (entrada de `deriveProductStage`). Único armado: lo usan el Portal y el estado real de GENUS OS. */
export function toWorkFact(
  w: RawWorkRow,
  ev: { events?: RawEventRow[]; deliveries?: RawDeliveryRow[]; marks?: RawMarkRow[]; hasCodificadoChild: boolean }
): WorkFact {
  const marksAll = ev.marks ?? [];
  return {
    id: w.id,
    sector: w.sector,
    // Para LEER la etapa, un Envasado que ya pasó todo a Codificado es de tránsito aunque nadie lo haya finalizado.
    status: ev.hasCodificadoChild && w.handedOffAll && !["completo", "entregado", "cancelado"].includes(w.operationalStatus) ? "completo" : w.operationalStatus,
    source: w.source,
    createdAt: w.createdAt,
    assignedAt: firstEvent(ev.events, "ITEM_ASSIGNED"),
    receivedFromElaboracionAt: firstEvent(ev.events, "RECEIVED_FROM_ELABORACION"),
    sentToEnvasadoAt: firstEvent(ev.events, "SENT_TO_ENVASADO"),
    reworkOpen: w.reworkOpen === true,
    hasCodificadoChild: ev.hasCodificadoChild,
    completedAt: w.completedAt,
    progressUpdatedAt: w.progressUpdatedAt,
    sentToCodificadoAt: w.sentToCodificadoAt,
    viaCodificado: w.viaCodificado,
    plannedDate: w.plannedDate ?? null,
    plannedQuantity: w.plannedQuantity,
    unit: w.unit,
    finishedQty: w.finishedQty,
    deliverableUnits: w.deliverableUnits,
    packagingTotalUnits: w.packagingTotalUnits,
    deliveries: (ev.deliveries ?? []).map((d): DeliveryFact => ({ key: d.key, at: d.at, quantity: d.quantity, unit: d.unit })),
    marks: marksAll.filter((m) => !m.retracted).map((m) => ({ id: m.id, quantity: m.quantity, at: m.at })),
    // Base: entregado al hacerse la PRIMERA confirmación del trabajo (aunque después se haya retirado).
    markBase: (() => {
      const all = [...marksAll].sort((a, b) => (a.at < b.at ? -1 : 1));
      return all.length ? (all[0]!.deliveredBefore ?? 0) : null;
    })(),
  };
}

/**
 * UNA sola resolución del estado de un producto (pedido-producto) desde sus trabajos vivos y la evidencia REAL. La usan el Portal
 * (`buildOverview`) y GENUS OS (`resolvePedidoEstados`): ASIGNAR NO ES ENTREGAR y el estado persistido adelantado se ignora; solo
 * «ENTREGADO» (entrega efectiva registrada por Producción) y «EN ELABORACIÓN» (pedido enviado a Elaboración) cuentan como declaración.
 */
export function resolveProductGroup(rows: readonly RawWorkRow[], facts: readonly WorkFact[], today: string, clientDeliveries: readonly ClientDeliveryFact[] = [], adjustments: readonly ProductionAdjustmentFact[] = []) {
  const reprocess = rows.some((r) => (r.qualityStatus === "rechazado" || r.reworkOpen === true) && r.operationalStatus !== "entregado");
  // ENTREGADO = entrega efectiva al cliente: el estado del pedido «ENTREGADO» (Producción). Con reproceso abierto no cuenta.
  const clientDelivered = !reprocess && pedidoEstadoOverride(rows.find((r) => r.pedidoEstado)?.pedidoEstado) === "ENTREGADO";
  // «ENTREGADO» histórico que solo dejó el cierre AUTOMÁTICO (sin entregas al cliente): el estado se RESPETA (no se reinterpreta nada),
  // pero su instante NO es una fecha de entrega al cliente: no se muestra fecha sin respaldo (el detector R12 lo marca para revisión).
  const unconfirmed = rows.some((r) => r.closureUnconfirmed === true);
  const estadoAt = unconfirmed ? null : rows.find((r) => r.pedidoEstadoAt)?.pedidoEstadoAt ?? null;
  const pedidoQ = rows.find((r) => r.pedidoQ != null)?.pedidoQ;
  const adjustQty = sumAdjustments(adjustments);
  const produced = sumDeliveries(finalDeliveriesOf(facts)) + adjustQty;
  const clientQty = sumClientDeliveries(clientDeliveries);
  const lastClientAt = clientDeliveries.map((d) => d.at).sort().at(-1) ?? null;
  // «Finalizar trabajo» explícito (WORK_CLOSED vigente) en el último sector, sin nada abierto: el faltante es definitivo.
  const down = rows.filter((r) => r.sector !== "ELABORACION");
  const closedShort = down.length > 0 && down.every((r) => r.operationalStatus === "entregado" || r.operationalStatus === "completo") && down.some((r) => r.explicitlyClosed === true);
  const derived = deriveProductStage(facts, { closedShort, clientDelivered, clientDeliveredAt: estadoAt, today, producedQty: produced, producedAdjustQty: adjustQty, clientDeliveredQty: clientQty, lastClientDeliveryAt: lastClientAt, pedidoQ: pedidoQuantity(pedidoQ) });
  if (!derived) return null;
  // «En elaboración»: con fecha programada de Elaboración manda la FECHA (hoy >= fecha) o un avance real; asignar/enviar el pedido ya no alcanza.
  // Sin fecha programada se conserva la regla anterior (el pedido enviado a Elaboración cuenta desde que se asigna).
  const realAdvance = rows.some((r) => r.sector === "ELABORACION" && (r.operationalStatus !== "pendiente" || r.progressUpdatedAt != null));
  const started =
    derived.scheduleReached != null
      ? realAdvance || derived.scheduleReached
      : rows.some((r) => (r.sector === "ELABORACION" && (r.operationalStatus !== "pendiente" || r.progressUpdatedAt != null || pedidoPastElaboracion(r.pedidoEstado))) || pedidoSentToElaboracion(r.pedidoEstado));
  // Entrega efectiva registrada a mano con trabajos todavía sin completar: Producción es la autoridad del «Entregado».
  const forced: PortalStageId | null = clientDelivered && derived.stage !== "ENTREGADO" ? "ENTREGADO" : null;
  // VISIBILIDAD PARA EL CLIENTE: la etapa derivada (real) se retiene hasta que llegue la fecha asignada al sector siguiente (ver
  // `applyClientVisibilityGate`). Portal, push y avisos leen este resultado: una sola regla; `internalStage` (GENUS OS) no cambia.
  const visible = applyClientVisibilityGate(derived, facts, today);
  const stage: ProductStage = forced
    ? {
        ...visible,
        stage: forced,
        substage: null,
        internalStage: "ENTREGADO",
        quantities: { ...derived.quantities, pending: 0 },
        milestones: { ...derived.milestones, entregado: derived.milestones.entregado ?? lastClientAt ?? estadoAt },
      }
    : visible;
  const commercial = deriveClientProductStatus({ hasWork: true, cancelled: false, stage: stage.stage, substage: stage.substage, started, reprocess });
  // Solicitado/entregado/pendiente: SIEMPRE desde el pedido original de Producción (no desde trabajos, asignaciones ni lotes).
  const shown: ProductStage = { ...stage, quantities: resolvePortalQuantities({ pedidoQ, closed: stage.stage === "ENTREGADO" && clientDelivered, closedShort, produced, clientDelivered: clientQty, fallback: stage.quantities }) };
  return { stage: shown, commercial, cs: commercial.status!, estadoAt, reprocess, clientDelivered };
}

export function buildOverview(input: {
  clientId: string;
  works: RawWorkRow[];
  deliveries: RawDeliveryRow[];
  events: RawEventRow[];
  /** Marcas de disponibilidad vigentes (no retiradas). Sin marca explícita no hay «Listo para entregar». */
  marks?: RawMarkRow[];
  /** Renglones de pedido sin trabajos vivos (recibidos o cancelados). */
  pedidos?: RawPedidoRow[];
  /** Entregas efectivas al cliente (vigentes), vinculadas al pedido por ID. */
  clientDeliveries?: RawClientDeliveryRow[];
  productionAdjustments?: RawProductionAdjustmentRow[];
  confirmations: ReadonlyMap<string, ConfirmationInfo>;
  now: Date;
  calendar?: BusinessCalendarOptions;
}): PortalOverviewData {
  const { clientId, now } = input;
  const today = buenosAiresToday(now);
  const eventsByWork = new Map<string, RawEventRow[]>();
  for (const e of input.events) eventsByWork.set(e.workItemId, [...(eventsByWork.get(e.workItemId) ?? []), e]);
  const delByWork = new Map<string, RawDeliveryRow[]>();
  for (const d of input.deliveries) delByWork.set(d.workItemId, [...(delByWork.get(d.workItemId) ?? []), d]);
  const marksByWork = new Map<string, RawMarkRow[]>();
  for (const m of input.marks ?? []) marksByWork.set(m.workItemId, [...(marksByWork.get(m.workItemId) ?? []), m]);
  const withCodificadoChild = codificadoChildren(input.works, input.deliveries);

  type Group = { key: string; rows: RawWorkRow[]; facts: WorkFact[] };
  const groups = new Map<string, Group>();
  for (const w of input.works) {
    const fact = toWorkFact(w, { events: eventsByWork.get(w.id), deliveries: delByWork.get(w.id), marks: marksByWork.get(w.id), hasCodificadoChild: withCodificadoChild.has(w.id) });
    // Cada fila de pedido-producto es UN producto del cliente; sin pedido (trabajos manuales) se agrupa por nombre.
    const key = w.productionPedidoId ? `p:${w.productionPedidoId}` : `n:${clientKey(w.product)}`;
    const g = groups.get(key) ?? { key, rows: [], facts: [] };
    g.rows.push(w);
    g.facts.push(fact);
    groups.set(key, g);
  }

  const products: PortalProductView[] = [];
  /** id de producto → clave interna del pedido (para agrupar sin exponer nada). */
  const productOrder = new Map<string, string>();
  const deliveriesAll: PortalDeliveryView[] = [];
  const ready: PortalOverviewData["ready"] = [];

  for (const g of groups.values()) {
    const pedidoId = g.rows.find((r) => r.productionPedidoId)?.productionPedidoId ?? null;
    const myClientDels = pedidoId ? (input.clientDeliveries ?? []).filter((c) => c.pedidoId === pedidoId) : [];
    const myAdjusts = pedidoId ? (input.productionAdjustments ?? []).filter((c) => c.pedidoId === pedidoId) : [];
    const lastClientAt = myClientDels.map((c) => c.at).sort().at(-1) ?? null;
    const resolved = resolveProductGroup(g.rows, g.facts, today, myClientDels, myAdjusts);
    if (!resolved) continue;
    const { stage, commercial, cs, estadoAt } = resolved;
    const down = g.rows.filter((r) => r.sector !== "ELABORACION");
    const label = g.rows.find((r) => r.pedidoProducto)?.pedidoProducto ?? (down[0] ?? g.rows[0]!).product;
    const orderRef = g.rows.find((r) => r.pedidoOp)?.pedidoOp?.trim() || null;
    const id = opaque(clientId, "product", g.key);
    const orderKey = orderKeyOf(orderRef, g.key);

    let countdown: PortalCountdownView | null = null;
    const total = STAGE_ESTIMATE_DAYS[stage.stage];
    if (total && stage.substage !== "TERMINADA_EN_TRASPASO") {
      const c: Countdown | null = stageCountdown(stage.stageStartedAt, now, total, input.calendar);
      if (c) {
        countdown = { totalDays: c.totalDays, remainingDays: c.remainingDays, elapsedDays: c.elapsedDays, estimatedDate: c.estimatedDate, overdue: c.overdue, progressPct: c.progressPct, startedDate: c.startDate };
      }
    }

    // Las entregas finales registradas por el último sector son un movimiento interno (el producto queda LISTO): al cliente se le
    // muestran como «entregas» (y puede confirmar recepción) recién cuando la entrega efectiva está registrada (ENTREGADO).
    // Historial: SOLO las entregas efectivas al cliente registradas (fecha y cantidad). Nunca se reinterpreta una entrega final interna
    // (último sector → Depósito/stock) como entrega al cliente: sin evidencia no hay fila ni fecha de entrega.
    const histRows: Array<{ key: string; at: string; quantity: number | null; unit: string | null; partialNo?: number | null; lot?: string | null }> = myClientDels.length
      ? myClientDels.map((c) => ({ key: `cd:${c.id}`, at: c.at, quantity: c.quantity, unit: c.unit ?? stage.quantities.unit, partialNo: c.partialNo ?? null, lot: c.lot ?? null }))
      : []; // sin entregas al cliente registradas NO se muestra nada: las entregas finales del último sector son movimientos INTERNOS
    const dels: PortalDeliveryView[] = histRows
      .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : (a.partialNo ?? 0) - (b.partialNo ?? 0))) // cronológico: parcial 1, 2, 3…
      .map((d) => {
        const conf = input.confirmations.get(d.key) ?? null;
        return { id: opaque(clientId, "delivery", d.key), product: label, orderRef, deliveredAt: d.at, quantity: d.quantity, unit: d.unit, confirmation: conf, canConfirm: !conf, partialNo: d.partialNo ?? null, lot: d.lot ?? null };
      });
    deliveriesAll.push(...dels);

    for (const r of stage.readyWorks) ready.push({ productId: id, product: label, workItemId: r.workItemId, markId: r.markId, available: r.available, unit: stage.quantities.unit, readySince: r.readySince });

    // Con reproceso el cliente ve la etapa anterior (sin motivo): el avance visual y los textos acompañan al estado comercial.
    const shownStage: PortalStageId = commercial.reprocessing ? "ENVASADO" : stage.stage;
    productOrder.set(id, orderKey);
    products.push({
      id,
      orderId: opaque(clientId, "order", orderKey),
      commercial: { id: cs.id, key: cs.key, label: cs.label },
      product: label,
      orderRef,
      orderedAt: g.rows.find((r) => r.pedidoFecha)?.pedidoFecha ?? null,
      stage: shownStage,
      stageLabel: STAGE_LABELS[shownStage],
      substage: commercial.reprocessing ? null : stage.substage,
      stageIndex: stageIndex(shownStage),
      message: cs.id <= 2 ? cs.key === "PROGRAMADO" ? "Tu pedido está programado en nuestro laboratorio. Todavía no comenzó la elaboración." : cs.key === "RECIBIDO" ? "Recibimos tu pedido. Pronto lo vamos a programar." : "" : messageFor(shownStage, commercial.reprocessing ? null : stage.substage, commercial.reprocessing ? 0 : stage.quantities.available),
      quantities: stage.quantities,
      partialDelivery: stage.partialDelivery,
      countdown,
      progressPct: visualProgress(stage.stage, stage.substage, countdown),
      lastDeliveryAt: lastClientAt,
      deliveredAt: cs.id === 6 ? (stage.milestones.entregado ?? estadoAt) : null,
      availableSince: stage.availableSince,
      timeline: timelineOf(stage.stage, stage.milestones),
      deliveries: dels,
      // Cantidades que fueron quedando listas (entregas finales del último sector), solo cuando ya se le informa esa etapa.
      availabilityHistory: stage.stage === "ELABORACION" ? [] : finalDeliveriesOf(g.facts).filter((d) => (d.quantity ?? 0) > 0).map((d) => ({ at: d.at, quantity: d.quantity as number })).sort((a, b) => (a.at < b.at ? -1 : 1)),
    });
  }

  // Renglones de pedido SIN trabajos vivos: recién recibidos («Pedido recibido») o con todos sus trabajos cancelados.
  const seenPedidos = new Set([...groups.keys()]);
  for (const ped of input.pedidos ?? []) {
    const key = `p:${ped.id}`;
    if (seenPedidos.has(key)) continue;
    seenPedidos.add(key);
    const cancelled = ped.cancelledWorks > 0;
    // Un pedido SIN trabajos cuyo estado fue editado a EN_ENVASADO / EN_CODIFICADO / LISTO_PARA_ENTREGAR no tiene evidencia de avance: sigue «recibido».
    const received = !cancelled && !ped.manualStage && (ped.estado == null || ped.estado === "" || ["INGRESO", "EN_ENVASADO", "EN_CODIFICADO", "LISTO_PARA_ENTREGAR", "TERMINADO"].includes(ped.estado));
    const manual = !cancelled && !received ? ped.manualStage ?? null : null;
    if (!cancelled && !received && !manual) continue; // estado ajeno al circuito sin trabajos: no se inventa nada
    const commercial = manual
      ? deriveClientProductStatus({ hasWork: true, cancelled: false, stage: manual, substage: null, started: true, reprocess: false })
      : deriveClientProductStatus({ hasWork: false, cancelled, stage: null, started: false, reprocess: false });
    const orderRef = ped.op?.trim() || null;
    const orderKey = orderKeyOf(orderRef, key);
    const id = opaque(clientId, "product", key);
    const cs = commercial.status;
    productOrder.set(id, orderKey);
    products.push({
      id,
      orderId: opaque(clientId, "order", orderKey),
      commercial: cs ? { id: cs.id, key: cs.key, label: cs.label } : CANCELLED_VIEW,
      product: ped.producto?.trim() || "Producto",
      orderRef,
      orderedAt: ped.fecha ?? null,
      stage: manual ?? "ELABORACION",
      stageLabel: STAGE_LABELS[manual ?? "ELABORACION"],
      substage: null,
      stageIndex: stageIndex(manual ?? "ELABORACION"),
      message: !cs ? "Este producto fue cancelado." : manual ? messageFor(manual, null, 0) : "Recibimos tu pedido. Pronto lo vamos a programar.",
      quantities: { ...resolvePortalQuantities({ pedidoQ: ped.q, closed: manual === "ENTREGADO", produced: 0, clientDelivered: 0, fallback: { unit: null, requested: null, delivered: 0, pending: null, available: 0, mixedUnits: false } }), available: manual === "LISTO" ? (ped.q ?? 0) : 0 },
      partialDelivery: false,
      countdown: null,
      progressPct: manual ? visualProgress(manual, null, null) : 0,
      lastDeliveryAt: null,
      deliveredAt: cs?.id === 6 ? (ped.estadoAt ?? null) : null,
      availableSince: null,
      timeline: timelineOf(manual ?? "ELABORACION", { elaboracion: null, envasado: null, listo: manual === "LISTO" || manual === "ENTREGADO" ? (ped.estadoAt ?? null) : null, entregado: manual === "ENTREGADO" ? (ped.estadoAt ?? null) : null }),
      deliveries: [],
    });
  }

  // Orden: lo que requiere atención del cliente primero (listos), después más avanzado → menos avanzado, entregados y cancelados al final.
  const rank = (p: PortalProductView) => (p.commercial.id === 0 ? 9 : p.commercial.id === 6 ? 8 : 5 - p.commercial.id);
  products.sort((a, b) => rank(a) - rank(b) || a.product.localeCompare(b.product, "es", { sensitivity: "base" }));
  deliveriesAll.sort((a, b) => (a.deliveredAt < b.deliveredAt ? 1 : -1));

  // Pedidos: el estado es el del producto menos avanzado; nunca «Listo» con productos pendientes.
  const byOrder = new Map<string, PortalProductView[]>();
  for (const p of products) byOrder.set(p.orderId, [...(byOrder.get(p.orderId) ?? []), p]);
  const orders: PortalOrderView[] = [...byOrder.entries()].map(([orderId, ps]) => {
    const st = deriveClientOrderStatus(ps.map((p) => (p.commercial.id === 0 ? { status: null, cancelled: true, reprocessing: false } : { status: commercialStatus(p.commercial.id), cancelled: false, reprocessing: false })));
    return {
      id: orderId,
      orderRef: ps.find((p) => p.orderRef)?.orderRef ?? null,
      status: st.status ? { id: st.status.id, key: st.status.key, label: st.status.label } : CANCELLED_VIEW,
      cancelled: st.cancelled,
      todoListo: st.todoListo,
      partial: st.partial,
      message: st.message,
      progress: st.progress,
      progressText: orderProgressText(st.progress),
      productIds: ps.map((p) => p.id),
      deliveredAt: st.status?.id === 6 ? ps.map((p) => p.deliveredAt).filter((x): x is string => Boolean(x)).sort().at(-1) ?? null : null,
    };
  });
  const orderRank = (o: PortalOrderView) => (o.cancelled ? 9 : o.status.id === 6 ? 8 : o.status.id === 5 ? 0 : 6 - o.status.id);
  orders.sort((a, b) => orderRank(a) - orderRank(b) || (a.orderRef ?? "~").localeCompare(b.orderRef ?? "~", "es", { numeric: true }));

  const cnt = (id: number) => products.filter((p) => p.commercial.id === id).length;
  return {
    orders,
    products,
    deliveries: deliveriesAll,
    summary: {
      inProcess: products.filter((p) => p.commercial.id >= 1 && p.commercial.id <= 5).length,
      recibidos: cnt(1),
      programados: cnt(2),
      elaboracion: cnt(3),
      envasado: cnt(4),
      listos: cnt(5),
      entregados: cnt(6),
      pedidos: orders.filter((o) => !o.cancelled).length,
    },
    disclaimer: ESTIMATE_DISCLAIMER,
    ready,
  };
}

/** Clave interna del pedido: su número visible si existe; si no, el propio renglón. Nunca sale del servidor (se la vuelve opaca). */
function orderKeyOf(orderRef: string | null, productKey: string): string {
  return orderRef ? `op:${clientKey(orderRef)}` : productKey;
}

// ───────────────────────── Serialización con LISTA BLANCA ─────────────────────────
// Lo único que viaja al navegador del cliente. Se arma campo por campo: un campo nuevo que alguien agregue a las filas
// operativas (fórmulas, costos, operarios, incidencias, lotes, ids internos) NO sale hasta que se lo incluya acá a propósito.

const pickCommercial = (c: PortalCommercialView): PortalCommercialView => ({ id: c.id, key: c.key, label: String(c.label) });
const pickDelivery = (d: PortalDeliveryView): PortalDeliveryView => ({
  id: d.id,
  product: d.product,
  orderRef: d.orderRef,
  deliveredAt: d.deliveredAt,
  quantity: d.quantity,
  unit: d.unit,
  confirmation: d.confirmation ? { at: d.confirmation.at, by: d.confirmation.by } : null,
  canConfirm: d.canConfirm === true,
  partialNo: d.partialNo ?? null,
  lot: d.lot ?? null,
});
const pickProduct = (p: PortalProductView): PortalProductView => ({
  id: p.id,
  orderId: p.orderId,
  commercial: pickCommercial(p.commercial),
  product: p.product,
  orderRef: p.orderRef,
  orderedAt: p.orderedAt,
  stage: p.stage,
  stageLabel: p.stageLabel,
  substage: p.substage,
  stageIndex: p.stageIndex,
  message: p.message,
  quantities: { unit: p.quantities.unit, requested: p.quantities.requested, delivered: p.quantities.delivered, pending: p.quantities.pending, available: p.quantities.available, mixedUnits: p.quantities.mixedUnits, excess: p.quantities.excess ?? 0, productionGap: p.quantities.productionGap ?? 0 },
  availabilityHistory: (p.availabilityHistory ?? []).map((h) => ({ at: h.at, quantity: h.quantity })),
  partialDelivery: p.partialDelivery,
  countdown: p.countdown
    ? { totalDays: p.countdown.totalDays, remainingDays: p.countdown.remainingDays, elapsedDays: p.countdown.elapsedDays, estimatedDate: p.countdown.estimatedDate, overdue: p.countdown.overdue, progressPct: p.countdown.progressPct, startedDate: p.countdown.startedDate }
    : null,
  progressPct: p.progressPct,
  lastDeliveryAt: p.lastDeliveryAt,
  availableSince: p.availableSince,
  deliveredAt: p.deliveredAt,
  timeline: p.timeline.map((t) => ({ stage: t.stage, label: t.label, state: t.state, date: t.date })),
  deliveries: p.deliveries.map(pickDelivery),
});
const pickOrder = (o: PortalOrderView): PortalOrderView => ({
  id: o.id,
  orderRef: o.orderRef,
  status: pickCommercial(o.status),
  cancelled: o.cancelled,
  todoListo: o.todoListo,
  partial: o.partial,
  message: o.message,
  progress: { total: o.progress.total, cancelados: o.progress.cancelados, listos: o.progress.listos, entregados: o.progress.entregados, enProceso: o.progress.enProceso },
  progressText: o.progressText,
  productIds: [...o.productIds],
  deliveredAt: o.deliveredAt,
});

export function toClientPayload(o: PortalOverviewData): Omit<PortalOverviewData, "ready"> {
  const s = o.summary;
  return {
    orders: o.orders.map(pickOrder),
    products: o.products.map(pickProduct),
    deliveries: o.deliveries.map(pickDelivery),
    summary: { inProcess: s.inProcess, recibidos: s.recibidos, programados: s.programados, elaboracion: s.elaboracion, envasado: s.envasado, listos: s.listos, entregados: s.entregados, pedidos: s.pedidos },
    disclaimer: o.disclaimer,
  };
}
