import { syncDeliveryLineSafe } from "@/lib/cajas-genus/service";
import { resolveWorkItemDeliveryPacking, validateDeliveryPacking } from "@/lib/remitos/delivery-packing";
import { sumActiveCodificadoTransfers } from "./codificado-transfers-sum";
import { mergePackingGroups } from "@/lib/remitos/delivery-boxes-input";
import "server-only";

import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import {
  operationalEvents,
  productionPedidos,
  productionPedidoStatusEvents,
  workItemDeliveries,
  workItemDeliveryLines,
  workItems,
} from "@/lib/db/schema";
import { loadWorkItemOperationalData } from "@/lib/planning/work-item-operational-data";
import { PlanningForbiddenError, PlanningNotFoundError, PlanningValidationError } from "@/lib/planning/types";
import { isIntegerUnit } from "@/lib/utils/ar-number-parsing";
import { summarizePackingGroups, normalizePackingGroups } from "@/lib/remitos/packing-math";
import {
  hasRealPackingGroups,
} from "./packaging-close";
import {
  defaultDeliveryKey,
  formatQty,
  parseQuantity,
  planDeliveryStep,
  planPartialDelivery,
  resolveDeliveryTarget,
  DELIVERY_EPSILON,
} from "./delivery-math";
import { closureState, parseQuantity as parseLoose, type RuleWork } from "@/lib/circuito/rules";
import { groupSiblings, syncObsMark, type DeliveryGroupCandidate } from "./delivery-group";
import type { CircuitMovement, CircuitMovementType } from "./movements";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tx = any;

export interface DeliveryActor {
  email: string;
  sector: string;
  displayName: string;
}

/** Datos de cierre (lo que antes hacía «Finalizar») que se aplican en la MISMA transacción que la entrega. */
export interface DeliveryCompletion {
  finishedQty?: string | null;
  observation?: string | null;
  /** "Fill-once": solo completa si el trabajo no los tenía. */
  packagingLote?: string | null;
  packagingVto?: string | null;
  packagingTotalUnits?: number | null;
  packingGroups?: unknown;
  sampleUnits?: number | null;
  packingMismatchObservation?: string | null;
  bulkRemainderKg?: number | null;
  bulkRemainderObservation?: string | null;
  bulkRemainderId?: string | null;
}

export interface RecordDeliveryParams {
  workItemId: string;
  actor: DeliveryActor;
  /** Misma clave = misma entrega (doble clic / reintento). Sin clave se deriva una determinística. */
  idempotencyKey?: string | null;
  /** Cantidad entregada ahora. null/undefined = todo el saldo pendiente. */
  quantity?: number | null;
  codigo?: string | null;
  qualityItemId?: string | null;
  plannedDeliveryDate?: string | null;
  actualDeliveredAt?: string | Date | null;
  remito?: string | null;
  receivedBy?: string | null;
  observations?: string | null;
  completion?: DeliveryCompletion | null;
  /** Columnas adicionales de work_items a aplicar en la misma escritura (p. ej. observación de Codificado). */
  extraItemPatch?: Partial<typeof workItems.$inferInsert>;
  /** Trazabilidad del tipo de movimiento. Por defecto se deduce del sector del actor. */
  movementType?: CircuitMovementType;
  /** Saltea la exigencia de cajas (Codificado: recibe solo la cantidad total). Por defecto se deduce. */
  skipBoxValidation?: boolean;
  /** Cajas de ESTA entrega ([{cajas, unidadesPorCaja}], cantidades distintas por caja). Debe sumar la cantidad entregada. */
  deliveryPackingGroups?: unknown;
  /**
   * Entregar una aparición del trabajo entrega TAMBIÉN las demás apariciones del MISMO trabajo operativo (programaciones de
   * la misma OE/OA y pedido, mismo sector; ver delivery-group). false = no sincronizar (lo usa la propia sincronización).
   */
  syncGroup?: boolean;
  /** Trazabilidad que se agrega a la nota del evento (entregas sincronizadas). */
  syncNote?: string;
  /**
   * Entrega SINCRONIZADA: cierra la aparición como entregada SIN cantidad física propia (no se genera una segunda entrega
   * ni línea de entrega: lo físico lo registró la entrega que se hizo). Solo la usa la sincronización del grupo.
   */
  syncOnly?: boolean;
  /**
   * «Entregar parcial» desde Envasado: el saldo se mide contra la cantidad ASIGNADA (no contra lo producido), se exige una cantidad
   * explícita, no se pide la distribución en cajas de todo el trabajo y el trabajo solo se completa al entregar lo asignado.
   */
  partial?: boolean;
  /**
   * El usuario confirmó EXPLÍCITAMENTE que se produjeron más unidades que las registradas como realizadas: la entrega se registra y esas
   * unidades se declaran como realizadas (queda en el historial). Nunca se aumenta la producción en silencio.
   */
  confirmProduced?: boolean;
}

export interface RecordDeliveryResult {
  delivery: typeof workItemDeliveries.$inferSelect;
  line: typeof workItemDeliveryLines.$inferSelect | null;
  item: typeof workItems.$inferSelect;
  replayed: boolean;
  complete: boolean;
  /** Acumulado entregado y saldo luego de esta operación. */
  delivered: number | null;
  pending: number | null;
  target: number | null;
  movement: CircuitMovement | null;
  /** Otras apariciones del mismo trabajo entregadas junto con esta (misma transacción). */
  synced?: Array<{ workItemId: string; replayed: boolean }>;
  /** Apariciones que no se pudieron sincronizar (siguen pendientes y visibles) y por qué. */
  syncSkipped?: Array<{ workItemId: string; reason: string }>;
}

const ENVASADO = new Set(["ENVASADO_MASIVO", "ENVASADO_PREMIUM"]);

/**
 * Quién puede registrar una entrega final:
 *  - PRODUCCION / DIRECCION: cualquier trabajo (siguen pudiendo todo).
 *  - ENVASADO_MASIVO / ENVASADO_PREMIUM: solo trabajos que están HOY en su sector.
 *  - CODIFICADO: solo trabajos que están hoy en Codificado.
 *  - Elaboración y el resto: nunca (Elaboración envía a Envasado, no entrega a cliente).
 */
export function canActorDeliverItem(actorSector: string, itemSector: string): boolean {
  const a = String(actorSector ?? "").toUpperCase();
  if (a === "PRODUCCION" || a === "DIRECCION") return true;
  if (a === "ENVASADO_MASIVO" || a === "ENVASADO_PREMIUM") return a === itemSector;
  if (a === "CODIFICADO") return itemSector === "CODIFICADO";
  return false;
}

export const DELIVERY_FORBIDDEN_MESSAGE =
  "No tenés permiso para entregar este trabajo: solo Producción, Dirección o el sector que lo tiene asignado (Envasado/Codificado) pueden registrar su entrega.";

function nonEmpty(value: string | null | undefined): string | null {
  const t = value?.trim();
  return t ? t : null;
}

function defaultMovementType(actorSector: string): CircuitMovementType {
  const a = actorSector.toUpperCase();
  if (ENVASADO.has(a)) return "ENVASADO_ENTREGA";
  if (a === "CODIFICADO") return "CODIFICADO_ENTREGA";
  return "PRODUCCION_ENTREGA";
}

/**
 * Registra una entrega (total o parcial) de un trabajo, en la transacción recibida. Idempotente por clave.
 *
 * Garantías:
 *  - bloquea la fila del trabajo (FOR UPDATE): dos entregas simultáneas del mismo trabajo se serializan;
 *  - misma `idempotencyKey` → misma entrega (devuelve la ya registrada, sin duplicar unidades);
 *  - nunca entrega más que el saldo; una entrega menor al total es PARCIAL: el trabajo NO queda «entregado»;
 *  - al completarse la cantidad: operational_status → entregado y, si todos los trabajos del pedido están
 *    entregados, el pedido pasa a ENTREGADO (monótono, con evento de estado);
 *  - una sola fila agregada ENTREGADO por trabajo (índice único existente) + una línea por entrega física;
 *  - NO toca inventario ni el consumo de MP (eso cuelga de la entrega de la OE, no de work_items).
 */
/**
 * Bloquea (en orden de id: sin interbloqueos entre dos usuarios que entregan apariciones distintas a la vez) a TODAS las
 * apariciones vigentes del mismo trabajo operativo y devuelve las otras. Sin referencia estable (orden/programación) no hay grupo.
 */
async function lockDeliveryGroup(tx: Tx, workItemId: string): Promise<DeliveryGroupCandidate[]> {
  const cols = {
    id: workItems.id,
    sector: workItems.sector,
    orderId: workItems.orderId,
    scheduleRootId: workItems.scheduleRootId,
    productionPedidoId: workItems.productionPedidoId,
    operationalStatus: workItems.operationalStatus,
    status: workItems.status,
    deletedAt: workItems.deletedAt,
  };
  const [self] = await tx.select(cols).from(workItems).where(eq(workItems.id, workItemId)).limit(1);
  if (!self) return [];
  const root = self.scheduleRootId ?? self.id;
  const links = [eq(workItems.scheduleRootId, root), eq(workItems.id, root)];
  if (self.orderId) links.push(eq(workItems.orderId, self.orderId));
  const candidates: DeliveryGroupCandidate[] = await tx
    .select(cols)
    .from(workItems)
    .where(and(eq(workItems.sector, self.sector), isNull(workItems.deletedAt), or(...links)));
  const ids = [self.id, ...groupSiblings(self, candidates).map((c) => c.id)];
  if (ids.length < 2) return [];
  await tx.select({ id: workItems.id }).from(workItems).where(inArray(workItems.id, ids)).orderBy(workItems.id).for("update");
  // Relectura ya con los candados: el estado de cada aparición es el vigente.
  const fresh: DeliveryGroupCandidate[] = await tx.select(cols).from(workItems).where(inArray(workItems.id, ids));
  const me = fresh.find((f) => f.id === self.id) ?? self;
  return groupSiblings(me, fresh);
}

export async function recordDeliveryInTx(tx: Tx, params: RecordDeliveryParams): Promise<RecordDeliveryResult> {
  const { actor } = params;
  const groupAtStart = params.syncGroup === false ? [] : await lockDeliveryGroup(tx, params.workItemId);
  const [row] = await tx.select().from(workItems).where(eq(workItems.id, params.workItemId)).for("update").limit(1);
  if (!row) throw new PlanningNotFoundError("Trabajo no encontrado.");
  if (!canActorDeliverItem(actor.sector, row.sector)) {
    throw new PlanningForbiddenError(DELIVERY_FORBIDDEN_MESSAGE);
  }
  if (row.deletedAt) throw new PlanningValidationError("Este trabajo fue borrado por Producción.");
  if (row.operationalStatus === "cancelado") {
    throw new PlanningValidationError("Este trabajo está cancelado: no se puede entregar.");
  }

  const [active] = await tx
    .select()
    .from(workItemDeliveries)
    .where(
      and(
        eq(workItemDeliveries.workItemId, params.workItemId),
        eq(workItemDeliveries.status, "ENTREGADO"),
        eq(workItemDeliveries.archived, false)
      )
    )
    .limit(1);

  // Acumulado de lo ya entregado en la entrega vigente (solo líneas ACTIVAS de ESA fila agregada).
  let alreadyDelivered = 0;
  let lineCount = 0;
  if (active) {
    const lines = await tx
      .select({ quantity: workItemDeliveryLines.quantity })
      .from(workItemDeliveryLines)
      .where(and(eq(workItemDeliveryLines.deliveryId, active.id), eq(workItemDeliveryLines.status, "ACTIVA")));
    lineCount = lines.length;
    alreadyDelivered = lines.reduce((s: number, l: { quantity: number }) => s + Number(l.quantity), 0);
  }

  const requested = params.quantity != null && Number.isFinite(Number(params.quantity)) ? Number(params.quantity) : null;
  let key =
    nonEmpty(params.idempotencyKey) ??
    defaultDeliveryKey({ workItemId: params.workItemId, alreadyDelivered, requested });
  if (key.length > 160) throw new PlanningValidationError("idempotencyKey demasiado larga.");

  // Replay: misma clave → misma entrega (solo si esa línea sigue ACTIVA).
  const [priorLine] = await tx
    .select()
    .from(workItemDeliveryLines)
    .where(and(eq(workItemDeliveryLines.workItemId, params.workItemId), eq(workItemDeliveryLines.idempotencyKey, key)))
    .limit(1);
  if (priorLine && priorLine.status !== "ACTIVA") {
    // La entrega con esa clave fue ANULADA: re-entregar es una entrega NUEVA (no un replay). El índice único
    // (trabajo, clave) incluye las anuladas, así que se deriva una clave de «generación» a partir de cuántas líneas
    // (de cualquier estado) tiene el trabajo; es determinística para los reintentos de ESTA re-entrega.
    const all = await tx
      .select({ id: workItemDeliveryLines.id })
      .from(workItemDeliveryLines)
      .where(eq(workItemDeliveryLines.workItemId, params.workItemId));
    key = `${key}~g${all.length}`;
    if (key.length > 160) throw new PlanningValidationError("idempotencyKey demasiado larga.");
  }
  const replayLine = priorLine && priorLine.status === "ACTIVA" ? priorLine : null;
  if (replayLine) {
    const [delivery] = await tx
      .select()
      .from(workItemDeliveries)
      .where(eq(workItemDeliveries.id, replayLine.deliveryId ?? active?.id ?? ""))
      .limit(1);
    const priorComplete = replayLine.kind === "FINAL";
    return {
      delivery: delivery ?? active,
      line: replayLine,
      item: row,
      replayed: true,
      complete: delivery ? Boolean(delivery.deliveryComplete) : true,
      delivered: replayLine.cumulativeAfter ?? null,
      pending: replayLine.pendingAfter ?? null,
      target: null,
      // Se reconstruye el movimiento para que el reintento pueda re-emitir el aviso (idempotente por id).
      movement: {
        type: params.movementType ?? defaultMovementType(actor.sector),
        workItemId: params.workItemId,
        eventKey: key,
        fromSector: replayLine.sourceSector,
        toSector: null,
        client: row.client,
        product: row.product,
        quantity: isIntegerUnit(row.unit) ? String(Math.round(replayLine.quantity)) : formatQty(replayLine.quantity),
        unit: row.unit,
        lote: row.packagingLote ?? null,
        at: replayLine.createdAt,
        actorName: replayLine.deliveredBy,
        actorEmail: actor.email,
        delivered: replayLine.cumulativeAfter ?? null,
        pending: replayLine.pendingAfter ?? null,
        complete: priorComplete,
      },
    };
  }

  // Finalizado explícitamente (o parcial sobre algo ya completo): se rechaza con mensaje; nunca se «acepta» sin registrar.
  if (!params.syncOnly && ((await isExplicitlyClosed(tx, row) && (params.partial || !active?.deliveryComplete)) || (params.partial && active?.deliveryComplete))) {
    throw new PlanningValidationError("El trabajo está finalizado: pedí a Producción que lo reabra para registrar más entregas.");
  }

  // Entrega histórica ya completa (sin líneas): comportamiento previo — idempotente, devuelve la existente.
  if (active && active.deliveryComplete && lineCount === 0) {
    return {
      delivery: active,
      line: null,
      item: row,
      replayed: true,
      complete: true,
      delivered: null,
      pending: 0,
      target: null,
      movement: null,
    };
  }
  if (active && active.deliveryComplete && lineCount > 0) {
    // Ya se entregó todo: un reintento con otra clave no entrega de más.
    return {
      delivery: active,
      line: null,
      item: row,
      replayed: true,
      complete: true,
      delivered: alreadyDelivered,
      pending: 0,
      target: alreadyDelivered,
      movement: null,
    };
  }

  const now = new Date();
  const actorName = actor.displayName || actor.email;
  const unit = row.unit as string;

  // ── Cierre (lo que antes hacía «Finalizar») aplicado en la misma transacción ─────────────────────
  const c = params.completion ?? null;
  const patch: Partial<typeof workItems.$inferInsert> = { ...(params.extraItemPatch ?? {}) };
  const finishedText = c?.finishedQty != null ? String(c.finishedQty).trim() : null;
  if (finishedText) patch.finishedQty = finishedText;
  if (c?.observation != null && c.observation.trim()) patch.operationalObservation = c.observation.trim();
  if (c?.packagingTotalUnits !== undefined && c.packagingTotalUnits !== null) patch.packagingTotalUnits = c.packagingTotalUnits;
  if (c?.packingGroups !== undefined && c.packingGroups !== null) patch.packingGroups = c.packingGroups;
  if (c?.sampleUnits !== undefined && c.sampleUnits !== null) patch.sampleUnits = c.sampleUnits;
  if (c?.packingMismatchObservation !== undefined && c.packingMismatchObservation !== null)
    patch.packingMismatchObservation = c.packingMismatchObservation;
  if (c?.bulkRemainderKg !== undefined && c.bulkRemainderKg !== null) patch.bulkRemainderKg = c.bulkRemainderKg;
  if (c?.bulkRemainderObservation !== undefined && c.bulkRemainderObservation !== null)
    patch.bulkRemainderObservation = c.bulkRemainderObservation;
  if (c?.bulkRemainderId !== undefined && c.bulkRemainderId !== null) patch.bulkRemainderId = c.bulkRemainderId;
  const filledLote = !row.packagingLote && nonEmpty(c?.packagingLote) ? nonEmpty(c?.packagingLote) : null;
  const filledVto = !row.packagingVto && nonEmpty(c?.packagingVto) ? nonEmpty(c?.packagingVto) : null;
  if (filledLote) patch.packagingLote = filledLote;
  if (filledVto) patch.packagingVto = filledVto;

  const nextGroups = patch.packingGroups !== undefined ? patch.packingGroups : row.packingGroups;
  const nextFinishedText = (patch.finishedQty as string | undefined) ?? row.finishedQty ?? null;
  const nextTotal = patch.packagingTotalUnits !== undefined ? patch.packagingTotalUnits : row.packagingTotalUnits;

  // Cajas: Envasado entrega SU trabajo → distribución obligatoria y validada. Codificado (recibe solo el total) y
  // Producción/Dirección (registran sobre trabajos históricos) no la exigen; si hay distribución REAL consistente se
  // conserva y fija lo embalado.
  // Cajas: registro operativo FLEXIBLE. La entrega se registra con la cantidad real aunque todavía no se conozca el desglose o no coincida con
  // lo producido; las cajas informadas se guardan aparte y la diferencia queda visible para conciliar (nunca se inventan cajas ni unidades).
  const finalAfterPartials = alreadyDelivered > 0 && !params.partial;
  const finishedNum =
    parseQuantity(nextFinishedText, unit) ?? (nextTotal != null ? Number(nextTotal) : null);
  if (!params.partial && !finalAfterPartials && c && hasRealPackingGroups(nextGroups) && finishedNum != null) {
    const packed = summarizePackingGroups(normalizePackingGroups(nextGroups as never)).totalEmbalado;
    // Solo cuando lo embalado COINCIDE con lo realizado se fija como cierre de packaging; una distribución que no coincide NO achica la entrega
    // (las unidades reales declaradas mandan) y queda como diferencia por conciliar.
    if (packed === finishedNum) {
      patch.deliverableUnits = packed;
      patch.packagingClosedAt = row.packagingClosedAt ?? now;
      patch.packagingClosedBy = row.packagingClosedBy ?? actorName;
    }
  }

  // ── Cantidad objetivo y paso de entrega ──────────────────────────────────────────────────────────
  let target = resolveDeliveryTarget({
    unit,
    deliverableUnits:
      patch.deliverableUnits !== undefined ? (patch.deliverableUnits as number | null) : row.deliverableUnits,
    packagingTotalUnits: nextTotal != null ? Number(nextTotal) : null,
    finishedQty: nextFinishedText,
    plannedQuantity: row.plannedQuantity,
  });
  // Trabajo de Codificado que recibe entregas parciales de Envasado: si Envasado entregó MÁS que lo asignado (se realizaron más unidades),
  // Codificado puede entregar todo lo recibido; con menos, el objetivo sigue siendo lo asignado (no se cierra antes de tiempo).
  const received = row.parentWorkItemId ? await sumActiveCodificadoTransfers(tx, row.parentWorkItemId) : null;
  // Parcial: el objetivo es lo recibido. Entrega final: lo recibido nunca achica un objetivo ya declarado.
  if (received != null) {
    if (params.partial) target = received;
    else {
      // Mientras el trabajo de Envasado siga abierto pueden llegar más unidades: entregar lo recibido no cierra al receptor.
      const [parent] = await tx.select({ status: workItems.operationalStatus }).from(workItems).where(eq(workItems.id, row.parentWorkItemId!)).limit(1);
      const moreMayArrive = parent != null && parent.status !== "completo" && parent.status !== "entregado";
      target = Math.max(target ?? 0, received, moreMayArrive ? (parseQuantity(row.plannedQuantity, unit) ?? 0) : 0);
    }
  }

  let producedRaised: number | null = null;
  let stepQuantity: number | null = null;
  let cumulative: number | null = null;
  let pending: number | null = null;
  let complete = true;
  if (params.syncOnly) {
    // Sin cantidad física: queda completa, sin línea de entrega y sin saldo.
    pending = 0;
  } else if (params.partial && received != null) {
    // RECEPTOR (Codificado vinculado): solo lo recibido y no entregado; lo pedido no interviene.
    const step = planDeliveryStep({ target: received, alreadyDelivered, requested, unit });
    if (!step.ok) throw new PlanningValidationError(step.error);
    stepQuantity = step.quantity;
    cumulative = step.cumulative;
    pending = step.pending;
    complete = false;
    // Lo entregado está necesariamente procesado.
    if ((parseQuantity(nextFinishedText, unit) ?? 0) < step.cumulative) patch.finishedQty = formatQty(step.cumulative);
  } else if (params.partial) {
    // Saldo = asignada − entregado; tope = terminadas − entregado (si hay dato). Todo se valida acá, en el servidor.
    const assigned = parseQuantity(row.plannedQuantity, unit) ?? target;
    if (assigned == null || !(assigned > 0)) {
      throw new PlanningValidationError("Este trabajo no tiene una cantidad asignada numérica: no admite entrega parcial.");
    }
    // Lo que el trabajo ya entregó a CODIFICADO (movimiento interno) también salió de lo asignado/terminado: no se cuenta dos veces.
    const toCodificado = await sumActiveCodificadoTransfers(tx, params.workItemId);
    const step = planPartialDelivery({
      assigned: assigned - toCodificado,
      alreadyDelivered,
      produced: finishedNum != null && finishedNum > 0 ? Math.max(finishedNum - toCodificado, 1e-9) : finishedNum,
      requested,
      unit,
      confirmProduced: params.confirmProduced === true && !row.parentWorkItemId,
    });
    if (!step.ok) throw new PlanningValidationError(step.error);
    stepQuantity = step.quantity;
    cumulative = step.cumulative;
    pending = step.pending;
    // Un parcial NUNCA finaliza el trabajo, aunque cubra lo pedido: finalizar es explícito (work-closure).
    complete = false;
    if (step.producedRaisedTo != null) producedRaised = step.producedRaisedTo + toCodificado;
  } else if (target != null && received != null) {
    // RECEPTOR, entrega completa: nunca más que lo recibido y todavía no entregado (se valida acá, con el trabajo bloqueado).
    const onHand = Math.max(0, received - alreadyDelivered);
    if (onHand <= DELIVERY_EPSILON) throw new PlanningValidationError("Codificado no tiene unidades recibidas pendientes de entregar: esperá una nueva entrega de Envasado.");
    if (requested != null && requested > onHand + DELIVERY_EPSILON) throw new PlanningValidationError(`Solo hay ${formatQty(onHand)} unidades recibidas sin entregar (recibidas ${formatQty(received)}).`);
    const step = planDeliveryStep({ target, alreadyDelivered, requested: requested ?? onHand, unit });
    if (!step.ok) throw new PlanningValidationError(step.error);
    stepQuantity = step.quantity;
    cumulative = step.cumulative;
    pending = step.pending;
    complete = step.complete;
  } else if (target != null) {
    const toCodificado = await sumActiveCodificadoTransfers(tx, params.workItemId);
    const step = planDeliveryStep({ target: target - toCodificado, alreadyDelivered, requested, unit, confirmProduced: params.confirmProduced === true && !row.parentWorkItemId });
    if (!step.ok) throw new PlanningValidationError(step.error);
    stepQuantity = step.quantity;
    cumulative = step.cumulative;
    pending = step.pending;
    complete = step.complete;
    if (step.producedRaisedTo != null) producedRaised = step.producedRaisedTo + toCodificado;
  } else if (requested != null && requested > 0) {
    // Sin cantidad objetivo numérica: se registra lo declarado y se considera completa.
    stepQuantity = requested;
    cumulative = alreadyDelivered + requested;
    pending = 0;
  }

  // Cajas de ESTA entrega: se guardan tal como se informan; si no suman lo entregado, la diferencia queda para conciliar (no bloquea).
  const deliveryPacking = validateDeliveryPacking(params.deliveryPackingGroups ?? null, stepQuantity, { lenient: true });
  if (!deliveryPacking.ok) throw new PlanningValidationError(deliveryPacking.error);
  // Unidades realizadas confirmadas explícitamente (entrega mayor a lo registrado): se declaran, auditado.
  const finishedBeforeRaise = row.finishedQty ?? null;
  if (producedRaised != null) patch.finishedQty = isIntegerUnit(unit) ? String(Math.round(producedRaised)) : formatQty(producedRaised);

  // ── Snapshot canónico (relee la fila ya con el patch de cierre aplicado) ─────────────────────────
  if (Object.keys(patch).length > 0 || filledLote || filledVto) {
    await tx.update(workItems).set({ ...patch, updatedAt: now }).where(eq(workItems.id, params.workItemId));
  }
  const canonical = await loadWorkItemOperationalData(tx, params.workItemId);
  if (!canonical) throw new PlanningNotFoundError("Trabajo no encontrado.");

  const quantityText =
    cumulative != null
      ? isIntegerUnit(unit)
        ? String(Math.round(cumulative))
        : formatQty(cumulative)
      : canonical.deliverableUnits != null
        ? String(canonical.deliverableUnits)
        : (canonical.finishedQty ?? canonical.plannedQuantity);

  const aggregateValues = {
    qualityItemId: params.qualityItemId ?? null,
    product: canonical.product,
    codigo: params.codigo ?? null,
    client: canonical.client,
    lote: canonical.packagingLote,
    vto: canonical.packagingVto,
    orderNumber: canonical.orderNumber,
    packingGroups: canonical.packingGroups,
    plannedQuantity: canonical.plannedQuantity,
    finishedQty: canonical.finishedQty,
    sampleUnits: canonical.sampleUnits,
    deliverableUnits: canonical.deliverableUnits,
    bulkRemainderKg: canonical.bulkRemainderKg,
    bulkRemainderObservation: canonical.bulkRemainderObservation,
    productionPedidoId: canonical.productionPedidoId,
    pedidoOp: canonical.pedidoOp,
    sourceSector: row.sector as string,
    quantity: quantityText,
    unit: canonical.unit,
    plannedDeliveryDate: params.plannedDeliveryDate ?? null,
    actualDeliveredAt: params.actualDeliveredAt ? new Date(params.actualDeliveredAt) : now,
    remito: nonEmpty(params.remito),
    receivedBy: nonEmpty(params.receivedBy),
    observations: nonEmpty(params.observations),
    deliveredBy: actorName,
    deliveredBySector: actor.sector,
    deliveryComplete: complete,
    pendingBalance: complete ? null : pending,
  };

  let delivery: typeof workItemDeliveries.$inferSelect;
  if (active) {
    const [updated] = await tx
      .update(workItemDeliveries)
      .set({
        ...aggregateValues,
        // Conserva lo ya cargado si esta entrega no trae el dato.
        codigo: aggregateValues.codigo ?? active.codigo,
        remito: aggregateValues.remito ?? active.remito,
        receivedBy: aggregateValues.receivedBy ?? active.receivedBy,
        observations: aggregateValues.observations ?? active.observations,
        plannedDeliveryDate: aggregateValues.plannedDeliveryDate ?? active.plannedDeliveryDate,
        updatedAt: now,
      })
      .where(eq(workItemDeliveries.id, active.id))
      .returning();
    delivery = updated;
  } else {
    const [inserted] = await tx
      .insert(workItemDeliveries)
      .values({ workItemId: params.workItemId, status: "ENTREGADO", ...aggregateValues })
      .returning();
    delivery = inserted;
  }

  let line: typeof workItemDeliveryLines.$inferSelect | null = null;
  // Cajas de esta entrega: las que se cargaron en el diálogo o, si no se cargaron, las ya registradas en el trabajo
  // (Envasado/Codificado) cuando son inequívocas (ver resolveWorkItemDeliveryPacking). Nunca se inventan ni se dividen.
  let linePacking: Array<{ cajas: number; unidadesPorCaja: number }> = deliveryPacking.groups;
  if (stepQuantity != null && linePacking.length === 0) {
    const prior = await tx
      .select({ id: workItemDeliveryLines.id, quantity: workItemDeliveryLines.quantity, packingGroups: workItemDeliveryLines.packingGroups })
      .from(workItemDeliveryLines)
      .where(and(eq(workItemDeliveryLines.workItemId, params.workItemId), eq(workItemDeliveryLines.status, "ACTIVA")));
    const resolved = resolveWorkItemDeliveryPacking({
      workItemGroups: canonical.packingGroups,
      lines: [
        ...prior.map((l: { id: string; quantity: number; packingGroups: unknown }) => ({ id: l.id, quantity: Number(l.quantity), groups: Array.isArray(l.packingGroups) ? (l.packingGroups as never) : null })),
        { id: "__new__", quantity: stepQuantity, groups: null },
      ],
    }).get("__new__");
    if (resolved && resolved.source === "TRABAJO") linePacking = resolved.groups;
  }
  if (stepQuantity != null) {
    // Número del parcial: el último usado en el trabajo (incluidos los anulados) + 1. Contar solo los vigentes repetía números tras anular.
    const [last] = await tx
      .select({ n: sql<number>`coalesce(max(${workItemDeliveryLines.sequence}), 0)` })
      .from(workItemDeliveryLines)
      .where(eq(workItemDeliveryLines.workItemId, params.workItemId));
    const nextSequence = Number(last?.n ?? 0) + 1;
    const [insertedLine] = await tx
      .insert(workItemDeliveryLines)
      .values({
        workItemId: params.workItemId,
        deliveryId: delivery.id,
        idempotencyKey: key,
        sequence: nextSequence,
        quantity: stepQuantity,
        unit: canonical.unit,
        kind: complete ? "FINAL" : "PARCIAL",
        status: "ACTIVA",
        sourceSector: row.sector as string,
        deliveredBy: actorName,
        deliveredBySector: actor.sector,
        actualDeliveredAt: aggregateValues.actualDeliveredAt,
        remito: aggregateValues.remito,
        receivedBy: aggregateValues.receivedBy,
        observations: aggregateValues.observations,
        cumulativeAfter: cumulative,
        pendingAfter: complete ? 0 : pending,
        packingGroups: linePacking.length > 0 ? linePacking : null,
      })
      .returning();
    line = insertedLine;
    // CAJAS GENUS: la entrega final descuenta sus cajas (en un savepoint: una falla acá nunca frena la entrega; la barrida la recupera).
    await syncDeliveryLineSafe(tx, insertedLine?.id, { email: actor.email, sector: actor.sector });
    // Cajas informadas en ESTA entrega: el resumen de cajas de la entrega vigente es la suma de las de sus renglones activos
    // (cada tipo de caja por separado), para que Entregados y el remito vean el mismo total sin mezclar ni duplicar.
    {
      const activeLines: Array<{ packingGroups: unknown }> = await tx
        .select({ packingGroups: workItemDeliveryLines.packingGroups })
        .from(workItemDeliveryLines)
        .where(and(eq(workItemDeliveryLines.deliveryId, delivery.id), eq(workItemDeliveryLines.status, "ACTIVA")));
      const merged = mergePackingGroups(activeLines.map((l) => (Array.isArray(l.packingGroups) ? (l.packingGroups as Array<{ cajas: number; unidadesPorCaja: number }>) : null)));
      if (merged.length > 0) {
        const [withBoxes] = await tx.update(workItemDeliveries).set({ packingGroups: merged }).where(eq(workItemDeliveries.id, delivery.id)).returning();
        delivery = withBoxes ?? delivery;
      }
    }
  }

  // ── Estado del trabajo ───────────────────────────────────────────────────────────────────────────
  const fromStatus = row.operationalStatus as string;
  const toStatus = complete ? "entregado" : fromStatus === "revision" ? "revision" : "en_curso";
  const itemSet: Partial<typeof workItems.$inferInsert> = {
    operationalStatus: toStatus,
    progressUpdatedAt: now,
    progressUpdatedBy: actorName,
    reworkRequestedAt: null,
    reworkRequestedBy: null,
    reworkRequestedBySector: null,
    reworkReason: null,
    version: Number(row.version) + 1,
    updatedAt: now,
  };
  if (complete) {
    itemSet.completedAt = row.completedAt ?? now;
    itemSet.completedBy = row.completedBy ?? actorName;
    if (row.sector === "CODIFICADO") {
      itemSet.deliveredFromCodificadoAt = row.deliveredFromCodificadoAt ?? now;
      itemSet.deliveredFromCodificadoBy = row.deliveredFromCodificadoBy ?? actorName;
    }
  }
  const [updatedItem] = await tx.update(workItems).set(itemSet).where(eq(workItems.id, params.workItemId)).returning();

  await tx.insert(operationalEvents).values({
    workItemId: params.workItemId,
    planningWeekId: row.planningWeekId,
    type: complete ? "WORK_DELIVERED" : "WORK_DELIVERED_PARTIAL",
    fromStatus,
    toStatus,
    actorEmail: actor.email,
    actorSector: actor.sector,
    note:
      `delivery:${key} | cantidad=${stepQuantity ?? "s/d"} | acumulado=${cumulative ?? "s/d"} | saldo=${
        complete ? 0 : (pending ?? "s/d")
      }${params.syncNote ? ` | ${params.syncNote}` : ""}`.slice(0, 500),
  });

  if (producedRaised != null) {
    await tx.insert(operationalEvents).values({
      workItemId: params.workItemId,
      planningWeekId: row.planningWeekId,
      type: "PRODUCED_CONFIRMED",
      fromStatus: toStatus,
      toStatus,
      actorEmail: actor.email,
      actorSector: actor.sector,
      note: `delivery:${key} | realizadas antes=${finishedBeforeRaise ?? "s/d"} | realizadas confirmadas=${patch.finishedQty} | confirmado por ${actorName}`.slice(0, 500),
    });
  }
  if (deliveryPacking.ok && deliveryPacking.diff != null && deliveryPacking.diff !== 0) {
    await tx.insert(operationalEvents).values({
      workItemId: params.workItemId,
      planningWeekId: row.planningWeekId,
      type: "DELIVERY_PACKING_DIFF",
      fromStatus: toStatus,
      toStatus,
      actorEmail: actor.email,
      actorSector: actor.sector,
      note: `delivery:${key} | unidades declaradas=${stepQuantity} | unidades en cajas=${deliveryPacking.unidades} | diferencia=${deliveryPacking.diff} | registrado por ${actorName}`.slice(0, 500),
    });
  }

  if (complete) {
    await closePedidoIfAllDelivered(tx, updatedItem, actor);
  }

  // ── Mismo trabajo en otros días: se entregan las demás apariciones (idempotente, sin duplicar nada) ──────────
  const synced: Array<{ workItemId: string; replayed: boolean }> = [];
  const syncSkipped: Array<{ workItemId: string; reason: string }> = [];
  if (complete) {
    for (const sib of groupAtStart) {
      if (sib.operationalStatus === "entregado") continue; // ya entregada: nada que hacer
      const run = (t: Tx) =>
        recordDeliveryInTx(t, {
          workItemId: sib.id,
          actor,
          idempotencyKey: null,
          quantity: null,
          codigo: params.codigo ?? null,
          plannedDeliveryDate: params.plannedDeliveryDate ?? null,
          actualDeliveredAt: params.actualDeliveredAt ?? now,
          remito: params.remito,
          receivedBy: params.receivedBy,
          observations: [nonEmpty(params.observations), `Entrega sincronizada: se entregó otra aparición del mismo trabajo, sin entrega física adicional. ${syncObsMark(params.workItemId)}`].filter(Boolean).join(" · "),
          syncOnly: true,
          skipBoxValidation: true,
          movementType: params.movementType,
          syncGroup: false,
          syncNote: `sync-from:${params.workItemId} por ${actorName}`,
        });
      try {
        // Punto de guardado: si una aparición no se puede entregar, no tumba la entrega principal (queda pendiente y visible).
        const r: RecordDeliveryResult = typeof tx.transaction === "function" ? await tx.transaction((sp: Tx) => run(sp)) : await run(tx);
        synced.push({ workItemId: sib.id, replayed: r.replayed });
      } catch (err) {
        syncSkipped.push({ workItemId: sib.id, reason: err instanceof Error ? err.message : "error" });
      }
    }
    if (synced.length > 0 || syncSkipped.length > 0) {
      const extra = ` | sync=[${synced.map((s) => s.workItemId).join(",")}]${syncSkipped.length ? ` | sync-pendientes=[${syncSkipped.map((s) => s.workItemId).join(",")}]` : ""}`;
      await tx.execute(
        sql`update operational_events set note = left(note || ${extra}, 500) where work_item_id = ${params.workItemId} and note like ${`delivery:${key} |%`}`
      );
    }
  }

  return {
    delivery,
    line,
    item: updatedItem,
    replayed: false,
    complete,
    delivered: cumulative,
    pending: complete ? 0 : pending,
    target,
    synced,
    syncSkipped,
    movement: {
      type: params.movementType ?? defaultMovementType(actor.sector),
      workItemId: params.workItemId,
      eventKey: key,
      fromSector: row.sector as string,
      toSector: null,
      client: canonical.client,
      product: canonical.product,
      quantity: stepQuantity != null ? (isIntegerUnit(unit) ? String(Math.round(stepQuantity)) : formatQty(stepQuantity)) : quantityText,
      unit: canonical.unit,
      lote: canonical.packagingLote,
      at: now,
      actorName,
      actorEmail: actor.email,
      delivered: cumulative,
      pending: complete ? 0 : pending,
      complete,
    },
  };
}

/**
 * Hechos de los trabajos del último sector de un pedido, con la MISMA forma y el MISMO origen que el derivado del Portal
 * (`loadFacts`): trabajos vivos de Envasado/Codificado, entregas finales ACTIVAS (líneas + registros históricos sin líneas) y
 * regularizaciones de producción vigentes. Así `closePedidoIfAllDelivered` y `deriveProductStage` deciden con la misma regla.
 */
async function loadClosureWorks(tx: Tx, pedidoId: string): Promise<{ works: RuleWork[]; adjusted: boolean }> {
  const siblings: Array<{
    id: string; operationalStatus: string; sector: string; parentWorkItemId: string | null; via: boolean | null; progressAt: Date | null; sentToCodificadoAt: Date | null;
    plannedQuantity: string | null; unit: string | null; finishedQty: string | null; deliverableUnits: number | null; packagingTotalUnits: number | null;
  }> = await tx
    .select({
      id: workItems.id,
      operationalStatus: workItems.operationalStatus,
      sector: workItems.sector,
      parentWorkItemId: workItems.parentWorkItemId,
      via: workItems.viaCodificado,
      progressAt: workItems.progressUpdatedAt,
      sentToCodificadoAt: workItems.sentToCodificadoAt,
      plannedQuantity: workItems.plannedQuantity,
      unit: workItems.unit,
      finishedQty: workItems.finishedQty,
      deliverableUnits: workItems.deliverableUnits,
      packagingTotalUnits: workItems.packagingTotalUnits,
    })
    .from(workItems)
    .where(
      and(
        eq(workItems.productionPedidoId, pedidoId),
        sql`${workItems.deletedAt} IS NULL`,
        sql`${workItems.sector} IN ('ENVASADO_MASIVO', 'ENVASADO_PREMIUM', 'CODIFICADO')`,
        sql`${workItems.operationalStatus} <> 'cancelado'`,
        sql`${workItems.status} <> 'CANCELADO'`
      )
    );
  if (siblings.length === 0) return { works: [], adjusted: false };
  const ids = siblings.map((s) => s.id);
  const idList = sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `);
  const lines: Array<{ id: string; work_item_id: string; at: Date | string; quantity: number | null }> = (
    await tx.execute(sql`
      select l.id::text as id, l.work_item_id::text as work_item_id, l.actual_delivered_at as at, l.quantity::float8 as quantity
        from work_item_delivery_lines l
        left join work_item_deliveries d on d.id = l.delivery_id
       where l.work_item_id in (${idList}) and l.status = 'ACTIVA' and (d.id is null or (d.status::text = 'ENTREGADO' and d.deleted_at is null))`)
  ).rows;
  const legacy: Array<{ id: string; work_item_id: string; at: Date | string; quantity: string | null; synced: boolean }> = (
    await tx.execute(sql`
      select d.id::text as id, d.work_item_id::text as work_item_id, d.actual_delivered_at as at, d.quantity,
             (coalesce(d.observations, '') like '%[sync-from:%') as synced
        from work_item_deliveries d
       where d.work_item_id in (${idList}) and d.status::text = 'ENTREGADO' and d.deleted_at is null
         and not exists (select 1 from work_item_delivery_lines l2 where l2.delivery_id = d.id and l2.status = 'ACTIVA')`)
  ).rows;
  const iso = (v: Date | string) => (v instanceof Date ? v.toISOString() : new Date(v).toISOString());
  const byWork = new Map<string, Array<{ key: string; at: string; quantity: number | null }>>();
  const push = (workId: string, d: { key: string; at: string; quantity: number | null }) => {
    const list = byWork.get(workId);
    if (list) list.push(d);
    else byWork.set(workId, [d]);
  };
  for (const l of lines) push(l.work_item_id, { key: `line:${l.id}`, at: iso(l.at), quantity: l.quantity == null ? null : Number(l.quantity) });
  for (const l of legacy) {
    // Entrega SINCRONIZADA (otra aparición del mismo trabajo, sin entrega física propia): su «cantidad» es solo la planificada del día,
    // no una entrega: sin cantidad propia queda completa si el trabajo está `entregado` (mismo comportamiento de siempre del cierre).
    const q = l.synced ? null : parseLoose(l.quantity);
    push(l.work_item_id, { key: `delivery:${l.id}`, at: iso(l.at), quantity: typeof q === "number" ? q : null });
  }
  // Regularización de producción terminada (0103): si la tabla todavía no existe (migración pendiente) no hay regularizaciones.
  let adjusted = false;
  const reg = (await tx.execute(sql`select to_regclass('production_pedido_production_adjustments') as t`)).rows[0] as { t: string | null } | undefined;
  if (reg?.t) {
    const adj = (await tx.execute(sql`
      select coalesce(sum(quantity), 0)::float8 as total from production_pedido_production_adjustments where production_pedido_id = ${pedidoId}::uuid and voided_at is null`)).rows[0] as { total: number } | undefined;
    adjusted = Number(adj?.total ?? 0) > 1e-6;
  }
  // Trabajos de Envasado con un trabajo vivo de Codificado vinculado (traspasos parciales): `hasCodificadoChild`.
  // Salida MIXTA (entregó renglones propios a Producción además de traspasar): no es tránsito; sus entregas cuentan.
  const ownLines = new Set(lines.map((l) => l.work_item_id));
  const withChild = new Set(siblings.filter((s) => s.sector === "CODIFICADO" && s.parentWorkItemId && !ownLines.has(s.parentWorkItemId)).map((s) => s.parentWorkItemId as string));
  const handedOff = new Set<string>();
  for (const s of siblings) {
    if (!withChild.has(s.id)) continue;
    const planned = parseQuantity(s.plannedQuantity, s.unit);
    if (planned != null && planned > 0 && (await sumActiveCodificadoTransfers(tx, s.id)) >= planned - DELIVERY_EPSILON) handedOff.add(s.id);
  }
  const works: RuleWork[] = siblings.map((s) => ({
    id: s.id,
    sector: s.sector,
    // Ya pasó todo a Codificado: de tránsito para decidir el cierre del PEDIDO, aunque el trabajo siga sin finalizar.
    status: handedOff.has(s.id) && withChild.has(s.id) && s.operationalStatus !== "entregado" ? "completo" : s.operationalStatus,
    viaCodificado: Boolean(s.via),
    sentToCodificadoAt: s.sentToCodificadoAt ? s.sentToCodificadoAt.toISOString() : null,
    progressUpdatedAt: s.progressAt ? s.progressAt.toISOString() : null,
    hasCodificadoChild: withChild.has(s.id),
    plannedQuantity: s.plannedQuantity,
    unit: s.unit,
    finishedQty: s.finishedQty,
    deliverableUnits: s.deliverableUnits == null ? null : Number(s.deliverableUnits),
    packagingTotalUnits: s.packagingTotalUnits == null ? null : Number(s.packagingTotalUnits),
    deliveries: byWork.get(s.id) ?? [],
  }));
  return { works, adjusted };
}

/** «Finalizar trabajo» vigente: terminado y con la última marca de cierre = WORK_CLOSED. */
export async function isExplicitlyClosed(tx: Tx, row: { id: string; operationalStatus: string }): Promise<boolean> {
  if (row.operationalStatus !== "completo" && row.operationalStatus !== "entregado") return false;
  const [mark] = await tx
    .select({ type: operationalEvents.type })
    .from(operationalEvents)
    .where(and(eq(operationalEvents.workItemId, row.id), inArray(operationalEvents.type, ["WORK_CLOSED", "WORK_REOPENED"])))
    .orderBy(sql`${operationalEvents.createdAt} desc`)
    .limit(1);
  return mark?.type === "WORK_CLOSED";
}

/**
 * Cuando TODOS los trabajos del ÚLTIMO sector (Envasado/Codificado, no cancelados ni borrados) de un pedido registraron su entrega
 * final, el pedido pasa a LISTO_PARA_ENTREGAR. NO a ENTREGADO: la entrega final del último sector deja la mercadería lista; el
 * ENTREGADO es la entrega efectiva al cliente (la registra Producción). Monótono: nunca retrocede ni repite (si ya está LISTO o
 * ENTREGADO no hace nada) y deja un evento en production_pedido_status_events. Elaboración no entrega: no cuenta.
 * (Nombre histórico: antes marcaba ENTREGADO; lo conserva para no tocar a sus llamadores.)
 */
export async function closePedidoIfAllDelivered(
  tx: Tx,
  item: { id: string; productionPedidoId?: string | null },
  actor: DeliveryActor
): Promise<boolean> {
  const pedidoId = item.productionPedidoId;
  if (!pedidoId) return false;
  const [pedido] = await tx
    .select()
    .from(productionPedidos)
    .where(and(eq(productionPedidos.id, pedidoId), sql`${productionPedidos.deletedAt} IS NULL`))
    // Serializa entregas finales concurrentes de trabajos hermanos: la segunda espera el commit de la primera y
    // entonces ve a la hermana ya `entregado` (sin esto ninguna de las dos cerraba el pedido).
    .for("update")
    .limit(1);
  if (!pedido || pedido.estado === "ENTREGADO" || pedido.estado === "LISTO_PARA_ENTREGAR") return false;

  const { works, adjusted } = await loadClosureWorks(tx, pedidoId);
  if (works.length === 0) return false;
  // MISMA regla que el derivado del Portal (`deriveProductStage`): lo final (sin tránsitos ni stubs) entregó su cantidad objetivo.
  if (!closureState(works, { adjusted }).allFinalDelivered) return false;

  const now = new Date();
  await tx
    .update(productionPedidos)
    .set({ estado: "LISTO_PARA_ENTREGAR", updatedBy: actor.email, updatedAt: now })
    .where(eq(productionPedidos.id, pedidoId));
  await tx.insert(productionPedidoStatusEvents).values({
    pedidoId,
    workItemId: item.id,
    fromEstado: pedido.estado,
    toEstado: "LISTO_PARA_ENTREGAR",
    actorEmail: actor.email,
    actorSector: actor.sector,
    event: "ALL_WORK_DELIVERED",
    motivo: null,
  });
  return true;
}

/**
 * Inversa de `closePedidoIfAllDelivered`: si se cancela o se baja una entrega y algún trabajo de despacho del pedido ya no está entregado, el
 * pedido NO puede seguir figurando LISTO_PARA_ENTREGAR (o ENTREGADO, en registros anteriores a la separación Listo/Entregado). Solo se revierte cuando el último cambio de estado del pedido fue el automático «todo entregado»
 * (si alguien lo cambió a mano después, no se toca) y vuelve al estado anterior, con su evento. No modifica trabajos ni remitos.
 */
export async function reopenPedidoIfNotAllDelivered(tx: Tx, workItemId: string, actor: DeliveryActor): Promise<boolean> {
  const [wi] = await tx.select({ pedidoId: workItems.productionPedidoId }).from(workItems).where(eq(workItems.id, workItemId)).limit(1);
  const pedidoId = wi?.pedidoId;
  if (!pedidoId) return false;
  const [pedido] = await tx
    .select()
    .from(productionPedidos)
    .where(and(eq(productionPedidos.id, pedidoId), sql`${productionPedidos.deletedAt} IS NULL`))
    .for("update")
    .limit(1);
  if (!pedido || (pedido.estado !== "ENTREGADO" && pedido.estado !== "LISTO_PARA_ENTREGAR")) return false;
  const [last] = await tx
    .select()
    .from(productionPedidoStatusEvents)
    .where(eq(productionPedidoStatusEvents.pedidoId, pedidoId))
    .orderBy(sql`${productionPedidoStatusEvents.createdAt} desc`)
    .limit(1);
  if (!last || last.event !== "ALL_WORK_DELIVERED") return false;
  const siblings = await tx
    .select({ operationalStatus: workItems.operationalStatus })
    .from(workItems)
    .where(
      and(
        eq(workItems.productionPedidoId, pedidoId),
        sql`${workItems.deletedAt} IS NULL`,
        sql`${workItems.sector} IN ('ENVASADO_MASIVO', 'ENVASADO_PREMIUM', 'CODIFICADO')`,
        sql`${workItems.operationalStatus} <> 'cancelado'`,
        sql`${workItems.status} <> 'CANCELADO'`
      )
    );
  if (siblings.length > 0 && siblings.every((s: { operationalStatus: string }) => s.operationalStatus === "entregado")) return false;
  const back = last.fromEstado && last.fromEstado !== "ENTREGADO" && last.fromEstado !== "LISTO_PARA_ENTREGAR" ? last.fromEstado : "EN_ENVASADO";
  await tx.update(productionPedidos).set({ estado: back, updatedBy: actor.email, updatedAt: new Date() }).where(eq(productionPedidos.id, pedidoId));
  await tx.insert(productionPedidoStatusEvents).values({
    pedidoId,
    workItemId,
    fromEstado: pedido.estado,
    toEstado: back,
    actorEmail: actor.email,
    actorSector: actor.sector,
    event: "DELIVERY_REVERTED",
    motivo: "Se corrigió o canceló una entrega: el pedido ya no tiene todos sus trabajos entregados.",
  });
  return true;
}

/** Suma de lo entregado (líneas ACTIVAS de la entrega vigente) — para vistas y tests. */
export async function sumActiveDeliveredUnits(tx: Tx, workItemId: string): Promise<number> {
  const [active] = await tx
    .select({ id: workItemDeliveries.id })
    .from(workItemDeliveries)
    .where(
      and(
        eq(workItemDeliveries.workItemId, workItemId),
        eq(workItemDeliveries.status, "ENTREGADO"),
        eq(workItemDeliveries.archived, false)
      )
    )
    .limit(1);
  if (!active) return 0;
  const lines = await tx
    .select({ quantity: workItemDeliveryLines.quantity })
    .from(workItemDeliveryLines)
    .where(and(eq(workItemDeliveryLines.deliveryId, active.id), eq(workItemDeliveryLines.status, "ACTIVA")));
  return lines.reduce((s: number, l: { quantity: number }) => s + Number(l.quantity), 0);
}
