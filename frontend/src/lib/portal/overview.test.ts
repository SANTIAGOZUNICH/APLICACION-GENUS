import { describe, expect, it } from "vitest";
import { buildOverview, toClientPayload, type RawDeliveryRow, type RawEventRow, type RawMarkRow, type RawWorkRow } from "./overview";

const NOW = new Date("2026-10-19T15:00:00Z"); // lunes, Buenos Aires
const CLIENT = "00000000-0000-4000-8000-0000000000c1";

function row(over: Partial<RawWorkRow> = {}): RawWorkRow {
  return {
    id: "SECRET-WORK-ID-1",
    client: "ACME S.A.",
    product: "SHAMPOO PLUS",
    sector: "ELABORACION",
    operationalStatus: "en_curso",
    source: "native",
    createdAt: "2026-10-05T13:00:00Z",
    completedAt: null,
    progressUpdatedAt: null,
    sentToCodificadoAt: null,
    viaCodificado: false,
    plannedQuantity: "5000",
    unit: "un.",
    finishedQty: null,
    deliverableUnits: null,
    packagingTotalUnits: null,
    productionPedidoId: "PEDIDO-UUID-A",
    pedidoOp: "OP-4521",
    pedidoProducto: "Shampoo Plus 500 ml",
    ...over,
  };
}
const assigned = (id: string, at = "2026-10-05T13:00:00Z"): RawEventRow => ({ workItemId: id, type: "ITEM_ASSIGNED", at });
const build = (works: RawWorkRow[], extra: { deliveries?: RawDeliveryRow[]; events?: RawEventRow[]; marks?: RawMarkRow[]; clientDeliveries?: Array<{ id: string; pedidoId: string; quantity: number; at: string }>; confirmations?: Map<string, { at: string; by: string }> } = {}) =>
  buildOverview({ clientId: CLIENT, works, deliveries: extra.deliveries ?? [], events: extra.events ?? [], marks: extra.marks ?? [], clientDeliveries: extra.clientDeliveries ?? [], confirmations: extra.confirmations ?? new Map(), now: NOW });

describe("vista del cliente", () => {
  it("un pedido con varios productos: una tarjeta por producto, cada una con su propia etapa", () => {
    const a = row({ id: "w-a", productionPedidoId: "P-A", pedidoProducto: "Shampoo", pedidoOp: "OP-9", operationalStatus: "en_curso" });
    const b = row({ id: "w-b", productionPedidoId: "P-B", pedidoProducto: "Acondicionador", pedidoOp: "OP-9", sector: "ENVASADO_MASIVO", operationalStatus: "en_curso" });
    const o = build([a, b], { events: [assigned("w-a"), assigned("w-b", "2026-10-14T10:00:00Z")] });
    expect(o.products.map((p) => [p.product, p.stage, p.orderRef])).toEqual([
      ["Acondicionador", "ENVASADO", "OP-9"],
      ["Shampoo", "ELABORACION", "OP-9"],
    ]);
    expect(o.summary).toMatchObject({ inProcess: 2, elaboracion: 1, envasado: 1, listos: 0, entregados: 0, pedidos: 1 });
    // Un pedido (OP-9) con dos productos en etapas distintas: el pedido figura en la etapa MENOS avanzada.
    expect(o.orders).toHaveLength(1);
    expect(o.orders[0]).toMatchObject({ orderRef: "OP-9", status: { id: 3, label: "En elaboración" }, todoListo: false });
  });

  it("cadena Elaboración → Envasado del mismo pedido: UNA tarjeta, en Envasado, con la cuenta regresiva desde el ingreso real", () => {
    const e = row({ id: "w-e", operationalStatus: "completo", unit: "kg", plannedQuantity: "300" });
    const v = row({ id: "w-v", sector: "ENVASADO_MASIVO", operationalStatus: "en_curso", plannedDate: "2026-10-14" }); // fecha asignada al sector: ya llegó
    const o = build([e, v], { events: [assigned("w-e"), { workItemId: "w-v", type: "RECEIVED_FROM_ELABORACION", at: "2026-10-14T13:00:00Z" }] });
    expect(o.products).toHaveLength(1);
    const p = o.products[0]!;
    expect(p).toMatchObject({ stage: "ENVASADO", stageLabel: "Envasado", orderRef: "OP-4521", product: "Shampoo Plus 500 ml" });
    // ingreso miércoles 14/10 → jueves 15, viernes 16 y lunes 19 = 3 hábiles transcurridos de 5 → quedan 2
    expect(p.countdown).toMatchObject({ totalDays: 5, elapsedDays: 3, remainingDays: 2, startedDate: "2026-10-14" });
    expect(p.message).toBe("Tu producto finalizó la elaboración y se encuentra en proceso de envasado.");
  });

  it("Elaboración: 10 días hábiles desde la asignación (el 12/10 es feriado)", () => {
    const o = build([row()], { events: [assigned("SECRET-WORK-ID-1", "2026-10-05T13:00:00Z")] });
    expect(o.products[0]!.countdown).toMatchObject({ totalDays: 10, elapsedDays: 9, remainingDays: 1, estimatedDate: "2026-10-20" });
  });

  it("sin inicio verificable (trabajo importado) no hay cuenta regresiva", () => {
    const o = build([row({ source: "import_sheets" })]);
    expect(o.products[0]!.countdown).toBeNull();
  });

  it("plazo superado: 0 días, nunca negativos", () => {
    const o = build([row()], { events: [assigned("SECRET-WORK-ID-1", "2026-08-03T13:00:00Z")] });
    expect(o.products[0]!.countdown).toMatchObject({ remainingDays: 0, overdue: true });
  });

  it("en Codificado sigue «en proceso de finalización»", () => {
    const v = row({ id: "w-c", sector: "CODIFICADO", operationalStatus: "en_curso", viaCodificado: true });
    const p = build([v], { events: [assigned("w-c")] }).products[0]!;
    expect(p).toMatchObject({ stage: "ENVASADO", substage: "FINALIZACION", message: "Tu producto está en proceso de finalización." });
  });

  it("entrega parcial: solicitado 5.000, entregado 2.000, pendiente 3.000; confirmable solo la entrega registrada", () => {
    const v = row({ id: "w-v", sector: "ENVASADO_MASIVO", operationalStatus: "en_curso" });
    const del: RawDeliveryRow = { key: "line:L1", workItemId: "w-v", at: "2026-10-19T12:00:00Z", quantity: 2000, unit: "un." };
    const o = build([v], { deliveries: [del], events: [assigned("w-v")] });
    const p = o.products[0]!;
    expect(p.partialDelivery).toBe(true);
    // 2.000 las entregó el último sector (disponibles); al cliente todavía no se le entregó nada.
    expect(p.quantities).toMatchObject({ requested: 5000, delivered: 0, available: 2000, pending: 3000 });
    expect(p.stage).toBe("ENVASADO");
    // La entrega final del sector es interna: no figura como «entrega» al cliente ni se puede confirmar recepción.
    expect(o.deliveries).toHaveLength(0);
  });

  it("entrega efectiva al cliente (estado del pedido ENTREGADO): las entregas se listan y se puede confirmar recepción", () => {
    const v = row({ id: "w-v", sector: "ENVASADO_MASIVO", operationalStatus: "entregado", pedidoEstado: "ENTREGADO", pedidoEstadoAt: "2026-10-20T10:00:00Z" });
    const del: RawDeliveryRow = { key: "line:L1", workItemId: "w-v", at: "2026-10-19T12:00:00Z", quantity: 5000, unit: "un." };
    const o = build([v], { deliveries: [del], clientDeliveries: [{ id: "CD1", pedidoId: "PEDIDO-UUID-A", quantity: 5000, at: "2026-10-20T09:00:00Z" }] });
    expect(o.products[0]).toMatchObject({ stage: "ENTREGADO", deliveredAt: "2026-10-20T09:00:00Z" });
    expect(o.deliveries[0]).toMatchObject({ quantity: 5000, deliveredAt: "2026-10-20T09:00:00Z", canConfirm: true, confirmation: null });
  });

  it("ENTREGADO por cierre de Producción SIN entregas al cliente: se muestra entregado con la fecha del CIERRE; nunca la de la entrega final interna ni filas de historial", () => {
    const v = row({ id: "w-v", sector: "ENVASADO_MASIVO", operationalStatus: "entregado", pedidoEstado: "ENTREGADO", pedidoEstadoAt: "2026-10-20T10:00:00Z" });
    const del: RawDeliveryRow = { key: "line:L1", workItemId: "w-v", at: "2026-10-19T12:00:00Z", quantity: 5000, unit: "un." };
    const o = build([v], { deliveries: [del] });
    expect(o.products[0]).toMatchObject({ stage: "ENTREGADO", deliveredAt: "2026-10-20T10:00:00Z" });
    expect(o.deliveries).toHaveLength(0);
  });

  it("«ENTREGADO» histórico por cierre AUTOMÁTICO (sin entregas al cliente): sigue ENTREGADO (no se reinterpreta), SIN fecha de entrega ni historial inventados y sin unidades para retirar", () => {
    const v = row({ id: "w-v", sector: "ENVASADO_MASIVO", operationalStatus: "entregado", pedidoEstado: "ENTREGADO", pedidoEstadoAt: "2026-12-01T10:00:00Z", closureUnconfirmed: true });
    const del: RawDeliveryRow = { key: "line:L1", workItemId: "w-v", at: "2026-12-01T10:00:00Z", quantity: 5000, unit: "un." };
    const o = build([v], { deliveries: [del] });
    expect(o.products[0]).toMatchObject({ stage: "ENTREGADO", deliveredAt: null, commercial: { id: 6 } });
    expect(o.products[0]!.quantities.available).toBe(0);
    expect(o.orders[0]!.status.id).toBe(6);
    expect(o.deliveries).toHaveLength(0);
  });

  it("entrega final del último sector SIN entrega efectiva: LISTO (no entregado) y sin entregas confirmables", () => {
    const v = row({ id: "w-v", sector: "ENVASADO_MASIVO", operationalStatus: "entregado" });
    const del: RawDeliveryRow = { key: "line:L1", workItemId: "w-v", at: "2026-10-19T12:00:00Z", quantity: 5000, unit: "un." };
    const o = build([v], { deliveries: [del] });
    expect(o.products[0]).toMatchObject({ stage: "LISTO", commercial: { id: 5 } });
    expect(o.deliveries).toHaveLength(0);
  });

  it("recepción ya confirmada: no se puede confirmar de nuevo", () => {
    const v = row({ id: "w-v", sector: "ENVASADO_MASIVO", operationalStatus: "entregado", pedidoEstado: "ENTREGADO" });
    const del: RawDeliveryRow = { key: "line:L1", workItemId: "w-v", at: "2026-10-19T12:00:00Z", quantity: 5000, unit: "un." };
    const o = build([v], { deliveries: [del], clientDeliveries: [{ id: "CD1", pedidoId: "PEDIDO-UUID-A", quantity: 5000, at: "2026-10-19T12:00:00Z" }], confirmations: new Map([["cd:CD1", { at: "2026-10-19T14:00:00Z", by: "ana@acme.com" }]]) });
    expect(o.products[0]!.stage).toBe("ENTREGADO");
    expect(o.deliveries[0]).toMatchObject({ canConfirm: false, confirmation: { by: "ana@acme.com" } });
  });

  it("los identificadores son opacos, distintos por cliente y estables", () => {
    const w = [row()];
    const a = build(w);
    const b = buildOverview({ clientId: "00000000-0000-4000-8000-0000000000c2", works: w, deliveries: [], events: [], confirmations: new Map(), now: NOW });
    expect(a.products[0]!.id).toHaveLength(24);
    expect(a.products[0]!.id).toBe(build(w).products[0]!.id);
    expect(a.products[0]!.id).not.toBe(b.products[0]!.id);
  });

  it("NUNCA expone ids internos ni datos confidenciales hacia el navegador", () => {
    const v = row({ id: "SECRET-WORK-ID-9", sector: "ENVASADO_PREMIUM", operationalStatus: "revision", completedAt: "2026-10-18T09:00:00Z" });
    const o = build([v], { deliveries: [{ key: "line:SECRET-LINE", workItemId: "SECRET-WORK-ID-9", at: "2026-10-19T12:00:00Z", quantity: 100, unit: "un." }] });
    const json = JSON.stringify(toClientPayload(o));
    for (const secret of ["SECRET-WORK-ID", "SECRET-LINE", "PEDIDO-UUID", "ready", "workItemId", "branch_owner", "observ", "formula", "lote", "costo"]) {
      expect(json.toLowerCase()).not.toContain(secret.toLowerCase());
    }
    expect(Object.keys(toClientPayload(o)).sort()).toEqual(["deliveries", "disclaimer", "orders", "products", "summary"]);
  });

  it("la entrega final del último sector (Codificado) genera el insumo del aviso con la cantidad entregada", () => {
    const v = row({ id: "w-v", sector: "CODIFICADO", operationalStatus: "entregado", viaCodificado: true, completedAt: "2026-10-18T09:00:00Z" });
    const o = build([v], { deliveries: [{ key: "line:F1", workItemId: "w-v", at: "2026-10-19T14:00:00Z", quantity: 5000, unit: "un." }] });
    expect(o.products[0]!.stage).toBe("LISTO");
    expect(o.products[0]!.availableSince).toBe("2026-10-19T14:00:00Z");
    expect(o.ready).toEqual([expect.objectContaining({ workItemId: "w-v", markId: "line:F1", available: 5000, product: "Shampoo Plus 500 ml", readySince: "2026-10-19T14:00:00Z" })]);
    expect(o.summary.listos).toBe(1);
  });

  it("trabajo terminado SIN entrega final: no es «Listo», no hay insumo de aviso", () => {
    for (const sector of ["ENVASADO_MASIVO", "ENVASADO_PREMIUM", "CODIFICADO"] as const) {
      const v = row({ id: "w-v", sector, operationalStatus: "revision", completedAt: "2026-10-17T09:00:00Z" });
      const o = build([v]);
      expect(o.products[0]).toMatchObject({ stage: "ENVASADO", availableSince: null });
      expect(o.ready).toEqual([]);
      expect(o.summary.listos).toBe(0);
    }
  });

  it("entrega parcial del último sector: 5.000 pedidas, 2.000 entregadas por el sector (disponibles), 3.000 pendientes — no figura como pedido listo", () => {
    const v = row({ id: "w-v", sector: "ENVASADO_MASIVO", operationalStatus: "en_curso", finishedQty: "3500" });
    const o = build([v], { deliveries: [{ key: "line:1", workItemId: "w-v", at: "2026-10-16T12:00:00Z", quantity: 2000, unit: "un." }] });
    const p = o.products[0]!;
    expect(p.stage).toBe("ENVASADO");
    expect(p.quantities).toMatchObject({ requested: 5000, delivered: 0, available: 2000, pending: 3000 });
    expect(p.message).toBe("Una parte de tu pedido ya está lista para entregar; el resto sigue en proceso.");
    expect(o.summary.listos).toBe(0);
  });

  it("sin número de pedido no se inventa uno ni se muestra el de la OE interna", () => {
    const o = build([row({ productionPedidoId: null, pedidoOp: null, pedidoProducto: null })]);
    expect(o.products[0]!.orderRef).toBeNull();
    expect(o.products[0]!.product).toBe("SHAMPOO PLUS");
  });
});

describe("estado comercial y pedidos (vista del cliente)", () => {
  const mk = (id: string, pedido: string, product: string, over: Partial<RawWorkRow> = {}) => row({ id, productionPedidoId: pedido, pedidoProducto: product, pedidoOp: "OP-77", ...over });

  it("trabajo asignado que todavía no empezó → «Pedido programado»; al empezar → «En elaboración»", () => {
    const sched = build([mk("w1", "PA", "Crema", { operationalStatus: "pendiente" })], { events: [assigned("w1")] });
    expect(sched.products[0]!.commercial).toMatchObject({ id: 2, label: "Pedido programado" });
    const going = build([mk("w1", "PA", "Crema", { operationalStatus: "en_curso" })], { events: [assigned("w1")] });
    expect(going.products[0]!.commercial.id).toBe(3);
  });

  it("Producción ENVÍA el pedido a Elaboración (estado del pedido EN_ELABORACION) → «En elaboración» aunque el trabajo siga pendiente", () => {
    const sent = build([mk("w1", "PA", "Crema", { operationalStatus: "pendiente", pedidoEstado: "EN_ELABORACION" })], { events: [assigned("w1")] });
    expect(sent.products[0]!.commercial).toMatchObject({ id: 3, label: "En elaboración" });
    const noState = build([mk("w1", "PA", "Crema", { operationalStatus: "pendiente", pedidoEstado: "INGRESO" })], { events: [assigned("w1")] });
    expect(noState.products[0]!.commercial.id).toBe(2);
  });

  it("renglón de pedido sin trabajos → «Pedido recibido» (sin inventar etapas ni cantidades)", () => {
    const o = buildOverview({ clientId: CLIENT, works: [], deliveries: [], events: [], pedidos: [{ id: "PX", op: "OP-80", producto: "Jabón líquido", estado: "INGRESO", cancelledWorks: 0 }], confirmations: new Map(), now: NOW });
    expect(o.products).toHaveLength(1);
    expect(o.products[0]).toMatchObject({ product: "Jabón líquido", orderRef: "OP-80", commercial: { id: 1, label: "Pedido recibido" } });
    expect(o.products[0]!.quantities.requested).toBeNull();
    expect(o.orders[0]).toMatchObject({ orderRef: "OP-80", status: { id: 1 } });
    expect(o.summary).toMatchObject({ recibidos: 1, inProcess: 1 });
  });

  it("un pedido recibido junto a otro producto ya en envasado mantiene el pedido en «Pedido recibido»", () => {
    const o = buildOverview({
      clientId: CLIENT,
      works: [mk("w2", "PB", "Shampoo", { sector: "ENVASADO_MASIVO" })],
      deliveries: [],
      events: [],
      pedidos: [{ id: "PC", op: "OP-77", producto: "Acondicionador", estado: "INGRESO", cancelledWorks: 0 }],
      confirmations: new Map(),
      now: NOW,
    });
    expect(o.orders).toHaveLength(1);
    expect(o.orders[0]).toMatchObject({ status: { id: 1 }, partial: false, progress: { total: 2 } });
  });

  it("producto cancelado no bloquea el pedido y figura como «Cancelado»; pedido 100 % cancelado no cuenta como en proceso", () => {
    const mixed = buildOverview({
      clientId: CLIENT,
      works: [mk("w3", "PD", "Shampoo", { sector: "ENVASADO_MASIVO", operationalStatus: "entregado", completedAt: "2026-10-18T09:00:00Z" })],
      deliveries: [{ key: "line:3", workItemId: "w3", at: "2026-10-19T14:00:00Z", quantity: 5000, unit: "un." }],
      events: [],
      pedidos: [{ id: "PE", op: "OP-77", producto: "Crema", estado: "INGRESO", cancelledWorks: 1 }],
      confirmations: new Map(),
      now: NOW,
    });
    expect(mixed.products.find((p) => p.product === "Crema")!.commercial).toMatchObject({ id: 0, key: "CANCELADO" });
    expect(mixed.orders[0]).toMatchObject({ status: { id: 5, label: "Listo para entregar" }, todoListo: true, progress: { total: 1, cancelados: 1 } });
    const all = buildOverview({ clientId: CLIENT, works: [], deliveries: [], events: [], pedidos: [{ id: "PF", op: "OP-90", producto: "X", estado: "INGRESO", cancelledWorks: 2 }], confirmations: new Map(), now: NOW });
    expect(all.orders[0]).toMatchObject({ cancelled: true, status: { id: 0 } });
    expect(all.summary).toMatchObject({ inProcess: 0, pedidos: 0 });
  });

  it("pedido de dos productos: uno listo (entrega final del sector) y otro en envasado → el pedido NO es «Listo para entregar»", () => {
    const a = mk("wa", "PG", "Shampoo", { sector: "ENVASADO_MASIVO", operationalStatus: "entregado", completedAt: "2026-10-18T09:00:00Z" });
    const b = mk("wb", "PH", "Acondicionador", { sector: "ENVASADO_MASIVO", operationalStatus: "en_curso" });
    const o = build([a, b], { deliveries: [{ key: "line:a", workItemId: "wa", at: "2026-10-19T14:00:00Z", quantity: 5000, unit: "un." }] });
    const prods = Object.fromEntries(o.products.map((p) => [p.product, p.commercial.id]));
    expect(prods).toEqual({ Shampoo: 5, Acondicionador: 4 });
    expect(o.orders).toHaveLength(1);
    expect(o.orders[0]).toMatchObject({ status: { id: 4 }, todoListo: false, partial: true, progress: { listos: 1, enProceso: 1, total: 2 } });
    expect(o.orders[0]!.progressText).toBe("Productos listos o entregados: 1 de 2");
  });

  it("Rehacer sobre Elaboración (ya entregada a Envasado): el producto retrocede a «En elaboración» y el cliente no ve el motivo", () => {
    const elab = mk("we", "PG", "Shampoo", { sector: "ELABORACION", operationalStatus: "en_curso", reworkOpen: true });
    const env = mk("wv", "PG", "Shampoo", { sector: "ENVASADO_MASIVO", operationalStatus: "pendiente" });
    const events = [{ workItemId: "we", type: "SENT_TO_ENVASADO", at: "2026-10-14T10:00:00Z" }, { workItemId: "wv", type: "RECEIVED_FROM_ELABORACION", at: "2026-10-14T10:00:05Z" }];
    const o = build([elab, env], { events });
    expect(o.products[0]).toMatchObject({ commercial: { id: 3 }, stage: "ELABORACION" });
    const json = JSON.stringify(toClientPayload(o)).toLowerCase();
    for (const leak of ["rechaz", "calidad", "reproceso", "quality", "rework", "rehacer"]) expect(json).not.toContain(leak);
  });

  it("asignar a Envasado sin la entrega de Elaboración NO cambia el estado; con la entrega real pasa a «En envasado»", () => {
    const elab = mk("we", "PG", "Shampoo", { sector: "ELABORACION", operationalStatus: "en_curso", progressUpdatedAt: "2026-10-10T10:00:00Z" });
    const env = mk("wv", "PG", "Shampoo", { sector: "ENVASADO_MASIVO", operationalStatus: "pendiente", plannedDate: "2026-10-14" }); // fecha del sector ya llegada
    const asig = [{ workItemId: "wv", type: "ITEM_ASSIGNED", at: "2026-10-12T10:00:00Z" }];
    expect(build([elab, env], { events: asig }).products[0]).toMatchObject({ commercial: { id: 3 }, stage: "ELABORACION" });
    const entrega = [...asig, { workItemId: "we", type: "SENT_TO_ENVASADO", at: "2026-10-14T10:00:00Z" }, { workItemId: "wv", type: "RECEIVED_FROM_ELABORACION", at: "2026-10-14T10:00:05Z" }];
    expect(build([{ ...elab, operationalStatus: "completo" }, env], { events: entrega }).products[0]).toMatchObject({ commercial: { id: 4 }, stage: "ENVASADO" });
  });

  it("lista blanca: campos extra en las filas operativas (fórmula, costo, operario, incidencia) NO llegan al cliente", () => {
    const poisoned = { ...row({ id: "w-p", sector: "ENVASADO_MASIVO" }), formula: "FORMULA-SECRETA", costoUnitario: 99, operario: "JUAN OPERARIO", incidencia: "DERRAME INTERNO", lote: "L-123" } as unknown as RawWorkRow;
    const o = build([poisoned]);
    // contaminación también en el objeto de vista ya armado
    (o.products[0] as unknown as Record<string, unknown>).formula = "FORMULA-SECRETA";
    (o.products[0]!.quantities as unknown as Record<string, unknown>).costo = 5;
    (o.orders[0] as unknown as Record<string, unknown>).operario = "JUAN";
    const json = JSON.stringify(toClientPayload(o));
    for (const leak of ["FORMULA-SECRETA", "JUAN", "DERRAME", "L-123", "costo"]) expect(json).not.toContain(leak);
  });
});

describe("estado del pedido como vía de «Listo» y «Entregado» (una sola resolución)", () => {
  const base = { clientId: "11111111-1111-4111-8111-111111111111", works: [], deliveries: [], events: [], confirmations: new Map(), now: new Date("2039-01-10T12:00:00Z") };
  it("pedido sin trabajos con estado manual LISTO/ENTREGADO se muestra (con fecha) y no desaparece", () => {
    const ov = buildOverview({
      ...base,
      pedidos: [
        { id: "p1", op: "OP-1", producto: "A", estado: "LISTO_PARA_ENTREGAR", cancelledWorks: 0, manualStage: "LISTO", estadoAt: "2039-01-09T10:00:00Z" },
        { id: "p2", op: "OP-2", producto: "B", estado: "ENTREGADO", cancelledWorks: 0, manualStage: "ENTREGADO", estadoAt: "2039-01-08T10:00:00Z" },
      ],
    });
    expect(ov.orders.find((o) => o.orderRef === "OP-1")).toMatchObject({ status: { key: "LISTO" }, todoListo: true, deliveredAt: null });
    expect(ov.orders.find((o) => o.orderRef === "OP-2")).toMatchObject({ status: { key: "ENTREGADO" }, deliveredAt: "2039-01-08T10:00:00Z" });
  });
});
