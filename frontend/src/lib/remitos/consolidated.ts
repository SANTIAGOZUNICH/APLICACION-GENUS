import "server-only";

import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { getDb, remitoLineLockKey, withAdvisoryLocks } from "@/lib/db/client";
import { OrdersValidationError } from "@/lib/orders/types";
import { isIntegerUnit } from "@/lib/utils/ar-number-parsing";
import { deliveryKey, loadDeliveriesByIds } from "./delivery-remittance";
import { remitoSlotsWithLoose } from "./packing-math";
import { normalizeClientId } from "./grouping";
import { getRemitoService, type RemitoActor } from "./remito-service";
import type { RemitoApprovalInput, RemitoRecord } from "./types";

const EPS = 1e-6;
const fmt = (n: number) => new Intl.NumberFormat("es-AR", { maximumFractionDigits: 3 }).format(n);

export type ConsolidatedItemInput = { deliveryLineId: string; quantity?: number | string | null };
export type ConsolidatedInput = {
  client: string;
  /** Fecha del remito (día de la entrega física, YYYY-MM-DD). Default: hoy (Argentina). */
  remitoDate?: string | null;
  items: ConsolidatedItemInput[];
  observations?: string | null;
  /** Clave estable de la operación: doble clic / reintento = el mismo remito. */
  requestId?: string | null;
};
export type ConsolidatedResult = {
  remito: RemitoRecord;
  replayed: boolean;
  /** Otros remitos vigentes del mismo cliente y fecha (aviso: este es un remito adicional, no los reemplaza ni modifica). */
  sameDayRemitos: Array<{ id: string; number: string | null; status: string }>;
};

export const todayAr = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Argentina/Buenos_Aires" });

const parseQty = (raw: unknown): number | null => {
  if (raw == null || raw === "") return null;
  if (typeof raw === "number") return raw;
  return Number(String(raw).replace(/\./g, "").replace(",", "."));
};

/**
 * Remito consolidado por CLIENTE: un único borrador con todos los productos elegidos, aunque vengan de distintos pedidos/OP/lotes/fechas.
 * Cada renglón conserva su entrega (trazabilidad OP/pedido/lote). Las cantidades son editables (entrega parcial) pero nunca superan lo
 * realmente disponible de cada entrega (la sobreproducción real ya figura en la entrega recibida). Corre bajo el candado de todas las
 * entregas implicadas: dos usuarios (Producción y Depósito General) no pueden remitir las mismas unidades. No registra entregas ni stock.
 */
export async function createConsolidatedRemito(actor: RemitoActor, input: ConsolidatedInput): Promise<ConsolidatedResult> {
  const merged = new Map<string, ConsolidatedItemInput>();
  for (const it of input.items ?? []) {
    const id = String(it.deliveryLineId ?? "");
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new OrdersValidationError("Entrega inválida.");
    if (merged.has(id)) throw new OrdersValidationError("Una misma entrega figura dos veces en la selección.");
    merged.set(id, it);
  }
  if (merged.size === 0) throw new OrdersValidationError("Elegí al menos un producto.");
  const ids = [...merged.keys()];
  const token = String(input.requestId ?? "").replace(/[^a-zA-Z0-9]/g, "").slice(0, 24);
  const keyFor = (id: string, whole: boolean) => (token ? deliveryKey(id, createHash("sha1").update(`${token}:${id}`).digest("hex").slice(0, 12)) : whole ? deliveryKey(id) : deliveryKey(id, createHash("sha1").update(`${Date.now()}:${id}:${Math.random()}`).digest("hex").slice(0, 12)));
  const remitoDate = /^\d{4}-\d{2}-\d{2}$/.test(String(input.remitoDate ?? "")) ? String(input.remitoDate) : todayAr();

  return withAdvisoryLocks(ids.map(remitoLineLockKey), async () => {
    const service = getRemitoService();
    if (token) {
      const prev = await service.findByWorkItemId(keyFor(ids[0]!, false));
      if (prev && prev.status !== "ANULADO") return { remito: prev, replayed: true, sameDayRemitos: [] };
    }
    const deliveries = await loadDeliveriesByIds(ids);
    const byId = new Map(deliveries.map((d) => [d.deliveryLineId, d]));
    const clientNorm = normalizeClientId(input.client);
    const lines: RemitoApprovalInput[] = [];
    for (const id of ids) {
      const d = byId.get(id);
      if (!d) throw new OrdersValidationError("Una entrega elegida no existe, fue cancelada o su trabajo fue eliminado.");
      if (normalizeClientId(d.client) !== clientNorm) throw new OrdersValidationError(`«${d.product}» pertenece a otro cliente (${d.client}): un remito consolidado es de un solo cliente.`);
      if (d.mark) throw new OrdersValidationError(`«${d.product}» está ${d.mark === "REMITO_EXTERNO" ? "marcada como remito ya creado fuera de GENUS OS" : "quitada de pendientes"}.`);
      if (d.available <= EPS) throw new OrdersValidationError(`«${d.product}» ya figura completa en remitos vigentes (${fmt(d.remitted)} de ${fmt(d.delivered)} u.).`);
      const q = parseQty(merged.get(id)!.quantity) ?? d.available;
      if (!Number.isFinite(q) || q <= 0) throw new OrdersValidationError(`Las unidades de «${d.product}» deben ser un número mayor que 0.`);
      if (isIntegerUnit(d.unit ?? "") && !Number.isInteger(q)) throw new OrdersValidationError(`Las unidades de «${d.product}» deben ser un número entero.`);
      if (q > d.available + EPS) throw new OrdersValidationError(`De «${d.product}» solo hay ${fmt(d.available)} u. disponibles para remitir (recibidas ${fmt(d.delivered)}, ya en remitos ${fmt(d.remitted)}).`);
      const whole = Math.abs(q - d.delivered) <= EPS && d.remitted <= EPS;
      // Cajas: si se remite todo lo que queda, van las cajas que quedan (la diferencia son sueltas); una parte queda sin cajas (no se dividen).
      const groups = Math.abs(q - d.available) <= EPS && d.availableGroups.reduce((s, g) => s + g.cajas * g.unidadesPorCaja, 0) <= q + EPS ? d.availableGroups : [];
      const slots = remitoSlotsWithLoose(groups, q);
      lines.push({
        workItemId: keyFor(id, whole),
        clientId: d.client,
        clientDisplay: d.client,
        deliveryDate: remitoDate,
        product: d.product,
        lote: d.lote,
        vto: d.vto,
        totalUnits: q,
        cajas1: slots.cajas1, unidades1: slots.unidades1,
        cajas2: slots.cajas2, unidades2: slots.unidades2,
        cajas3: slots.cajas3, unidades3: slots.unidades3,
        extraCajas: slots.extraCajas,
        trace: { deliveryLineId: id, workItemId: d.workItemId, pedido: d.pedido, orderRef: d.orderRef, deliveryRemito: null, observations: [d.observations?.trim(), input.observations?.trim()].filter(Boolean).join(" · ") || null, deliverySequence: d.sequence, deliveredQuantity: d.delivered },
      });
    }
    // Un remito ANULADO libera sus entregas: se sueltan sus vínculos viejos (la trazabilidad queda en el remito anulado).
    await getDb().execute(sql`delete from remito_work_links k using remitos r where r.id = k.remito_id and r.status = 'ANULADO' and k.work_item_id in (${sql.join(lines.map((l) => sql`${l.workItemId}`), sql`, `)})`);
    const sameDay = (await service.list(actor)).filter((r) => r.clientIdNormalized === clientNorm && r.deliveryDate === remitoDate && r.status !== "ANULADO").map((r) => ({ id: r.id, number: r.remitoNumber, status: r.status }));
    const remito = await service.createConsolidatedDraft(actor, { clientId: lines[0]!.clientId, clientDisplay: lines[0]!.clientDisplay, deliveryDate: remitoDate, lines });
    return { remito, replayed: false, sameDayRemitos: sameDay };
  });
}
