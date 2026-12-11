import { describe, expect, it } from "vitest";
import { buildOverview, type RawDeliveryRow, type RawEventRow, type RawWorkRow } from "./overview";
import { resolvePedidoEstadosFromFacts } from "@/lib/production-pedidos/estado-real-rules";
import { detectTransitions, type OrderStateRow, type OrderSnapshot } from "./push/push-rules";
import { buenosAiresToday, deriveProductStage, elaboracionScheduleReached, type WorkFact } from "./stage-rules";

/**
 * EN ELABORACIÓN al llegar la FECHA PROGRAMADA de Elaboración (work_items.planned_date), calculada en America/Argentina/Buenos_Aires.
 * Caso PIELLE · SERUM AH+NIA+PDRN · 6.000 u: el 1/12 se asigna Elaboración para el 2/12.
 * BA = UTC-3: 00:00 BA del 2/12 = 03:00Z del 2/12; 23:59 BA del 1/12 = 02:59Z del 2/12.
 */
const CLIENT = "00000000-0000-4000-8000-0000000000c1";
const PED = "PEDIDO-PIELLE";
const D1_1000 = new Date("2026-12-01T13:00:00Z"); // 1/12 10:00 BA
const D1_2359 = new Date("2026-12-02T02:59:00Z"); // 1/12 23:59 BA (en UTC ya es 2/12)
const D2_0000 = new Date("2026-12-02T03:00:00Z"); // 2/12 00:00 BA
const D2_0802 = new Date("2026-12-02T11:02:00Z");

const w = (over: Partial<RawWorkRow>): RawWorkRow => ({
  id: "e1", client: "PIELLE", product: "SERUM AH+NIA+PDRN", sector: "ELABORACION", operationalStatus: "pendiente", source: "native", createdAt: "2026-12-01T13:00:00Z",
  completedAt: null, progressUpdatedAt: null, sentToCodificadoAt: null, viaCodificado: false, plannedDate: "2026-12-02", plannedQuantity: "6000", unit: "un.", finishedQty: null,
  deliverableUnits: null, packagingTotalUnits: null, productionPedidoId: PED, pedidoOp: "OP-PIELLE", pedidoProducto: "SERUM AH+NIA+PDRN",
  // Lo que escribe la asignación (#278): el pedido queda EN_ELABORACION. Con fecha programada ya NO alcanza.
  pedidoEstado: "EN_ELABORACION", ...over,
});
const ev = (workItemId: string, type: string, at = "2026-12-01T13:00:00Z"): RawEventRow => ({ workItemId, type, at });
const assigned = [ev("e1", "ITEM_ASSIGNED")];
const handoff = [...assigned, ev("e1", "SENT_TO_ENVASADO", "2026-12-05T10:00:00Z"), ev("v1", "RECEIVED_FROM_ELABORACION", "2026-12-05T10:00:05Z")];
const PORTAL_ID: Record<string, number> = { INGRESO: 2, EN_ELABORACION: 3, EN_ENVASADO: 4 };

/** GENUS OS y Portal con LA MISMA entrada y el MISMO reloj. */
function both(works: RawWorkRow[], now: Date, events: RawEventRow[] = assigned, deliveries: RawDeliveryRow[] = []) {
  const genus = resolvePedidoEstadosFromFacts({ works, events, deliveries }, now).get(PED)!;
  const portal = buildOverview({ clientId: CLIENT, works, events, deliveries, marks: [], confirmations: new Map(), now }).products[0]!;
  expect(portal.commercial.id, `GENUS OS ${genus} vs Portal ${portal.commercial.label}`).toBe(PORTAL_ID[genus]);
  return { genus, portal };
}

describe("«hoy» en Buenos Aires (fecha calendario, no UTC)", () => {
  it("23:59 BA del 1/12 sigue siendo 1/12 aunque en UTC ya sea 2/12; 00:00 BA es 2/12", () => {
    expect(buenosAiresToday(D1_2359)).toBe("2026-12-01");
    expect(D1_2359.toISOString().slice(0, 10)).toBe("2026-12-02");
    expect(buenosAiresToday(D2_0000)).toBe("2026-12-02");
    expect(buenosAiresToday(new Date("2026-12-02T02:59:59.999Z"))).toBe("2026-12-01");
  });
  it("elaboracionScheduleReached: fecha futura / hoy / pasada / sin fecha / varios lotes", () => {
    const f = (...d: Array<string | null>) => d.map((plannedDate) => ({ plannedDate }));
    expect(elaboracionScheduleReached(f("2026-12-02"), "2026-12-01")).toBe(false);
    expect(elaboracionScheduleReached(f("2026-12-02"), "2026-12-02")).toBe(true);
    expect(elaboracionScheduleReached(f("2026-12-02"), "2026-12-09")).toBe(true);
    expect(elaboracionScheduleReached(f(null), "2026-12-09")).toBeNull();
    expect(elaboracionScheduleReached(f("2026-12-02"), undefined)).toBeNull();
    // varios lotes: alcanza con que ALGUNO llegó a su fecha; el lote sin fecha no cuenta cuando otros sí tienen
    expect(elaboracionScheduleReached(f("2026-12-05", "2026-12-02", null), "2026-12-02")).toBe(true);
    expect(elaboracionScheduleReached(f("2026-12-05", "2026-12-06", null), "2026-12-02")).toBe(false);
  });
  it("deriveProductStage recibe `today` y expone scheduleReached solo mientras está en Elaboración", () => {
    const fact = (o: Partial<WorkFact>): WorkFact => ({
      id: "x", sector: "ELABORACION", status: "pendiente", source: "native", createdAt: null, assignedAt: null, receivedFromElaboracionAt: null, completedAt: null,
      progressUpdatedAt: null, sentToCodificadoAt: null, viaCodificado: false, plannedQuantity: "10", unit: "un.", finishedQty: null, deliverableUnits: null,
      packagingTotalUnits: null, deliveries: [], plannedDate: "2026-12-02", ...o,
    });
    expect(deriveProductStage([fact({})], { today: "2026-12-01" })!.scheduleReached).toBe(false);
    expect(deriveProductStage([fact({})], { today: "2026-12-02" })!.scheduleReached).toBe(true);
    expect(deriveProductStage([fact({})])!.scheduleReached).toBeNull();
  });
});

describe("caso PIELLE: asignar no es elaborar; elabora recién al llegar la fecha (GENUS OS = Dashboard = Portal)", () => {
  it("1/12 (asignado para el 2/12) → Pedido programado/recibido; 1/12 23:59 BA igual; 2/12 00:00 BA → EN ELABORACIÓN solo", () => {
    for (const now of [D1_1000, D1_2359]) {
      const r = both([w({})], now);
      expect(r.genus).toBe("INGRESO");
      expect(r.portal.commercial).toMatchObject({ id: 2, label: "Pedido programado" });
    }
    const r = both([w({})], D2_0000);
    expect(r.genus).toBe("EN_ELABORACION");
    expect(r.portal.commercial).toMatchObject({ id: 3, label: "En elaboración" });
    expect(r.portal.stage).toBe("ELABORACION");
  });
  it("reprogramado a una fecha futura SIN avances reales → vuelve al estado inicial; con avance real se queda en elaboración", () => {
    expect(both([w({ plannedDate: "2026-12-09" })], D2_0802).genus).toBe("INGRESO");
    expect(both([w({ plannedDate: "2026-12-09", operationalStatus: "en_curso" })], D2_0802).genus).toBe("EN_ELABORACION");
    expect(both([w({ plannedDate: "2026-12-09", progressUpdatedAt: "2026-12-02T12:00:00Z" })], D2_0802).genus).toBe("EN_ELABORACION");
  });
  it("se mantiene EN ELABORACIÓN con fecha vencida hasta que Elaboración entrega a Envasado; ahí pasa a EN ENVASADO", () => {
    expect(both([w({})], new Date("2026-12-04T15:00:00Z")).genus).toBe("EN_ELABORACION");
    const env = w({ id: "v1", sector: "ENVASADO_PREMIUM", plannedDate: "2026-12-05", operationalStatus: "pendiente" });
    const r = both([w({ operationalStatus: "completo" }), env], new Date("2026-12-05T15:00:00Z"), handoff);
    expect(r.genus).toBe("EN_ENVASADO");
  });
  it("varios lotes: EN ELABORACIÓN si ALGÚN lote ya llegó a su fecha; si ninguno, estado inicial", () => {
    const l1 = w({ id: "e1", plannedDate: "2026-12-02" });
    const l2 = w({ id: "e2", plannedDate: "2026-12-10" });
    expect(both([l1, l2], D2_0000).genus).toBe("EN_ELABORACION");
    expect(both([l1, l2], D1_1000).genus).toBe("INGRESO");
  });
  it("Elaboración SIN fecha programada: conserva la regla anterior (el pedido enviado a Elaboración ya cuenta como elaborando)", () => {
    expect(both([w({ plannedDate: null })], D1_1000).genus).toBe("EN_ELABORACION");
    expect(both([w({ plannedDate: null, pedidoEstado: "INGRESO" })], D1_1000).genus).toBe("INGRESO");
  });
});

describe("aviso «se está elaborando»: una sola vez, sin retroactivos (worker simulado con el reloj inyectado)", () => {
  /** Una corrida del worker: snapshot a la hora `now` → detectTransitions → guarda estado (solo sube, como GREATEST en SQL). */
  function runner(works: () => RawWorkRow[], events: () => RawEventRow[], state: Map<string, OrderStateRow>) {
    return (now: Date) => {
      const o = buildOverview({ clientId: CLIENT, works: works(), events: events(), deliveries: [], marks: [], confirmations: new Map(), now });
      const snaps: OrderSnapshot[] = o.orders.map((x) => ({ orderKey: `op:${x.orderRef}`, orderRef: x.orderRef, opaqueId: x.id, statusId: x.status.id, cancelled: x.cancelled, todoListo: x.todoListo }));
      const { events: out, upserts } = detectTransitions(snaps, state);
      for (const u of upserts) state.set(u.orderKey, { lastRank: Math.max(state.get(u.orderKey)?.lastRank ?? 0, u.rank) });
      return out.map((e) => e.type);
    };
  }
  const KEY = "op:OP-PIELLE";

  it("pedido recibido (rango 1) el 1/12 → UN aviso ELABORACION al llegar el 2/12; recargas/corridas repetidas no duplican", () => {
    let works = [w({})];
    const state = new Map<string, OrderStateRow>([[KEY, { lastRank: 1 }]]); // ya notificado «Recibido»
    const run = runner(() => works, () => assigned, state);
    expect(run(D1_1000)).toEqual([]);
    expect(run(D1_2359)).toEqual([]); // 23:59 BA: todavía no
    expect(run(D2_0000)).toEqual(["ELABORACION"]); // 00:00 BA: transición detectada por el cron
    expect(run(new Date("2026-12-02T03:02:00Z"))).toEqual([]);
    expect(run(D2_0802)).toEqual([]);
    // reprogramar a futuro (vuelve al inicial, no baja lo notificado) y volver a la misma fecha: NO duplica
    works = [w({ plannedDate: "2026-12-09" })];
    expect(run(D2_0802)).toEqual([]);
    works = [w({ plannedDate: "2026-12-02" })];
    expect(run(new Date("2026-12-03T12:00:00Z"))).toEqual([]);
    expect(state.get(KEY)!.lastRank).toBe(3);
    // Elaboración entrega → EN ENVASADO: aviso único
    works = [w({ operationalStatus: "completo" }), w({ id: "v1", sector: "ENVASADO_PREMIUM", plannedDate: "2026-12-05" })];
    const run2 = runner(() => works, () => handoff, state);
    expect(run2(new Date("2026-12-05T15:00:00Z"))).toEqual(["ENVASADO"]);
    expect(run2(new Date("2026-12-05T15:02:00Z"))).toEqual([]);
  });

  it("SIN retroactivos: pedido con fecha futura que el cálculo anterior ya avisó como «elaborando» (rango 3) NO reenvía al llegar la fecha", () => {
    const state = new Map<string, OrderStateRow>([[KEY, { lastRank: 3 }]]); // aviso adelantado heredado del #278
    const run = runner(() => [w({})], () => assigned, state);
    expect(run(D1_1000)).toEqual([]); // hoy figura «programado»: no baja ni envía
    expect(run(D2_0000)).toEqual([]); // llega la fecha: ya estaba notificado
    expect(state.get(KEY)!.lastRank).toBe(3);
  });

  it("SIN retroactivos al desplegar: fecha ya vencida y estado ya notificado en rango 3 → silencio; despliegue/recarga no emiten nada", () => {
    const state = new Map<string, OrderStateRow>([[KEY, { lastRank: 3 }]]);
    const run = runner(() => [w({ plannedDate: "2026-11-20" })], () => assigned, state);
    expect(run(D1_1000)).toEqual([]);
    expect(run(D1_1000)).toEqual([]);
  });
});
