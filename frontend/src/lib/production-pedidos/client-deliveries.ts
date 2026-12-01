import "server-only";

import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { isSuperadminEmail } from "@/lib/auth/superadmin";
import { OrdersForbiddenError, OrdersNotFoundError, OrdersValidationError } from "@/lib/orders/types";
import { findPedidoWorkIds, loadFacts } from "@/lib/portal/data-service";
import { pedidoQuantitiesFromFacts } from "./estado-real-rules";

/**
 * Entregas EFECTIVAS al cliente de un pedido (`production_pedido_client_deliveries`, 0102): cantidad + fecha, vínculo por ID.
 * Alta idempotente (clave) y serializada por pedido (`for update`); valida contra lo DISPONIBLE PARA RETIRAR. Anular = borrado lógico.
 * No toca stock, estados ni entregas entre sectores: el estado (LISTO/ENTREGADO) se deriva en lectura (`quantities.ts`).
 */
export type ClientDeliveryActor = { email: string; sector: string; roleId?: string | null };
export type ClientDeliveryRecord = { id: string; pedidoId: string; quantity: number; deliveredAt: string; registeredBy: string; note: string | null; voidedAt: string | null };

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
});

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
  const q = await loadPedidoQuantities(db, pedidoId);
  return { items: rows.map(map), quantities: q };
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

export async function voidClientDelivery(actor: ClientDeliveryActor, id: string, reason: string): Promise<ClientDeliveryRecord> {
  assertActor(actor);
  const why = reason.trim();
  if (!why) throw new OrdersValidationError("Indicá el motivo de la anulación.");
  const db = getDb() as unknown as Tx;
  const rows = (await db.execute(sql`
    update production_pedido_client_deliveries set voided_at = now(), voided_by = ${actor.email}, void_reason = ${why}
     where id = ${id}::uuid and voided_at is null returning *`)).rows as Record<string, unknown>[];
  if (!rows[0]) throw new OrdersNotFoundError("Entrega no encontrada o ya anulada.");
  return map(rows[0]);
}
