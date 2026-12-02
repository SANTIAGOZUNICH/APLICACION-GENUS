import "server-only";

import { sql } from "drizzle-orm";
import { isMissingSchemaError } from "@/lib/db/missing-schema";
import { findPedidoWorkIds, loadFacts } from "@/lib/portal/data-service";
import { sumAdjustments } from "@/lib/portal/quantities";
import { pedidoQuantitiesFromFacts } from "./estado-real-rules";
import type { ProductionPedidoRecord } from "./types";

/**
 * PEDIDOS de SOLO LECTURA para todos los sectores (GENUS OS). Misma fuente y mismas funciones que el Portal y que la vista de Producción
 * (`loadFacts` → `pedidoQuantitiesFromFacts`): ninguna cuenta paralela. Solo expone lo que cada sector necesita consultar (nada de correos,
 * responsables de alta ni campos internos del pedido). No escribe ni avisa.
 */
export type PedidoReadonlyRow = {
  id: string;
  op: string | null;
  fecha: string | null;
  cliente: string | null;
  producto: string | null;
  /** Estado REAL (derivado de las entregas reales; igual que el Portal). */
  estado: string | null;
  /** Cantidades de la lógica central (unidad = la del pedido). `produced` = terminado (entregas finales del último sector + regularizaciones). */
  quantities: { requested: number | null; produced: number; delivered: number; available: number; pending: number | null; excess: number; unit: string | null } | null;
  adjustments: number;
  works: Array<{ sector: string; estado: string; planificado: string | null; finalizado: string | null }>;
  /** Parciales al cliente: correlativos dentro del pedido, cronológicos. Los anulados quedan marcados (trazabilidad). */
  partials: Array<{ id: string; partialNo: number | null; quantity: number; deliveredAt: string; lot: string | null; by: string; voided: boolean }>;
};

type Db = { execute: (q: ReturnType<typeof sql>) => Promise<{ rows: unknown[] }> };
const CHUNK = 150;
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString());

export async function buildPedidosReadonly(db: Db, items: readonly ProductionPedidoRecord[], now: Date = new Date()): Promise<PedidoReadonlyRow[]> {
  const out: PedidoReadonlyRow[] = [];
  for (let i = 0; i < items.length; i += CHUNK) {
    const chunk = items.slice(i, i + CHUNK);
    const ids = chunk.map((p) => p.id);
    const workIds = await findPedidoWorkIds(db as never, ids);
    const facts = workIds.length ? await loadFacts(db as never, workIds) : null;
    const list = sql.join(ids.map((x) => sql`${x}::uuid`), sql`, `);
    let partials: Record<string, unknown>[] = [];
    try {
      partials = (await db.execute(sql`
        select id::text as id, production_pedido_id::text as pid, partial_no, quantity::float8 as quantity, delivered_at, lot, registered_by, voided_at
          from production_pedido_client_deliveries where production_pedido_id in (${list}) order by delivered_at, created_at`)).rows as Record<string, unknown>[];
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err;
    }
    for (const p of chunk) {
      const q = facts ? pedidoQuantitiesFromFacts(facts, p.id, now) : null;
      const closed = String(p.estado ?? "").toUpperCase() === "ENTREGADO";
      const delivered = q?.delivered ?? 0;
      const available = q?.available ?? 0;
      const adj = sumAdjustments((facts?.productionAdjustments ?? []).filter((a) => a.pedidoId === p.id));
      out.push({
        id: p.id, op: p.op, fecha: p.fecha, cliente: p.cliente, producto: p.producto, estado: p.estado,
        quantities: q
          ? { requested: q.requested, produced: closed ? delivered : delivered + available, delivered, available, pending: q.pending, excess: q.excess ?? 0, unit: q.unit }
          : p.q != null ? { requested: p.q, produced: 0, delivered: 0, available: 0, pending: p.q, excess: 0, unit: null } : null,
        adjustments: adj,
        works: (facts?.works ?? []).filter((w) => w.productionPedidoId === p.id).map((w) => ({ sector: w.sector, estado: w.operationalStatus, planificado: w.plannedQuantity, finalizado: w.finishedQty })),
        partials: partials.filter((r) => String(r.pid) === p.id).map((r) => ({ id: String(r.id), partialNo: r.partial_no == null ? null : Number(r.partial_no), quantity: Number(r.quantity), deliveredAt: iso(r.delivered_at), lot: r.lot == null ? null : String(r.lot), by: String(r.registered_by), voided: r.voided_at != null })),
      });
    }
  }
  return out;
}
