import { describe, expect, it } from "vitest";
import {
  availableToPickUp, closureState, isClosureWithoutEvidence, duplicateFinalDeliveries, finalDeliveries, finalWorks, isDeliveredComplete, isPlanningStub, isTransit, overDelivered,
  parseQuantity, parseQuantityByUnit, readByUnit, remaining, workTarget, type RuleWork,
} from "./rules";
import { deriveProductStage, type WorkFact } from "@/lib/portal/stage-rules";
import { resolveDeliveryTarget } from "@/lib/planning/circuit/delivery-math";

let seq = 0;
const w = (over: Partial<RuleWork> = {}): RuleWork => ({
  id: `w${++seq}`, sector: "ENVASADO_MASIVO", status: "en_curso", viaCodificado: false, sentToCodificadoAt: null, progressUpdatedAt: null,
  plannedQuantity: "1000", unit: "un.", finishedQty: null, deliverableUnits: null, packagingTotalUnits: null, deliveries: [], ...over,
});
const d = (key: string, quantity: number | null, at = "2026-10-19T12:00:00Z") => ({ key, at, quantity });
const asFact = (r: RuleWork): WorkFact => ({ source: "native", createdAt: null, assignedAt: null, receivedFromElaboracionAt: "2026-10-14T10:00:05Z", completedAt: null, ...r, id: r.id! }) as unknown as WorkFact;
const elab: WorkFact = { id: "e", sector: "ELABORACION", status: "completo", source: "native", createdAt: null, assignedAt: null, receivedFromElaboracionAt: null, sentToEnvasadoAt: "2026-10-14T10:00:00Z", completedAt: null, progressUpdatedAt: null, sentToCodificadoAt: null, viaCodificado: false, plannedQuantity: "300", unit: "kg", finishedQty: null, deliverableUnits: null, packagingTotalUnits: null, deliveries: [] };

describe("parseQuantity / parseQuantityByUnit (D5)", () => {
  it("heurístico es-AR", () => {
    expect(parseQuantity("2.640")).toBe(2640);
    expect(parseQuantity("2640,5")).toBe(2640.5);
    expect(parseQuantity(" ")).toBeNull();
    expect(parseQuantity("1,2,3")).toBeUndefined();
  });
  it("por unidad: enteros con miles; kg con un punto decimal", () => {
    expect(parseQuantityByUnit("2.640", "un.")).toBe(2640);
    expect(parseQuantityByUnit("2.640", "kg")).toBe(2.64);
    expect(parseQuantityByUnit(7, "kg")).toBe(7);
  });
});

describe("workTarget (D4): una regla, dos lectores", () => {
  const cases: Array<[string, Parameters<typeof workTarget>[0]]> = [
    ["entregables", { deliverableUnits: 900, packagingTotalUnits: 1000, finishedQty: "950", plannedQuantity: "1000" }],
    ["finalizado > declarado", { packagingTotalUnits: 1000, finishedQty: "1235", plannedQuantity: "1000" }],
    ["declarado > finalizado", { packagingTotalUnits: 1300, finishedQty: "1235", plannedQuantity: "1000" }],
    ["solo planificada", { plannedQuantity: "800" }],
    ["solo finalizada", { finishedQty: "700" }],
    ["nada", {}],
  ];
  for (const [name, input] of cases) {
    it(`paridad Portal/entrega: ${name}`, () => {
      expect(workTarget({ ...input, unit: "un." }, readByUnit)).toBe(resolveDeliveryTarget({ unit: "un.", ...input }));
      expect(workTarget({ ...input, status: "entregado" })).toBe(resolveDeliveryTarget({ unit: "un.", ...input }));
    });
  }
  it("en curso manda lo pedido; ignora valores no positivos", () => {
    expect(workTarget({ status: "en_curso", plannedQuantity: "2000", finishedQty: "500" })).toBe(2000);
    expect(workTarget({ status: "completo", deliverableUnits: 0, packagingTotalUnits: -1, finishedQty: "0", plannedQuantity: "10" })).toBe(10);
  });
});

describe("tránsito y stub (D2, D3)", () => {
  it("el padre `entregado` con hijo de Codificado es tránsito (antes delivery-core solo contaba `completo`)", () => {
    expect(isTransit({ hasCodificadoChild: true, status: "entregado" })).toBe(true);
    expect(isTransit({ hasCodificadoChild: true, status: "completo" })).toBe(true);
    expect(isTransit({ hasCodificadoChild: true, status: "en_curso" })).toBe(false);
  });
  it("stub: receptor = vía Codificado o traspaso enviado; con entregas o avance ya no es stub", () => {
    const stub = w({ sector: "CODIFICADO", status: "pendiente" });
    const rec = w({ sector: "CODIFICADO", viaCodificado: true });
    expect(isPlanningStub(stub, [stub, rec])).toBe(true);
    expect(isPlanningStub(stub, [stub])).toBe(false);
    expect(isPlanningStub(w({ sector: "CODIFICADO", status: "pendiente", deliveries: [d("a", 1)] }), [rec])).toBe(false);
    expect(isPlanningStub(w({ sector: "CODIFICADO", status: "pendiente", sentToCodificadoAt: "2026-10-01T00:00:00Z" }), [rec])).toBe(false);
  });
  it("finalWorks excluye Elaboración, tránsito y stubs", () => {
    const e = w({ sector: "ELABORACION" });
    const t = w({ status: "completo", hasCodificadoChild: true });
    const c = w({ sector: "CODIFICADO", viaCodificado: true });
    const stub = w({ sector: "CODIFICADO", status: "pendiente" });
    expect(finalWorks([e, t, c, stub])).toEqual([c]);
  });
});

describe("closureState (D1): misma decisión que deriveProductStage", () => {
  const scenarios: Array<[string, RuleWork[], boolean]> = [
    ["todo entregado", [w({ status: "entregado", deliveries: [d("a", 1000)] })], true],
    ["entrega parcial con estado entregado", [w({ status: "entregado", deliveries: [d("a", 600)] })], false],
    ["entregado sin entregas", [w({ status: "entregado" })], false],
    ["un lote falta", [w({ status: "entregado", deliveries: [d("a", 1000)] }), w({ status: "en_curso", deliveries: [d("b", 100)] })], false],
    ["excedente autorizado", [w({ status: "entregado", finishedQty: "1235", deliveries: [d("a", 1235)] })], true],
    ["finalizado mayor al declarado, entrega al declarado", [w({ status: "entregado", packagingTotalUnits: 1000, finishedQty: "1235", deliveries: [d("a", 1000)] })], false],
    ["tránsito + codificado entregado", [w({ status: "entregado", hasCodificadoChild: true, deliveries: [d("t", 1000)] }), w({ sector: "CODIFICADO", viaCodificado: true, status: "entregado", deliveries: [d("f", 1000)] })], true],
    ["sin trabajos finales", [w({ sector: "ELABORACION" })], false],
  ];
  for (const [name, works, expected] of scenarios) {
    it(name, () => {
      expect(closureState(works).allFinalDelivered).toBe(expected);
      const down = works.filter((x) => x.sector !== "ELABORACION");
      if (down.length) {
        const s = deriveProductStage([elab, ...down.map(asFact)])!;
        expect(s.stage === "LISTO" || s.stage === "ENTREGADO").toBe(expected);
      }
    });
  }
  it("regularización: alcanza con `entregado` y entregas reales", () => {
    const x = [w({ status: "entregado", deliveries: [d("a", 600)] })];
    expect(closureState(x).allFinalDelivered).toBe(false);
    expect(closureState(x, { adjusted: true }).allFinalDelivered).toBe(true);
  });
  it("isDeliveredComplete con entregas sin cantidad (históricas)", () => {
    expect(isDeliveredComplete(w({ status: "entregado", deliveries: [d("delivery:1", null)] }))).toBe(true);
  });
});

describe("finalDeliveries (D9)", () => {
  it("idempotente: aplicar dos veces da lo mismo", () => {
    const works = [w({ status: "entregado", deliveries: [d("a", 500), d("b", 500), d("c", 200, "2026-10-20T00:00:00Z"), d("x", null)] })];
    const once = finalDeliveries(works);
    const twice = finalDeliveries([{ ...works[0]!, deliveries: once }]);
    expect(twice).toEqual(once);
    expect(once.map((x) => x.key)).toEqual(["a", "c"]);
  });
  it("duplicateFinalDeliveries informa lo descartado (insumo R05a)", () => {
    const works = [w({ id: "W", status: "entregado", deliveries: [d("a", 500), d("b", 500), d("c", 500, "2026-10-20T00:00:00Z")] })];
    expect(duplicateFinalDeliveries(works)).toEqual([{ workItemId: "W", at: "2026-10-19T12:00:00Z", quantity: 500, keptKey: "a", duplicateKeys: ["b"] }]);
    expect(duplicateFinalDeliveries([w({ deliveries: [d("a", 1)] })])).toEqual([]);
  });
});

describe("pendiente / disponible (D6, D10)", () => {
  it("nunca negativo; el exceso se expone aparte", () => {
    expect(remaining(10, 4)).toBe(6);
    expect(remaining(10, 12)).toBe(0);
    expect(availableToPickUp(2640, 2000)).toBe(640);
    expect(availableToPickUp(100, 150)).toBe(0);
    expect(overDelivered(100, 150)).toBe(50);
    expect(overDelivered(150, 100)).toBe(0);
  });
});

describe("isClosureWithoutEvidence — «ENTREGADO» solo por el cierre automático histórico", () => {
  const base = { estado: "ENTREGADO", updatedAt: "2026-12-01T10:00:02Z", autoClosedAt: "2026-12-01T10:00:00Z", clientDeliveries: 0, adjustments: 0, authorizedClosures: 0 };
  it("sin entregas al cliente, sin regularización, sin cierre autorizado y sin edición posterior: SIN evidencia", () => {
    expect(isClosureWithoutEvidence(base)).toBe(true);
  });
  it("cualquier evidencia lo valida: entrega al cliente, regularización o cierre con merma autorizado", () => {
    expect(isClosureWithoutEvidence({ ...base, clientDeliveries: 1 })).toBe(false);
    expect(isClosureWithoutEvidence({ ...base, adjustments: 1 })).toBe(false);
    expect(isClosureWithoutEvidence({ ...base, authorizedClosures: 1 })).toBe(false);
  });
  it("si una persona lo editó después del evento automático, es decisión humana (con evidencia)", () => {
    expect(isClosureWithoutEvidence({ ...base, updatedAt: "2026-12-01T10:05:00Z" })).toBe(false);
  });
  it("sin evento automático (cierre manual de Producción) o con otro estado: nunca se cuestiona", () => {
    expect(isClosureWithoutEvidence({ ...base, autoClosedAt: null })).toBe(false);
    expect(isClosureWithoutEvidence({ ...base, estado: "LISTO_PARA_ENTREGAR" })).toBe(false);
  });
});
