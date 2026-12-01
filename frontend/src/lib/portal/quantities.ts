import { isPlanningStub, isTransit, type DeliveryFact, type WorkFact } from "./stage-rules";

/**
 * UNA única fuente de cantidades del Portal (solicitado / entregado / pendiente) de un pedido-producto.
 *
 *  - SOLICITADO = cantidad vigente del pedido ORIGINAL de Producción (`production_pedidos.q`), en UNIDADES («un.»). Nunca la
 *    suma de lo planificado en trabajos/asignaciones/programaciones parciales.
 *  - ENTREGADO = suma de las entregas REALES registradas por el último sector (líneas de `work_item_delivery_lines` / entregas
 *    históricas sin líneas) = EXACTAMENTE las filas del historial «Entregados» / confirmaciones (`clientDeliveriesOf`, la misma
 *    función alimenta ambos). Sin transferencias internas (trabajos de tránsito/planificación, Elaboración) ni duplicados sin
 *    cantidad. Solo se muestra cuando Producción dejó el pedido ENTREGADO (antes lo entregado por el sector es «disponible»).
 *  - PENDIENTE = max(0, solicitado − entregado); si el pedido está CERRADO (ENTREGADO), 0: la diferencia por merma es diferencia
 *    de producción (`productionGap`), no entrega pendiente.
 * Sin cantidad de pedido conocida (histórico sin Q) se conserva la derivación anterior por trabajos.
 */
export type PortalQuantities = {
  unit: string | null;
  requested: number | null;
  delivered: number;
  pending: number | null;
  available: number;
  mixedUnits: boolean;
};

export const PEDIDO_UNIT = "un";

export function pedidoQuantity(q: number | null | undefined): number | null {
  return q != null && Number.isFinite(q) && q >= 0 ? q : null;
}

/**
 * Entregas efectivas al cliente de un pedido-producto (fuente única de historial y de «entregado»): solo trabajos finales
 * (no Elaboración, ni tránsito, ni planificación). Sin duplicados (por clave y por trabajo+instante) y sin entradas sin
 * cantidad cuando el trabajo ya tiene entregas con cantidad (registro histórico/cierre sin renglón). Solo lectura.
 */
export function clientDeliveriesOf(facts: readonly WorkFact[]): DeliveryFact[] {
  const down = facts.filter((w) => w.sector !== "ELABORACION");
  const final = down.filter((w) => !isTransit(w) && !isPlanningStub(w, down));
  const out: DeliveryFact[] = [];
  const keys = new Set<string>();
  for (const w of final) {
    const withQty = w.deliveries.some((d) => (d.quantity ?? 0) > 0);
    const seen = new Set<string>();
    for (const d of w.deliveries) {
      if (keys.has(d.key)) continue;
      const empty = !((d.quantity ?? 0) > 0);
      if (empty && withQty) continue; // entrada sin cantidad duplicada
      const sig = `${d.at}|${d.quantity ?? ""}`;
      if (empty && seen.has(sig)) continue;
      seen.add(sig);
      keys.add(d.key);
      out.push(d);
    }
  }
  return out;
}

export const sumDeliveries = (ds: readonly DeliveryFact[]): number => ds.reduce((s, d) => s + (d.quantity ?? 0), 0);

export function resolvePortalQuantities(input: { pedidoQ: number | null | undefined; clientDelivered: boolean; deliveredQty?: number; fallback: PortalQuantities }): PortalQuantities & { productionGap: number } {
  const requested = pedidoQuantity(input.pedidoQ);
  if (requested == null) return { ...input.fallback, productionGap: 0 };
  const delivered = input.clientDelivered ? Math.max(0, input.deliveredQty ?? 0) : 0;
  // Pedido cerrado (ENTREGADO): lo no entregado es diferencia de producción, no pendiente.
  const pending = input.clientDelivered ? 0 : Math.max(0, requested - delivered);
  return {
    unit: PEDIDO_UNIT,
    requested,
    delivered,
    pending,
    available: input.fallback.available,
    mixedUnits: false,
    productionGap: input.clientDelivered ? Math.max(0, requested - delivered) : 0,
  };
}
