import { describe, expect, it } from "vitest";
import type { ClientFacts } from "./data-service";
import { PORTAL_CUTOFF_DEFAULT, applyPortalCutoff, isVisibleAfterCutoff, resolveCutoff } from "./cutoff";

describe("fecha de corte del Portal (01/11/2026 inclusive)", () => {
  it("por defecto es 2026-11-01 y se puede cambiar por configuración (válida); lo inválido vuelve al valor por defecto", () => {
    expect(PORTAL_CUTOFF_DEFAULT).toBe("2026-11-01");
    expect(resolveCutoff(undefined)).toBe("2026-11-01");
    expect(resolveCutoff("")).toBe("2026-11-01"); // sin variable de entorno: rige el valor por defecto (no queda un corte anterior)
    expect(resolveCutoff("2027-01-15")).toBe("2027-01-15");
    expect(resolveCutoff("15/01/2027")).toBe("2026-11-01");
    expect(resolveCutoff("2026-13-45")).toBe("2026-11-01");
  });
  it("casos límite: 31/10 NO, 01/11 SÍ (inclusive), 15/10 NO, 01/12 SÍ, sin fecha NO", () => {
    expect(isVisibleAfterCutoff("2026-10-31")).toBe(false);
    expect(isVisibleAfterCutoff("2026-11-01")).toBe(true);
    expect(isVisibleAfterCutoff("2026-11-04")).toBe(true);
    expect(isVisibleAfterCutoff("2026-10-15")).toBe(false);
    expect(isVisibleAfterCutoff("2026-12-01")).toBe(true);
    expect(isVisibleAfterCutoff(null)).toBe(false);
    expect(isVisibleAfterCutoff("")).toBe(false);
    expect(isVisibleAfterCutoff("2026-11-01T00:00:00Z")).toBe(true);
  });
});

const w = (id: string, pedido: string | null, fecha: string | null, extra: Record<string, unknown> = {}) => ({ id, productionPedidoId: pedido, pedidoFecha: fecha, parentWorkItemId: null, ...extra }) as never;
describe("applyPortalCutoff: una entrega posterior NO hace reaparecer un pedido anterior", () => {
  const facts = {
    works: [w("w1", "p-oct", "2026-10-15"), w("w2", "p-dic", "2026-12-01"), w("w3", null, null), w("w4", "p-oct31", "2026-10-31"), w("w5", "p-nov1", "2026-11-01"), w("w6", null, null, { parentWorkItemId: "w2" })],
    deliveries: [{ workItemId: "w1", key: "d1" }, { workItemId: "w2", key: "d2" }, { workItemId: "w6", key: "d6" }],
    events: [{ workItemId: "w1" }, { workItemId: "w2" }],
    marks: [{ workItemId: "w1" }],
    pedidos: [{ id: "p-x", fecha: "2026-10-01" }, { id: "p-y", fecha: "2026-11-01" }, { id: "p-z", fecha: null }],
    clientDeliveries: [{ pedidoId: "p-oct", at: "2026-12-10" }, { pedidoId: "p-dic", at: "2026-12-12" }],
    productionAdjustments: [{ pedidoId: "p-oct" }],
  } as unknown as ClientFacts;
  it("deja solo pedidos desde el corte (y sus hijos), con sus entregas; las entregas de diciembre del pedido de octubre no lo traen de vuelta", () => {
    const r = applyPortalCutoff(facts, "2026-11-01");
    expect(r.works.map((x) => x.id).sort()).toEqual(["w2", "w5", "w6"]);
    expect(r.deliveries.map((d) => d.workItemId).sort()).toEqual(["w2", "w6"]);
    expect(r.events.map((e) => e.workItemId)).toEqual(["w2"]);
    expect(r.marks).toEqual([]);
    expect(r.pedidos.map((p) => p.id)).toEqual(["p-y"]);
    expect(r.clientDeliveries.map((c) => c.pedidoId)).toEqual(["p-dic"]);
    expect(r.productionAdjustments).toEqual([]);
  });
  it("no muta lo cargado (no modifica registros)", () => {
    const before = JSON.stringify(facts);
    applyPortalCutoff(facts, "2026-11-01");
    expect(JSON.stringify(facts)).toBe(before);
  });
  it("corte configurable: con otro corte cambia lo visible", () => {
    expect(applyPortalCutoff(facts, "2026-12-01").works.map((x) => x.id).sort()).toEqual(["w2", "w6"]);
    expect(applyPortalCutoff(facts, "2026-10-01").works.map((x) => x.id).sort()).toEqual(["w1", "w2", "w4", "w5", "w6"]);
    expect(applyPortalCutoff(facts, "2026-11-05").works.map((x) => x.id).sort()).toEqual(["w2", "w6"]);
  });
});
