import "server-only";

import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { isMissingSchemaError } from "@/lib/db/missing-schema";
import { isSuperadminEmail } from "@/lib/auth/superadmin";
import { OrdersForbiddenError, OrdersNotFoundError, OrdersValidationError } from "@/lib/orders/types";
import { findPedidoWorkIds, loadFacts } from "@/lib/portal/data-service";
import { adjustmentHeadroom, finalDeliveriesOf, planHistoricalDeliveries, sumClientDeliveries, sumDeliveries } from "@/lib/portal/quantities";
import { codificadoChildren, toWorkFact } from "@/lib/portal/overview";
import { clientDeliveryConflictMessage } from "./invariants";
import { pedidoQuantitiesFromFacts, resolvePedidoEstadosFromFacts } from "./estado-real-rules";

/**
 * Entregas EFECTIVAS al cliente de un pedido (`production_pedido_client_deliveries`, 0102): cantidad + fecha, vínculo por ID.
 * Alta idempotente (clave) y serializada por pedido (`for update`); valida contra lo DISPONIBLE PARA RETIRAR. Anular = borrado lógico.
 * No toca stock, estados ni entregas entre sectores: el estado (LISTO/ENTREGADO) se deriva en lectura (`quantities.ts`).
 */
export type ClientDeliveryActor = { email: string; sector: string; roleId?: string | null };
export type ClientDeliveryRecord = {
  id: string; pedidoId: string; quantity: number; deliveredAt: string; registeredBy: string; note: string | null; voidedAt: string | null;
  /** «registro» (cargada con «Entrega al cliente») o «historico» (reconocida al reabrir el pedido, fecha/cantidad originales). */
  origin: "registro" | "historico";
  /** Número de parcial correlativo dentro del pedido (1, 2, 3…); null en un parcial derivado todavía no materializado. */
  partialNo: number | null;
  /** OP del pedido al registrar el parcial (trazabilidad; el vínculo real es el ID del pedido) y lote, si aplica. */
  pedidoOp: string | null;
  lot: string | null;
  replacesId: string | null;
  /** Entrega histórica DERIVADA (pedido cerrado que todavía no se reabrió): solo lectura, se materializa al reabrir. */
  derived?: boolean;
};
export type ProductionAdjustmentRecord = { id: string; pedidoId: string; quantity: number; adjustedAt: string; registeredBy: string; reason: string; voidedAt: string | null };
/** Reabrir / regularizar: Producción, Administración y Dirección (y superadmin). Depósito solo registra entregas. */
const REGULARIZE_SECTORS = new Set(["PRODUCCION", "ADMINISTRACION", "DIRECCION"]);
export const canRegularizePedido = (a: ClientDeliveryActor): boolean => isSuperadminEmail(a.email) || String(a.roleId ?? "").toUpperCase() === "ROL-SU" || REGULARIZE_SECTORS.has(String(a.sector ?? "").toUpperCase());
const assertRegularize = (a: ClientDeliveryActor) => {
  if (!canRegularizePedido(a)) throw new OrdersForbiddenError("Solo Producción, Administración o Dirección pueden reabrir o regularizar un pedido.");
};

const SECTORS = new Set(["PRODUCCION", "ADMINISTRACION", "DEPOSITO", "MATERIA_PRIMA", "DIRECCION"]);
export function canManageClientDeliveries(a: ClientDeliveryActor): boolean {
  return isSuperadminEmail(a.email) || String(a.roleId ?? "").toUpperCase() === "ROL-SU" || SECTORS.has(String(a.sector ?? "").toUpperCase());
}
const assertActor = (a: ClientDeliveryActor) => {
  if (!canManageClientDeliveries(a)) throw new OrdersForbiddenError("Solo Producción, Administración, Depósito o Dirección pueden registrar entregas al cliente.");
};

type Tx = { execute: (q: ReturnType<typeof sql>) => Promise<{ rows: unknown[] }> };
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString());
const map = (r: Record<string, unknown>): ClientDeliveryRecord => ({
  id: String(r.id), pedidoId: String(r.production_pedido_id), quantity: Number(r.quantity), deliveredAt: iso(r.delivered_at), registeredBy: String(r.registered_by),
  note: r.note == null ? null : String(r.note), voidedAt: r.voided_at == null ? null : iso(r.voided_at),
  origin: String(r.origin ?? "registro") === "historico" ? "historico" : "registro",
  partialNo: r.partial_no == null ? null : Number(r.partial_no),
  pedidoOp: r.pedido_op == null ? null : String(r.pedido_op),
  lot: r.lot == null ? null : String(r.lot),
  replacesId: r.replaces_id == null ? null : String(r.replaces_id),
});
const mapAdj = (r: Record<string, unknown>): ProductionAdjustmentRecord => ({
  id: String(r.id), pedidoId: String(r.production_pedido_id), quantity: Number(r.quantity), adjustedAt: iso(r.adjusted_at), registeredBy: String(r.registered_by),
  reason: String(r.reason), voidedAt: r.voided_at == null ? null : iso(r.voided_at),
});
const missing = async <T,>(fn: () => Promise<T>, fallback: T): Promise<T> => {
  try { return await fn(); } catch (err) { if (isMissingSchemaError(err)) return fallback; throw err; }
};

/** Entregas finales del último sector (lo que el sistema registró como producido) de UN pedido. Misma función de la lectura. */
async function loadFinalDeliveries(db: Tx, pedidoId: string) {
  const workIds = await findPedidoWorkIds(db as never, [pedidoId]);
  if (!workIds.length) return { finals: [], produced: 0 };
  const input = await loadFacts(db as never, workIds);
  const rows = input.works.filter((w) => w.productionPedidoId === pedidoId);
  const children = codificadoChildren(input.works, input.deliveries);
  const facts = rows.map((w) => toWorkFact(w, { events: input.events.filter((e) => e.workItemId === w.id), deliveries: input.deliveries.filter((d) => d.workItemId === w.id), hasCodificadoChild: children.has(w.id) }));
  const finals = finalDeliveriesOf(facts);
  return { finals, produced: sumDeliveries(finals) };
}

/** Reabrir/regularizar/anular: el estado ya notificado sube al derivado (en la MISMA transacción) y no se emite ningún aviso retroactivo. */
async function silencePush(t: Tx, pedidoId: string) {
  const { silencePushStateForPedido } = await import("@/lib/portal/push/push-service");
  await silencePushStateForPedido(t as never, pedidoId);
}

async function audit(t: Tx, pedidoId: string, actor: ClientDeliveryActor, from: string | null, to: string, event: string, motivo: string) {
  await t.execute(sql`
    insert into production_pedido_status_events (id, pedido_id, from_estado, to_estado, actor_email, actor_sector, event, motivo)
    values (${randomUUID()}::uuid, ${pedidoId}::uuid, ${from}, ${to}, ${actor.email}, ${actor.sector}, ${event}, ${motivo})`);
}

/** Cantidades vigentes del pedido (misma función que Portal y GENUS OS). null si el pedido no tiene producción viva. */
export async function loadPedidoQuantities(db: Tx, pedidoId: string) {
  const workIds = await findPedidoWorkIds(db as never, [pedidoId]);
  if (!workIds.length) return null;
  const facts = await loadFacts(db as never, workIds);
  return pedidoQuantitiesFromFacts(facts, pedidoId);
}

export async function listClientDeliveries(actor: ClientDeliveryActor, pedidoId: string) {
  assertActor(actor);
  const db = getDb() as unknown as Tx;
  const rows = (await db.execute(sql`select * from production_pedido_client_deliveries where production_pedido_id = ${pedidoId}::uuid order by delivered_at, created_at`)).rows as Record<string, unknown>[];
  const adjustments = (await missing(async () => (await db.execute(sql`select * from production_pedido_production_adjustments where production_pedido_id = ${pedidoId}::uuid order by adjusted_at, created_at`)).rows as Record<string, unknown>[], [])).map(mapAdj);
  const q = await loadPedidoQuantities(db, pedidoId);
  const estado = String(((await db.execute(sql`select estado from production_pedidos where id = ${pedidoId}::uuid`)).rows[0] as { estado?: string } | undefined)?.estado ?? "");
  const closed = estado.trim().toUpperCase() === "ENTREGADO";
  let items = rows.map(map);
  // Historial UNIFICADO: un pedido cerrado sin entregas registradas muestra las históricas (derivadas, se materializan al reabrir).
  if (closed && !items.some((i) => !i.voidedAt)) {
    const { finals, produced } = await loadFinalDeliveries(db, pedidoId);
    const derived = planHistoricalDeliveries(finals, produced, 0).map((d): ClientDeliveryRecord => ({
      id: `hist:${d.key}`, pedidoId, quantity: d.quantity, deliveredAt: iso(d.at), registeredBy: "Histórico", note: "Entrega histórica (último sector)", voidedAt: null, origin: "historico", partialNo: null, pedidoOp: null, lot: null, replacesId: null, derived: true,
    }));
    items = [...items, ...derived];
  }
  return { items, adjustments, quantities: q, closed };
}

export async function registerClientDelivery(
  actor: ClientDeliveryActor,
  input: { pedidoId: string; quantity: number; deliveredAt: string; note?: string | null; lot?: string | null; idempotencyKey?: string | null; /** Confirma un excedente legítimo (entregado acumulado > solicitado). */ confirmExcess?: boolean }
): Promise<{ record: ClientDeliveryRecord; duplicate: boolean; excess: number }> {
  assertActor(actor);
  const quantity = Number(input.quantity);
  if (!Number.isFinite(quantity) || quantity <= 0) throw new OrdersValidationError("La cantidad entregada debe ser mayor a 0.");
  const when = new Date(input.deliveredAt);
  if (!input.deliveredAt || Number.isNaN(when.getTime())) throw new OrdersValidationError("Indicá la fecha de la entrega.");
  if (when.getTime() > Date.now() + 36 * 3600_000) throw new OrdersValidationError("La fecha de entrega no puede ser futura.");
  const key = (input.idempotencyKey ?? "").trim() || `auto:${randomUUID()}`;
  const db = getDb();
  return db.transaction(async (tx) => {
    const t = tx as unknown as Tx;
    const ped = (await t.execute(sql`select id, op, q from production_pedidos where id = ${input.pedidoId}::uuid and deleted_at is null for update`)).rows as Array<{ id: string; op: string | null; q: unknown }>;
    if (!ped.length) throw new OrdersNotFoundError("Pedido no encontrado.");
    const dup = (await t.execute(sql`select * from production_pedido_client_deliveries where idempotency_key = ${key}`)).rows as Record<string, unknown>[];
    if (dup[0]) {
      // Reintento: misma clave, y SOLO del mismo pedido (una clave nunca puede devolver la entrega de otro pedido).
      if (String(dup[0].production_pedido_id) !== input.pedidoId) throw new OrdersValidationError("La clave de la operación ya fue usada en otro pedido.");
      return { record: map(dup[0]), duplicate: true, excess: 0 };
    }
    const q = await loadPedidoQuantities(t, input.pedidoId);
    if (!q) throw new OrdersValidationError("El pedido todavía no tiene producción finalizada para entregar.");
    // El LÍMITE es lo realmente terminado y disponible (producido − ya entregado), NO lo solicitado: se puede entregar más que lo pedido si existe.
    if (quantity > q.available + 1e-6) {
      throw new OrdersValidationError(`La cantidad (${quantity}) supera lo disponible para retirar (${q.available}).`);
    }
    const requested = q.requested;
    const after = (q.delivered ?? 0) + quantity;
    const excess = requested != null && after > requested + 1e-6 ? after - requested : 0;
    if (excess > 0 && input.confirmExcess !== true) {
      throw new OrdersValidationError(`Con esta entrega el total (${after}) supera lo solicitado (${requested}) en ${excess}. Confirmá el excedente para registrarla.`, "EXCESS_REQUIRES_CONFIRMATION");
    }
    const id = randomUUID();
    const note = (input.note ?? "").trim() || null;
    const lot = (input.lot ?? "").trim().slice(0, 80) || null;
    // Correlativo del pedido: MAX+1 sobre TODOS los parciales (anulados incluidos) bajo el bloqueo del pedido: nunca se reutiliza.
    const rows = (await t.execute(sql`
      insert into production_pedido_client_deliveries (id, production_pedido_id, quantity, delivered_at, registered_by, note, idempotency_key, partial_no, pedido_op, lot)
      values (${id}::uuid, ${input.pedidoId}::uuid, ${quantity}, ${when.toISOString()}::timestamptz, ${actor.email}, ${note}, ${key},
              (select coalesce(max(partial_no), 0) + 1 from production_pedido_client_deliveries where production_pedido_id = ${input.pedidoId}::uuid), ${ped[0]!.op ?? null}, ${lot})
      returning *`)).rows as Record<string, unknown>[];
    return { record: map(rows[0]!), duplicate: false, excess };
  });
}

/**
 * CORRECCIÓN AUTORIZADA de un parcial (Producción/Administración/Dirección): anula el parcial vigente (con motivo) y crea su reemplazo con el MISMO
 * número de parcial, en una sola transacción serializada por pedido. Mismas validaciones que el alta (límite = disponible, excedente confirmado).
 * Idempotente por clave. No toca stock ni producción. Queda en `production_pedido_status_events`.
 */
export async function correctClientDelivery(
  actor: ClientDeliveryActor,
  input: { deliveryId: string; quantity: number; deliveredAt: string; reason: string; lot?: string | null; idempotencyKey: string; confirmExcess?: boolean }
): Promise<{ record: ClientDeliveryRecord; duplicate: boolean; excess: number }> {
  assertRegularize(actor);
  const why = (input.reason ?? "").trim();
  if (!why) throw new OrdersValidationError("Indicá el motivo de la corrección.");
  const quantity = Number(input.quantity);
  if (!Number.isFinite(quantity) || quantity <= 0) throw new OrdersValidationError("La cantidad entregada debe ser mayor a 0.");
  const when = new Date(input.deliveredAt);
  if (!input.deliveredAt || Number.isNaN(when.getTime())) throw new OrdersValidationError("Indicá la fecha de la entrega.");
  if (when.getTime() > Date.now() + 36 * 3600_000) throw new OrdersValidationError("La fecha de entrega no puede ser futura.");
  const key = (input.idempotencyKey ?? "").trim();
  if (!key) throw new OrdersValidationError("Falta la clave de idempotencia de la operación.");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.deliveryId ?? "")) throw new OrdersNotFoundError("Entrega no encontrada o ya anulada.");
  return getDb().transaction(async (tx) => {
    const t = tx as unknown as Tx;
    const cur = (await t.execute(sql`select * from production_pedido_client_deliveries where id = ${input.deliveryId}::uuid`)).rows as Record<string, unknown>[];
    if (!cur[0]) throw new OrdersNotFoundError("Entrega no encontrada o ya anulada.");
    const pedidoId = String(cur[0].production_pedido_id);
    const ped = await lockPedido(t, pedidoId);
    const replay = (await t.execute(sql`select * from production_pedido_client_deliveries where idempotency_key = ${key}`)).rows as Record<string, unknown>[];
    if (replay[0]) {
      if (String(replay[0].production_pedido_id) !== pedidoId) throw new OrdersValidationError("La clave de la operación ya fue usada en otro pedido.");
      return { record: map(replay[0]), duplicate: true, excess: 0 };
    }
    const old = (await t.execute(sql`select * from production_pedido_client_deliveries where id = ${input.deliveryId}::uuid for update`)).rows as Record<string, unknown>[];
    if (!old[0] || old[0].voided_at != null) throw new OrdersNotFoundError("Entrega no encontrada o ya anulada.");
    const oldQty = Number(old[0].quantity);
    await t.execute(sql`update production_pedido_client_deliveries set voided_at = now(), voided_by = ${actor.email}, void_reason = ${`Corrección: ${why}`} where id = ${input.deliveryId}::uuid`);
    const q = await loadPedidoQuantities(t, pedidoId);
    if (!q) throw new OrdersValidationError("El pedido todavía no tiene producción finalizada para entregar.");
    if (quantity > q.available + 1e-6) throw new OrdersValidationError(`La cantidad (${quantity}) supera lo disponible para retirar (${q.available}).`);
    const after = (q.delivered ?? 0) + quantity;
    const excess = q.requested != null && after > q.requested + 1e-6 ? after - q.requested : 0;
    if (excess > 0 && input.confirmExcess !== true) {
      throw new OrdersValidationError(`Con esta corrección el total (${after}) supera lo solicitado (${q.requested}) en ${excess}. Confirmá el excedente.`, "EXCESS_REQUIRES_CONFIRMATION");
    }
    const lot = (input.lot ?? "").trim().slice(0, 80) || (old[0].lot == null ? null : String(old[0].lot));
    const rows = (await t.execute(sql`
      insert into production_pedido_client_deliveries (id, production_pedido_id, quantity, delivered_at, registered_by, note, idempotency_key, partial_no, pedido_op, lot, replaces_id)
      values (${randomUUID()}::uuid, ${pedidoId}::uuid, ${quantity}, ${when.toISOString()}::timestamptz, ${actor.email}, ${`Corrección del parcial ${old[0].partial_no ?? ""}: ${why}`}, ${key},
              ${old[0].partial_no == null ? null : Number(old[0].partial_no)}, ${old[0].pedido_op == null ? null : String(old[0].pedido_op)}, ${lot}, ${input.deliveryId}::uuid)
      returning *`)).rows as Record<string, unknown>[];
    await audit(t, pedidoId, actor, ped.estado, String(ped.estado ?? ""), "ENTREGA_CLIENTE_CORREGIDA", `parcial ${old[0].partial_no ?? "?"}: ${oldQty} → ${quantity}: ${why} [clave:${key}]`);
    await silencePush(t, pedidoId);
    return { record: map(rows[0]!), duplicate: false, excess };
  });
}

/** Producido (entregas finales + regularizado vigente) y entregado al cliente (vigente) de UN pedido. Misma fuente que la lectura. */
export async function loadPedidoProducedAndDelivered(t: Tx, pedidoId: string): Promise<{ produced: number; clientDelivered: number; hasProduction: boolean }> {
  const workIds = await findPedidoWorkIds(t as never, [pedidoId]);
  const { produced: finals } = workIds.length ? await loadFinalDeliveries(t, pedidoId) : { produced: 0 };
  const adj = Number(((await missing(async () => (await t.execute(sql`select coalesce(sum(quantity), 0)::float8 as s from production_pedido_production_adjustments where production_pedido_id = ${pedidoId}::uuid and voided_at is null`)).rows[0], { s: 0 })) as { s: unknown }).s);
  const cd = Number(((await t.execute(sql`select coalesce(sum(quantity), 0)::float8 as s from production_pedido_client_deliveries where production_pedido_id = ${pedidoId}::uuid and voided_at is null`)).rows[0] as { s: unknown }).s);
  return { produced: finals + adj, clientDelivered: cd, hasProduction: workIds.length > 0 };
}

/**
 * INVARIANTE I1 (entregado al cliente ≤ producido): para usar DENTRO de la transacción que anula/edita una entrega final, DESPUÉS de
 * aplicar el cambio. Bloquea (`for update`) los pedidos de los trabajos tocados (mismo orden que el resto del circuito: trabajo → pedido)
 * y devuelve el mensaje de rechazo si la producción quedaría por debajo de lo entregado al cliente (null si todo cubre). El que llama lanza
 * su propio error de dominio, lo que revierte la transacción completa.
 */
export async function findClientDeliveryConflict(db: unknown, workItemIds: string[]): Promise<string | null> {
  const t = db as Tx;
  if (!workItemIds.length) return null;
  const ids = sql.join(workItemIds.map((i) => sql`${i}::uuid`), sql`, `);
  const pedidos = ((await t.execute(sql`select distinct production_pedido_id::text as pid from work_items where id in (${ids}) and production_pedido_id is not null`)).rows as Array<{ pid: string }>).map((r) => r.pid).sort();
  for (const pid of pedidos) {
    await t.execute(sql`select id from production_pedidos where id = ${pid}::uuid for update`);
    const { produced, clientDelivered } = await loadPedidoProducedAndDelivered(t, pid);
    const msg = clientDeliveryConflictMessage(produced, clientDelivered);
    if (msg) return msg;
  }
  return null;
}

/**
 * Anular una entrega al cliente: transaccional, serializada por pedido (`for update`, igual que registrar), idempotente por clave
 * (la API la exige; sin clave se usa el id de la entrega: un reintento nunca anula dos veces), auditada en `production_pedido_status_events`
 * y sin aviso retroactivo (`silencePush`). No toca stock, `q` ni entregas entre sectores.
 */
export async function voidClientDelivery(actor: ClientDeliveryActor, id: string, reason: string, idempotencyKey?: string | null): Promise<ClientDeliveryRecord> {
  assertActor(actor);
  const why = (reason ?? "").trim();
  if (!why) throw new OrdersValidationError("Indicá el motivo de la anulación.");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id ?? "")) throw new OrdersNotFoundError("Entrega no encontrada o ya anulada.");
  const key = (idempotencyKey ?? "").trim() || `void:${id}`;
  const marker = `[clave:${key}]`;
  return getDb().transaction(async (tx) => {
    const t = tx as unknown as Tx;
    const cur = (await t.execute(sql`select production_pedido_id::text as pid from production_pedido_client_deliveries where id = ${id}::uuid`)).rows as Array<{ pid: string }>;
    if (!cur[0]) throw new OrdersNotFoundError("Entrega no encontrada o ya anulada.");
    const ped = await lockPedido(t, cur[0].pid);
    // Reintento con la MISMA clave (doble clic, red caída): mismo resultado, 0 efectos nuevos.
    const replay = (await t.execute(sql`select 1 as x from production_pedido_status_events where pedido_id = ${cur[0].pid}::uuid and event = 'ENTREGA_CLIENTE_ANULADA' and position(${marker} in coalesce(motivo, '')) > 0 limit 1`)).rows;
    const rows = (await t.execute(sql`
      update production_pedido_client_deliveries set voided_at = coalesce(voided_at, now()), voided_by = coalesce(voided_by, ${actor.email}), void_reason = coalesce(void_reason, ${why})
       where id = ${id}::uuid and (voided_at is null or ${replay.length > 0}) returning *`)).rows as Record<string, unknown>[];
    if (!rows[0]) throw new OrdersNotFoundError("Entrega no encontrada o ya anulada.");
    if (replay.length > 0) return map(rows[0]);
    const qty = Number(rows[0].quantity);
    await audit(t, cur[0].pid, actor, ped.estado, String(ped.estado ?? ""), "ENTREGA_CLIENTE_ANULADA", `-${qty}: ${why} ${marker}`);
    await silencePush(t, cur[0].pid);
    return map(rows[0]);
  });
}

type PedidoRow = { id: string; estado: string | null };
async function lockPedido(t: Tx, pedidoId: string): Promise<PedidoRow> {
  const ped = (await t.execute(sql`select id::text as id, estado from production_pedidos where id = ${pedidoId}::uuid and deleted_at is null for update`)).rows as PedidoRow[];
  if (!ped[0]) throw new OrdersNotFoundError("Pedido no encontrado.");
  return ped[0];
}

/**
 * REABRIR un pedido cerrado por error como ENTREGADO (Producción → Pedidos). Idempotente (si ya no está ENTREGADO no hace nada) y
 * serializado por pedido. Reconoce las entregas finales del último sector como entregas al cliente HISTÓRICAS (fecha y cantidad
 * originales; clave única por registro de origen: reabrir dos veces nunca duplica) y deja el estado guardado en el que se DERIVA de la
 * evidencia. No toca stock, cantidades originales, fechas históricas ni entregas entre sectores, y NO avisa (no usa `withPortalPush`;
 * el estado ya notificado nunca baja ni se reenvía). Un cierre con MERMA legítima simplemente NO se reabre (acción explícita).
 */
export async function reopenPedido(actor: ClientDeliveryActor, input: { pedidoId: string; reason: string }): Promise<{ reopened: boolean; estado: string; historical: number }> {
  assertRegularize(actor);
  const reason = (input.reason ?? "").trim();
  if (!reason) throw new OrdersValidationError("Indicá el motivo de la reapertura.");
  return getDb().transaction(async (tx) => {
    const t = tx as unknown as Tx;
    const ped = await lockPedido(t, input.pedidoId);
    const current = String(ped.estado ?? "");
    if (current.trim().toUpperCase() !== "ENTREGADO") return { reopened: false, estado: current, historical: 0 };
    const { finals, produced } = await loadFinalDeliveries(t, input.pedidoId);
    const recorded = sumClientDeliveries((await t.execute(sql`select quantity::float8 as quantity from production_pedido_client_deliveries where production_pedido_id = ${input.pedidoId}::uuid and voided_at is null`)).rows.map((r) => ({ id: "", quantity: Number((r as { quantity: unknown }).quantity), at: "" })));
    const plan = planHistoricalDeliveries(finals, produced, recorded);
    for (const d of plan) {
      await t.execute(sql`
        insert into production_pedido_client_deliveries (id, production_pedido_id, quantity, delivered_at, registered_by, note, idempotency_key, origin, source_key, partial_no, pedido_op)
        values (${randomUUID()}::uuid, ${input.pedidoId}::uuid, ${d.quantity}, ${new Date(d.at).toISOString()}::timestamptz, ${actor.email}, ${"Entrega histórica reconocida al reabrir el pedido"}, ${`hist:${input.pedidoId}:${d.key}`}, 'historico', ${d.key},
                (select coalesce(max(partial_no), 0) + 1 from production_pedido_client_deliveries where production_pedido_id = ${input.pedidoId}::uuid), (select op from production_pedidos where id = ${input.pedidoId}::uuid))
        on conflict do nothing`);
    }
    // Estado persistido = el DERIVADO de la evidencia (con las históricas ya reconocidas): nunca un cierre manual ni un estado inventado.
    await t.execute(sql`update production_pedidos set estado = 'EN_ENVASADO', updated_at = now() where id = ${input.pedidoId}::uuid`);
    const workIds = await findPedidoWorkIds(t as never, [input.pedidoId]);
    let next = "EN_ENVASADO";
    if (workIds.length) {
      const facts = await loadFacts(t as never, workIds);
      next = resolvePedidoEstadosFromFacts(facts).get(input.pedidoId) ?? next;
      if (next === "ENTREGADO") next = "LISTO_PARA_ENTREGAR";
    }
    await t.execute(sql`update production_pedidos set estado = ${next} where id = ${input.pedidoId}::uuid`);
    await audit(t, input.pedidoId, actor, current, next, "PEDIDO_REABIERTO", reason);
    await silencePush(t, input.pedidoId);
    return { reopened: true, estado: next, historical: plan.length };
  });
}

/**
 * REGULARIZAR producción terminada: unidades fabricadas que los registros productivos no reflejan (p. ej. finalizado 2.640, fabricadas 5.000).
 * Suma al finalizado productivo; NO es una entrega al cliente (no cuenta como entregada), no toca stock ni entregas entre sectores.
 * Tope: no supera lo solicitado (finalizado + regularizaciones vigentes), salvo `allowOverRequested` (con motivo igualmente obligatorio).
 */
export async function registerProductionAdjustment(
  actor: ClientDeliveryActor,
  input: { pedidoId: string; quantity: number; reason: string; adjustedAt?: string | null; idempotencyKey?: string | null; allowOverRequested?: boolean }
): Promise<{ record: ProductionAdjustmentRecord; duplicate: boolean }> {
  assertRegularize(actor);
  const quantity = Number(input.quantity);
  if (!Number.isFinite(quantity) || quantity <= 0) throw new OrdersValidationError("La cantidad a regularizar debe ser mayor a 0.");
  const reason = (input.reason ?? "").trim();
  if (!reason) throw new OrdersValidationError("Indicá el motivo de la regularización.");
  const when = input.adjustedAt ? new Date(input.adjustedAt) : new Date();
  if (Number.isNaN(when.getTime())) throw new OrdersValidationError("Fecha inválida.");
  if (when.getTime() > Date.now() + 36 * 3600_000) throw new OrdersValidationError("La fecha no puede ser futura.");
  const key = (input.idempotencyKey ?? "").trim() || `auto:${randomUUID()}`;
  return getDb().transaction(async (tx) => {
    const t = tx as unknown as Tx;
    const ped = await lockPedido(t, input.pedidoId);
    const dup = (await t.execute(sql`select * from production_pedido_production_adjustments where idempotency_key = ${key}`)).rows as Record<string, unknown>[];
    if (dup[0]) return { record: mapAdj(dup[0]), duplicate: true };
    if (String(ped.estado ?? "").trim().toUpperCase() === "ENTREGADO") throw new OrdersValidationError("El pedido está cerrado como ENTREGADO: reabrilo primero («Reabrir pedido»).");
    const { finals, produced } = await loadFinalDeliveries(t, input.pedidoId);
    const adjusted = Number(((await t.execute(sql`select coalesce(sum(quantity), 0)::float8 as s from production_pedido_production_adjustments where production_pedido_id = ${input.pedidoId}::uuid and voided_at is null`)).rows[0] as { s: unknown }).s);
    const q = await loadPedidoQuantities(t, input.pedidoId);
    if (!q && !finals.length) throw new OrdersValidationError("El pedido todavía no tiene producción viva para regularizar.");
    const head = adjustmentHeadroom(q?.requested ?? null, produced + adjusted);
    if (quantity > head + 1e-6 && !input.allowOverRequested) {
      throw new OrdersValidationError(`La regularización (${quantity}) supera lo que falta para llegar a lo solicitado (${head}). Para superarlo marcá «Superar lo solicitado» e indicá el motivo.`);
    }
    const id = randomUUID();
    const rows = (await t.execute(sql`
      insert into production_pedido_production_adjustments (id, production_pedido_id, quantity, adjusted_at, registered_by, reason, idempotency_key)
      values (${id}::uuid, ${input.pedidoId}::uuid, ${quantity}, ${when.toISOString()}::timestamptz, ${actor.email}, ${reason}, ${key}) returning *`)).rows as Record<string, unknown>[];
    await audit(t, input.pedidoId, actor, ped.estado, String(ped.estado ?? ""), "PRODUCCION_REGULARIZADA", `+${quantity}: ${reason}`);
    await silencePush(t, input.pedidoId);
    return { record: mapAdj(rows[0]!), duplicate: false };
  });
}

export async function voidProductionAdjustment(actor: ClientDeliveryActor, id: string, reason: string): Promise<ProductionAdjustmentRecord> {
  assertRegularize(actor);
  const why = (reason ?? "").trim();
  if (!why) throw new OrdersValidationError("Indicá el motivo de la anulación.");
  return getDb().transaction(async (tx) => {
    const t = tx as unknown as Tx;
    const cur = (await t.execute(sql`select production_pedido_id::text as pid from production_pedido_production_adjustments where id = ${id}::uuid`)).rows as Array<{ pid: string }>;
    if (!cur[0]) throw new OrdersNotFoundError("Regularización no encontrada o ya anulada.");
    const ped = await lockPedido(t, cur[0].pid);
    const rows = (await t.execute(sql`
      update production_pedido_production_adjustments set voided_at = now(), voided_by = ${actor.email}, void_reason = ${why}
       where id = ${id}::uuid and voided_at is null returning *`)).rows as Record<string, unknown>[];
    if (!rows[0]) throw new OrdersNotFoundError("Regularización no encontrada o ya anulada.");
    await audit(t, cur[0].pid, actor, ped.estado, String(ped.estado ?? ""), "REGULARIZACION_ANULADA", why);
    await silencePush(t, cur[0].pid);
    return mapAdj(rows[0]);
  });
}

// ─────────────────────────── Remito generado = entrega al cliente ───────────────────────────

type RemitoForDelivery = {
  id: string;
  remitoNumber: string | null;
  deliveryDate: string;
  status: string;
  lines: Array<{ workItemId: string; totalUnits: number; lote?: string | null }>;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Unidades del remito por pedido. El renglón apunta a una entrega interna (`dl:<id>[:token]`) o a un trabajo. */
async function remitoUnitsByPedido(db: Tx, remito: RemitoForDelivery) {
  const out = new Map<string, { quantity: number; lots: Set<string> }>();
  for (const line of remito.lines) {
    const [prefix, ref] = line.workItemId.startsWith("dl:") ? line.workItemId.split(":") : ["work", line.workItemId.replace(/^native:/, "")];
    if (!UUID_RE.test(ref ?? "") || !(line.totalUnits > 0)) continue;
    const rows = (await db.execute(
      prefix === "dl"
        ? sql`select w.production_pedido_id::text as pid from work_item_delivery_lines l join work_items w on w.id = l.work_item_id where l.id = ${ref}::uuid`
        : sql`select production_pedido_id::text as pid from work_items where id = ${ref}::uuid`
    )).rows as Array<{ pid: string | null }>;
    const pid = rows[0]?.pid;
    if (!pid) continue; // sin pedido vinculado: no hay saldo de cliente que mover
    const cur = out.get(pid) ?? { quantity: 0, lots: new Set<string>() };
    cur.quantity += line.totalUnits;
    if (line.lote?.trim()) cur.lots.add(line.lote.trim());
    out.set(pid, cur);
  }
  return out;
}

/**
 * Deja las entregas al cliente de un remito iguales a lo que el remito dice HOY (generado: sus unidades; anulado: nada).
 * Idempotente. Nunca registra más que lo terminado y todavía no entregado (si se había cargado a mano, se avisa en vez de duplicar).
 * `onlyExisting` (edición / anulación): solo toca remitos que ya habían registrado entregas; los anteriores a esta función quedan como están.
 */
export async function syncRemitoClientDeliveries(
  actor: ClientDeliveryActor,
  remito: RemitoForDelivery,
  opts: { onlyExisting?: boolean } = {}
): Promise<{ notice: string | null; pedidoIds: string[] }> {
  const db = getDb();
  const prefix = `remito:${remito.id}:`;
  const units = remito.status === "ANULADO" ? new Map<string, { quantity: number; lots: Set<string> }>() : await remitoUnitsByPedido(db as unknown as Tx, remito);
  const previous = (await db.execute(sql`select distinct production_pedido_id::text as pid from production_pedido_client_deliveries where idempotency_key like ${prefix + "%"}`)).rows as Array<{ pid: string }>;
  if (opts.onlyExisting && previous.length === 0) return { notice: null, pedidoIds: [] };
  const notices: string[] = [];
  const touched: string[] = [];
  for (const pedidoId of new Set([...units.keys(), ...previous.map((p) => p.pid)])) {
    const want = units.get(pedidoId)?.quantity ?? 0;
    await db.transaction(async (tx) => {
      const t = tx as unknown as Tx;
      const ped = (await t.execute(sql`select id::text as id, op, estado from production_pedidos where id = ${pedidoId}::uuid and deleted_at is null for update`)).rows as Array<{ id: string; op: string | null; estado: string | null }>;
      if (!ped[0]) return;
      const mine = (await t.execute(sql`select id::text as id, quantity::float8 as quantity, partial_no from production_pedido_client_deliveries
        where production_pedido_id = ${pedidoId}::uuid and voided_at is null and idempotency_key like ${prefix + "%"}`)).rows as Array<{ id: string; quantity: number; partial_no: number | null }>;
      const have = mine.reduce((a, r) => a + Number(r.quantity), 0);
      if (Math.abs(have - want) <= 1e-6) return;
      for (const r of mine) {
        await t.execute(sql`update production_pedido_client_deliveries set voided_at = now(), voided_by = ${actor.email}, void_reason = ${remito.status === "ANULADO" ? "Remito anulado" : "Remito corregido"} where id = ${r.id}::uuid`);
      }
      const q = want > 0 ? await loadPedidoQuantities(t, pedidoId) : null;
      const quantity = Math.min(want, q?.available ?? 0);
      if (want - quantity > 1e-6) {
        notices.push(`Pedido ${ped[0].op ?? "sin OP"}: se registraron ${quantity} de ${want} unidades como entregadas; no quedaban más terminadas sin entregar (revisá si ya se habían cargado a mano).`);
      }
      if (quantity > 0) {
        const today = new Date().toISOString();
        const day = `${remito.deliveryDate.slice(0, 10)}T12:00:00.000Z`;
        const lot = [...(units.get(pedidoId)?.lots ?? [])].join(", ").slice(0, 80) || null;
        await t.execute(sql`
          insert into production_pedido_client_deliveries (id, production_pedido_id, quantity, delivered_at, registered_by, note, idempotency_key, partial_no, pedido_op, lot, replaces_id)
          values (${randomUUID()}::uuid, ${pedidoId}::uuid, ${quantity}, ${day > today ? today : day}::timestamptz, ${actor.email}, ${`Remito Nº ${remito.remitoNumber ?? "s/n"}`}, ${prefix + randomUUID()},
                  coalesce(${mine[0]?.partial_no ?? null}::int, (select coalesce(max(partial_no), 0) + 1 from production_pedido_client_deliveries where production_pedido_id = ${pedidoId}::uuid)),
                  ${ped[0].op}, ${lot}, ${mine[0]?.id ?? null}::uuid)`);
      }
      await audit(t, pedidoId, actor, ped[0].estado, String(ped[0].estado ?? ""), quantity >= have ? "ENTREGA_CLIENTE_REMITO" : "ENTREGA_CLIENTE_ANULADA", `Remito Nº ${remito.remitoNumber ?? "s/n"}: ${have} → ${quantity}`);
      if (quantity < have) await silencePush(t, pedidoId);
      touched.push(pedidoId);
    });
  }
  return { notice: notices.join(" ") || null, pedidoIds: touched };
}
