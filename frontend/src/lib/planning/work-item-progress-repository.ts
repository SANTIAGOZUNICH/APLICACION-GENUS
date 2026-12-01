import { syncWorkItemLinesSafe } from "@/lib/cajas-genus/service";
import "server-only";

import { resolveManualLoteLinkPatch } from "@/lib/asignacion-lotes/lote-link";
import { loadResolvedPackingByLine } from "@/lib/remitos/delivery-packing-resolve";
import { and, desc, eq, inArray, isNotNull, isNull, like, ne, or, sql } from "drizzle-orm";
import { getDb, remitoLineLockKey } from "@/lib/db/client";
import { operationalEvents, operationalOrders, productionPedidos, productionPedidoStatusEvents, workItemDeliveries, workItemDeliveryLines, workItems } from "@/lib/db/schema";
import type { SectorId } from "@/types/operational/sector";
import {
  canActOnWorkItemSector,
  WORK_PROGRESS_DENIED_MESSAGE,
} from "@/features/os/operational/lib/work-progress-rbac";
import { OrdersForbiddenError } from "@/lib/orders/types";
import { PlanningValidationError } from "@/lib/planning/types";
import { canRequestRework } from "@/features/os/operational/lib/rework-flow";
import { isWorkItemReschedulable } from "@/features/os/operational/lib/work-transfer-labels";
import { resolveDirectCompletePackedUnits, type PackingGroup } from "@/lib/remitos/packing-math";
import { isIntegerUnit, parseArDecimal, parseArInteger } from "@/lib/utils/ar-number-parsing";
import { normalizeOaOrderNumber } from "@/lib/planning/oa-assign-helpers";
import { loadWorkItemOperationalData } from "@/lib/planning/work-item-operational-data";
import {
  recordDeliveryInTx,
  reopenPedidoIfNotAllDelivered,
  type DeliveryActor,
  type DeliveryCompletion,
  type RecordDeliveryResult,
} from "@/lib/planning/circuit/delivery-core";
import { primaryOfSyncObs, syncObsMark } from "@/lib/planning/circuit/delivery-group";
import { emitCircuitNotification } from "@/lib/planning/circuit/circuit-notifications";
import { emitBillingForDelivery } from "@/lib/notifications/billing-notifications";
import { emitObservationForDelivery } from "@/lib/notifications/observation-notifications";
import { loadRemittanceByLine, remittedEditProblem } from "@/lib/remitos/delivery-remittance";
import {
  computeLoteIdentityKey,
  computeProductIdentityKey,
  isCompleteOrderStatus,
} from "@/lib/planning/order-identity";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tx = any;

/**
 * Fuente de verdad durable del avance operativo (0023) — reemplaza el overlay
 * en memoria de server-operational-state.ts para work items nativos (Neon).
 * Cada mutación escribe directo a Postgres; no hay estado intermedio en RAM.
 */

const NATIVE_PREFIX = "native:";

export function nativeIdFromItemId(itemId: string): string | null {
  if (!itemId.startsWith(NATIVE_PREFIX)) return null;
  const raw = itemId.slice(NATIVE_PREFIX.length);
  return raw.length > 0 ? raw : null;
}

export interface SaveProgressInput {
  finishedQty: string;
  observation: string;
  updatedBy: string;
  sector?: SectorId;
  /**
   * "Fill-once": Envasado/Codificado pueden completar Lote/VTO acá SOLO si
   * Producción los dejó vacíos. Si ya existe un valor, saveWorkProgressDurable
   * lo preserva tal cual y este campo se ignora en silencio — nunca hay
   * sobreescritura desde acá. Para corregir un valor ya cargado, el único
   * camino sigue siendo updateWorkItemLoteVtoDurable (Producción, con motivo
   * auditado).
   */
  packagingLote?: string | null;
  /** ver packagingLote. */
  packagingVto?: string | null;
  packagingTotalUnits?: number | null;
  packingGroups?: Array<{ cajas: number; unidadesPorCaja: number }> | null;
  packingMismatchObservation?: string | null;
  /** Unidades producidas pero no entregables (PARTE A). null = no informado. */
  sampleUnits?: number | null;
}

const KEEP_STATUS_ON_PROGRESS: ReadonlySet<string> = new Set([
  "revision",
  "entregado",
  "cancelado",
]);

/**
 * @param actorSector Sector autenticado del actor (server-resolved, nunca el
 * `body.sector` que manda el cliente) — debe coincidir con el sector actual
 * del work item o ser PRODUCCION/DIRECCION. Ver work-progress-rbac.ts.
 */
export async function saveWorkProgressDurable(
  id: string,
  input: SaveProgressInput,
  actorSector: SectorId | string
) {
  const db = getDb();
  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select({
        operationalStatus: workItems.operationalStatus,
        sector: workItems.sector,
        planningWeekId: workItems.planningWeekId,
        packagingLote: workItems.packagingLote,
        packagingVto: workItems.packagingVto,
      })
      .from(workItems)
      .where(eq(workItems.id, id))
      .limit(1);
    if (!existing) throw new Error("Work item no encontrado.");
    if (!canActOnWorkItemSector(actorSector, existing.sector)) {
      throw new OrdersForbiddenError(WORK_PROGRESS_DENIED_MESSAGE);
    }

    const nextStatus = KEEP_STATUS_ON_PROGRESS.has(existing.operationalStatus)
      ? existing.operationalStatus
      : "en_curso";

    const patch: Partial<typeof workItems.$inferInsert> = {
      operationalStatus: nextStatus,
      finishedQty: input.finishedQty.trim(),
      operationalObservation: input.observation.trim(),
      progressUpdatedAt: new Date(),
      progressUpdatedBy: input.updatedBy,
      updatedAt: new Date(),
    };
    if (input.packagingTotalUnits !== undefined)
      patch.packagingTotalUnits = input.packagingTotalUnits;
    if (input.packingGroups !== undefined) patch.packingGroups = input.packingGroups;
    if (input.packingMismatchObservation !== undefined)
      patch.packingMismatchObservation = input.packingMismatchObservation;
    if (input.sampleUnits !== undefined) patch.sampleUnits = input.sampleUnits;

    // Lote/VTO "fill-once": si Producción ya cargó un valor, se preserva tal
    // cual acá — jamás se sobreescribe desde Envasado/Codificado (para
    // corregir un valor existente, ver updateWorkItemLoteVtoDurable). Si
    // está vacío, Envasado/Codificado puede completarlo — se persiste de
    // inmediato en el MISMO work item, no en una copia paralela.
    const filledLote =
      !existing.packagingLote && input.packagingLote?.trim()
        ? input.packagingLote.trim()
        : null;
    const filledVto =
      !existing.packagingVto && input.packagingVto?.trim() ? input.packagingVto.trim() : null;
    if (filledLote) patch.packagingLote = filledLote;
    if (filledVto) patch.packagingVto = filledVto;

    const [row] = await tx.update(workItems).set(patch).where(eq(workItems.id, id)).returning();
    if (!row) throw new Error("No se pudo guardar el avance.");

    if (filledLote || filledVto) {
      await tx.insert(operationalEvents).values({
        workItemId: id,
        planningWeekId: existing.planningWeekId,
        type: "LOTE_VTO_FILLED",
        fromStatus: JSON.stringify({
          lote: existing.packagingLote ?? null,
          vto: existing.packagingVto ?? null,
        }),
        toStatus: JSON.stringify({
          lote: row.packagingLote ?? null,
          vto: row.packagingVto ?? null,
        }),
        actorEmail: input.updatedBy,
        actorSector: String(actorSector),
        note: "Completado por Envasado/Codificado — Producción no lo había cargado.",
      });
    }

    return row;
  });
}

/**
 * Re-resuelve la OA/OE vinculada cuando Producción edita el producto y/o el
 * lote de un WorkItem YA asignado y originado desde un Pedido (identidad
 * funcional PEDIDO+PRODUCTO+LOTE — ver order-identity.ts). Es la contraparte,
 * en edición, de la resolución que ensureOaForAssignment/ensureOeForAssignment
 * hacen al asignar por primera vez:
 *
 *  1. Si la identidad (producto+lote) no cambió realmente (ej. el texto
 *     cambió pero normaliza igual), no hace nada.
 *  2. Si ya existe otra OA/OE activa para la nueva identidad, reengancha
 *     este WorkItem a ESA orden (nunca duplica).
 *  3. Si no existe ninguna y la OA/OE actual es EXCLUSIVA de este WorkItem
 *     (ningún otro WorkItem activo comparte order_id) y no está COMPLETA,
 *     se renombra en el lugar — evita generar un número nuevo para lo que
 *     sigue siendo, físicamente, la misma orden.
 *  4. Si la OA/OE está compartida con otro WorkItem activo, o ya está
 *     COMPLETA, es una situación ambigua: NUNCA se resuelve en silencio —
 *     se rechaza con un mensaje accionable (corrección manual vía
 *     updateWorkItemOrderRefDurable).
 *
 * Devuelve `null` cuando no hay OA/OE vinculada, el WorkItem no viene de un
 * Pedido, o la identidad no cambió (nada para re-resolver).
 */
async function reresolveOrderIdentityOnEdit(
  tx: Tx,
  params: {
    workItemId: string;
    pedidoId: string;
    orderId: string;
    sector: string;
    client: string;
    product: string;
    lot: string | null;
    actorEmail: string;
  }
): Promise<{ orderId: string; orderNumber: string } | null> {
  const type = params.sector === "ELABORACION" ? "OE" : "OA";
  const productIdentityKey = computeProductIdentityKey(params.product, null);
  const loteIdentityKey = computeLoteIdentityKey(null, params.lot);

  const [current] = await tx
    .select({
      id: operationalOrders.id,
      orderNumber: operationalOrders.orderNumber,
      status: operationalOrders.status,
      productIdentityKey: operationalOrders.productIdentityKey,
      loteIdentityKey: operationalOrders.loteIdentityKey,
    })
    .from(operationalOrders)
    .where(eq(operationalOrders.id, params.orderId))
    .limit(1);
  // Sin orden encontrada (no debería pasar): no bloquea la corrección de
  // lote/producto en sí, solo no hay nada que re-resolver acá.
  if (!current) return null;

  if (
    current.productIdentityKey === productIdentityKey &&
    current.loteIdentityKey === loteIdentityKey
  ) {
    return null;
  }

  const [match] = await tx
    .select({
      id: operationalOrders.id,
      orderNumber: operationalOrders.orderNumber,
      linkedWorkItemId: operationalOrders.linkedWorkItemId,
    })
    .from(operationalOrders)
    .where(
      and(
        eq(operationalOrders.type, type),
        eq(operationalOrders.pedidoId, params.pedidoId),
        productIdentityKey === null
          ? isNull(operationalOrders.productIdentityKey)
          : eq(operationalOrders.productIdentityKey, productIdentityKey),
        loteIdentityKey === null
          ? isNull(operationalOrders.loteIdentityKey)
          : eq(operationalOrders.loteIdentityKey, loteIdentityKey),
        isNull(operationalOrders.deletedAt),
        ne(operationalOrders.id, params.orderId)
      )
    )
    .limit(1);

  if (match) {
    if (!match.linkedWorkItemId) {
      await tx
        .update(operationalOrders)
        .set({
          linkedWorkItemId: params.workItemId,
          updatedBy: params.actorEmail,
          updatedAt: new Date(),
          version: sql`${operationalOrders.version} + 1`,
        })
        .where(
          and(eq(operationalOrders.id, match.id), isNull(operationalOrders.linkedWorkItemId))
        );
    }
    return { orderId: match.id, orderNumber: match.orderNumber };
  }

  const siblings = await tx
    .select({ id: workItems.id })
    .from(workItems)
    .where(
      and(
        eq(workItems.orderId, params.orderId),
        ne(workItems.id, params.workItemId),
        isNull(workItems.deletedAt)
      )
    )
    .limit(1);
  if (siblings.length > 0) {
    throw new PlanningValidationError(
      `Esta ${type} está compartida con otro trabajo que todavía tiene la identidad anterior — no se puede renombrar automáticamente. Corregí manualmente la ${type} vinculada a este trabajo (con motivo auditado).`
    );
  }

  if (isCompleteOrderStatus(current.status)) {
    throw new PlanningValidationError(
      `Esta ${type} ya está COMPLETA — no se puede modificar su identidad automáticamente. Corregí manualmente la ${type} vinculada a este trabajo.`
    );
  }

  await tx
    .update(operationalOrders)
    .set({
      product: params.product,
      client: params.client,
      lot: params.lot ?? "",
      productIdentityKey,
      loteIdentityKey,
      updatedBy: params.actorEmail,
      updatedAt: new Date(),
      version: sql`${operationalOrders.version} + 1`,
    })
    .where(eq(operationalOrders.id, params.orderId));

  return { orderId: params.orderId, orderNumber: current.orderNumber };
}

export interface UpdateLoteVtoInput {
  packagingLote?: string | null;
  packagingVto?: string | null;
  reason: string;
  updatedBy: string;
  updatedBySector: SectorId | string;
  /** Ver UpdateWorkItemPlanningInput#expectedVersion. */
  expectedVersion?: number;
  /** Registro de Asignación de Lotes elegido por Producción (debe tener el lote indicado). */
  asignacionLoteId?: string | null;
}

/**
 * Corrección de Lote/VTO por Producción (PARTE A — fuente única). Envasado/
 * Codificado nunca llaman esto; solo lo expone la ruta gateada a PRODUCCION.
 * Cada corrección queda auditada en operational_events con valor anterior,
 * nuevo, actor y motivo — todos los sectores leen el mismo valor tras esto.
 */
export async function updateWorkItemLoteVtoDurable(id: string, input: UpdateLoteVtoInput) {
  const reason = input.reason?.trim();
  if (!reason) {
    throw new Error("El motivo es obligatorio para corregir Lote/VTO.");
  }
  const nextLote =
    input.packagingLote !== undefined ? input.packagingLote?.trim() || null : undefined;
  const nextVto =
    input.packagingVto !== undefined ? input.packagingVto?.trim() || null : undefined;
  if (nextLote === undefined && nextVto === undefined) {
    throw new Error("No hay cambios de Lote/VTO para guardar.");
  }

  const db = getDb();
  const updated = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select({
        packagingLote: workItems.packagingLote,
        packagingVto: workItems.packagingVto,
        planningWeekId: workItems.planningWeekId,
        version: workItems.version,
        productionPedidoId: workItems.productionPedidoId,
        orderId: workItems.orderId,
        sector: workItems.sector,
        client: workItems.client,
        product: workItems.product,
        asignacionLoteId: workItems.asignacionLoteId,
      })
      .from(workItems)
      .where(eq(workItems.id, id))
      .limit(1);
    if (!existing) throw new Error("Work item no encontrado.");
    assertVersionMatches(existing.version, input.expectedVersion);

    if (
      (nextLote === undefined || nextLote === existing.packagingLote) &&
      (nextVto === undefined || nextVto === existing.packagingVto)
    ) {
      throw new Error("El valor indicado es igual al actual — no hay corrección para aplicar.");
    }

    const patch: Partial<typeof workItems.$inferInsert> = {
      updatedAt: new Date(),
      version: existing.version + 1,
    };
    if (nextLote !== undefined) patch.packagingLote = nextLote;
    if (nextVto !== undefined) patch.packagingVto = nextVto;

    // Vínculo con Asignación de Lotes: una corrección manual del lote lo re-resuelve (vincula / desvincula) en vez de dejar
    // un vínculo viejo que luego pisaría la decisión manual, o un trabajo sin vincular aunque el lote ya exista.
    let linkNote: string | null = null;
    if (nextLote !== undefined && nextLote !== existing.packagingLote) {
      const link = await resolveManualLoteLinkPatch(tx, existing, nextLote, input.updatedBy, input.asignacionLoteId);
      if (link.patch) Object.assign(patch, link.patch);
      linkNote = link.note;
    }
    // VTO corregido a mano en un trabajo que sigue vinculado: es una decisión manual; la sincronización posterior desde
    // Asignación de Lotes no la reemplaza en silencio (queda como conflicto para revisar).
    if (nextVto !== undefined && nextVto !== existing.packagingVto && (patch.asignacionLoteId ?? existing.asignacionLoteId) && patch.loteLinkMethod === undefined) {
      patch.loteLinkMethod = "MANUAL_VTO";
    }

    // Identidad OA/OE = PEDIDO+PRODUCTO+LOTE (ver order-identity.ts): si el
    // lote efectivamente cambió y este trabajo viene de un Pedido con OA/OE
    // ya vinculada, re-resuelve esa vinculación para la nueva identidad
    // (reusar existente / renombrar en el lugar si es segura / rechazar si
    // es ambiguo) — nunca deja la OA/OE apuntando al lote viejo.
    let reresolvedOrder: { orderId: string; orderNumber: string } | null = null;
    if (nextLote !== undefined && existing.productionPedidoId && existing.orderId) {
      reresolvedOrder = await reresolveOrderIdentityOnEdit(tx, {
        workItemId: id,
        pedidoId: existing.productionPedidoId,
        orderId: existing.orderId,
        sector: existing.sector,
        client: existing.client,
        product: existing.product,
        lot: nextLote,
        actorEmail: input.updatedBy,
      });
      if (reresolvedOrder) {
        patch.orderId = reresolvedOrder.orderId;
        patch.orderNumber = reresolvedOrder.orderNumber;
      }
    }

    const [row] = await tx.update(workItems).set(patch).where(eq(workItems.id, id)).returning();
    if (!row) throw new Error("No se pudo actualizar Lote/VTO.");

    await tx.insert(operationalEvents).values({
      workItemId: id,
      planningWeekId: existing.planningWeekId,
      type: "LOTE_VTO_CORRECTED",
      fromStatus: JSON.stringify({
        lote: existing.packagingLote ?? null,
        vto: existing.packagingVto ?? null,
      }),
      toStatus: JSON.stringify({
        lote: row.packagingLote ?? null,
        vto: row.packagingVto ?? null,
      }),
      actorEmail: input.updatedBy,
      actorSector: String(input.updatedBySector),
      note: linkNote ? `${reason} · ${linkNote}` : reason,
    });

    if (reresolvedOrder) {
      await tx.insert(operationalEvents).values({
        workItemId: id,
        planningWeekId: existing.planningWeekId,
        type: "ORDER_IDENTITY_RERESOLVED",
        fromStatus: JSON.stringify({ orderId: existing.orderId }),
        toStatus: JSON.stringify({
          orderId: reresolvedOrder.orderId,
          orderNumber: reresolvedOrder.orderNumber,
        }),
        actorEmail: input.updatedBy,
        actorSector: String(input.updatedBySector),
        note: `Re-resuelto por cambio de lote (${reason})`,
      });
    }

    return row;
  });
  // OE automática: si el trabajo es de Elaboración y la elaboración no empezó, la OE vinculada se actualiza
  // (fórmula, cantidad, lote). Ya empezada, no se reemplaza nada sin la acción explícita.
  if (String(updated.sector) === "ELABORACION" && updated.orderId) {
    const { prepareOeAfterWorkChange } = await import("@/lib/planning/oe-auto-prep");
    await prepareOeAfterWorkChange(
      updated.orderId,
      { email: input.updatedBy, sector: String(input.updatedBySector) },
      `Corrección del lote del trabajo: ${reason}`
    );
  }
  return updated;
}

export interface UpdateOrderRefInput {
  /** Número de OE (Elaboración) u OA (resto) — debe existir ya, nunca se auto-crea acá. */
  orderNumberRaw: string;
  reason: string;
  updatedBy: string;
  updatedBySector: SectorId | string;
}

/**
 * Corrección de la OA/OE vinculada a un trabajo ya asignado (PARTE B). A
 * diferencia de ensureOaForAssignment (asignación inicial), esta función
 * NUNCA crea una orden nueva — exige que la OA/OE de destino ya exista,
 * para no generar documentos legales nuevos desde un flujo de edición.
 * Mantiene "1 trabajo = 1 OA": desvincula la orden anterior (si había) y
 * vincula la nueva de forma atómica, con el mismo guard de carrera
 * (WHERE linkedWorkItemId IS NULL) que usa la asignación inicial.
 */
export async function updateWorkItemOrderRefDurable(id: string, input: UpdateOrderRefInput) {
  const reason = input.reason?.trim();
  if (!reason) {
    throw new PlanningValidationError("El motivo es obligatorio para corregir la OA/OE.");
  }

  const db = getDb();
  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select({
        sector: workItems.sector,
        orderId: workItems.orderId,
        orderNumber: workItems.orderNumber,
        planningWeekId: workItems.planningWeekId,
      })
      .from(workItems)
      .where(eq(workItems.id, id))
      .limit(1);
    if (!existing) throw new Error("Work item no encontrado.");

    const isElaboracion = existing.sector === "ELABORACION";
    const normalized = isElaboracion
      ? input.orderNumberRaw.trim().toUpperCase().replace(/\s+/g, "")
      : normalizeOaOrderNumber(input.orderNumberRaw);
    if (!normalized) {
      throw new PlanningValidationError(
        isElaboracion ? "Indicá el número de OE." : "Número de OA inválido."
      );
    }
    if (normalized === existing.orderNumber) {
      throw new Error("El número indicado es igual al actual — no hay corrección para aplicar.");
    }

    const [target] = await tx
      .select({
        id: operationalOrders.id,
        orderNumber: operationalOrders.orderNumber,
        type: operationalOrders.type,
        linkedWorkItemId: operationalOrders.linkedWorkItemId,
        deletedAt: operationalOrders.deletedAt,
      })
      .from(operationalOrders)
      .where(eq(operationalOrders.orderNumber, normalized))
      .limit(1);
    if (!target) {
      throw new PlanningValidationError(
        `No se encontró la ${isElaboracion ? "OE" : "OA"} ${normalized}. Debe existir antes de vincularla — esta corrección no crea órdenes nuevas.`
      );
    }
    if (isElaboracion && target.deletedAt) {
      throw new PlanningValidationError(`La ${normalized} fue eliminada: no se puede vincular a un trabajo.`);
    }
    const expectedType = isElaboracion ? "OE" : "OA";
    if (target.type !== expectedType) {
      throw new PlanningValidationError(`La referencia debe ser una ${expectedType}.`);
    }
    if (target.linkedWorkItemId && target.linkedWorkItemId !== id) {
      throw new Error(
        "Conflicto: esta orden ya tiene un trabajo asignado. Cada trabajo requiere su propia OA/OE."
      );
    }

    if (existing.orderId && existing.orderId !== target.id) {
      await tx
        .update(operationalOrders)
        .set({ linkedWorkItemId: null, updatedAt: new Date(), version: sql`${operationalOrders.version} + 1` })
        .where(
          and(eq(operationalOrders.id, existing.orderId), eq(operationalOrders.linkedWorkItemId, id))
        );
    }

    const [linked] = await tx
      .update(operationalOrders)
      .set({
        linkedWorkItemId: id,
        updatedBy: input.updatedBy,
        updatedAt: new Date(),
        version: sql`${operationalOrders.version} + 1`,
      })
      .where(
        and(
          eq(operationalOrders.id, target.id),
          sql`(${operationalOrders.linkedWorkItemId} IS NULL OR ${operationalOrders.linkedWorkItemId} = ${id})`
        )
      )
      .returning({ id: operationalOrders.id });
    if (!linked) {
      throw new Error(
        "Conflicto: esta orden ya tiene un trabajo asignado. Cada trabajo requiere su propia OA/OE. Reintentá."
      );
    }

    const [row] = await tx
      .update(workItems)
      .set({ orderId: target.id, orderNumber: target.orderNumber, updatedAt: new Date() })
      .where(eq(workItems.id, id))
      .returning();
    if (!row) throw new Error("No se pudo actualizar la referencia de OA/OE.");

    await tx.insert(operationalEvents).values({
      workItemId: id,
      planningWeekId: existing.planningWeekId,
      type: "ORDER_REF_CORRECTED",
      fromStatus: JSON.stringify({ orderNumber: existing.orderNumber ?? null }),
      toStatus: JSON.stringify({ orderNumber: target.orderNumber }),
      actorEmail: input.updatedBy,
      actorSector: String(input.updatedBySector),
      note: reason,
    });

    return row;
  });
}

export interface OrderQuantityTotal {
  orderId: string;
  /** Suma de plannedQuantity de todos los WorkItems activos vinculados a esta OA/OE. */
  total: number;
  /** Cantidad de WorkItems activos que aportan al total (para distinguir "500" de un solo trabajo vs. varios). */
  workItemCount: number;
  /** Unidad del primer WorkItem encontrado — se asume homogénea dentro de una misma OA/OE (mismo Pedido+Producto+Lote). */
  unit: string | null;
}

/**
 * Total real de una OA/OE compartida entre varios WorkItems (sección 8:
 * "cantidades") — SIEMPRE derivado en el momento vía SUM(plannedQuantity),
 * nunca un contador guardado. `operational_orders` no incrementa ningún
 * campo de cantidad al reusar/vincular (ver ensureOaForAssignment/
 * ensureOeForAssignment — el `content`/formData de la OA se fija solo al
 * crearla), así que no hay ningún valor que pueda quedar doble-contado por
 * un reintento o una edición: leer esto de nuevo siempre da el total
 * correcto sin importar cuántas veces se haya reasignado/editado un
 * WorkItem de este grupo.
 */
export async function getOrderQuantityTotalDurable(orderId: string): Promise<OrderQuantityTotal> {
  const db = getDb();
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({
        plannedQuantity: workItems.plannedQuantity,
        unit: workItems.unit,
      })
      .from(workItems)
      .where(and(eq(workItems.orderId, orderId), isNull(workItems.deletedAt)));

    let total = 0;
    let unit: string | null = null;
    for (const row of rows as Array<{ plannedQuantity: string; unit: string }>) {
      if (unit === null) unit = row.unit;
      const parsed = isIntegerUnit(row.unit)
        ? parseArInteger(row.plannedQuantity)
        : parseArDecimal(row.plannedQuantity);
      if (parsed.ok && parsed.value !== null) total += parsed.value;
    }

    return { orderId, total, workItemCount: rows.length, unit };
  });
}

export interface UpdateWorkItemPlanningInput {
  client?: string | null;
  product?: string | null;
  plannedQuantity?: string | null;
  unit?: string | null;
  deliveryDate?: string | null;
  /** Fecha de producción — debe mantenerse dentro de la semana ya publicada. */
  plannedDate?: string | null;
  notes?: string | null;
  reason?: string | null;
  updatedBy: string;
  updatedBySector: SectorId | string;
  /**
   * Concurrencia optimista (pedido de edición/eliminación de trabajos):
   * versión que el cliente tenía cargada al abrir el formulario. Si no
   * coincide con la versión real leída fresca dentro de esta misma
   * transacción, se rechaza — nunca se pisa un cambio ajeno más reciente.
   * `undefined` (compatibilidad con callers existentes que todavía no la
   * envían) desactiva el chequeo, igual que antes de este campo.
   */
  expectedVersion?: number;
}

/**
 * Concurrencia optimista compartida por las mutaciones de WorkItem — nunca
 * pisa en silencio un cambio hecho por otra pantalla mientras la actual
 * seguía abierta. El mensaje contiene "conflicto" a propósito: el catch-all
 * de la ruta (`/restaur|conflict|cancelado|aprobad|rechazad/i`) ya mapea
 * cualquier error con esa palabra a HTTP 409, así que no hace falta un tipo
 * de error nuevo ni tocar el mapeo de la ruta.
 */
function assertVersionMatches(currentVersion: number, expectedVersion: number | undefined): void {
  if (expectedVersion === undefined) return;
  if (expectedVersion !== currentVersion) {
    throw new PlanningValidationError(
      "Este trabajo fue modificado mientras lo estabas editando (conflicto de versión) — actualizá y revisá antes de guardar."
    );
  }
}

const PLANNING_EDITABLE_KEYS = [
  "client",
  "product",
  "plannedQuantity",
  "unit",
  "deliveryDate",
  "notes",
] as const;

/**
 * Edición de campos de planificación por Producción sobre un trabajo ya
 * asignado (product/client/cantidad/fecha de entrega/observaciones). Toca
 * SOLO estas columnas — nunca finishedQty, packingGroups, sampleUnits,
 * deliverableUnits, operationalStatus, ni ningún campo de Codificado/
 * Calidad, así que no puede pisar avance ya informado por otro sector.
 * Lote/VTO siguen su propio mecanismo (updateWorkItemLoteVtoDurable) — no
 * se duplican acá. El caller (ruta) ya validó que el actor es PRODUCCION.
 */
export async function updateWorkItemPlanningDurable(
  id: string,
  input: UpdateWorkItemPlanningInput
) {
  const db = getDb();
  const updated = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select({
        client: workItems.client,
        product: workItems.product,
        plannedQuantity: workItems.plannedQuantity,
        unit: workItems.unit,
        deliveryDate: workItems.deliveryDate,
        notes: workItems.notes,
        planningWeekId: workItems.planningWeekId,
        plannedDate: workItems.plannedDate,
        plannedDateTo: workItems.plannedDateTo,
        version: workItems.version,
        productionPedidoId: workItems.productionPedidoId,
        orderId: workItems.orderId,
        sector: workItems.sector,
        packagingLote: workItems.packagingLote,
      })
      .from(workItems)
      .where(eq(workItems.id, id))
      .limit(1);
    if (!existing) throw new Error("Work item no encontrado.");
    assertVersionMatches(existing.version, input.expectedVersion);

    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    const patch: Partial<typeof workItems.$inferInsert> = {
      updatedAt: new Date(),
      version: existing.version + 1,
    };

    if (input.plannedDate !== undefined) {
      const nextDate = input.plannedDate?.trim() || null;
      if (!nextDate || !/^\d{4}-\d{2}-\d{2}$/.test(nextDate)) {
        throw new PlanningValidationError("Fecha de producción inválida.");
      }
      // Sin restricción de semana: Producción mueve el trabajo a cualquier día (otra semana o mes). Las vistas
      // Semana/Día lo ubican por su fecha (no por la semana de planificación de origen).
      const currentFrom = existing.plannedDate ? String(existing.plannedDate) : null; // null = sin fecha asignada
      const currentTo = existing.plannedDateTo ? String(existing.plannedDateTo) : currentFrom;
      if (nextDate !== currentFrom || nextDate !== currentTo) {
        before.plannedDate = currentFrom;
        before.plannedDateTo = existing.plannedDateTo ?? null;
        after.plannedDate = nextDate;
        after.plannedDateTo = null;
        patch.plannedDate = nextDate;
        patch.plannedDateTo = null;
      }
    }

    for (const key of PLANNING_EDITABLE_KEYS) {
      const incoming = input[key];
      if (incoming === undefined) continue;
      const nextValue =
        key === "deliveryDate"
          ? incoming?.trim() || null
          : typeof incoming === "string"
            ? incoming.trim() || null
            : incoming;
      const currentValue = existing[key];
      if (nextValue === currentValue) continue;
      before[key] = currentValue ?? null;
      after[key] = nextValue ?? null;
      (patch as Record<string, unknown>)[key] = nextValue;
    }

    if (Object.keys(after).length === 0) {
      throw new Error("No hay cambios para guardar.");
    }

    // Identidad OA/OE = PEDIDO+PRODUCTO+LOTE (ver order-identity.ts): si el
    // producto efectivamente cambió y este trabajo viene de un Pedido con
    // OA/OE ya vinculada, re-resuelve esa vinculación con el producto nuevo
    // (mismo mecanismo que el cambio de lote en updateWorkItemLoteVtoDurable).
    let reresolvedOrder: { orderId: string; orderNumber: string } | null = null;
    if ("product" in after && existing.productionPedidoId && existing.orderId) {
      reresolvedOrder = await reresolveOrderIdentityOnEdit(tx, {
        workItemId: id,
        pedidoId: existing.productionPedidoId,
        orderId: existing.orderId,
        sector: existing.sector,
        client: (after.client as string | null) ?? existing.client,
        product: after.product as string,
        lot: existing.packagingLote,
        actorEmail: input.updatedBy,
      });
      if (reresolvedOrder) {
        patch.orderId = reresolvedOrder.orderId;
        patch.orderNumber = reresolvedOrder.orderNumber;
      }
    }

    const [row] = await tx.update(workItems).set(patch).where(eq(workItems.id, id)).returning();
    if (!row) throw new Error("No se pudo actualizar el trabajo.");

    await tx.insert(operationalEvents).values({
      workItemId: id,
      planningWeekId: existing.planningWeekId,
      type: "PLANNING_FIELDS_CORRECTED",
      fromStatus: JSON.stringify(before),
      toStatus: JSON.stringify(after),
      actorEmail: input.updatedBy,
      actorSector: String(input.updatedBySector),
      note: input.reason?.trim() || null,
    });

    if (reresolvedOrder) {
      await tx.insert(operationalEvents).values({
        workItemId: id,
        planningWeekId: existing.planningWeekId,
        type: "ORDER_IDENTITY_RERESOLVED",
        fromStatus: JSON.stringify({ orderId: existing.orderId }),
        toStatus: JSON.stringify({
          orderId: reresolvedOrder.orderId,
          orderNumber: reresolvedOrder.orderNumber,
        }),
        actorEmail: input.updatedBy,
        actorSector: String(input.updatedBySector),
        note: `Re-resuelto por cambio de producto (${input.reason?.trim() || "sin motivo"})`,
      });
    }

    return row;
  });
  // OE automática: si el trabajo es de Elaboración y la elaboración no empezó, la OE vinculada se actualiza
  // (fórmula, cantidad, lote). Ya empezada, no se reemplaza nada sin la acción explícita.
  if (String(updated.sector) === "ELABORACION" && updated.orderId) {
    const { prepareOeAfterWorkChange } = await import("@/lib/planning/oe-auto-prep");
    await prepareOeAfterWorkChange(
      updated.orderId,
      { email: input.updatedBy, sector: String(input.updatedBySector) },
      `Corrección del trabajo${input.reason?.trim() ? `: ${input.reason.trim()}` : ""}`
    );
  }
  return updated;
}

export interface UpdateWorkItemAssigneeInput {
  /** Elaboración: responsable (Cristian / Nicolás). Envasado: línea (Línea 1–4 Masivo, 1–2 Premium). */
  assignee: string;
  updatedBy: string;
  updatedBySector: SectorId | string;
  /** OBLIGATORIA: nunca se pisa un cambio ajeno (a diferencia del arrastre del tablero). */
  expectedVersion: number;
  reason?: string | null;
}

/**
 * Cambia el responsable (Elaboración) o la línea (Envasado) de un trabajo — edición de planificación de Producción
 * desde «Mi trabajo». Misma transacción que el resto de las correcciones: versión obligatoria, la combinación
 * sector/línea/responsable se valida igual que al asignar (y la base la vuelve a exigir con su CHECK), y queda en
 * operational_events. No toca avance, estado ni Calidad. Codificado no tiene responsable/línea editable.
 */
export async function updateWorkItemAssigneeDurable(id: string, input: UpdateWorkItemAssigneeInput) {
  const { assertSectorAssignment } = await import("@/lib/planning/validators");
  const db = getDb();
  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ sector: workItems.sector, line: workItems.line, branchOwner: workItems.branchOwner, version: workItems.version, planningWeekId: workItems.planningWeekId, deletedAt: workItems.deletedAt })
      .from(workItems)
      .where(eq(workItems.id, id))
      .limit(1);
    if (!existing) throw new Error("Work item no encontrado.");
    if (existing.deletedAt) throw new PlanningValidationError("Este trabajo fue borrado.");
    assertVersionMatches(existing.version, input.expectedVersion);
    const value = input.assignee?.trim() || null;
    if (existing.sector === "CODIFICADO") throw new PlanningValidationError("Codificado no tiene responsable ni línea asignable.");
    const next = existing.sector === "ELABORACION" ? assertSectorAssignment(existing.sector, null, value) : assertSectorAssignment(existing.sector, value, null);
    const before = { line: existing.line ?? null, branchOwner: existing.branchOwner ?? null };
    const after = { line: next.line, branchOwner: next.branchOwner };
    if (before.line === after.line && before.branchOwner === after.branchOwner) throw new Error("No hay cambios para guardar.");
    const [row] = await tx
      .update(workItems)
      .set({ line: next.line, branchOwner: next.branchOwner, updatedAt: new Date(), version: existing.version + 1 })
      .where(and(eq(workItems.id, id), eq(workItems.version, existing.version)))
      .returning();
    if (!row) throw new PlanningValidationError("Este trabajo fue modificado mientras lo estabas editando (conflicto de versión) — actualizá y revisá antes de guardar.");
    await tx.insert(operationalEvents).values({
      workItemId: id,
      planningWeekId: existing.planningWeekId,
      type: "PLANNING_FIELDS_CORRECTED",
      fromStatus: JSON.stringify(before),
      toStatus: JSON.stringify(after),
      actorEmail: input.updatedBy,
      actorSector: String(input.updatedBySector),
      note: input.reason?.trim() || null,
    });
    return row;
  });
}

export interface CorrectFinishedQtyInput {
  finishedQty: string;
  /** Valor que Producción tenía a la vista: si el sector registró un avance nuevo mientras tanto, se rechaza. */
  expectedFinishedQty: string | null;
  /** OBLIGATORIA (CAS sobre la versión de planificación). */
  expectedVersion: number;
  reason: string;
  updatedBy: string;
  updatedBySector: SectorId | string;
}

/**
 * Corrección AUTORIZADA de la cantidad realizada (Producción). No es un avance: no cambia el estado operativo ni
 * «último avance por», no borra nada. Deja evento FINISHED_QTY_CORRECTED con valor anterior, nuevo, actor y motivo.
 * Doble control de concurrencia: versión del trabajo + valor visto (un avance del sector no sube la versión).
 */
export async function correctFinishedQtyDurable(id: string, input: CorrectFinishedQtyInput) {
  const reason = input.reason?.trim() ?? "";
  if (!reason) throw new PlanningValidationError("La corrección de cantidad realizada requiere un motivo.");
  const next = input.finishedQty?.trim() ?? "";
  if (!/^\d+(\.\d+)?$/.test(next)) throw new PlanningValidationError("Cantidad realizada inválida (número ≥ 0).");
  const db = getDb();
  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ finishedQty: workItems.finishedQty, packagingTotalUnits: workItems.packagingTotalUnits, version: workItems.version, planningWeekId: workItems.planningWeekId, deletedAt: workItems.deletedAt })
      .from(workItems)
      .where(eq(workItems.id, id))
      .limit(1);
    if (!existing) throw new Error("Work item no encontrado.");
    if (existing.deletedAt) throw new PlanningValidationError("Este trabajo fue borrado.");
    assertVersionMatches(existing.version, input.expectedVersion);
    // Mismo valor que proyecta «Mi trabajo» (native-projector): finishedQty o, si falta, las unidades informadas.
    const current = existing.finishedQty?.trim() || (existing.packagingTotalUnits != null ? String(existing.packagingTotalUnits) : null);
    const seen = input.expectedFinishedQty?.trim() || null;
    if (current !== seen) {
      throw new PlanningValidationError(
        `El sector registró un avance nuevo mientras editabas (ahora: ${current ?? "sin avance"}) — conflicto de versión: revisá antes de corregir.`
      );
    }
    if (current === next) throw new Error("No hay cambios para guardar.");
    const [row] = await tx
      .update(workItems)
      .set({ finishedQty: next, updatedAt: new Date(), version: existing.version + 1 })
      .where(and(eq(workItems.id, id), eq(workItems.version, existing.version)))
      .returning();
    if (!row) throw new PlanningValidationError("Este trabajo fue modificado mientras lo estabas editando (conflicto de versión) — actualizá y revisá antes de guardar.");
    await tx.insert(operationalEvents).values({
      workItemId: id,
      planningWeekId: existing.planningWeekId,
      type: "FINISHED_QTY_CORRECTED",
      fromStatus: JSON.stringify({ finishedQty: current }),
      toStatus: JSON.stringify({ finishedQty: next }),
      actorEmail: input.updatedBy,
      actorSector: String(input.updatedBySector),
      note: reason,
    });
    return row;
  });
}

export interface RescheduleWorkItemInput {
  /** Nueva fecha de producción (día destino del drop). Requerida. */
  plannedDate: string;
  /**
   * Nueva línea (solo Envasado Masivo/Premium). `undefined` = no tocar la
   * línea actual (drag solo entre días); `null` = limpiar línea (Elaboración/
   * Codificado, que no usan línea).
   */
  line?: string | null;
  updatedBy: string;
  updatedBySector: SectorId | string;
}

/**
 * Reprograma un trabajo por drag & drop en la vista Semanas (Producción) —
 * PARTIAL PATCH: toca únicamente plannedDate/line, nunca lote/VTO/OA/
 * cantidad/producto/cliente/packing/muestras/sobrante/observaciones. No
 * reutiliza updateWorkItemPlanningDurable porque esa función restringe
 * plannedDate a la semana ya publicada (regla pensada para correcciones
 * puntuales) y no acepta `line` — acá el drag es justamente la forma de
 * moverse entre días/líneas de la semana visible, así que no aplica esa
 * restricción. El caller (ruta) ya validó que el actor es PRODUCCION.
 */
export async function rescheduleWorkItemDurable(id: string, input: RescheduleWorkItemInput) {
  const db = getDb();
  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select({
        plannedDate: workItems.plannedDate,
        plannedDateTo: workItems.plannedDateTo,
        line: workItems.line,
        sector: workItems.sector,
        operationalStatus: workItems.operationalStatus,
        deletedAt: workItems.deletedAt,
        planningWeekId: workItems.planningWeekId,
      })
      .from(workItems)
      .where(eq(workItems.id, id))
      .limit(1);
    if (!existing) throw new Error("Work item no encontrado.");
    if (existing.deletedAt) {
      throw new PlanningValidationError("Este trabajo fue borrado y no puede replanificarse.");
    }
    if (!isWorkItemReschedulable(existing.operationalStatus, null)) {
      throw new PlanningValidationError(
        "Este trabajo ya avanzó (entregado, enviado a Calidad/Codificado o cancelado) y no puede moverse."
      );
    }

    const nextDate = input.plannedDate.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(nextDate)) {
      throw new PlanningValidationError("Fecha de producción inválida.");
    }

    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    const patch: Partial<typeof workItems.$inferInsert> = { updatedAt: new Date() };

    const currentFrom = existing.plannedDate ? String(existing.plannedDate) : null;
    const currentTo = existing.plannedDateTo ? String(existing.plannedDateTo) : currentFrom;
    if (nextDate !== currentFrom || nextDate !== currentTo) {
      before.plannedDate = currentFrom;
      before.plannedDateTo = existing.plannedDateTo ?? null;
      after.plannedDate = nextDate;
      after.plannedDateTo = null;
      patch.plannedDate = nextDate;
      patch.plannedDateTo = null;
    }

    if (input.line !== undefined) {
      const nextLine = input.line?.trim() || null;
      if (nextLine !== (existing.line ?? null)) {
        before.line = existing.line ?? null;
        after.line = nextLine;
        patch.line = nextLine;
      }
    }

    if (Object.keys(after).length === 0) {
      throw new Error("No hay cambios para guardar.");
    }

    const [row] = await tx.update(workItems).set(patch).where(eq(workItems.id, id)).returning();
    if (!row) throw new Error("No se pudo reprogramar el trabajo.");

    await tx.insert(operationalEvents).values({
      workItemId: id,
      planningWeekId: existing.planningWeekId,
      type: "WORK_ITEM_RESCHEDULED",
      fromStatus: JSON.stringify(before),
      toStatus: JSON.stringify(after),
      actorEmail: input.updatedBy,
      actorSector: String(input.updatedBySector),
      note: null,
    });

    return row;
  });
}

export interface DeleteWorkItemInput {
  /** Obligatorio — nunca se acepta un borrado sin motivo auditable. */
  reason: string;
  deletedBy: string;
  /** Ver UpdateWorkItemPlanningInput#expectedVersion. */
  expectedVersion?: number;
}

/**
 * Borrado de un trabajo por Producción (0025) — SIEMPRE soft delete/tombstone,
 * nunca DELETE físico: la fila de work_items nunca se destruye, así que OA
 * (operational_orders.linkedWorkItemId), packingGroups, muestras, decisiones
 * de Calidad, operational_events y work_item_deliveries quedan intactos y
 * reconstruibles. Reutilizar el DELETE físico existente (DrizzleRepository.
 * deleteItem) sería inseguro acá: work_item_deliveries tiene FK ON DELETE
 * CASCADE sobre work_item_id (ver schema.ts) y borraría el historial de
 * entregas real. Idempotente: si ya estaba borrado, devuelve la fila sin
 * volver a escribir el evento. El caller (ruta) ya validó que el actor es
 * PRODUCCION — no hay chequeo adicional de sector acá porque el check
 * constraint work_items_sector_assignment garantiza que sector es siempre
 * uno de los 4 que Producción gestiona.
 */
export async function deleteWorkItemDurable(id: string, input: DeleteWorkItemInput) {
  const reason = input.reason?.trim();
  if (!reason) {
    throw new PlanningValidationError("El motivo es obligatorio para eliminar un trabajo.");
  }
  const db = getDb();
  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select({
        deletedAt: workItems.deletedAt,
        sector: workItems.sector,
        product: workItems.product,
        client: workItems.client,
        operationalStatus: workItems.operationalStatus,
        planningWeekId: workItems.planningWeekId,
        version: workItems.version,
      })
      .from(workItems)
      .where(eq(workItems.id, id))
      .limit(1);
    if (!existing) throw new Error("Work item no encontrado.");
    if (existing.deletedAt) {
      const [row] = await tx.select().from(workItems).where(eq(workItems.id, id)).limit(1);
      return row!;
    }
    assertVersionMatches(existing.version, input.expectedVersion);

    const now = new Date();
    const [row] = await tx
      .update(workItems)
      .set({
        deletedAt: now,
        deletedBy: input.deletedBy,
        deleteReason: reason,
        updatedAt: now,
        version: existing.version + 1,
      })
      .where(eq(workItems.id, id))
      .returning();
    if (!row) throw new Error("No se pudo borrar el trabajo.");

    await tx.insert(operationalEvents).values({
      workItemId: id,
      planningWeekId: existing.planningWeekId,
      type: "WORK_ITEM_DELETED_BY_PRODUCCION",
      fromStatus: existing.operationalStatus,
      toStatus: existing.operationalStatus,
      actorEmail: input.deletedBy,
      actorSector: "PRODUCCION",
      note: `sector=${existing.sector} · producto=${existing.product} · cliente=${existing.client} · motivo=${reason}`,
    });

    return row;
  });
}

/**
 * "Ver eliminados" (sección 32 del pedido) — lista work_items nativos con
 * deletedAt informado. Nunca toca datos: solo lectura. Ordenado por fecha
 * de borrado descendente (los más recientes primero).
 */
export async function listDeletedWorkItemsDurable() {
  const db = getDb();
  return db.transaction(async (tx) => {
    const rows = await tx.select().from(workItems).where(isNotNull(workItems.deletedAt));
    return [...rows].sort((a, b) => {
      const aTime = a.deletedAt ? new Date(a.deletedAt).getTime() : 0;
      const bTime = b.deletedAt ? new Date(b.deletedAt).getTime() : 0;
      return bTime - aTime;
    });
  });
}

export interface RestoreDeletedWorkItemInput {
  restoredBy: string;
  reason?: string | null;
}

/**
 * Restaura un trabajo eliminado (soft-delete) de vuelta a la operación
 * activa — limpia deletedAt/deletedBy/deleteReason. Solo aplica a un
 * trabajo REALMENTE eliminado (deletedAt no nulo); para un trabajo
 * cancelado, el camino sigue siendo restoreCancelledWorkDurable (no se
 * fusionan ambos conceptos). Auditado — antes/después queda en
 * operational_events.
 */
export async function restoreDeletedWorkItemDurable(id: string, input: RestoreDeletedWorkItemInput) {
  const db = getDb();
  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select({
        deletedAt: workItems.deletedAt,
        deleteReason: workItems.deleteReason,
        operationalStatus: workItems.operationalStatus,
        planningWeekId: workItems.planningWeekId,
        version: workItems.version,
      })
      .from(workItems)
      .where(eq(workItems.id, id))
      .limit(1);
    if (!existing) throw new Error("Work item no encontrado.");
    if (!existing.deletedAt) {
      throw new Error("Este trabajo no está eliminado — nada para restaurar.");
    }

    const now = new Date();
    const [row] = await tx
      .update(workItems)
      .set({
        deletedAt: null,
        deletedBy: null,
        deleteReason: null,
        updatedAt: now,
        version: existing.version + 1,
      })
      .where(eq(workItems.id, id))
      .returning();
    if (!row) throw new Error("No se pudo restaurar el trabajo.");

    await tx.insert(operationalEvents).values({
      workItemId: id,
      planningWeekId: existing.planningWeekId,
      type: "WORK_ITEM_RESTORED_BY_PRODUCCION",
      fromStatus: existing.operationalStatus,
      toStatus: existing.operationalStatus,
      actorEmail: input.restoredBy,
      actorSector: "PRODUCCION",
      note: `Restaurado — eliminado antes por motivo: ${existing.deleteReason ?? "—"}. ${input.reason?.trim() ? `Motivo de restauración: ${input.reason.trim()}` : ""}`,
    });

    return row;
  });
}

export interface CompleteWorkInput {
  finishedQty: string;
  observation: string;
  completedBy: string;
  /**
   * Sobrante de granel (0026) — el registro en depósito ya se creó por su
   * propio camino idempotente (graneles-service.ts, upsertFromEnvasado);
   * esto solo enlaza el work item con ese registro, igual que ya hace
   * handoffToCodificadoDurable para el camino Envasado→Codificado. Antes de
   * este fix, el camino de "Entregar a Calidad" directo (sin Codificado)
   * nunca lo persistía acá — el sobrante quedaba invisible en el work item.
   */
  bulkRemainderKg?: number | null;
  bulkRemainderObservation?: string | null;
  bulkRemainderId?: string | null;
}

/**
 * @param actorSector Ver saveWorkProgressDurable — mismo criterio de RBAC.
 *
 * Cierre de packaging al completar directo (sin pasar por Codificado): si
 * el trabajo ya tiene packingGroups reales (cargados vía
 * PackagingQuantitiesBlock, ej. el drawer de Envasado), esta función debe
 * calcular y persistir packedUnits/packagingClosedAt igual que
 * handoffToCodificadoDurable — si no, entregas/remito caen al bruto
 * (packagingTotalUnits) para estos trabajos. Si NO hay packingGroups
 * (trabajo sin distribución de cajas, ej. Elaboración), el campo se deja
 * sin tocar — nunca se infiere. La columna en DB se sigue llamando
 * `deliverableUnits` (histórica) pero ahora siempre guarda packedUnits —
 * nunca producido menos muestras (regla definitiva: muestras es metadata).
 */
export async function completeWorkDurable(
  id: string,
  input: CompleteWorkInput,
  actorSector: SectorId | string
) {
  const db = getDb();
  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select({
        sector: workItems.sector,
        unit: workItems.unit,
        packingGroups: workItems.packingGroups,
        sampleUnits: workItems.sampleUnits,
        planningWeekId: workItems.planningWeekId,
        operationalStatus: workItems.operationalStatus,
      })
      .from(workItems)
      .where(eq(workItems.id, id))
      .limit(1);
    if (!existing) throw new Error("Work item no encontrado.");
    if (!canActOnWorkItemSector(actorSector, existing.sector)) {
      throw new OrdersForbiddenError(WORK_PROGRESS_DENIED_MESSAGE);
    }

    const now = new Date();
    const parsed = isIntegerUnit(existing.unit)
      ? parseArInteger(input.finishedQty)
      : parseArDecimal(input.finishedQty);
    const packedUnits = resolveDirectCompletePackedUnits({
      packingGroups: existing.packingGroups as PackingGroup[] | null,
      sampleUnits: existing.sampleUnits,
      finishedQty: parsed.ok ? parsed.value : null,
    });
    const closePatch =
      packedUnits != null
        ? { deliverableUnits: packedUnits, packagingClosedAt: now, packagingClosedBy: input.completedBy }
        : null;

    const patch: Partial<typeof workItems.$inferInsert> = {
      operationalStatus: "revision",
      finishedQty: input.finishedQty.trim(),
      operationalObservation: input.observation.trim(),
      completedAt: now,
      completedBy: input.completedBy,
      progressUpdatedAt: now,
      progressUpdatedBy: input.completedBy,
      updatedAt: now,
      // Reenvío tras un Rehacer: se resuelve el pedido, ya no queda "pendiente".
      reworkRequestedAt: null,
      reworkRequestedBy: null,
      reworkRequestedBySector: null,
      reworkReason: null,
      ...(closePatch ?? {}),
    };
    if (input.bulkRemainderKg !== undefined) patch.bulkRemainderKg = input.bulkRemainderKg;
    if (input.bulkRemainderObservation !== undefined)
      patch.bulkRemainderObservation = input.bulkRemainderObservation;
    if (input.bulkRemainderId !== undefined) patch.bulkRemainderId = input.bulkRemainderId;

    const [row] = await tx
      .update(workItems)
      .set(patch)
      .where(eq(workItems.id, id))
      .returning();
    if (!row) throw new Error("Work item no encontrado.");

    // Trazabilidad de quién/cuándo completó — todas las demás mutaciones de
    // este archivo dejan un operational_events; a esta le faltaba.
    await tx.insert(operationalEvents).values({
      workItemId: id,
      planningWeekId: existing.planningWeekId,
      type: "WORK_ITEM_COMPLETED",
      fromStatus: existing.operationalStatus,
      toStatus: "revision",
      actorEmail: input.completedBy,
      actorSector: String(actorSector),
      note: `finishedQty=${input.finishedQty.trim()}`,
    });

    return row;
  });
}

export interface ReworkWorkItemInput {
  requestedBy: string;
  requestedBySector: SectorId | string;
  reason?: string | null;
}

/**
 * "Rehacer" — Producción/Dirección devuelven el work item al sector que lo
 * tiene: el trabajo se reabre para corregirlo y volver a enviarlo. El sector
 * NO cambia — se limpia completedAt y, si venía de una entrega de Codificado,
 * también deliveredFromCodificadoAt. OA/lote/VTO/packingGroups/historial
 * quedan intactos. Ya NO depende de ninguna decisión de Calidad (circuito sin
 * Calidad): solo exige que el trabajo esté terminado/pendiente de definir y
 * que no tenga entregas registradas. Reintentar sobre un item ya reabierto
 * vuelve a fallar la validación de canRequestRework (completedAt ya es null).
 */
export async function reworkWorkItemDurable(id: string, input: ReworkWorkItemInput) {
  const db = getDb();
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        sector: workItems.sector,
        planningWeekId: workItems.planningWeekId,
        operationalStatus: workItems.operationalStatus,
        completedAt: workItems.completedAt,
        deliveredFromCodificadoAt: workItems.deliveredFromCodificadoAt,
        deletedAt: workItems.deletedAt,
        productionPedidoId: workItems.productionPedidoId,
      })
      .from(workItems)
      .where(eq(workItems.id, id))
      .limit(1);
    if (!row) throw new Error("Work item no encontrado.");
    if (row.deletedAt) {
      throw new PlanningValidationError("Este trabajo fue borrado por Producción.");
    }

    const [activeDelivery] = await tx
      .select({ id: workItemDeliveries.id })
      .from(workItemDeliveries)
      .where(
        and(
          eq(workItemDeliveries.workItemId, id),
          eq(workItemDeliveries.status, "ENTREGADO"),
          eq(workItemDeliveries.archived, false)
        )
      )
      .limit(1);

    const eligibility = canRequestRework({
      completedAt: row.completedAt ? row.completedAt.toISOString() : null,
      hasActiveClientDelivery: Boolean(activeDelivery),
    });
    if (!eligibility.ok) {
      throw new PlanningValidationError(eligibility.error);
    }

    const now = new Date();
    const reason = input.reason?.trim() || null;
    const patch: Partial<typeof workItems.$inferInsert> = {
      operationalStatus: "en_curso",
      completedAt: null,
      completedBy: null,
      reworkRequestedAt: now,
      reworkRequestedBy: input.requestedBy,
      reworkRequestedBySector: String(input.requestedBySector),
      reworkReason: reason,
      progressUpdatedAt: now,
      progressUpdatedBy: input.requestedBy,
      updatedAt: now,
    };
    if (row.deliveredFromCodificadoAt) {
      patch.deliveredFromCodificadoAt = null;
      patch.deliveredFromCodificadoBy = null;
    }
    const [updated] = await tx
      .update(workItems)
      .set(patch)
      .where(eq(workItems.id, id))
      .returning();
    if (!updated) throw new Error("No se pudo procesar el Rehacer.");

    await tx.insert(operationalEvents).values({
      workItemId: id,
      planningWeekId: row.planningWeekId,
      type: "REWORK_REQUESTED",
      fromStatus: row.operationalStatus,
      toStatus: "en_curso",
      actorEmail: input.requestedBy,
      actorSector: String(input.requestedBySector),
      note: reason,
    });

    // «Rehacer» sobre Elaboración retira su entrega a Envasado: el pedido retrocede a EN_ELABORACION (mismo criterio que el Portal).
    // Solo desde EN_ENVASADO / EN_CODIFICADO; un pedido ya LISTO o ENTREGADO no se toca (Rehacer no se permite con entregas finales).
    if (row.sector === "ELABORACION" && row.productionPedidoId) {
      const [pedido] = await tx.select({ estado: productionPedidos.estado }).from(productionPedidos).where(and(eq(productionPedidos.id, row.productionPedidoId), isNull(productionPedidos.deletedAt))).limit(1);
      if (pedido && (pedido.estado === "EN_ENVASADO" || pedido.estado === "EN_CODIFICADO")) {
        await tx.update(productionPedidos).set({ estado: "EN_ELABORACION", updatedBy: input.requestedBy, updatedAt: now }).where(eq(productionPedidos.id, row.productionPedidoId));
        await tx.insert(productionPedidoStatusEvents).values({
          pedidoId: row.productionPedidoId,
          workItemId: id,
          fromEstado: pedido.estado,
          toEstado: "EN_ELABORACION",
          actorEmail: input.requestedBy,
          actorSector: String(input.requestedBySector),
          event: "REWORK_REQUESTED",
          motivo: reason,
        });
      }
    }

    return updated;
  });
}

export async function restoreCancelledWorkDurable(
  id: string,
  input: { restoredBy: string; reason?: string }
) {
  const db = getDb();
  const [existing] = await db
    .select({ operationalObservation: workItems.operationalObservation })
    .from(workItems)
    .where(and(eq(workItems.id, id), eq(workItems.operationalStatus, "cancelado")))
    .limit(1);
  if (!existing) {
    throw new Error("Solo se restauran trabajos en estado cancelado.");
  }
  const now = new Date();
  const nextObservation = [
    existing.operationalObservation,
    input.reason?.trim() ? `Restaurado: ${input.reason.trim()}` : "Restaurado",
  ]
    .filter(Boolean)
    .join(" · ");
  const [row] = await db
    .update(workItems)
    .set({
      operationalStatus: "en_curso",
      operationalObservation: nextObservation,
      progressUpdatedAt: now,
      progressUpdatedBy: input.restoredBy,
      operationalCancelledAt: null,
      operationalCancelledBy: null,
      operationalCancelReason: null,
      updatedAt: now,
    })
    .where(eq(workItems.id, id))
    .returning();
  return row;
}

export async function cancelWorkDurable(
  id: string,
  input: { cancelledBy: string; reason: string }
) {
  const db = getDb();
  const now = new Date();
  const [row] = await db
    .update(workItems)
    .set({
      operationalStatus: "cancelado",
      operationalCancelledAt: now,
      operationalCancelledBy: input.cancelledBy,
      operationalCancelReason: input.reason,
      progressUpdatedAt: now,
      progressUpdatedBy: input.cancelledBy,
      updatedAt: now,
    })
    .where(eq(workItems.id, id))
    .returning();
  if (!row) throw new Error("Work item no encontrado.");
  return row;
}

export interface DeliverWorkInput {
  id?: string;
  /** Cajas de esta entrega ([{cajas, unidadesPorCaja}]); deben sumar lo entregado. */
  deliveryPackingGroups?: unknown;
  /** «Entregar parcial» (Envasado): saldo contra lo ASIGNADO, cantidad explícita, sin cajas del trabajo completo. */
  partial?: boolean;
  workItemId: string;
  qualityItemId?: string | null;
  /**
   * codigo (código de producto) no vive en work_items — sale de un registro
   * aparte (Asignación de Lotes). Fuera del alcance de esta garantía: no es
   * un campo operativo del WorkItem, así que sigue viniendo del caller.
   */
  codigo: string | null;
  sourceSector: SectorId;
  plannedDeliveryDate: string | null;
  actualDeliveredAt: string;
  remito: string | null;
  receivedBy: string | null;
  observations: string | null;
  /** @deprecated El responsable sale SIEMPRE de la sesión autenticada (actor), nunca del body. */
  deliveredBy?: string;
  /** @deprecated Ídem: el sector sale de la sesión. */
  deliveredBySector?: SectorId;
  /**
   * @deprecated Datos canónicos del work item (product/client/lote/quantity/
   * unit y todo lo que WorkItemOperationalData cubre) — el servidor los
   * relee SIEMPRE frescos de Neon (ver loadWorkItemOperationalData) y
   * descarta lo que venga acá. Quedan tipados por compat con clientes
   * viejos, pero nunca se persisten.
   */
  product?: string;
  lote?: string | null;
  client?: string | null;
  /**
   * Cantidad entregada AHORA (entregas parciales). Omitida/null = todo el
   * saldo pendiente. Distinta del `quantity` histórico del snapshot, que el
   * servidor descarta.
   */
  deliverQuantity?: number | string | null;
  unit?: string | null;
  quantity?: string | null;
  /** Misma clave = misma entrega (doble clic / reintento). */
  idempotencyKey?: string | null;
  /** Cierre (lo que antes hacía «Finalizar») aplicado en la misma transacción que la entrega. */
  completion?: DeliveryCompletion | null;
  /** Confirmación explícita: se produjeron más unidades que las registradas; se declaran como realizadas (auditado). */
  confirmProduced?: boolean;
}

/**
 * Registra una entrega final (total o parcial) de un trabajo — circuito sin
 * Calidad: NO exige aprobación previa. Idempotente por `idempotencyKey`; una
 * sola fila agregada ENTREGADO por trabajo + una línea por entrega física.
 * Ver circuit/delivery-core.ts para las garantías (permiso por sector, saldo,
 * cierre del pedido, sin tocar inventario ni consumo de MP).
 *
 * REGLA: al momento de esta entrega, el servidor toma como fuente de verdad
 * el work_item ACTUAL en Neon — nunca el body del frontend, que puede venir
 * de una pantalla abierta hace rato y no reflejar un lote/VTO/packingGroups
 * que otro sector acaba de completar (ver loadWorkItemOperationalData). El
 * frontend solo controla datos propios de ESTA acción de entrega
 * (fecha/hora real, remito, quién recibe, observaciones, cantidad) — nunca
 * puede reemplazar datos canónicos del work item con un valor stale.
 *
 * Es además un snapshot histórico (0028/0031): el work_item sigue siendo
 * editable después (ej. corrección de VTO por Producción), pero la entrega
 * ya confirmada conserva exactamente lo que existía en Neon en el momento
 * real de la entrega.
 */
export async function deliverWorkDurable(
  input: DeliverWorkInput,
  actor: DeliveryActor
): Promise<RecordDeliveryResult> {
  const db = getDb();
  const result = await db.transaction(async (tx) =>
    recordDeliveryInTx(tx, {
      workItemId: input.workItemId,
      actor,
      idempotencyKey: input.idempotencyKey,
      quantity:
        input.deliverQuantity == null || input.deliverQuantity === ""
          ? null
          : Number(String(input.deliverQuantity).replace(",", ".")),
      codigo: input.codigo,
      qualityItemId: input.qualityItemId ?? null,
      plannedDeliveryDate: input.plannedDeliveryDate,
      actualDeliveredAt: input.actualDeliveredAt,
      remito: input.remito,
      receivedBy: input.receivedBy,
      observations: input.observations,
      completion: input.completion ?? null,
      deliveryPackingGroups: input.deliveryPackingGroups ?? null,
      partial: input.partial === true,
      confirmProduced: input.confirmProduced === true,
    })
  );
  // Aviso a Producción FUERA de la transacción: un fallo de la notificación nunca bloquea la entrega.
  if (result.movement) await emitCircuitNotification(result.movement);
  await emitBillingForDelivery(result, actor.displayName ?? actor.email ?? "—");
  await emitObservationForDelivery(result, actor.displayName ?? actor.email ?? "—");
  return result;
}

export async function archiveDeliveryDurable(id: string, actorName: string) {
  const db = getDb();
  const now = new Date();
  return db.transaction(async (tx) => {
    // Decisión (seguridad contable): una entrega PARCIAL no se archiva. Archivarla liberaría el índice único de la
    // entrega vigente y una nueva entrega arrancaría de 0, duplicando el conteo de unidades. Para corregirla se
    // ANULA (las líneas quedan como historial y el saldo vuelve a estar pendiente) y se registra de nuevo.
    const [current] = await tx
      .select({ status: workItemDeliveries.status, deliveryComplete: workItemDeliveries.deliveryComplete })
      .from(workItemDeliveries)
      .where(eq(workItemDeliveries.id, id))
      .for("update")
      .limit(1);
    if (current && current.status === "ENTREGADO" && current.deliveryComplete === false) {
      throw new PlanningValidationError(
        "Una entrega parcial no se puede archivar: anulala (queda en el historial) o completá la entrega."
      );
    }
    const [row] = await tx
      .update(workItemDeliveries)
      .set({ archived: true, archivedAt: now, archivedBy: actorName, updatedAt: now })
      .where(eq(workItemDeliveries.id, id))
      .returning();
    return row ?? null;
  });
}

export async function restoreDeliveryDurable(id: string) {
  const db = getDb();
  const now = new Date();
  const [row] = await db
    .update(workItemDeliveries)
    .set({ archived: false, archivedAt: null, archivedBy: null, updatedAt: now })
    .where(eq(workItemDeliveries.id, id))
    .returning();
  return row ?? null;
}

/**
 * Anula UNA entrega vigente (las líneas quedan como historial y el saldo vuelve a estar pendiente).
 * Si la entrega fue parte de una entrega SINCRONIZADA (las apariciones del mismo trabajo en otros días, ver
 * circuit/delivery-group), se anulan también las demás entregas de ESE mismo conjunto, en la misma transacción: no queda
 * una aparición «entregada» con las otras pendientes. Nunca toca entregas de otros pedidos ni de otras etapas.
 */
export async function annulDeliveryDurable(id: string, reason: string, actorName: string) {
  return getDb().transaction(async (tx: Tx) => annulDeliveryInTx(tx, id, reason, actorName));
}

/** Cuerpo de `annulDeliveryDurable` dentro de una transacción ya abierta (lo reutiliza la cancelación de entregas internas). */
export async function annulDeliveryInTx(tx: Tx, id: string, reason: string, actorName: string) {
  {
    const [existing] = await tx.select().from(workItemDeliveries).where(eq(workItemDeliveries.id, id)).limit(1);
    if (!existing) return null;
    if (existing.status === "REGISTRO_ELIMINADO") return null;
    if (existing.archived) return null;
    if (existing.status === "ANULADO") return existing;

    // Conjunto sincronizado: las apariciones entregadas «desde» P (marca [sync-from:P] en su entrega) + la propia P.
    const primaryId = primaryOfSyncObs(existing.observations) ?? existing.workItemId;
    const marked: Array<typeof workItemDeliveries.$inferSelect> = await tx
      .select()
      .from(workItemDeliveries)
      .where(and(like(workItemDeliveries.observations, `%${syncObsMark(primaryId)}%`), eq(workItemDeliveries.status, "ENTREGADO"), eq(workItemDeliveries.archived, false)))
      .orderBy(workItemDeliveries.workItemId)
      .for("update");
    const primaryDelivery: Array<typeof workItemDeliveries.$inferSelect> =
      primaryId === existing.workItemId
        ? []
        : await tx
            .select()
            .from(workItemDeliveries)
            .where(and(eq(workItemDeliveries.workItemId, primaryId), eq(workItemDeliveries.status, "ENTREGADO"), eq(workItemDeliveries.archived, false)))
            .for("update");
    const relatedDeliveries = [...primaryDelivery, ...marked].filter((d) => d.id !== existing.id);

    // Un remito vigente no puede quedar vinculado a una entrega anulada: primero se anula o reemplaza el remito.
    const affected = [existing, ...relatedDeliveries];
    const lineRows: Array<{ id: string }> = await tx
      .select({ id: workItemDeliveryLines.id })
      .from(workItemDeliveryLines)
      .where(and(inArray(workItemDeliveryLines.deliveryId, affected.map((d) => d.id)), eq(workItemDeliveryLines.status, "ACTIVA")));
    for (const l of [...lineRows].sort((a, b) => a.id.localeCompare(b.id))) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${remitoLineLockKey(l.id)}, 0))`);
    const remittance = await loadRemittanceByLine(lineRows.map((l) => l.id), tx);
    for (const l of lineRows) {
      const problem = remittedEditProblem(remittance.get(l.id) ?? { remitted: 0, remitos: [], mark: null }, { cancel: true, newQuantity: null, boxesChanged: false });
      if (problem) throw new PlanningValidationError(problem.replace("No se puede cancelar", "No se puede anular la entrega"));
    }

    const annulOne = async (d: typeof workItemDeliveries.$inferSelect, why: string) => {
      const now = new Date();
      const [row] = await tx
        .update(workItemDeliveries)
        .set({ status: "ANULADO", archived: false, annulledAt: now, annulledBy: actorName, annulReason: why, updatedAt: now })
        .where(eq(workItemDeliveries.id, d.id))
        .returning();
      if (row) {
        // Las líneas de la entrega anulada dejan de contar como unidades entregadas (siguen como historial).
        await tx
          .update(workItemDeliveryLines)
          .set({ status: "ANULADA", annulledAt: now, annulledBy: actorName })
          .where(and(eq(workItemDeliveryLines.deliveryId, row.id), eq(workItemDeliveryLines.status, "ACTIVA")));
        // CAJAS GENUS: las cajas de las líneas anuladas se revierten (movimiento de diferencia auditado).
        await syncWorkItemLinesSafe(tx, row.workItemId, { email: actorName, sector: "PRODUCCION" });
        await tx
          .update(workItems)
          .set({ operationalStatus: "revision", progressUpdatedAt: now, progressUpdatedBy: actorName, updatedAt: now })
          .where(eq(workItems.id, row.workItemId));
        await reopenPedidoIfNotAllDelivered(tx, row.workItemId, { email: actorName, sector: "PRODUCCION", displayName: actorName });
      }
      return row ?? null;
    };

    const row = await annulOne(existing, reason);
    for (const d of relatedDeliveries) {
      await annulOne(d, `${reason ? `${reason} · ` : ""}Entrega sincronizada con la del trabajo ${existing.workItemId}: se anula junto con ella.`.slice(0, 500));
    }
    // INVARIANTE entregado al cliente ≤ producido: no se puede anular una entrega final si el pedido ya entregó esas unidades al cliente.
    const conflict = await (await import("@/lib/production-pedidos/client-deliveries")).findClientDeliveryConflict(tx, [...new Set(affected.map((d) => d.workItemId))]);
    if (conflict) throw new PlanningValidationError(conflict);
    return row;
  }
}

export async function deleteDeliveryRecordDurable(
  id: string,
  input: { reason: string; actorName: string }
) {
  const db = getDb();
  const [existing] = await db
    .select()
    .from(workItemDeliveries)
    .where(eq(workItemDeliveries.id, id))
    .limit(1);
  if (!existing) return null;
  if (!existing.archived && existing.status === "ENTREGADO") return null;

  const now = new Date();
  const [row] = await db
    .update(workItemDeliveries)
    .set({
      status: "REGISTRO_ELIMINADO",
      deletedAt: now,
      deletedBy: input.actorName,
      deleteReason: input.reason,
      updatedAt: now,
    })
    .where(eq(workItemDeliveries.id, id))
    .returning();
  return row ?? null;
}

export async function listDeliveriesDurable(filter?: { includeDeleted?: boolean }) {
  const db = getDb();
  const rows = await db
    .select()
    .from(workItemDeliveries)
    .where(
      filter?.includeDeleted ? undefined : ne(workItemDeliveries.status, "REGISTRO_ELIMINADO")
    )
    .orderBy(desc(workItemDeliveries.actualDeliveredAt));
  return rows;
}

/** Líneas (entregas físicas, parciales o final) de un trabajo, en orden de registro — historial de entregas parciales. */
export async function listDeliveryLinesDurable(workItemId: string) {
  const db = getDb();
  const rows = await db
    .select()
    .from(workItemDeliveryLines)
    .where(eq(workItemDeliveryLines.workItemId, workItemId))
    .orderBy(workItemDeliveryLines.createdAt);
  return withResolvedPacking(rows);
}

/** Renglones de entrega (con sus cajas) de varias entregas a la vez: lectura para Entregados. */
export async function listDeliveryLinesForDeliveriesDurable(deliveryIds: string[]) {
  if (deliveryIds.length === 0) return [];
  const rows = await getDb()
    .select()
    .from(workItemDeliveryLines)
    .where(inArray(workItemDeliveryLines.deliveryId, deliveryIds))
    .orderBy(workItemDeliveryLines.createdAt);
  return withResolvedPacking(rows);
}

/**
 * Cajas efectivas por renglón: si la entrega no las guardó pero el trabajo (Envasado/Codificado) las tiene y alcanzan
 * sin ambigüedad, se muestran esas (solo lectura; no se modifica nada). Ver delivery-packing-resolve.
 */
async function withResolvedPacking(rows: Array<typeof workItemDeliveryLines.$inferSelect>) {
  const mapped = rows.map(mapDeliveryLine);
  try {
    const resolved = await loadResolvedPackingByLine(rows.map((r) => r.workItemId));
    return mapped.map((l) => {
      const r = resolved.get(l.id);
      return r && r.source !== "ENTREGA" && r.groups.length > 0 ? { ...l, packingGroups: r.groups, packingSource: r.source } : l;
    });
  } catch (error) {
    console.error("[entregas] no se pudieron recuperar las cajas del trabajo", error);
    return mapped;
  }
}

function mapDeliveryLine(l: typeof workItemDeliveryLines.$inferSelect) {
  return {
    id: l.id,
    deliveryId: l.deliveryId,
    sequence: l.sequence,
    quantity: l.quantity,
    unit: l.unit,
    kind: l.kind as "PARCIAL" | "FINAL",
    status: l.status as "ACTIVA" | "ANULADA",
    deliveredBy: l.deliveredBy,
    deliveredBySector: l.deliveredBySector,
    actualDeliveredAt: l.actualDeliveredAt.toISOString(),
    remito: l.remito,
    receivedBy: l.receivedBy,
    observations: l.observations,
    cumulativeAfter: l.cumulativeAfter,
    pendingAfter: l.pendingAfter,
    packingGroups: (l.packingGroups as Array<{ cajas: number; unidadesPorCaja: number }> | null) ?? null,
  };
}

/**
 * work_item_deliveries.work_item_id se guarda como uuid crudo (ver
 * deliverWorkDurable — nativeIdFromItemId ya le sacó el prefijo antes de
 * insertar). El cliente indexa work items por `native:<uuid>` (WorkItem.id),
 * así que hay que reponer el prefijo acá para que workItemsById.get(...)
 * matchee en la vista de Entregados.
 */
export function toClientDeliveryRecord(row: typeof workItemDeliveries.$inferSelect) {
  return {
    id: row.id,
    workItemId: `${NATIVE_PREFIX}${row.workItemId}`,
    qualityItemId: row.qualityItemId,
    product: row.product,
    codigo: row.codigo,
    client: row.client,
    lote: row.lote,
    // vto/orderNumber/packingGroups (0028) se persistían pero nunca viajaban
    // al cliente acá — la UI no podía mostrarlos aunque Neon los tuviera.
    vto: row.vto ?? null,
    orderNumber: row.orderNumber ?? null,
    packingGroups:
      (row.packingGroups as Array<{ cajas: number; unidadesPorCaja: number }> | null) ?? null,
    // Snapshot completo (0031) — ver work-item-operational-data.ts.
    plannedQuantity: row.plannedQuantity ?? null,
    finishedQty: row.finishedQty ?? null,
    sampleUnits: row.sampleUnits ?? null,
    deliverableUnits: row.deliverableUnits ?? null,
    bulkRemainderKg: row.bulkRemainderKg ?? null,
    bulkRemainderObservation: row.bulkRemainderObservation ?? null,
    productionPedidoId: row.productionPedidoId ?? null,
    pedidoOp: row.pedidoOp ?? null,
    sourceSector: row.sourceSector,
    quantity: row.quantity,
    unit: row.unit,
    plannedDeliveryDate: row.plannedDeliveryDate,
    actualDeliveredAt: row.actualDeliveredAt.toISOString(),
    remito: row.remito,
    receivedBy: row.receivedBy,
    observations: row.observations,
    status: row.status,
    deliveredBy: row.deliveredBy,
    deliveredBySector: row.deliveredBySector,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    archived: row.archived,
    archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
    archivedBy: row.archivedBy,
    annulledAt: row.annulledAt ? row.annulledAt.toISOString() : null,
    annulledBy: row.annulledBy,
    annulReason: row.annulReason,
    deletedAt: row.deletedAt ? row.deletedAt.toISOString() : null,
    deletedBy: row.deletedBy,
    deleteReason: row.deleteReason,
    // Entregas parciales (0047): quantity acumula lo entregado; si no está completa queda un saldo.
    deliveryComplete: row.deliveryComplete ?? true,
    pendingBalance: row.pendingBalance ?? null,
  };
}
