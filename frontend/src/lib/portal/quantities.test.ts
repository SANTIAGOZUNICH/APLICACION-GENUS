import { describe, expect, it } from "vitest";
import { buildOverview, type RawDeliveryRow, type RawEventRow, type RawWorkRow } from "./overview";
import { resolvePortalQuantities } from "./quantities";

const NOW = new Date("2026-10-19T15:00:00Z");
const CLIENT = "00000000-0000-4000-8000-0000000000c1";

function row(over: Partial<RawWorkRow> = {}): RawWorkRow {
  return {
    id: "w1", client: "PIELLE", product: "SERUM AH+NIA+PDRN", sector: "ELABORACION", operationalStatus: "en_curso", source: "native",
    createdAt: "2026-10-05T13:00:00Z", completedAt: null, progressUpdatedAt: null, sentToCodificadoAt: null, viaCodificado: false,
    plannedQuantity: "6000", unit: "un.", finishedQty: null, deliverableUnits: null, packagingTotalUnits: null,
    productionPedidoId: "P-26589", pedidoOp: "26589", pedidoProducto: "SERUM AH+NIA+PDRN", pedidoQ: 6000, ...over,
  };
}
const ev = (workItemId: string, type: string, at = "2026-10-06T10:00:00Z"): RawEventRow => ({ workItemId, type, at });
const build = (works: RawWorkRow[], events: RawEventRow[] = [], deliveries: RawDeliveryRow[] = []) =>
  buildOverview({ clientId: CLIENT, works, deliveries, events, marks: [], confirmations: new Map(), now: NOW });

describe("cantidades del Portal: pedido original de Producción", () => {
  it("26589: Envasado Premium asignado por 260 sobre un pedido de 6.000 muestra 6.000 / 0 / 6.000 (antes: 260 / 260)", () => {
    const elab = row({ id: "e1", sector: "ELABORACION", operationalStatus: "completo", plannedQuantity: "300", unit: "kg" });
    const env = row({ id: "v1", sector: "ENVASADO_PREMIUM", operationalStatus: "en_curso", plannedQuantity: "260", unit: "un." });
    const o = build([elab, env], [ev("e1", "SENT_TO_ENVASADO"), ev("v1", "RECEIVED_FROM_ELABORACION")]);
    expect(o.products).toHaveLength(1);
    expect(o.products[0]!.quantities).toMatchObject({ unit: "un", requested: 6000, delivered: 0, pending: 6000, mixedUnits: false });
  });

  it("sin cantidad de pedido (histórico) se conserva la derivación anterior por trabajos", () => {
    const env = row({ id: "v1", sector: "ENVASADO_PREMIUM", plannedQuantity: "260", pedidoQ: null });
    const o = build([env], [ev("v1", "RECEIVED_FROM_ELABORACION")]);
    expect(o.products[0]!.quantities.requested).toBe(260);
  });

  // Pedido cerrado (ENTREGADO) con trabajo final de Envasado y entregas reales (líneas) al cliente.
  const entregado = (op: string, q: number, dels: Array<Partial<RawDeliveryRow> & { quantity: number | null }>, estado = "ENTREGADO") => {
    const env = row({ id: "v1", sector: "ENVASADO_MASIVO", operationalStatus: "entregado", plannedQuantity: String(q), productionPedidoId: `P-${op}`, pedidoOp: op, pedidoQ: q, pedidoEstado: estado, pedidoEstadoAt: "2026-10-15T12:00:00Z" });
    const elab = row({ id: "e1", sector: "ELABORACION", operationalStatus: "completo", plannedQuantity: "100", unit: "kg", productionPedidoId: `P-${op}`, pedidoOp: op, pedidoQ: q, pedidoEstado: estado });
    const deliveries: RawDeliveryRow[] = dels.map((d, i) => ({ key: `line:${op}-${i}`, workItemId: "v1", at: `2026-10-1${i}T10:00:00Z`, unit: "un.", ...d }));
    return build([elab, env], [ev("e1", "SENT_TO_ENVASADO"), ev("v1", "RECEIVED_FROM_ELABORACION")], deliveries);
  };
  const qs = (o: ReturnType<typeof build>) => o.products[0]!.quantities;

  it("26492: solicitado 5.000, entregas 2.000+640 = 2.640; cerrado (ENTREGADO) => pendiente 0 (diferencia de producción, no entrega pendiente)", () => {
    const o = entregado("26492", 5000, [{ quantity: 2000 }, { quantity: 640 }]);
    expect(qs(o)).toMatchObject({ requested: 5000, delivered: 2640, pending: 0 });
  });
  it("26492: la entrada duplicada SIN cantidad no se muestra ni se cuenta (historial incluido)", () => {
    const o = entregado("26492", 5000, [{ quantity: 2000 }, { quantity: 640 }, { quantity: null, key: "delivery:dup" }, { quantity: null, key: "delivery:dup2" }]);
    expect(qs(o).delivered).toBe(2640);
    expect(o.products[0]!.deliveries.map((d) => d.quantity).sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([640, 2000]);
    expect(o.deliveries).toHaveLength(2);
  });
  it("entregas históricas solo sin cantidad se conservan (una por instante)", () => {
    const o = entregado("1", 100, [{ quantity: null, key: "delivery:a", at: "2026-10-10T10:00:00Z" }, { quantity: null, key: "delivery:b", at: "2026-10-10T10:00:00Z" }]);
    expect(o.products[0]!.deliveries).toHaveLength(1);
  });
  it("26396: 3.000 solicitado, 2.905 entregado", () => {
    expect(qs(entregado("26396", 3000, [{ quantity: 2905 }]))).toMatchObject({ requested: 3000, delivered: 2905, pending: 0 });
  });
  it("26295: 2.000 solicitado, 1.967 entregado", () => {
    expect(qs(entregado("26295", 2000, [{ quantity: 1000 }, { quantity: 967 }]))).toMatchObject({ requested: 2000, delivered: 1967, pending: 0 });
  });
  it("26422: 6.000 entregado de 6.000, pendiente 0", () => {
    expect(qs(entregado("26422", 6000, [{ quantity: 6000 }]))).toMatchObject({ requested: 6000, delivered: 6000, pending: 0 });
  });
  it("transferencias internas (trabajo de tránsito hacia Codificado) no cuentan como entregado", () => {
    const env = row({ id: "v1", sector: "ENVASADO_MASIVO", operationalStatus: "completo", plannedQuantity: "5000", pedidoQ: 5000, pedidoEstado: "ENTREGADO" });
    const cod = row({ id: "c1", sector: "CODIFICADO", operationalStatus: "entregado", plannedQuantity: "5000", pedidoQ: 5000, pedidoEstado: "ENTREGADO", parentWorkItemId: "v1", viaCodificado: true });
    const dels: RawDeliveryRow[] = [{ key: "line:t", workItemId: "v1", at: "2026-10-09T10:00:00Z", quantity: 5000, unit: "un." }, { key: "line:f", workItemId: "c1", at: "2026-10-10T10:00:00Z", quantity: 4900, unit: "un." }];
    const o = build([env, cod], [ev("v1", "RECEIVED_FROM_ELABORACION")], dels);
    expect(o.products[0]!.quantities.delivered).toBe(4900);
    expect(o.deliveries.map((d) => d.quantity)).toEqual([4900]);
  });
  // Pedido ABIERTO (sin cierre de Producción): disponible = finalización productiva − entregas efectivas al cliente registradas.
  const abierto = (op: string, q: number, finals: number[], client: Array<{ id: string; quantity: number; at: string }> = [], estado = "LISTO_PARA_ENTREGAR") => {
    const env = row({ id: "v1", sector: "ENVASADO_MASIVO", operationalStatus: "entregado", plannedQuantity: String(finals.reduce((a, b) => a + b, 0)), productionPedidoId: `P-${op}`, pedidoOp: op, pedidoQ: q, pedidoEstado: estado });
    const elab = row({ id: "e1", sector: "ELABORACION", operationalStatus: "completo", plannedQuantity: "100", unit: "kg", productionPedidoId: `P-${op}`, pedidoOp: op, pedidoQ: q, pedidoEstado: estado });
    const deliveries: RawDeliveryRow[] = finals.map((quantity, i) => ({ key: `line:${op}-${i}`, workItemId: "v1", at: `2026-10-1${i}T10:00:00Z`, unit: "un.", quantity }));
    return buildOverview({ clientId: CLIENT, works: [elab, env], deliveries, events: [ev("e1", "SENT_TO_ENVASADO"), ev("v1", "RECEIVED_FROM_ELABORACION")], marks: [], clientDeliveries: client.map((c) => ({ ...c, pedidoId: `P-${op}` })), confirmations: new Map(), now: NOW });
  };
  const st = (o: ReturnType<typeof build>) => ({ key: o.products[0]!.commercial.key, ...qs(o) });

  it("26492 (sintético): 5.000 solicitado, 2.640 entregado el 30/11, 2.360 listo para retirar, 0 pendiente de fabricación => LISTO PARA ENTREGAR", () => {
    const o = abierto("26492", 5000, [2000, 3000], [{ id: "c1", quantity: 2640, at: "2026-11-30T15:00:00Z" }]);
    expect(st(o)).toMatchObject({ requested: 5000, delivered: 2640, available: 2360, pending: 0 });
    expect(o.products[0]!.stage).toBe("LISTO");
    // El historial conserva fecha y cantidad de la entrega parcial.
    expect(o.products[0]!.deliveries.map((d) => [d.quantity, d.deliveredAt])).toEqual([[2640, "2026-11-30T15:00:00Z"]]);
  });
  it("26492: al registrar el retiro de las 2.360 restantes => ENTREGADO (disponible 0, sin fabricación pendiente)", () => {
    const o = abierto("26492", 5000, [2000, 3000], [{ id: "c1", quantity: 2640, at: "2026-11-30T15:00:00Z" }, { id: "c2", quantity: 2360, at: "2026-12-02T15:00:00Z" }]);
    expect(st(o)).toMatchObject({ delivered: 5000, available: 0, pending: 0 });
    expect(o.products[0]!.stage).toBe("ENTREGADO");
    expect(o.products[0]!.deliveries).toHaveLength(2);
  });
  it("sin entregas al cliente registradas: todo lo producido está disponible; pedido abierto muestra entregado 0", () => {
    expect(qs(abierto("26500", 5000, [2640, 2360]))).toMatchObject({ requested: 5000, delivered: 0, available: 5000, pending: 0 });
  });
  it("producción parcial: entregó todo lo producido pero falta fabricar => NO es ENTREGADO; pendiente de fabricación = solicitado - producido", () => {
    const o = abierto("26600", 5000, [2000], [{ id: "c1", quantity: 2000, at: "2026-11-30T15:00:00Z" }]);
    expect(st(o)).toMatchObject({ delivered: 2000, available: 0, pending: 3000 });
    expect(o.products[0]!.stage).not.toBe("ENTREGADO");
  });
  it("varios lotes/trabajos finales: disponible suma todos los lotes y resta lo retirado", () => {
    const o = abierto("26700", 3000, [1000, 1000, 1000], [{ id: "c1", quantity: 1500, at: "2026-11-30T15:00:00Z" }]);
    expect(st(o)).toMatchObject({ delivered: 1500, available: 1500, pending: 0 });
  });
  it("entregas anuladas no llegan al cálculo (disponible vuelve a lo producido)", () => {
    expect(qs(abierto("26701", 1000, [1000], []))).toMatchObject({ delivered: 0, available: 1000 });
  });
  it("PIELLE 6.000 sin producción final: disponible 0, pendiente de fabricación 6.000", () => {
    const env = row({ id: "v1", sector: "ENVASADO_PREMIUM", plannedQuantity: "260" });
    const elab = row({ id: "e1", sector: "ELABORACION", operationalStatus: "completo", plannedQuantity: "300", unit: "kg" });
    const o = build([elab, env], [ev("e1", "SENT_TO_ENVASADO"), ev("v1", "RECEIVED_FROM_ELABORACION")]);
    expect(qs(o)).toMatchObject({ requested: 6000, delivered: 0, available: 0, pending: 6000 });
  });
  it("cierre definitivo por Producción con merma: ENTREGADO, disponible 0 y pendiente 0 (sin pendientes ficticios)", () => {
    const o = entregado("26396", 3000, [{ quantity: 2905 }]);
    expect(st(o)).toMatchObject({ key: "ENTREGADO", delivered: 2905, available: 0, pending: 0 });
  });

  it("resolvePortalQuantities: cerrado con merma => pendiente 0 y diferencia de producción; abierto => disponible = producido - entregado (nunca negativo)", () => {
    const fb = { unit: "kg", requested: 10, delivered: 0, pending: 10, available: 3, mixedUnits: true };
    expect(resolvePortalQuantities({ pedidoQ: 100, closed: true, produced: 90, clientDelivered: 0, fallback: fb })).toMatchObject({ requested: 100, delivered: 90, pending: 0, available: 0, productionGap: 10, unit: "un", mixedUnits: false });
    expect(resolvePortalQuantities({ pedidoQ: 100, closed: false, produced: 90, clientDelivered: 40, fallback: fb })).toMatchObject({ delivered: 40, available: 50, pending: 10 });
    expect(resolvePortalQuantities({ pedidoQ: 100, closed: false, produced: 30, clientDelivered: 40, fallback: fb })).toMatchObject({ available: 0 });
    expect(resolvePortalQuantities({ pedidoQ: undefined, closed: false, produced: 0, clientDelivered: 0, fallback: fb })).toMatchObject(fb);
  });
});
