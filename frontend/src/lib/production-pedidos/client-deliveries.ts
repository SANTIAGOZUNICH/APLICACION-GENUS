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

const SECTORS = new Set(["PRODUCCION", "ADMINISTRACION", "DEPOSITO", "DIRECCION"]);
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
  const children = codificadoChildren(input.works);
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
      id: `hist:${d.key}`, pedidoId, quantity: d.quantity, deliveredAt: iso(d.at), registeredBy: "Histórico", note: "Entrega histórica (último sector)", voidedAt: null, origin: "historico", derived: true,
    }));
    items = [...items, ...derived];
  }
  return { items, adjustments, quantities: q, closed };
}

export async function registerClientDelivery(
  actor: ClientDeliveryActor,
  input: { pedidoId: string; quantity: number; deliveredAt: string; note?: string | null; idempotencyKey?: string | null }
): Promise<{ record: ClientDeliveryRecord; duplicate: boolean }> {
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
    const ped = (await t.execute(sql`select id from production_pedidos where id = ${input.pedidoId}::uuid and deleted_at is null for update`)).rows;
    if (!ped.length) throw new OrdersNotFoundError("Pedido no encontrado.");
    const dup = (await t.execute(sql`select * from production_pedido_client_deliveries where idempotency_key = ${key}`)).rows as Record<string, unknown>[];
    if (dup[0]) return { record: map(dup[0]), duplicate: true };
    const q = await loadPedidoQuantities(t, input.pedidoId);
    if (!q) throw new OrdersValidationError("El pedido todavía no tiene producción finalizada para entregar.");
    if (quantity > q.available + 1e-6) {
      throw new OrdersValidationError(`La cantidad (${quantity}) supera lo disponible para retirar (${q.available}).`);
    }
    const id = randomUUID();
    const note = (input.note ?? "").trim() || null;
    const rows = (await t.execute(sql`
      insert into production_pedido_client_deliveries (id, production_pedido_id, quantity, delivered_at, registered_by, note, idempotency_key)
      values (${id}::uuid, ${input.pedidoId}::uuid, ${quantity}, ${when.toISOString()}::timestamptz, ${actor.email}, ${note}, ${key})
      returning *`)).rows as Record<string, unknown>[];
    return { record: map(rows[0]!), duplicate: false };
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
        insert into production_pedido_client_deliveries (id, production_pedido_id, quantity, delivered_at, registered_by, note, idempotency_key, origin, source_key)
        values (${randomUUID()}::uuid, ${input.pedidoId}::uuid, ${d.quantity}, ${new Date(d.at).toISOString()}::timestamptz, ${actor.email}, ${"Entrega histórica reconocida al reabrir el pedido"}, ${`hist:${input.pedidoId}:${d.key}`}, 'historico', ${d.key})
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
