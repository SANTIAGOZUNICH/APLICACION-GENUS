import { describe, expect, it } from "vitest";
import { buildOverview, type RawDeliveryRow, type RawEventRow, type RawWorkRow } from "./overview";
import { resolvePedidoEstadosFromFacts } from "@/lib/production-pedidos/estado-real-rules";
import { detectTransitions, type OrderSnapshot, type OrderStateRow } from "./push/push-rules";
import { applyClientVisibilityGate, deriveProductStage, type WorkFact } from "./stage-rules";

/**
 * VISIBILIDAD PARA EL CLIENTE POR FECHA ASIGNADA (regla general, sin excepciones por cliente/OP/producto/fecha).
 * El Portal y el push leen el MISMO resultado (`buildOverview` → `resolveProductGroup` → `applyClientVisibilityGate`); GENUS OS conserva
 * la etapa operativa real. PIELLE es solo un caso de prueba del comportamiento general.
 * Fechas en America/Argentina/Buenos_Aires (BA = UTC-3).
 */
const CLIENT = "00000000-0000-4000-8000-0000000000c1";
const PED = "PEDIDO-X";
const at = (iso: string) => new Date(iso);
const D_16_1200 = at("2026-12-16T15:00:00Z"); // 16/12 12:00 BA
const D_16_2359 = at("2026-12-17T02:59:00Z"); // 16/12 23:59 BA (en UTC ya es 17/12)
const D_17_0000 = at("2026-12-17T03:00:00Z"); // 17/12 00:00 BA
const D_20 = at("2026-12-20T15:00:00Z");

const w = (over: Partial<RawWorkRow>): RawWorkRow => ({
  id: "e1", client: "CLIENTE X", product: "PRODUCTO X", sector: "ELABORACION", operationalStatus: "completo", source: "native", createdAt: "2026-12-01T13:00:00Z",
  completedAt: null, progressUpdatedAt: null, sentToCodificadoAt: null, viaCodificado: false, plannedDate: "2026-12-10", plannedQuantity: "6000", unit: "un.", finishedQty: null,
  deliverableUnits: null, packagingTotalUnits: null, productionPedidoId: PED, pedidoOp: "OP-X", pedidoProducto: "PRODUCTO X", pedidoEstado: "EN_ENVASADO", ...over,
});
const elab = (over: Partial<RawWorkRow> = {}) => w({ id: "e1", ...over });
const env = (plannedDate: string | null, over: Partial<RawWorkRow> = {}) => w({ id: "v1", sector: "ENVASADO_PREMIUM", operationalStatus: "pendiente", plannedDate, ...over });
const ev = (workItemId: string, type: string, at = "2026-12-12T10:00:00Z"): RawEventRow => ({ workItemId, type, at });
/** Elaboración registró la entrega a Envasado (derivación interna). */
const handoff = [ev("e1", "ITEM_ASSIGNED", "2026-12-01T13:00:00Z"), ev("e1", "SENT_TO_ENVASADO"), ev("v1", "RECEIVED_FROM_ELABORACION")];
const dl = (workItemId: string, quantity: number): RawDeliveryRow => ({ key: `line:${workItemId}:${quantity}`, workItemId, at: "2026-12-18T10:00:00Z", quantity, unit: "un." });

const portal = (works: RawWorkRow[], now: Date, events: RawEventRow[] = handoff, deliveries: RawDeliveryRow[] = []) =>
  buildOverview({ clientId: CLIENT, works, events, deliveries, marks: [], confirmations: new Map(), now }).products[0]!;
const genus = (works: RawWorkRow[], now: Date, events: RawEventRow[] = handoff, deliveries: RawDeliveryRow[] = []) => resolvePedidoEstadosFromFacts({ works, events, deliveries }, now).get(PED)!;

describe("Elaboración entregó a Envasado (derivación interna): el cliente ve Envasado recién desde la fecha asignada (caso general)", () => {
  const works = [elab(), env("2026-12-17")];
  it("antes de la fecha: el cliente ve «En elaboración» (elaboración finalizada), sin hito ni cuenta regresiva de Envasado; GENUS OS sigue EN_ENVASADO", () => {
    for (const now of [D_16_1200, D_16_2359]) {
      const p = portal(works, now);
      expect(p).toMatchObject({ stage: "ELABORACION", substage: "TERMINADA_EN_TRASPASO", commercial: { id: 3, label: "En elaboración" } });
      expect(p.countdown).toBeNull();
      expect(p.timeline.find((t) => t.stage === "ENVASADO")?.date ?? null).toBeNull();
      expect(p.message).toBe("Finalizó la elaboración de tu producto. Estamos preparando el paso a envasado.");
      expect(genus(works, now)).toBe("EN_ENVASADO"); // flujo operativo interno intacto
    }
  });
  it("el día asignado (00:00 BA, no UTC): pasa a «En envasado»", () => {
    const p = portal(works, D_17_0000);
    expect(p).toMatchObject({ stage: "ENVASADO", commercial: { id: 4, label: "En envasado" } });
    expect(portal(works, D_20).commercial.id).toBe(4);
  });
  it("23:59 BA del día anterior sigue sin avanzar aunque en UTC ya sea la fecha", () => {
    expect(D_16_2359.toISOString().slice(0, 10)).toBe("2026-12-17");
    expect(portal(works, D_16_2359).commercial.id).toBe(3);
  });
  it("SIN fecha asignada al sector siguiente: no se anticipa Envasado (ni aunque pasen los días)", () => {
    const sinFecha = [elab(), env(null)];
    expect(portal(sinFecha, D_16_1200).commercial.id).toBe(3);
    expect(portal(sinFecha, at("2027-03-01T15:00:00Z")).commercial.id).toBe(3);
    expect(genus(sinFecha, D_20)).toBe("EN_ENVASADO");
  });
});

describe("fecha llegó pero el sector anterior NO terminó / se retrasó: no avanza falsamente", () => {
  it("Elaboración sin entregar + fecha de Envasado vencida → sigue en Elaboración (la fecha sola no alcanza)", () => {
    const works = [elab({ operationalStatus: "en_curso" }), env("2026-12-17")];
    const events = [ev("e1", "ITEM_ASSIGNED", "2026-12-01T13:00:00Z")]; // asignado, sin entrega real
    for (const now of [D_17_0000, D_20, at("2027-01-30T15:00:00Z")]) {
      expect(portal(works, now, events)).toMatchObject({ stage: "ELABORACION", commercial: { id: 3 } });
      expect(genus(works, now, events)).toBe("EN_ELABORACION");
    }
  });
  it("Elaboración terminó pero todavía no registró la entrega a Envasado → no avanza aunque llegó la fecha", () => {
    const works = [elab(), env("2026-12-17")];
    expect(portal(works, D_20, [ev("e1", "ITEM_ASSIGNED")])).toMatchObject({ stage: "ELABORACION", commercial: { id: 3 } });
  });
});

describe("reprogramación: se evalúa siempre la fecha vigente", () => {
  it("adelantar la fecha a hoy → avanza; postergarla a futuro → vuelve a mostrar Elaboración", () => {
    expect(portal([elab(), env("2026-12-30")], D_17_0000).commercial.id).toBe(3);
    expect(portal([elab(), env("2026-12-17")], D_17_0000).commercial.id).toBe(4); // adelantada
    expect(portal([elab(), env("2026-12-30")], D_20).commercial.id).toBe(3); // postergada
  });
  it("varios lotes de Envasado: alcanza con que alguno haya llegado a su fecha", () => {
    const a = env("2026-12-30", { id: "v1" });
    const b = env("2026-12-17", { id: "v2" });
    expect(portal([elab(), a, b], D_17_0000, [...handoff, ev("v2", "RECEIVED_FROM_ELABORACION")]).commercial.id).toBe(4);
    expect(portal([elab(), a, env("2027-01-05", { id: "v2" })], D_17_0000, handoff).commercial.id).toBe(3);
  });
});

describe("LISTO y ENTREGADO dependen de la confirmación operativa real (nunca de la fecha)", () => {
  it("entrega final registrada por el último sector con fecha futura: LISTO igual (no se retiene)", () => {
    const works = [elab(), env("2026-12-30", { operationalStatus: "entregado" })];
    const p = portal(works, D_16_1200, handoff, [dl("v1", 6000)]);
    expect(p.commercial).toMatchObject({ id: 5, label: "Listo para entregar" });
  });
  it("entrega parcial real aguas abajo con fecha futura: no se retiene (hay evidencia real)", () => {
    const works = [elab(), env("2026-12-30", { operationalStatus: "en_curso" })];
    expect(portal(works, D_16_1200, handoff, [dl("v1", 2000)]).stage).toBe("ENVASADO");
  });
  it("pedido ENTREGADO por Producción → Entregado, con o sin fechas", () => {
    const works = [elab({ pedidoEstado: "ENTREGADO" }), env(null, { operationalStatus: "entregado", pedidoEstado: "ENTREGADO" })];
    expect(portal(works, D_16_1200, handoff, [dl("v1", 6000)]).commercial.id).toBe(6);
  });
});

describe("pedidos que no recorren todos los sectores", () => {
  it("sin Elaboración (solo Envasado que ya ejecutó): se informa Envasado, sin retención", () => {
    const solo = [env("2026-12-30", { operationalStatus: "en_curso", progressUpdatedAt: "2026-12-12T10:00:00Z" })];
    expect(portal(solo, D_16_1200, [])).toMatchObject({ stage: "ENVASADO", commercial: { id: 4 } });
  });
  it("circuito con Codificado: Envasado→Codificado real no se retiene; el cliente sigue viendo «En envasado»", () => {
    const e = env("2026-12-30", { operationalStatus: "completo", sentToCodificadoAt: "2026-12-14T09:00:00Z" });
    const cod = w({ id: "c1", sector: "CODIFICADO", parentWorkItemId: "v1", viaCodificado: true, operationalStatus: "en_curso", progressUpdatedAt: "2026-12-15T10:00:00Z", plannedDate: null });
    expect(portal([elab(), e, cod], D_16_1200).commercial.id).toBe(4);
  });
  it("trabajo de Codificado con fecha propia no abre Envasado si Envasado tiene fecha futura", () => {
    const cod = w({ id: "c1", sector: "CODIFICADO", operationalStatus: "pendiente", plannedDate: "2026-12-10" });
    expect(portal([elab(), env("2026-12-30"), cod], D_16_1200).commercial.id).toBe(3);
  });
});

describe("push = Portal (misma lógica): sin avisos anticipados ni duplicados", () => {
  const KEY = "op:OP-X";
  function run(worksAt: (now: Date) => RawWorkRow[], state: Map<string, OrderStateRow>, now: Date) {
    const o = buildOverview({ clientId: CLIENT, works: worksAt(now), events: handoff, deliveries: [], marks: [], confirmations: new Map(), now });
    const snaps: OrderSnapshot[] = o.orders.map((x) => ({ orderKey: `op:${x.orderRef}`, orderRef: x.orderRef, opaqueId: x.id, statusId: x.status.id, cancelled: x.cancelled, todoListo: x.todoListo }));
    const { events, upserts } = detectTransitions(snaps, state);
    for (const u of upserts) state.set(u.orderKey, { lastRank: Math.max(state.get(u.orderKey)?.lastRank ?? 0, u.rank) });
    return { types: events.map((e) => e.type), portalStatus: o.orders[0]!.status.id };
  }
  it("la derivación interna no avisa «Envasado»; el aviso sale UNA sola vez al llegar la fecha, y reprogramar/recargar no duplica", () => {
    let fecha: string | null = "2026-12-17";
    const state = new Map<string, OrderStateRow>([[KEY, { lastRank: 3 }]]); // «En elaboración» ya avisado
    const works = () => [elab(), env(fecha)];
    expect(run(works, state, D_16_1200)).toMatchObject({ types: [], portalStatus: 3 });
    expect(run(works, state, D_16_2359)).toMatchObject({ types: [], portalStatus: 3 });
    expect(run(works, state, D_17_0000)).toMatchObject({ types: ["ENVASADO"], portalStatus: 4 });
    expect(run(works, state, D_20).types).toEqual([]);
    fecha = "2026-12-30"; // reprogramado a futuro: el portal retrocede, no se baja lo notificado
    expect(run(works, state, D_20)).toMatchObject({ types: [], portalStatus: 3 });
    fecha = "2026-12-17"; // vuelve la fecha: NO duplica
    expect(run(works, state, D_20).types).toEqual([]);
  });
  it("coherencia: el estado que lee el push es exactamente el visible en el portal (mismo id) en todo el recorrido", () => {
    const fechas = [null, "2026-12-30", "2026-12-17"];
    for (const f of fechas) for (const now of [D_16_1200, D_17_0000, D_20]) {
      const o = buildOverview({ clientId: CLIENT, works: [elab(), env(f)], events: handoff, deliveries: [], marks: [], confirmations: new Map(), now });
      expect(o.orders[0]!.status.id).toBe(o.products[0]!.commercial.id);
    }
  });
});

describe("unidad: applyClientVisibilityGate", () => {
  const fact = (o: Partial<WorkFact>): WorkFact => ({
    id: "x", sector: "ELABORACION", status: "completo", source: "native", createdAt: null, assignedAt: "2026-12-01T10:00:00Z", receivedFromElaboracionAt: null, completedAt: null,
    progressUpdatedAt: null, sentToCodificadoAt: null, viaCodificado: false, plannedQuantity: "10", unit: "un.", finishedQty: null, deliverableUnits: null, packagingTotalUnits: null, deliveries: [], plannedDate: null, ...o,
  });
  const works = [fact({ sentToEnvasadoAt: "2026-12-12T10:00:00Z" }), fact({ id: "v", sector: "ENVASADO_MASIVO", status: "pendiente", receivedFromElaboracionAt: "2026-12-12T10:00:05Z", plannedDate: "2026-12-17" })];
  it("retiene con fecha futura (expone la causa y conserva internalStage real) y libera al llegar; sin `today` no toca nada", () => {
    const real = deriveProductStage(works, { today: "2026-12-16" })!;
    expect(real.stage).toBe("ENVASADO");
    const held = applyClientVisibilityGate(real, works, "2026-12-16");
    expect(held).toMatchObject({ stage: "ELABORACION", substage: "TERMINADA_EN_TRASPASO", internalStage: "ENVASADO", clientHold: { reason: "FECHA_ENVASADO_FUTURA", plannedDate: "2026-12-17" } });
    expect(held.milestones.envasado).toBeNull();
    expect(applyClientVisibilityGate(real, works, "2026-12-17")).toBe(real);
    expect(applyClientVisibilityGate(real, works, undefined)).toBe(real);
  });
  it("sin fecha: causa SIN_FECHA_ENVASADO", () => {
    const sf = [works[0]!, { ...works[1]!, plannedDate: null }];
    const real = deriveProductStage(sf, { today: "2026-12-16" })!;
    expect(applyClientVisibilityGate(real, sf, "2026-12-16").clientHold).toEqual({ reason: "SIN_FECHA_ENVASADO", plannedDate: null });
  });
});
