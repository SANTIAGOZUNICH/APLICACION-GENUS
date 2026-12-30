/**
 * «ENTREGAS PARCIALES» de un trabajo: resumen + historial + registrar, finalizar y reabrir.
 * No es un circuito paralelo: registrar delega en los servicios existentes (envío a Codificado, entrega de Codificado, entrega a
 * Producción) y la corrección/anulación usa `internal-deliveries-service`. Finalizar y reabrir son las únicas acciones que cambian
 * si el trabajo está terminado; un parcial nunca lo finaliza.
 */
import "server-only";

import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { internalDeliveryChanges, operationalEvents, workItemCodificadoTransfers, workItemDeliveries, workItemDeliveryLines, workItems } from "@/lib/db/schema";
import { canActorDeliverItem, closePedidoIfAllDelivered, reopenPedidoIfNotAllDelivered } from "@/lib/planning/circuit/delivery-core";
import { DELIVERY_EPSILON, formatQty, parseQuantity } from "@/lib/planning/circuit/delivery-math";
import { transferToCodificadoDurable } from "@/lib/planning/codificado-transfer-service";
import { deliverFromCodificadoDurable } from "@/lib/planning/codificado-handoff-service";
import { deliverWorkDurable } from "@/lib/planning/work-item-progress-repository";
import { validateDeliveryPacking, type DeliveryPackingGroup } from "@/lib/remitos/delivery-packing";
import { isIntegerUnit } from "@/lib/utils/ar-number-parsing";
import type { SectorId } from "@/types/operational/sector";
import type { PlanningActor } from "@/lib/planning/types";
import { PlanningForbiddenError, PlanningNotFoundError, PlanningValidationError } from "@/lib/planning/types";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tx = any;

export type PartialDestination = "CODIFICADO" | "PRODUCCION";

export type PartialEntry = {
  id: string;
  kind: PartialDestination;
  /** Número correlativo dentro del trabajo (incluye anulados: nunca se reutiliza). */
  number: number;
  quantity: number;
  at: string;
  by: string;
  from: string;
  to: PartialDestination;
  lote: string | null;
  cancelled: boolean;
  packingGroups: DeliveryPackingGroup[];
  /** Versión para corregir/anular sin pisar a otro usuario. */
  version: number;
};

export type WorkPartialsView = {
  workItemId: string;
  op: string | null;
  client: string;
  product: string;
  lote: string | null;
  sector: string;
  unit: string;
  requested: number | null;
  /** Solo en el receptor (Codificado vinculado): lo efectivamente recibido. */
  received: number | null;
  produced: number | null;
  delivered: number;
  available: number | null;
  pending: number | null;
  excess: number;
  /** Faltante definitivo (solo con el trabajo finalizado). */
  shortfall: number;
  closed: boolean;
  destinations: PartialDestination[];
  canRegister: boolean;
  canClose: boolean;
  canReopen: boolean;
  /** Producción/Dirección sobre un receptor: puede declarar una diferencia física de recepción. */
  canRegularize: boolean;
  entries: PartialEntry[];
  /** Solo receptor: cada envío recibido de Envasado, con sus cajas. */
  incoming: Array<{ quantity: number; at: string; packingGroups: DeliveryPackingGroup[] }>;
};

const asGroups = (raw: unknown): DeliveryPackingGroup[] => (Array.isArray(raw) ? (raw as DeliveryPackingGroup[]) : []);

const norm = (raw: string) => String(raw ?? "").trim().replace(/^native:/, "");
const sectorOf = (a: PlanningActor) => String(a.sector ?? "").toUpperCase();
const isAdmin = (s: string) => s === "PRODUCCION" || s === "DIRECCION";
const isEnvasado = (s: string) => s === "ENVASADO_MASIVO" || s === "ENVASADO_PREMIUM";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sum = (xs: Array<{ quantity: number }>) => xs.reduce((s, x) => s + Number(x.quantity), 0);
const fmtFor = (unit: string, n: number) => (isIntegerUnit(unit) ? String(Math.round(n)) : formatQty(n));

type Line = typeof workItemDeliveryLines.$inferSelect;
type Transfer = typeof workItemCodificadoTransfers.$inferSelect;
type Row = typeof workItems.$inferSelect;

/** Estado de uno o varios trabajos con un número FIJO de consultas (las tarjetas se piden por lote). */
async function loadMany(tx: Tx, ids: string[], lock = false) {
  if (!ids.length) return [];
  if (ids.some((id) => !UUID.test(id))) throw new PlanningValidationError("Identificador de trabajo inválido.");
  const q = tx.select().from(workItems).where(and(inArray(workItems.id, ids), isNull(workItems.deletedAt)));
  const rows: Row[] = await (lock ? q.for("update") : q);
  const lines: Line[] = await tx.select().from(workItemDeliveryLines).where(inArray(workItemDeliveryLines.workItemId, ids)).orderBy(asc(workItemDeliveryLines.createdAt));
  const transfers: Transfer[] = await tx.select().from(workItemCodificadoTransfers).where(inArray(workItemCodificadoTransfers.workItemId, ids)).orderBy(asc(workItemCodificadoTransfers.seq));
  const parents = rows.map((r) => r.parentWorkItemId).filter((x): x is string => Boolean(x));
  const incoming: Transfer[] = parents.length
    ? await tx.select().from(workItemCodificadoTransfers).where(and(inArray(workItemCodificadoTransfers.workItemId, parents), eq(workItemCodificadoTransfers.status, "ACTIVA")))
    : [];
  const marks: Array<{ workItemId: string; type: string }> = await tx
    .select({ workItemId: operationalEvents.workItemId, type: operationalEvents.type })
    .from(operationalEvents)
    .where(and(inArray(operationalEvents.workItemId, ids), inArray(operationalEvents.type, ["WORK_CLOSED", "WORK_REOPENED"])))
    .orderBy(desc(operationalEvents.createdAt));
  const aggregates: Array<{ workItemId: string }> = await tx.select({ workItemId: workItemDeliveries.workItemId }).from(workItemDeliveries).where(and(inArray(workItemDeliveries.workItemId, ids), eq(workItemDeliveries.status, "ENTREGADO")));
  return rows.map((row) => {
    const l = lines.filter((x) => x.workItemId === row.id);
    const t = transfers.filter((x) => x.workItemId === row.id);
    const own = sum(l.filter((x) => x.status === "ACTIVA"));
    const toCod = sum(t.filter((x) => x.status === "ACTIVA"));
    const received = row.parentWorkItemId ? sum(incoming.filter((x) => x.workItemId === row.parentWorkItemId)) : null;
    const finished = parseQuantity(row.finishedQty, row.unit);
    const mark = marks.find((m) => m.workItemId === row.id);
    const closed = row.operationalStatus === "entregado" || (row.operationalStatus === "completo" && mark?.type === "WORK_CLOSED");
    // Entrega histórica o sincronizada SIN renglones: no hay cantidad que respalde saldo ni faltante, y no se reabre (duplicaría unidades).
    const untracked = own <= 0 && aggregates.some((a) => a.workItemId === row.id);
    return { row, incoming: incoming.filter((x) => x.workItemId === row.parentWorkItemId), lines: l, transfers: t, own, toCod, delivered: own + toCod, received, finished, closed, untracked };
  });
}

async function load(tx: Tx, id: string, lock = false) {
  const [s] = await loadMany(tx, [id], lock);
  if (!s) throw new PlanningNotFoundError("Trabajo no encontrado.");
  return s;
}

type Loaded = Awaited<ReturnType<typeof load>>;
type Changes = Array<{ deliveryId: string }>;

async function loadChanges(tx: Tx, states: Loaded[]): Promise<Changes> {
  const ids = states.flatMap((s) => [...s.lines, ...s.transfers].map((e) => e.id));
  return ids.length ? tx.select({ deliveryId: internalDeliveryChanges.deliveryId }).from(internalDeliveryChanges).where(inArray(internalDeliveryChanges.deliveryId, ids)) : [];
}

function buildView(s: Loaded, changes: Changes, actor: PlanningActor): WorkPartialsView {
  const { row } = s;
  const unit = String(row.unit ?? "");
  const requested = parseQuantity(row.plannedQuantity, unit);
  // Lo que ya salió está necesariamente producido (no se muestra «sin dato» si hay entregas).
  const made = Math.max(s.finished ?? 0, s.delivered);
  const produced = s.finished == null && made <= 0 ? null : made;
  const real = Math.max(produced ?? 0, s.delivered);
  const base = s.received ?? produced;
  const version = (id: string) => changes.filter((c) => c.deliveryId === id).length;
  const entries: PartialEntry[] = [
    ...s.transfers.map((t: typeof workItemCodificadoTransfers.$inferSelect) => ({ id: t.id, kind: "CODIFICADO" as const, quantity: Number(t.quantity), at: t.deliveredAt.toISOString(), by: t.deliveredByName || t.deliveredBy, from: t.originSector, to: "CODIFICADO" as const, lote: t.lote, cancelled: t.status !== "ACTIVA", packingGroups: asGroups(t.packingGroups), version: version(t.id) })),
    ...s.lines.map((l: typeof workItemDeliveryLines.$inferSelect) => ({ id: l.id, kind: "PRODUCCION" as const, quantity: Number(l.quantity), at: l.createdAt.toISOString(), by: l.deliveredBy, from: String(l.sourceSector), to: "PRODUCCION" as const, lote: row.packagingLote, cancelled: l.status !== "ACTIVA", packingGroups: asGroups(l.packingGroups), version: version(l.id) })),
  ]
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
    .map((e, i) => ({ ...e, number: i + 1 }));
  const actorSector = sectorOf(actor);
  const mine = canActorDeliverItem(actorSector, row.sector);
  const published = row.status === "PUBLICADO" && row.operationalStatus !== "cancelado";
  const destinations: PartialDestination[] = isEnvasado(row.sector) && !row.parentWorkItemId && !row.viaCodificado ? ["CODIFICADO", "PRODUCCION"] : ["PRODUCCION"];
  return {
    workItemId: row.id,
    op: row.orderNumber,
    client: row.client,
    product: row.product,
    lote: row.packagingLote,
    sector: row.sector,
    unit,
    requested,
    received: s.received,
    produced,
    delivered: s.delivered,
    available: base == null ? null : Math.max(0, base - s.delivered),
    pending: s.closed ? 0 : requested == null ? null : Math.max(0, requested - real),
    excess: requested == null ? 0 : Math.max(0, real - requested),
    shortfall: s.closed && !s.untracked && requested != null ? Math.max(0, requested - real) : 0,
    closed: s.closed,
    destinations,
    canRegister: published && !s.closed && mine,
    canClose: published && !s.closed && mine && real > 0,
    canReopen: s.closed && !s.untracked && isAdmin(actorSector),
    canRegularize: published && !s.closed && isAdmin(actorSector) && row.sector === "CODIFICADO" && (row.parentWorkItemId != null || (row.viaCodificado === true && row.packagingTotalUnits != null)),
    entries,
    incoming: s.incoming.map((t: Transfer) => ({ quantity: Number(t.quantity), at: t.deliveredAt.toISOString(), packingGroups: asGroups(t.packingGroups) })),
  };
}

const canView = (actor: PlanningActor, itemSector: string) => canActorDeliverItem(sectorOf(actor), itemSector) || sectorOf(actor) === "CODIFICADO";

function assertCanView(actor: PlanningActor, itemSector: string) {
  if (canView(actor, itemSector)) return;
  throw new PlanningForbiddenError("No tenés permiso para ver las entregas de este trabajo.");
}

export async function getWorkPartials(workItemId: string, actor: PlanningActor): Promise<WorkPartialsView> {
  const db = getDb();
  const s = await load(db, norm(workItemId));
  assertCanView(actor, s.row.sector);
  return buildView(s, await loadChanges(db, [s]), actor);
}

/** Tarjetas: varios trabajos en una sola lectura. Los que el actor no puede ver (o ya no existen) se omiten. */
export async function getWorkPartialsBatch(workItemIds: string[], actor: PlanningActor): Promise<WorkPartialsView[]> {
  const db = getDb();
  const ids = [...new Set(workItemIds.map(norm).filter((id) => UUID.test(id)))].slice(0, 200);
  const states = (await loadMany(db, ids)).filter((s) => canView(actor, s.row.sector));
  const changes = await loadChanges(db, states);
  return states.map((s) => buildView(s, changes, actor));
}

export async function registerWorkPartial(
  input: { workItemId: string; quantity: number; destination: PartialDestination; idempotencyKey: string; confirmProduced?: boolean; packingGroups?: unknown; regularizeReason?: string | null; observation?: string | null },
  actor: PlanningActor
): Promise<WorkPartialsView> {
  const observation = String(input.observation ?? "").trim().slice(0, 500) || null;
  const id = norm(input.workItemId);
  const quantity = Number(input.quantity);
  if (!Number.isFinite(quantity) || quantity <= 0) throw new PlanningValidationError("La cantidad a entregar debe ser mayor que 0.");
  if (String(input.idempotencyKey ?? "").length < 8) throw new PlanningValidationError("idempotencyKey inválida.");
  // Las cajas pueden sumar menos que las unidades (sueltas), nunca más.
  const boxes = validateDeliveryPacking(input.packingGroups ?? null, quantity, { lenient: true });
  if (!boxes.ok) throw new PlanningValidationError(boxes.error);
  if (boxes.unidades > quantity + DELIVERY_EPSILON) throw new PlanningValidationError(`Las cajas suman ${formatQty(boxes.unidades)} u. y la entrega es de ${formatQty(quantity)} u.`);
  const packingGroups = boxes.groups.length ? boxes.groups : null;
  const s = await load(getDb(), id);
  if (s.closed) throw new PlanningValidationError("El trabajo está finalizado: pedí a Producción que lo reabra para seguir entregando.");
  if (input.destination === "CODIFICADO") {
    await transferToCodificadoDurable({ workItemId: id, quantity, idempotencyKey: input.idempotencyKey, confirmProduced: input.confirmProduced, packingGroups, observation }, actor);
  } else if (s.row.sector === "CODIFICADO") {
    await deliverFromCodificadoDurable({ workItemId: id, deliverQuantity: quantity, partial: true, idempotencyKey: input.idempotencyKey, deliveryPackingGroups: packingGroups, confirmProduced: input.confirmProduced, regularizeReason: input.regularizeReason, observation }, actor);
  } else {
    await deliverWorkDurable(
      { workItemId: id, codigo: null, sourceSector: s.row.sector as SectorId, plannedDeliveryDate: null, actualDeliveredAt: new Date().toISOString(), remito: null, receivedBy: null, observations: observation, partial: true, deliverQuantity: quantity, confirmProduced: input.confirmProduced, idempotencyKey: input.idempotencyKey, deliveryPackingGroups: packingGroups },
      { email: actor.email, sector: actor.sector, displayName: actor.displayName }
    );
  }
  return getWorkPartials(id, actor);
}

/**
 * Finalizar con la cantidad REAL (inferior, igual o superior a la pedida). No mueve unidades: la diferencia queda registrada y
 * no queda un pendiente ficticio. Si hay unidades realizadas/recibidas sin entregar, exige confirmarlo.
 */
export async function closeWork(input: { workItemId: string; confirmShortfall?: boolean }, actor: PlanningActor): Promise<WorkPartialsView> {
  const id = norm(input.workItemId);
  await getDb().transaction(async (tx: Tx) => {
    const s = await load(tx, id, true);
    const { row } = s;
    if (!canActorDeliverItem(sectorOf(actor), row.sector)) throw new PlanningForbiddenError("Solo el sector del trabajo, Producción o Dirección pueden finalizarlo.");
    if (s.closed) return;
    if (row.status !== "PUBLICADO" || row.operationalStatus === "cancelado") throw new PlanningValidationError("Solo se pueden finalizar trabajos publicados y vigentes.");
    const unit = String(row.unit ?? "");
    const isReceiver = s.received != null;
    const real = isReceiver ? s.own : Math.max(s.finished ?? 0, s.delivered);
    if (!(real > 0)) throw new PlanningValidationError("No hay cantidad realizada ni entregada: registrá primero el avance o una entrega.");
    const unsent = isReceiver ? s.received! - s.own : real - s.delivered;
    if (unsent > DELIVERY_EPSILON && !input.confirmShortfall) {
      throw new PlanningValidationError(`Quedan ${formatQty(unsent)} unidades sin entregar. Entregalas primero o confirmá que se finaliza sin ellas.`);
    }
    const now = new Date();
    const actorName = actor.displayName || actor.email;
    const status = s.own > DELIVERY_EPSILON ? "entregado" : "completo";
    await tx
      .update(workItems)
      .set({
        operationalStatus: status,
        finishedQty: fmtFor(unit, real),
        // Lo que este trabajo entregó como último sector es su objetivo definitivo (regla única de cierre del pedido y Portal).
        // Columnas enteras: con decimales (kg) no se escriben (la cantidad real queda en `finishedQty`).
        ...(s.own > DELIVERY_EPSILON && Number.isInteger(s.own) ? { deliverableUnits: s.own, ...(isReceiver ? { packagingTotalUnits: s.own } : {}) } : {}),
        completedAt: now,
        completedBy: actorName,
        ...(row.sector === "CODIFICADO" ? { deliveredFromCodificadoAt: now, deliveredFromCodificadoBy: actorName } : {}),
        version: Number(row.version) + 1,
        updatedAt: now,
      })
      .where(eq(workItems.id, id));
    await tx.update(workItemDeliveries).set({ deliveryComplete: true, pendingBalance: null, updatedAt: now }).where(and(eq(workItemDeliveries.workItemId, id), eq(workItemDeliveries.status, "ENTREGADO"), eq(workItemDeliveries.archived, false)));
    await tx.insert(operationalEvents).values({
      workItemId: id,
      planningWeekId: row.planningWeekId,
      type: "WORK_CLOSED",
      fromStatus: row.operationalStatus,
      toStatus: status,
      actorEmail: actor.email,
      actorSector: actor.sector,
      note: `solicitada=${row.plannedQuantity ?? "s/d"} | real=${formatQty(real)} | entregada=${formatQty(s.delivered)} | sin entregar=${formatQty(Math.max(0, unsent))}${row.deliverableUnits != null ? ` | embalado_previo=${row.deliverableUnits}` : ""}`,
    });
    await closePedidoIfAllDelivered(tx, row, { email: actor.email, sector: actor.sector, displayName: actorName });
  });
  return getWorkPartials(id, actor);
}

/** Reapertura autorizada y trazable: conserva todos los parciales y permite seguir sumando. */
export async function reopenWork(input: { workItemId: string; reason: string }, actor: PlanningActor): Promise<WorkPartialsView> {
  if (!isAdmin(sectorOf(actor))) throw new PlanningForbiddenError("Solo Producción o Dirección pueden reabrir un trabajo finalizado.");
  const reason = String(input.reason ?? "").trim();
  if (!reason) throw new PlanningValidationError("Indicá el motivo de la reapertura.");
  const id = norm(input.workItemId);
  await getDb().transaction(async (tx: Tx) => {
    const s = await load(tx, id, true);
    if (!s.closed) return;
    if (s.untracked) throw new PlanningValidationError("Este trabajo tiene una entrega histórica sin detalle por parciales: corregila desde Entregados.");
    const [last] = await tx.select({ note: operationalEvents.note }).from(operationalEvents).where(and(eq(operationalEvents.workItemId, id), eq(operationalEvents.type, "WORK_CLOSED"))).orderBy(desc(operationalEvents.createdAt)).limit(1);
    const previous = /embalado_previo=(\d+)/.exec(last?.note ?? "")?.[1];
    const now = new Date();
    await tx
      .update(workItems)
      .set({ operationalStatus: "en_curso", completedAt: null, completedBy: null, deliveredFromCodificadoAt: null, deliveredFromCodificadoBy: null, deliverableUnits: previous ? Number(previous) : null, ...(s.received != null ? { packagingTotalUnits: Math.round(s.received) } : {}), version: Number(s.row.version) + 1, updatedAt: now })
      .where(eq(workItems.id, id));
    await tx.update(workItemDeliveries).set({ deliveryComplete: false, updatedAt: now }).where(and(eq(workItemDeliveries.workItemId, id), eq(workItemDeliveries.status, "ENTREGADO"), eq(workItemDeliveries.archived, false)));
    await tx.insert(operationalEvents).values({ workItemId: id, planningWeekId: s.row.planningWeekId, type: "WORK_REOPENED", fromStatus: s.row.operationalStatus, toStatus: "en_curso", actorEmail: actor.email, actorSector: actor.sector, note: reason.slice(0, 500) });
    await reopenPedidoIfNotAllDelivered(tx, id, { email: actor.email, sector: actor.sector, displayName: actor.displayName || actor.email });
  });
  return getWorkPartials(id, actor);
}
