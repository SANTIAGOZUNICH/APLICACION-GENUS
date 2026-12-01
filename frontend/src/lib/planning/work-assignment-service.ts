import "server-only";

import { triggerMeControlSync } from "@/lib/me-control/trigger";
import { linkWorkSafe } from "@/lib/portal/client-link";
import { randomUUID } from "node:crypto";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import {
  asignacionLotes,
  operationalEvents,
  operationalOrders,
  planningWeeks,
  productionPedidos,
  productionPedidoStatusEvents,
  workItems,
} from "@/lib/db/schema";
import {
  findAsignacionLoteByIdForWorkItem,
  resolveAsignacionLoteForWorkItem,
} from "@/lib/asignacion-lotes/resolve-for-work-item";
import { computeLoteIdentityKey, computeProductIdentityKey } from "@/lib/planning/order-identity";
import { weekStartMonday } from "@/lib/operational/operational-calendar";
import { isIntegerUnit, parseArDecimal, parseArInteger } from "@/lib/utils/ar-number-parsing";
import type { PlanningActor, PlanningSector, PlanningWorkItemRecord } from "@/lib/planning/types";
import {
  PlanningConflictError,
  PlanningForbiddenError,
  PlanningValidationError,
} from "@/lib/planning/types";
import {
  assertIsoDate,
  assertSectorAssignment,
  normalizeBranchOwner,
  normalizeLine,
} from "@/lib/planning/validators";
import { logSanitizedError } from "@/lib/planning/sanitize-public-error";
import { ensureOaForAssignment } from "@/lib/planning/ensure-oa-on-assign";
import { ensureOeForAssignment } from "@/lib/planning/ensure-oe-on-assign";
import {
  isPackagingOaSector,
  normalizeOaOrderNumber,
} from "@/lib/planning/oa-assign-helpers";
import { schedulePortalPush } from "@/lib/portal/push/push-trigger";
import { linkWorkInTx, readDeliveryItemForAssignment } from "@/lib/entregas/service";

export type WorkAssignmentInput = {
  sector: PlanningSector;
  client: string;
  product: string;
  plannedQuantity: string;
  unit?: string;
  /** Opcional: sin fecha el trabajo queda «Sin fecha asignada» (nunca se inventa una). */
  plannedDate?: string | null;
  plannedDateTo?: string | null;
  deliveryDate?: string | null;
  line?: string | null;
  branchOwner?: string | null;
  notes?: string | null;
  /** OE/OA número (ej. OA-2026-000145). Opcional. */
  orderNumber?: string | null;
  orderId?: string | null;
  packagingLote?: string | null;
  packagingVto?: string | null;
  /**
   * Id de la fila de Asignación de Lotes elegida en el diálogo (automática
   * si hubo una única coincidencia, o explícita si el usuario eligió entre
   * varias). El servidor SIEMPRE relee esta fila fresca antes de persistir
   * — nunca confía en el packagingLote/packagingVto que el cliente mostró,
   * que pudo quedar desactualizado si alguien editó Asignación de Lotes
   * mientras el diálogo estaba abierto. Si la fila ya no existe/no
   * coincide más con cliente+producto, se ignora en silencio (nunca
   * bloquea la asignación) y se usa packagingLote/packagingVto tal como
   * vinieron (carga manual).
   */
  asignacionLoteId?: string | null;
  /**
   * Producto de una ENTREGA PROGRAMADA (calendario de Entregas) que Producción eligió y confirmó para este trabajo.
   * El servidor la relee fresca, valida que siga vigente, que el sector y cliente/producto coincidan, completa SOLO los
   * campos que vinieron vacíos (fecha de entrega, unidad, lote, vencimiento) y registra el vínculo en la MISMA
   * transacción. Nunca vincula sola: sin este id no hay vínculo. La fecha de entrega no define la de fabricación.
   */
  scheduledDeliveryItemId?: string | null;
  /** Código de producto (opcional; se copia a la OA). */
  productCode?: string | null;
  /** FK a production_pedidos — origina el trabajo desde un Pedido real (opcional). */
  productionPedidoId?: string | null;
  /** Cliente debe reenviar la misma key en reintentos. */
  idempotencyKey: string;
  /**
   * Si true y la OA existe con datos distintos, se vincula igual
   * rellenando solo campos vacíos (no sobrescribe confirmados).
   */
  forceLink?: boolean;
};

export type WorkAssignmentResult = {
  item: PlanningWorkItemRecord;
  replayed: boolean;
  order: {
    id: string;
    orderNumber: string;
    assignedSector: string;
    linkedWorkItemId: string | null;
    created?: boolean;
    linked?: boolean;
    filledEmptyFields?: string[];
  } | null;
  operationId: string;
};

function idempotencyOriginRef(key: string): string {
  return `assign:idem:${key.trim()}`;
}

function mapItemRow(row: typeof workItems.$inferSelect): PlanningWorkItemRecord {
  return {
    id: row.id,
    planningWeekId: row.planningWeekId,
    plannedDate: row.plannedDate ? String(row.plannedDate) : null,
    plannedDateTo: row.plannedDateTo ? String(row.plannedDateTo) : null,
    client: row.client,
    product: row.product,
    plannedQuantity: row.plannedQuantity,
    unit: row.unit,
    sector: row.sector,
    line: row.line,
    branchOwner: row.branchOwner,
    priority: row.priority,
    notes: row.notes,
    packagingLote: row.packagingLote ?? null,
    packagingVto: row.packagingVto ?? null,
    packagingTotalUnits:
      row.packagingTotalUnits == null ? null : Number(row.packagingTotalUnits),
    orderId: row.orderId ?? null,
    orderNumber: row.orderNumber ?? null,
    productionPedidoId: row.productionPedidoId ?? null,
    deliveryDate: row.deliveryDate ? String(row.deliveryDate) : null,
    status: row.status,
    publishedAt: row.publishedAt ? row.publishedAt.toISOString() : null,
    createdBy: row.createdBy,
    source: row.source,
    originRef: row.originRef,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Solo observaciones libres — lote/VTO/entrega/OA van en columnas. */
function composeNotes(input: WorkAssignmentInput): string | null {
  const text = input.notes?.trim() || "";
  return text || null;
}

/**
 * Transacción Drizzle (tipado flexible, mismo patrón que ensure-oa-on-assign.ts).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tx = any;

/**
 * Orden monótono de estados de Pedido — solo se usa para no retroceder al
 * asignar un trabajo. No confundir con el estado del work item (otra
 * máquina de estados). "EN_PROCESO"/"TERMINADO" son alias legacy que el
 * CHECK constraint de production_pedidos todavía admite en lectura.
 */
const PEDIDO_STATUS_RANK: Record<string, number> = {
  INGRESO: 0,
  EN_ELABORACION: 1,
  EN_PROCESO: 1,
  EN_ENVASADO: 2,
  EN_CODIFICADO: 3,
  LISTO_PARA_ENTREGAR: 4,
  TERMINADO: 4,
  ENTREGADO: 5,
};

/**
 * ASIGNAR NO ES ENTREGAR. Asignar un trabajo a Envasado o a Codificado es PLANIFICACIÓN: no mueve el estado del pedido. Esos estados
 * (EN_ENVASADO, EN_CODIFICADO) los escriben ÚNICAMENTE las entregas reales entre sectores: Elaboración → Envasado
 * (sendElaboracionToEnvasadoDurable) y Envasado → Codificado (handoffToCodificado*). Solo la asignación a Elaboración marca el pedido
 * como EN_ELABORACION (Producción lo envió a Elaboración). Productos sin Elaboración: conservan su estado hasta que el sector ejecute.
 */
function targetPedidoStatusForSector(
  sector: PlanningWorkItemRecord["sector"]
): "EN_ELABORACION" | null {
  if (sector === "ELABORACION") return "EN_ELABORACION";
  return null;
}

/**
 * Al asignar un trabajo a ELABORACIÓN con Pedido vinculado, el Pedido pasa a EN_ELABORACION — nunca retrocede y nunca duplica
 * (no-op si ya está en ese estado o más adelante). Asignar a Envasado/Codificado NO cambia el estado (ver targetPedidoStatusForSector). Reusa
 * production_pedido_status_events para la auditoría — mismo patrón que
 * touchPedidoEnEnvasado/touchPedidoListoParaEntregar.
 */
async function touchPedidoOnAssign(
  tx: Tx,
  workItemId: string,
  pedido: { id: string; estado: string | null },
  actor: PlanningActor,
  sector: PlanningWorkItemRecord["sector"]
): Promise<void> {
  const target = targetPedidoStatusForSector(sector);
  if (!target) return;
  const from = pedido.estado;
  const fromRank = PEDIDO_STATUS_RANK[from ?? "INGRESO"] ?? 0;
  const targetRank = PEDIDO_STATUS_RANK[target];
  if (fromRank >= targetRank) return;

  await tx
    .update(productionPedidos)
    .set({ estado: target, updatedBy: actor.email, updatedAt: new Date() })
    .where(eq(productionPedidos.id, pedido.id));

  await tx.insert(productionPedidoStatusEvents).values({
    pedidoId: pedido.id,
    workItemId,
    fromEstado: from,
    toEstado: target,
    actorEmail: actor.email,
    actorSector: actor.sector,
    event: "WORK_ITEM_ASSIGNED",
    motivo: null,
  });
}

/**
 * Asigna un trabajo publicado en Neon de forma atómica e idempotente.
 * Regla: 1 trabajo = 1 OA. Para Envasado Masivo/Premium/Codificado: si hay
 * número de OA y no existe, la crea automáticamente con ese mismo número
 * dentro de la misma transacción.
 */
async function assignWorkItemDurableImpl(
  input: WorkAssignmentInput,
  actor: PlanningActor,
  operationId: string = randomUUID(),
  /**
   * Uso interno del circuito (Elaboración → Envasado): `tx` reutiliza la transacción del llamador (todo o nada) y
   * `skipRoleCheck` omite el permiso de asignar (el llamador ya validó SU propio permiso). Nunca expuesto por API.
   */
  opts?: { tx?: Tx; skipRoleCheck?: boolean }
): Promise<WorkAssignmentResult> {
  if (!opts?.skipRoleCheck && actor.sector !== "PRODUCCION" && actor.sector !== "DIRECCION") {
    throw new PlanningForbiddenError(
      "No tenés permiso para asignar trabajos."
    );
  }

  const key = input.idempotencyKey?.trim();
  if (!key || key.length < 8 || key.length > 128) {
    throw new PlanningValidationError(
      "idempotencyKey inválida (8–128 caracteres)."
    );
  }

  if (!input.client?.trim() || !input.product?.trim() || !input.plannedQuantity?.trim()) {
    throw new PlanningValidationError(
      "Completá cliente, producto y cantidad."
    );
  }

  // La fecha es OPCIONAL: sin "Desde" el trabajo se guarda sin fecha (NULL), sin semana y sin rango.
  const plannedDate: string | null = input.plannedDate?.trim() ? assertIsoDate(input.plannedDate, "Desde") : null;
  const plannedDateTo: string | null = plannedDate
    ? input.plannedDateTo?.trim()
      ? assertIsoDate(input.plannedDateTo, "Hasta")
      : plannedDate
    : null;
  if (plannedDate && plannedDateTo && plannedDateTo < plannedDate) {
    throw new PlanningValidationError("Hasta no puede ser anterior a Desde.");
  }

  const line = normalizeLine(input.line);
  const branchOwner = normalizeBranchOwner(input.branchOwner);
  const assignment = assertSectorAssignment(input.sector, line, branchOwner);
  const weekStart = plannedDate ? weekStartMonday(plannedDate) : null;
  const originRef = idempotencyOriginRef(key);
  const notes = composeNotes(input);
  const orderNumberRaw = input.orderNumber?.trim() || null;
  const orderId = input.orderId?.trim() || null;
  const forceLink = Boolean(input.forceLink);
  const productCode = input.productCode?.trim() || "";
  const scheduledItemId = input.scheduledDeliveryItemId?.trim() || null;
  const productionPedidoId = input.productionPedidoId?.trim() || null;

  try {
    const run = async (tx: Tx): Promise<WorkAssignmentResult> => {
      const [existing] = await tx
        .select()
        .from(workItems)
        .where(eq(workItems.originRef, originRef))
        .limit(1);

      if (existing) {
        let orderMeta: WorkAssignmentResult["order"] = null;
        if (existing.orderId) {
          const [linked] = await tx
            .select({
              id: operationalOrders.id,
              orderNumber: operationalOrders.orderNumber,
              assignedSector: operationalOrders.assignedSector,
              linkedWorkItemId: operationalOrders.linkedWorkItemId,
            })
            .from(operationalOrders)
            .where(eq(operationalOrders.id, existing.orderId))
            .limit(1);
          if (linked) {
            orderMeta = { ...linked, created: false, linked: true };
          }
        } else if (existing.id) {
          const [linked] = await tx
            .select({
              id: operationalOrders.id,
              orderNumber: operationalOrders.orderNumber,
              assignedSector: operationalOrders.assignedSector,
              linkedWorkItemId: operationalOrders.linkedWorkItemId,
            })
            .from(operationalOrders)
            .where(eq(operationalOrders.linkedWorkItemId, existing.id))
            .limit(1);
          if (linked) {
            orderMeta = { ...linked, created: false, linked: true };
          }
        }
        return {
          item: mapItemRow(existing),
          replayed: true,
          order: orderMeta,
          operationId,
        };
      }

      let pedidoSnapshot: { id: string; estado: string | null } | null = null;
      if (productionPedidoId) {
        const [foundPedido] = await tx
          .select({ id: productionPedidos.id, estado: productionPedidos.estado })
          .from(productionPedidos)
          .where(
            and(
              eq(productionPedidos.id, productionPedidoId),
              sql`${productionPedidos.deletedAt} IS NULL`
            )
          )
          .limit(1);
        if (!foundPedido) {
          throw new PlanningValidationError("Pedido no encontrado.");
        }
        pedidoSnapshot = foundPedido;
      }

      let week: typeof planningWeeks.$inferSelect | undefined = weekStart
        ? (
            await tx
              .select()
              .from(planningWeeks)
              .where(eq(planningWeeks.weekStart, weekStart))
              .limit(1)
          )[0]
        : undefined;

      const now = new Date();

      if (!weekStart) {
        // Sin fecha asignada: no corresponde a ninguna semana de planificación.
      } else if (!week) {
        const [created] = await tx
          .insert(planningWeeks)
          .values({
            weekStart,
            label: `Semana ${weekStart}`,
            status: "PUBLISHED",
            publishedAt: now,
            createdBy: actor.email,
          })
          .returning();
        week = created;
      } else if (week.status === "DRAFT") {
        const [published] = await tx
          .update(planningWeeks)
          .set({
            status: "PUBLISHED",
            publishedAt: now,
            version: sql`${planningWeeks.version} + 1`,
            updatedAt: now,
          })
          .where(
            and(eq(planningWeeks.id, week.id), eq(planningWeeks.status, "DRAFT"))
          )
          .returning();
        if (!published) {
          throw new PlanningConflictError(
            "La semana cambió durante la asignación. Reintentá.",
            {
              id: week.id,
              weekStart: String(week.weekStart),
              label: week.label,
              status: week.status,
              publishedAt: week.publishedAt?.toISOString() ?? null,
              createdBy: week.createdBy,
              version: week.version,
              createdAt: week.createdAt.toISOString(),
              updatedAt: week.updatedAt.toISOString(),
            }
          );
        }
        await tx
          .update(workItems)
          .set({
            status: "PUBLICADO",
            publishedAt: now,
            version: sql`${workItems.version} + 1`,
            updatedAt: now,
          })
          .where(
            and(
              eq(workItems.planningWeekId, week!.id),
              eq(workItems.status, "BORRADOR")
            )
          );
        week = published;
      }

      let orderRow: {
        id: string;
        orderNumber: string;
        assignedSector: string;
        linkedWorkItemId: string | null;
        type: string;
        created?: boolean;
        linked?: boolean;
        filledEmptyFields?: string[];
        reusedByIdentity?: boolean;
      } | null = null;

      // Vínculo Asignación de Lotes → WorkItem: si el cliente eligió (o el
      // diálogo auto-resolvió) una fila puntual, el SERVER la relee fresca
      // acá mismo — nunca confía en el packagingLote/packagingVto que el
      // cliente mostró, que pudo quedar desactualizado si alguien editó
      // Asignación de Lotes mientras el diálogo estaba abierto. Se resuelve
      // ANTES de crear/vincular la OA/OE para que también queden con el
      // valor correcto. Solo aplica a sectores con packaging (Elaboración
      // no tiene estos campos, igual que ya filtraba el resto de este
      // archivo).
      let matchedAsignacionLoteId: string | null = null;
      let resolvedPackagingLote = input.packagingLote?.trim() || null;
      let resolvedPackagingVto = input.packagingVto?.trim() || null;
      const asignacionLoteId = input.asignacionLoteId?.trim() || null;
      let loteLinkMethod: "MANUAL" | "AUTO" | null = null;
      if (asignacionLoteId || (!resolvedPackagingLote && !resolvedPackagingVto)) {
        const rows = await tx.select().from(asignacionLotes).where(eq(asignacionLotes.archived, false));
        const candidates = rows.map((row: typeof asignacionLotes.$inferSelect) => ({
          id: row.id,
          lote: row.lote,
          vto: row.vto,
          producto: row.producto,
          marca: row.marca,
          codigo: row.codigo,
          cantidades: Number(row.cantidades) || 0,
          fecha: row.fecha,
          archived: row.archived,
        }));
        const criteria = { cliente: input.client, producto: input.product };
        if (asignacionLoteId) {
          const fresh = findAsignacionLoteByIdForWorkItem(candidates, asignacionLoteId, criteria);
          if (fresh) {
            matchedAsignacionLoteId = fresh.id;
            loteLinkMethod = "MANUAL";
            resolvedPackagingLote = fresh.lote?.trim() || null;
            resolvedPackagingVto = fresh.vto?.trim() || null;
          }
          // Si ya no existe/no coincide se ignora en silencio: nunca bloquea.
        } else {
          // Sin elección ni lote tipeado: el SERVER resuelve solo si hay UNA
          // coincidencia inequívoca (misma regla que el diálogo). Ambigua o
          // sin coincidencia => queda «LOTE PENDIENTE DE ASIGNACIÓN», sin
          // adivinar.
          const resolution = resolveAsignacionLoteForWorkItem(candidates, criteria);
          if (resolution.status === "found") {
            matchedAsignacionLoteId = resolution.candidate.id;
            loteLinkMethod = "AUTO";
            resolvedPackagingLote = resolution.candidate.lote?.trim() || null;
            resolvedPackagingVto = resolution.candidate.vto?.trim() || null;
          }
        }
      }

      // Entrega programada confirmada por Producción: completa SOLO lo que quedó vacío (nunca pisa lo que el usuario
      // cargó) y valida vigencia/sector. El vínculo se inserta más abajo, en esta misma transacción.
      let deliveryDateEff = input.deliveryDate?.trim() || null;
      let unitEff = input.unit;
      if (scheduledItemId) {
        const si = await readDeliveryItemForAssignment(tx, scheduledItemId);
        if (!si || si.deleted) throw new PlanningValidationError("La entrega programada elegida ya no existe.");
        if (si.state === "cancelada") throw new PlanningValidationError("La entrega programada elegida está cancelada.");
        if (si.sector && si.sector !== input.sector) {
          throw new PlanningValidationError("La entrega programada elegida es de otro sector de Envasado.");
        }
        if (!deliveryDateEff) deliveryDateEff = si.deliveryDate;
        if (!unitEff?.trim() && si.unit) unitEff = si.unit;
        if (input.sector !== "ELABORACION") {
          if (!resolvedPackagingLote && si.lot) resolvedPackagingLote = si.lot;
          if (!resolvedPackagingVto && si.vto) resolvedPackagingVto = si.vto;
        }
      }

      // Identidad funcional OA/OE = PEDIDO + PRODUCTO + LOTE (ver
      // order-identity.ts) — solo tiene sentido cuando el trabajo se
      // origina desde un Pedido real; sin Pedido se mantiene el
      // comportamiento legacy (1 trabajo = 1 OA/OE por número exacto), sin
      // cambios. El lote se computa DESPUÉS de resolverlo arriba (Sección
      // 4 del pedido: "no crear la OA antes de conocer el lote si el lote
      // puede resolverse automáticamente").
      const productIdentityKey = productionPedidoId
        ? computeProductIdentityKey(input.product.trim(), productCode || null)
        : null;
      const loteIdentityKey = productionPedidoId
        ? computeLoteIdentityKey(matchedAsignacionLoteId, resolvedPackagingLote)
        : null;

      // Envasado Masivo / Premium / Codificado: auto-crear o vincular OA.
      if (isPackagingOaSector(input.sector) && (orderNumberRaw || orderId)) {
        let numberForEnsure = orderNumberRaw;
        if (orderId && !numberForEnsure) {
          const [byId] = await tx
            .select({ orderNumber: operationalOrders.orderNumber })
            .from(operationalOrders)
            .where(eq(operationalOrders.id, orderId))
            .limit(1);
          numberForEnsure = byId?.orderNumber ?? null;
        }
        if (!numberForEnsure) {
          throw new PlanningValidationError("No se encontró la OA indicada.");
        }

        const ensured = await ensureOaForAssignment(tx, {
          orderNumberRaw: numberForEnsure,
          sector: input.sector,
          product: input.product.trim(),
          client: input.client.trim(),
          lot: resolvedPackagingLote ?? "",
          vto: resolvedPackagingVto ?? "",
          code: productCode,
          quantity: input.plannedQuantity.trim(),
          notes,
          assignmentDate: plannedDate ?? "",
          forceLink,
          actorEmail: actor.email,
          actorSector: actor.sector,
          pedidoId: productionPedidoId,
          productIdentityKey,
          loteIdentityKey,
        });

        orderRow = {
          id: ensured.id,
          orderNumber: ensured.orderNumber,
          assignedSector: ensured.assignedSector,
          linkedWorkItemId: ensured.linkedWorkItemId,
          type: "OA",
          created: ensured.created,
          linked: ensured.linked,
          filledEmptyFields: ensured.filledEmptyFields,
          reusedByIdentity: ensured.reusedByIdentity,
        };
      } else if (input.sector === "ELABORACION" && (orderNumberRaw || orderId)) {
        // Elaboración: auto-crear o vincular OE (mismo patrón que OA arriba
        // — antes esta rama caía en el lookup obligatorio de más abajo, que
        // hacía fallar la asignación si el OE autogenerado desde el N° de
        // Pedido todavía no existía).
        let numberForEnsure = orderNumberRaw;
        if (orderId && !numberForEnsure) {
          const [byId] = await tx
            .select({ orderNumber: operationalOrders.orderNumber })
            .from(operationalOrders)
            .where(eq(operationalOrders.id, orderId))
            .limit(1);
          numberForEnsure = byId?.orderNumber ?? null;
        }
        if (!numberForEnsure) {
          throw new PlanningValidationError("No se encontró la OE indicada.");
        }

        const ensured = await ensureOeForAssignment(tx, {
          orderNumberRaw: numberForEnsure,
          sector: "ELABORACION",
          product: input.product.trim(),
          client: input.client.trim(),
          lot: resolvedPackagingLote ?? "",
          code: productCode,
          quantity: input.plannedQuantity.trim(),
          notes,
          assignmentDate: plannedDate ?? "",
          forceLink,
          actorEmail: actor.email,
          actorSector: actor.sector,
          pedidoId: productionPedidoId,
          productIdentityKey,
          loteIdentityKey,
        });

        orderRow = {
          id: ensured.id,
          orderNumber: ensured.orderNumber,
          assignedSector: ensured.assignedSector,
          linkedWorkItemId: ensured.linkedWorkItemId,
          type: "OE",
          created: ensured.created,
          linked: ensured.linked,
          filledEmptyFields: ensured.filledEmptyFields,
          reusedByIdentity: ensured.reusedByIdentity,
        };
      } else if (orderId || orderNumberRaw) {
        // Otros casos residuales (ningún sector asignable actual llega
        // acá): lookup obligatorio, sin auto-crear.
        const lookupNumber = orderNumberRaw
          ? input.sector === "ELABORACION"
            ? orderNumberRaw.trim().toUpperCase().replace(/\s+/g, "")
            : normalizeOaOrderNumber(orderNumberRaw)
          : null;

        const [found] = orderId
          ? await tx
              .select({
                id: operationalOrders.id,
                orderNumber: operationalOrders.orderNumber,
                assignedSector: operationalOrders.assignedSector,
                linkedWorkItemId: operationalOrders.linkedWorkItemId,
                type: operationalOrders.type,
              })
              .from(operationalOrders)
              .where(eq(operationalOrders.id, orderId))
              .limit(1)
          : await tx
              .select({
                id: operationalOrders.id,
                orderNumber: operationalOrders.orderNumber,
                assignedSector: operationalOrders.assignedSector,
                linkedWorkItemId: operationalOrders.linkedWorkItemId,
                type: operationalOrders.type,
              })
              .from(operationalOrders)
              .where(eq(operationalOrders.orderNumber, lookupNumber!))
              .limit(1);

        if (!found) {
          throw new PlanningValidationError(
            "No se encontró la orden indicada (OE/OA)."
          );
        }

        if (found.linkedWorkItemId && found.linkedWorkItemId.trim() !== "") {
          throw new PlanningConflictError(
            "Esta orden ya tiene un trabajo asignado.",
            {
              id: "already-assigned",
              planningWeekId: week?.id ?? null,
              plannedDate,
              client: input.client.trim(),
              product: input.product.trim(),
              plannedQuantity: input.plannedQuantity.trim(),
              unit: input.unit ?? "KG",
              sector: input.sector,
              line: assignment.line,
              branchOwner: assignment.branchOwner,
              priority: "NORMAL",
              notes: null,
              status: "PUBLICADO",
              publishedAt: null,
              createdBy: actor.email,
              source: "native",
              originRef: found.linkedWorkItemId,
              version: 1,
              createdAt: now.toISOString(),
              updatedAt: now.toISOString(),
            }
          );
        }

        const expectedType = input.sector === "ELABORACION" ? "OE" : "OA";
        if (found.type !== expectedType) {
          throw new PlanningValidationError(
            `La referencia debe ser una ${expectedType}.`
          );
        }

        orderRow = { ...found, created: false, linked: true };
      }

      const [inserted] = await tx
        .insert(workItems)
        .values({
          planningWeekId: week?.id ?? null,
          plannedDate,
          plannedDateTo: !plannedDate || plannedDateTo === plannedDate ? null : plannedDateTo,
          client: input.client.trim(),
          product: input.product.trim(),
          plannedQuantity: input.plannedQuantity.trim(),
          unit:
            (unitEff ?? (input.sector === "ELABORACION" ? "kg" : "un.")).trim() ||
            "KG",
          sector: input.sector,
          line: assignment.line,
          branchOwner: assignment.branchOwner,
          priority: "NORMAL",
          notes,
          packagingLote: resolvedPackagingLote,
          packagingVto: resolvedPackagingVto,
          asignacionLoteId: matchedAsignacionLoteId,
          loteLinkMethod,
          loteLinkedAt: matchedAsignacionLoteId ? now : null,
          loteLinkedBy: matchedAsignacionLoteId ? actor.email : null,
          packagingTotalUnits: (() => {
            const unit = unitEff ?? (input.sector === "ELABORACION" ? "kg" : "un.");
            const parsed = isIntegerUnit(unit)
              ? parseArInteger(input.plannedQuantity)
              : parseArDecimal(input.plannedQuantity);
            return parsed.ok ? parsed.value : null;
          })(),
          orderId: orderRow?.id ?? null,
          orderNumber: orderRow?.orderNumber ?? orderNumberRaw,
          productionPedidoId,
          deliveryDate: deliveryDateEff,
          status: "PUBLICADO",
          publishedAt: now,
          createdBy: actor.email,
          source: "native",
          originRef,
        })
        .returning();

      let orderMeta: WorkAssignmentResult["order"] = null;
      if (orderRow) {
        const [updatedOrder] = await tx
          .update(operationalOrders)
          .set({
            assignedSector: input.sector,
            linkedWorkItemId: inserted.id,
            updatedBy: actor.email,
            updatedAt: now,
            version: sql`${operationalOrders.version} + 1`,
          })
          .where(
            and(
              eq(operationalOrders.id, orderRow.id),
              or(isNull(operationalOrders.linkedWorkItemId), eq(operationalOrders.linkedWorkItemId, ""))
            )
          )
          .returning({
            id: operationalOrders.id,
            orderNumber: operationalOrders.orderNumber,
            assignedSector: operationalOrders.assignedSector,
            linkedWorkItemId: operationalOrders.linkedWorkItemId,
          });

        // 1 trabajo = 1 OA/OE: la actualización condicional de arriba (WHERE
        // linkedWorkItemId IS NULL) es la que hace cumplir la regla ante una
        // carrera — si no devolvió fila, otra transacción ya vinculó esta
        // orden primero. EXCEPCIÓN deliberada: reuso legítimo por identidad
        // (mismo Pedido+Producto+Lote) — ahí SÍ es esperable que otro
        // WorkItem ya haya reclamado `linkedWorkItemId` como "principal";
        // este WorkItem igual queda correctamente vinculado vía
        // `work_items.order_id` (ya insertado arriba), nunca es un conflicto.
        if (!updatedOrder) {
          if (!orderRow.reusedByIdentity) {
            throw new PlanningConflictError(
              "Esta orden ya tiene un trabajo asignado.",
              mapItemRow(inserted)
            );
          }
          const [current] = await tx
            .select({
              id: operationalOrders.id,
              orderNumber: operationalOrders.orderNumber,
              assignedSector: operationalOrders.assignedSector,
              linkedWorkItemId: operationalOrders.linkedWorkItemId,
            })
            .from(operationalOrders)
            .where(eq(operationalOrders.id, orderRow.id))
            .limit(1);
          orderMeta = current
            ? {
                ...current,
                created: Boolean(orderRow.created),
                linked: true,
                filledEmptyFields: orderRow.filledEmptyFields ?? [],
              }
            : null;
        } else {
          if (
            updatedOrder.linkedWorkItemId !== inserted.id ||
            updatedOrder.assignedSector !== input.sector
          ) {
            throw new PlanningValidationError(
              "No se pudo confirmar la coherencia OA/OE ↔ trabajo. Reintentá."
            );
          }
          orderMeta = {
            ...updatedOrder,
            created: Boolean(orderRow.created),
            linked: !orderRow.created,
            filledEmptyFields: orderRow.filledEmptyFields ?? [],
          };
        }
      }

      await tx.insert(operationalEvents).values({
        workItemId: inserted.id,
        planningWeekId: week?.id ?? null,
        type: "ITEM_ASSIGNED",
        fromStatus: null,
        toStatus: "PUBLICADO",
        actorEmail: actor.email,
        actorSector: actor.sector,
        note:
          `operationId=${operationId};oa=${orderMeta?.orderNumber ?? "none"};oaCreated=${orderMeta?.created ?? false}` +
          (matchedAsignacionLoteId
            ? `;loteSource=ASIGNACION_LOTES;asignacionLoteId=${matchedAsignacionLoteId};loteLinkMethod=${loteLinkMethod}`
            : ""),
      });

      if (pedidoSnapshot) {
        await touchPedidoOnAssign(tx, inserted.id, pedidoSnapshot, actor, input.sector);
      }

      // Vínculo con la entrega programada (misma transacción: o se crea el trabajo CON su vínculo, o ninguno de los dos).
      if (scheduledItemId) {
        await linkWorkInTx(tx, { email: actor.email, sector: actor.sector }, { itemId: scheduledItemId, workItemId: inserted.id, requireMatch: true });
      }

      const [confirmed] = await tx
        .select()
        .from(workItems)
        .where(eq(workItems.id, inserted.id))
        .limit(1);

      if (!confirmed || confirmed.status !== "PUBLICADO") {
        throw new PlanningValidationError(
          "No se pudo confirmar el guardado en Neon. Reintentá."
        );
      }

      return {
        item: mapItemRow(confirmed),
        replayed: false,
        order: orderMeta,
        operationId,
      };
    };
    if (opts?.tx) return await run(opts.tx);
    const done = await getDb().transaction(run);
    // Fuera de una transacción ajena: la identidad (código) del cliente se asigna ya confirmado el alta.
    await linkWorkSafe(done.item?.id, done.item?.client, "asignacion", null);
    // Portal de Clientes: aviso inmediato (en segundo plano, jamás afecta esta operación).
    if (!opts?.tx) schedulePortalPush({ workItemId: done.item?.id ?? null });
    return done;
  } catch (err) {
    logSanitizedError(operationId, "work-assignment", err);
    throw err;
  }
}


export async function assignWorkItemDurable(...args: Parameters<typeof assignWorkItemDurableImpl>): ReturnType<typeof assignWorkItemDurableImpl> {
  try {
    return await assignWorkItemDurableImpl(...args);
  } finally {
    triggerMeControlSync();
  }
}
