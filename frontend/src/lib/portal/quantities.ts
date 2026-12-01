/**
 * UNA única fuente de cantidades del Portal (solicitado / entregado / pendiente) de un pedido-producto.
 *
 *  - SOLICITADO = cantidad vigente del pedido ORIGINAL de Producción (`production_pedidos.q`), en UNIDADES («un.»). Nunca la
 *    suma de lo planificado en trabajos/asignaciones/programaciones parciales (un pedido dividido en varios trabajos o sectores
 *    no se suma ni se duplica; kilos/litros/lotes de Elaboración tampoco son unidades del pedido).
 *  - ENTREGADO = lo efectivamente entregado AL CLIENTE: solo cuando Producción registró el pedido como ENTREGADO (entrega
 *    efectiva, #278). Las entregas internas entre sectores (Elaboración→Envasado→Codificado) y lo elaborado/envasado NO cuentan.
 *    Pedido entregado = se entregó lo solicitado (si las entregas del circuito superan lo solicitado, el sobrante no se muestra:
 *    entregado nunca supera solicitado).
 *  - PENDIENTE = solicitado − entregado al cliente (nunca negativo).
 *  - «Disponible» (lo que el último sector ya entregó y espera retiro) es un dato aparte del estado #278: no se toca acá.
 * LÍMITE DOCUMENTADO (entregas parciales al cliente): no existe registro fiable de entrega parcial AL CLIENTE vinculado por id al
 *    pedido. `deposito_despachos` (despachos de Depósito) solo se vincula por texto (`pedido_op`, cliente, producto), sin id de pedido ni
 *    renglón; `work_item_deliveries` son entregas entre sectores y las confirmaciones del Portal confirman esas mismas entregas internas.
 *    Contarlos sería inventar cantidades o duplicar. Por eso ENTREGADO es 0 hasta que el pedido pasa a ENTREGADO.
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

export function resolvePortalQuantities(input: { pedidoQ: number | null | undefined; clientDelivered: boolean; fallback: PortalQuantities }): PortalQuantities {
  const requested = pedidoQuantity(input.pedidoQ);
  if (requested == null) return input.fallback;
  const delivered = input.clientDelivered ? requested : 0;
  return {
    unit: PEDIDO_UNIT,
    requested,
    delivered,
    pending: Math.max(0, requested - delivered),
    available: input.fallback.available,
    mixedUnits: false,
  };
}
