import { isPlanningStub, isTransit, type DeliveryFact, type WorkFact } from "./stage-rules";

/**
 * UNA única fuente de cantidades (solicitado / entregado / disponible para retirar / pendiente de fabricación) de un pedido-producto.
 * La usan la tarjeta, el detalle, el historial, `/entregas/api/overview`, el push y GENUS OS (vía `resolveProductGroup`).
 *
 *  - SOLICITADO = `production_pedidos.q` (pedido ORIGINAL de Producción), nunca lo planificado en trabajos.
 *  - FINALIZADO PRODUCTIVO = entregas finales del ÚLTIMO sector productivo (`clientDeliveriesOf`/`finalDeliveriesOf`: sin tránsitos
 *    internos ni Elaboración, sin duplicados). Es lo que el sector entregó a Depósito: «lo producido».
 *  - ENTREGADO = entregas EFECTIVAS al cliente registradas (`production_pedido_client_deliveries`, no anuladas). Pedido cerrado
 *    definitivamente por Producción (estado ENTREGADO, con o sin merma) = todo lo producido salió: max(registradas, producido).
 *  - DISPONIBLE PARA RETIRAR = max(0, finalizado − entregado); 0 si el pedido está cerrado.
 *  - PENDIENTE DE FABRICACIÓN = max(0, solicitado − finalizado); 0 si el pedido está cerrado (la merma es `productionGap`, no pendiente).
 *  - Estado: LISTO PARA ENTREGAR si hay disponible; ENTREGADO si el cliente retiró todo lo producido y no hay fabricación pendiente
 *    (o cierre manual de Producción). Ver `deriveProductStage`.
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
 * Entregas efectivas al cliente de un pedido-producto (finalización productiva del último sector): solo trabajos finales
 * (no Elaboración, ni tránsito, ni planificación). Sin duplicados (por clave y por trabajo+instante) y sin entradas sin
 * cantidad cuando el trabajo ya tiene entregas con cantidad (registro histórico/cierre sin renglón). Solo lectura.
 */
export function finalDeliveriesOf(facts: readonly WorkFact[]): DeliveryFact[] {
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

export type ClientDeliveryFact = { id: string; quantity: number; at: string };
export const sumClientDeliveries = (ds: readonly ClientDeliveryFact[]): number => ds.reduce((a, d) => a + (d.quantity > 0 ? d.quantity : 0), 0);

/** Disponible para retirar = finalizado productivo − entregado al cliente (nunca negativo). */
export const availableToPickUp = (produced: number, delivered: number): number => Math.max(0, produced - delivered);

export function resolvePortalQuantities(input: {
  pedidoQ: number | null | undefined;
  /** Cierre definitivo por Producción (estado ENTREGADO manual). */
  closed: boolean;
  /** Finalización productiva real (entregas finales del último sector). */
  produced: number;
  /** Entregas efectivas registradas al cliente (suma de las vigentes). */
  clientDelivered: number;
  fallback: PortalQuantities;
}): PortalQuantities & { productionGap: number } {
  const requested = pedidoQuantity(input.pedidoQ);
  if (requested == null) return { ...input.fallback, productionGap: 0 };
  const produced = Math.max(0, input.produced);
  const rec = Math.max(0, input.clientDelivered);
  const delivered = input.closed ? Math.max(rec, produced) : rec;
  return {
    unit: PEDIDO_UNIT,
    requested,
    delivered,
    pending: input.closed ? 0 : Math.max(0, requested - produced),
    available: input.closed ? 0 : availableToPickUp(produced, rec),
    mixedUnits: false,
    productionGap: input.closed ? Math.max(0, requested - delivered) : 0,
  };
}

/** Alias histórico. */
export const clientDeliveriesOf = finalDeliveriesOf;

/**
 * Regularización de producción terminada (`production_pedido_production_adjustments`, 0103): unidades fabricadas que los registros
 * productivos no reflejan. SUMAN al finalizado productivo; NO son entregas al cliente (no cuentan como entregadas).
 */
export type ProductionAdjustmentFact = { id: string; pedidoId?: string; quantity: number };
export const sumAdjustments = (xs: readonly ProductionAdjustmentFact[]): number => xs.reduce((a, x) => a + (x.quantity > 0 ? x.quantity : 0), 0);

/** Tope de una regularización: lo que falta para llegar a lo solicitado (finalizado + regularizaciones vigentes). Sin solicitado conocido, sin tope. */
export function adjustmentHeadroom(requested: number | null | undefined, producedTotal: number): number {
  const r = pedidoQuantity(requested);
  return r == null ? Number.POSITIVE_INFINITY : Math.max(0, r - Math.max(0, producedTotal));
}

/**
 * Al REABRIR un pedido cerrado por error: las entregas finales del último sector se reconocen como entregas al cliente históricas
 * (fecha y cantidad originales, orden cronológico) hasta cubrir `produced − yaRegistrado`. Nunca duplica lo ya registrado.
 */
export function planHistoricalDeliveries(finals: readonly DeliveryFact[], produced: number, alreadyRecorded: number): Array<{ key: string; at: string; quantity: number }> {
  let left = Math.max(0, produced - Math.max(0, alreadyRecorded));
  const out: Array<{ key: string; at: string; quantity: number }> = [];
  for (const d of [...finals].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))) {
    const q = d.quantity ?? 0;
    if (!(q > 0) || left <= 1e-9) continue;
    const take = Math.min(q, left);
    out.push({ key: d.key, at: d.at, quantity: take });
    left -= take;
  }
  return out;
}
