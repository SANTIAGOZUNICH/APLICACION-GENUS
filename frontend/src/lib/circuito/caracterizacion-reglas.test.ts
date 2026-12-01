import { describe, expect, it } from "vitest";
import { deriveProductStage, isPlanningStub, isTransit, workTarget, type DeliveryFact, type WorkFact } from "@/lib/portal/stage-rules";
import { finalDeliveriesOf, resolvePortalQuantities, sumDeliveries } from "@/lib/portal/quantities";
import { parseQuantity as parseLoose } from "@/lib/entregas/rules";
import { parseQuantity as parseByUnit, resolveDeliveryTarget } from "@/lib/planning/circuit/delivery-math";
import { itemQuantities } from "@/lib/entregas/rules";
import { computeBalances } from "@/lib/billing/billing-state";

/**
 * Tests de CARACTERIZACIÓN (Bloque A): congelan el comportamiento de las reglas ANTES de unificarlas en `lib/circuito/rules.ts`.
 * Los casos con «CAMBIO JUSTIFICADO» documentan las únicas diferencias deliberadas (ver docs/circuito-reglas-unicas.md).
 * Casos reales: 26492 (cerrado 2.640/5.000), 26422, 26396, 26295, 26589 PIELLE (Envasado Premium 260 sobre 6.000).
 */
let seq = 0;
function work(over: Partial<WorkFact> = {}): WorkFact {
  return {
    id: `w${++seq}`, sector: "ELABORACION", status: "pendiente", source: "native", createdAt: "2026-10-05T13:00:00Z", assignedAt: "2026-10-05T13:00:00Z",
    receivedFromElaboracionAt: null, completedAt: null, progressUpdatedAt: null, sentToCodificadoAt: null, viaCodificado: false,
    plannedQuantity: "5000", unit: "un.", finishedQty: null, deliverableUnits: null, packagingTotalUnits: null, deliveries: [], ...over,
  };
}
const del = (key: string, quantity: number | null, at = "2026-10-19T12:00:00Z"): DeliveryFact => ({ key, at, quantity, unit: "un." });
const elabDone = (over: Partial<WorkFact> = {}) => work({ status: "completo", unit: "kg", plannedQuantity: "300", sentToEnvasadoAt: "2026-10-14T10:00:00Z", ...over });
const env = (over: Partial<WorkFact> = {}) => work({ sector: "ENVASADO_MASIVO", receivedFromElaboracionAt: "2026-10-14T10:00:05Z", ...over });
const derive = (works: WorkFact[], ctx = {}) => deriveProductStage(works, ctx)!;

describe("caracterización: parser de cantidades (D5)", () => {
  it("heurístico es-AR (Portal/Entregas): miles con punto, decimal con coma", () => {
    expect(parseLoose("1.200")).toBe(1200);
    expect(parseLoose("5.000")).toBe(5000);
    expect(parseLoose("1200,5")).toBe(1200.5);
    expect(parseLoose("12.5")).toBe(12.5);
    expect(parseLoose("")).toBeNull();
    expect(parseLoose(null)).toBeNull();
    expect(parseLoose("abc")).toBeUndefined();
  });
  it("por unidad (circuito de entregas): enteros siempre con miles; decimales con un punto = decimal", () => {
    expect(parseByUnit("1.200", "un.")).toBe(1200);
    expect(parseByUnit("5.000", "kg")).toBe(5);
    expect(parseByUnit("12,5", "kg")).toBe(12.5);
    expect(parseByUnit("1.234.567,89", "kg")).toBe(1234567.89);
    expect(parseByUnit("", "un.")).toBeNull();
    expect(parseByUnit("abc", "un.")).toBeNull();
  });
  it("para unidades enteras con formato es-AR ambos parsers coinciden", () => {
    for (const s of ["1.200", "6000", "260", "2.640", "5.000"]) expect(parseByUnit(s, "un.")).toBe(parseLoose(s));
  });
});

describe("caracterización: cantidad objetivo de un trabajo (D4)", () => {
  it("entregables manda", () => {
    expect(resolveDeliveryTarget({ unit: "un.", deliverableUnits: 1180, packagingTotalUnits: 1200, finishedQty: "1235", plannedQuantity: "1200" })).toBe(1180);
    expect(workTarget({ status: "entregado", deliverableUnits: 1180, packagingTotalUnits: 1200, finishedQty: "1235", plannedQuantity: "1200" })).toBe(1180);
  });
  it("sin embalaje: finalizado > total declarado => ambos usan lo mayor... (circuito) / el declarado (Portal viejo)", () => {
    const i = { deliverableUnits: null, packagingTotalUnits: 1200, finishedQty: "1235", plannedQuantity: "1200" };
    expect(resolveDeliveryTarget({ unit: "un.", ...i })).toBe(1235);
    // CAMBIO JUSTIFICADO D4: antes el Portal daba 1200 (menos que lo realmente entregable); ahora 1235 (= entrega).
    expect(workTarget({ status: "entregado", ...i })).toBe(1235);
  });
  it("declarado >= finalizado => el declarado en ambos", () => {
    const i = { deliverableUnits: null, packagingTotalUnits: 1300, finishedQty: "1235", plannedQuantity: "1200" };
    expect(resolveDeliveryTarget({ unit: "un.", ...i })).toBe(1300);
    expect(workTarget({ status: "entregado", ...i })).toBe(1300);
  });
  it("solo planificada, solo finalizada, nada", () => {
    expect(resolveDeliveryTarget({ unit: "un.", plannedQuantity: "800" })).toBe(800);
    expect(workTarget({ status: "completo", finishedQty: "700", plannedQuantity: "800", deliverableUnits: null, packagingTotalUnits: null })).toBe(700);
    expect(workTarget({ status: "completo", finishedQty: null, plannedQuantity: null, deliverableUnits: null, packagingTotalUnits: null })).toBeNull();
  });
  it("en curso (Portal): lo PEDIDO manda sobre lo avanzado", () => {
    expect(workTarget({ status: "en_curso", finishedQty: "500", plannedQuantity: "2000", deliverableUnits: null, packagingTotalUnits: null })).toBe(2000);
  });
});

describe("caracterización: tránsito y stub de planificación (D2, D3)", () => {
  it("Envasado con hijo de Codificado: tránsito si completo o entregado", () => {
    expect(isTransit(work({ sector: "ENVASADO_MASIVO", status: "completo", hasCodificadoChild: true }))).toBe(true);
    expect(isTransit(work({ sector: "ENVASADO_MASIVO", status: "entregado", hasCodificadoChild: true }))).toBe(true);
    expect(isTransit(work({ sector: "ENVASADO_MASIVO", status: "en_curso", hasCodificadoChild: true }))).toBe(false);
    expect(isTransit(work({ sector: "ENVASADO_MASIVO", status: "completo" }))).toBe(false);
  });
  it("stub: Codificado pendiente sin avance ni entregas mientras otro Codificado recibió el traspaso", () => {
    const stub = work({ sector: "CODIFICADO", status: "pendiente" });
    const receptor = work({ sector: "CODIFICADO", status: "en_curso", viaCodificado: true, sentToCodificadoAt: "2026-10-15T10:00:00Z" });
    expect(isPlanningStub(stub, [stub, receptor])).toBe(true);
    expect(isPlanningStub(stub, [stub])).toBe(false);
    expect(isPlanningStub(work({ sector: "CODIFICADO", status: "pendiente", deliveries: [del("l1", 10)] }), [receptor])).toBe(false);
    expect(isPlanningStub(work({ sector: "CODIFICADO", status: "pendiente", progressUpdatedAt: "2026-10-16T10:00:00Z" }), [receptor])).toBe(false);
  });
});

describe("caracterización: entregas finales (D9)", () => {
  it("dedupe por clave; entradas sin cantidad se descartan si el trabajo ya tiene cantidades", () => {
    const w = env({ status: "entregado", deliveries: [del("line:1", 2000), del("line:1", 2000), del("delivery:x", null), del("line:2", 640, "2026-10-20T10:00:00Z")] });
    const out = finalDeliveriesOf([elabDone(), w]);
    expect(out.map((d) => d.quantity)).toEqual([2000, 640]);
    expect(sumDeliveries(out)).toBe(2640);
  });
  it("tránsito y Elaboración no cuentan", () => {
    const e = env({ status: "completo", hasCodificadoChild: true, deliveries: [del("line:t", 5000)] });
    const c = work({ sector: "CODIFICADO", status: "entregado", viaCodificado: true, deliveries: [del("line:f", 4900, "2026-10-21T10:00:00Z")] });
    expect(sumDeliveries(finalDeliveriesOf([elabDone({ deliveries: [del("line:e", 300)] }), e, c]))).toBe(4900);
  });
  it("dos líneas ACTIVAS con misma cantidad e instante y claves distintas", () => {
    const w = env({ status: "entregado", deliveries: [del("line:a", 500), del("line:b", 500)] });
    // CAMBIO JUSTIFICADO D9: antes se sumaban dos veces (1000); ahora una (500). La alerta R05a la emite el Bloque B.
    expect(sumDeliveries(finalDeliveriesOf([elabDone(), w]))).toBe(500);
  });
  it("misma cantidad en instantes distintos: son entregas distintas (se suman)", () => {
    const w = env({ status: "entregado", deliveries: [del("line:a", 500, "2026-10-19T12:00:00Z"), del("line:b", 500, "2026-10-19T12:00:01Z")] });
    expect(sumDeliveries(finalDeliveriesOf([elabDone(), w]))).toBe(1000);
  });
});

describe("caracterización: etapa derivada con casos reales", () => {
  it("26492: cerrado a mano (ENTREGADO) con 2.640 de 5.000 => ENTREGADO, pendiente 0", () => {
    const w = env({ status: "entregado", plannedQuantity: "2640", deliveries: [del("line:1", 2000), del("line:2", 640, "2026-10-20T10:00:00Z")] });
    const s = derive([elabDone(), w], { clientDelivered: true, pedidoQ: 5000 });
    expect(s).toMatchObject({ stage: "ENTREGADO" });
    expect(s.quantities).toMatchObject({ requested: 2640, delivered: 2640, pending: 0, available: 0 });
  });
  it("26492 reabierto: 2.640 entregados por el sector, resto sin fabricar => ENVASADO con 2.640 disponibles", () => {
    const w = env({ status: "en_curso", plannedQuantity: "5000", deliveries: [del("line:1", 2000), del("line:2", 640, "2026-10-20T10:00:00Z")] });
    const s = derive([elabDone(), w], { pedidoQ: 5000 });
    expect(s).toMatchObject({ stage: "ENVASADO", partialDelivery: true });
    expect(s.quantities).toMatchObject({ requested: 5000, pending: 2360, available: 2640 });
  });
  it("26422: 6.000 de 6.000 entregados por el sector => LISTO con 6.000 disponibles; con retiro total => ENTREGADO", () => {
    const w = env({ status: "entregado", plannedQuantity: "6000", deliveries: [del("line:1", 6000)] });
    expect(derive([elabDone(), w], { pedidoQ: 6000 })).toMatchObject({ stage: "LISTO", quantities: { available: 6000 } });
    expect(derive([elabDone(), w], { pedidoQ: 6000, clientDeliveredQty: 6000 })).toMatchObject({ stage: "ENTREGADO" });
  });
  it("26396 / 26295: finalizado menor a lo pedido, sin merma cerrada => sigue ENVASADO con pendiente de fabricación", () => {
    const w = env({ status: "entregado", plannedQuantity: "3000", finishedQty: "2905", deliveries: [del("line:1", 2905)] });
    const s = derive([elabDone(), w], { pedidoQ: 3000 });
    expect(s.quantities.available).toBe(2905);
  });
  it("26589 PIELLE: Envasado Premium asignado 260 sobre pedido 6.000 => ENVASADO, requested 260 en el derivado (el pedido lo da resolvePortalQuantities)", () => {
    const w = env({ sector: "ENVASADO_PREMIUM", status: "en_curso", plannedQuantity: "260" });
    const s = derive([elabDone(), w], { pedidoQ: 6000 });
    expect(s.stage).toBe("ENVASADO");
    expect(s.quantities.requested).toBe(260);
    expect(resolvePortalQuantities({ pedidoQ: 6000, closed: false, produced: 0, clientDelivered: 0, fallback: s.quantities })).toMatchObject({ requested: 6000, pending: 6000, available: 0 });
  });
  it("múltiples lotes: LISTO recién cuando TODOS los trabajos finales entregaron su objetivo", () => {
    const a = env({ status: "entregado", plannedQuantity: "1000", deliveries: [del("line:a", 1000)] });
    const b = env({ status: "en_curso", plannedQuantity: "1000", deliveries: [del("line:b", 400)] });
    expect(derive([elabDone(), elabDone(), a, b]).stage).toBe("ENVASADO");
    const b2 = { ...b, status: "entregado", deliveries: [del("line:b", 1000, "2026-10-20T10:00:00Z")] };
    expect(derive([elabDone(), elabDone(), a, b2]).stage).toBe("LISTO");
  });
  it("trabajo entregado con entrega parcial (target no cubierto) NO es LISTO", () => {
    const w = env({ status: "entregado", plannedQuantity: "1000", deliveries: [del("line:a", 600)] });
    expect(derive([elabDone(), w]).stage).toBe("ENVASADO");
  });
  it("trabajo marcado entregado SIN ninguna entrega registrada no es LISTO", () => {
    expect(derive([elabDone(), env({ status: "entregado", plannedQuantity: "1000" })]).stage).toBe("ENVASADO");
  });
  it("tránsito Envasado -> Codificado: Envasado completo con hijo no cuenta; LISTO lo decide Codificado", () => {
    const e = env({ status: "completo", plannedQuantity: "5000", hasCodificadoChild: true, deliveries: [del("line:t", 5000)] });
    const c = work({ sector: "CODIFICADO", status: "en_curso", viaCodificado: true, sentToCodificadoAt: "2026-10-15T10:00:00Z", plannedQuantity: "5000" });
    expect(derive([elabDone(), e, c])).toMatchObject({ stage: "ENVASADO", internalStage: "CODIFICADO", circuit: "B" });
    const cDone = { ...c, status: "entregado", deliveries: [del("line:f", 5000, "2026-10-21T10:00:00Z")] };
    expect(derive([elabDone(), e, cDone])).toMatchObject({ stage: "LISTO", circuit: "B" });
  });
  it("tránsito con el padre ya en `entregado` y hijo de Codificado => también tránsito (no bloquea ni cuenta)", () => {
    const e = env({ status: "entregado", plannedQuantity: "5000", hasCodificadoChild: true, deliveries: [del("line:t", 5000)] });
    const cDone = work({ sector: "CODIFICADO", status: "entregado", viaCodificado: true, sentToCodificadoAt: "2026-10-15T10:00:00Z", plannedQuantity: "5000", deliveries: [del("line:f", 5000, "2026-10-21T10:00:00Z")] });
    expect(derive([elabDone(), e, cDone]).stage).toBe("LISTO");
    expect(sumDeliveries(finalDeliveriesOf([elabDone(), e, cDone]))).toBe(5000);
  });
  it("stub de Codificado no bloquea el LISTO", () => {
    const e = env({ status: "completo", hasCodificadoChild: true, deliveries: [del("line:t", 1000)] });
    const c = work({ sector: "CODIFICADO", status: "entregado", viaCodificado: true, sentToCodificadoAt: "2026-10-15T10:00:00Z", plannedQuantity: "1000", deliveries: [del("line:f", 1000, "2026-10-21T10:00:00Z")] });
    const stub = work({ sector: "CODIFICADO", status: "pendiente", plannedQuantity: "1000" });
    expect(derive([elabDone(), e, c, stub]).stage).toBe("LISTO");
  });
  it("Rehacer sobre el último sector: no es LISTO", () => {
    const w = env({ status: "entregado", plannedQuantity: "1000", reworkOpen: true, deliveries: [del("line:a", 1000)] });
    expect(derive([elabDone(), w]).stage).toBe("ENVASADO");
  });
  it("excedente autorizado: entregado > planificado (finalizado 1.235 de 1.200) => LISTO y disponible 1.235", () => {
    const w = env({ status: "entregado", plannedQuantity: "1200", finishedQty: "1235", deliveries: [del("line:a", 1235)] });
    expect(derive([elabDone(), w])).toMatchObject({ stage: "LISTO", quantities: { available: 1235 } });
  });
  it("regularización de producción terminada: trabajo `entregado` con entrega parcial + ajuste => cierra el último sector", () => {
    const w = env({ status: "entregado", plannedQuantity: "5000", deliveries: [del("line:a", 2640)] });
    expect(derive([elabDone(), w], { pedidoQ: 5000 }).stage).toBe("ENVASADO");
    const s = derive([elabDone(), w], { pedidoQ: 5000, producedAdjustQty: 2360 });
    expect(s.stage).toBe("LISTO");
  });
  it("anulación: sin entregas vigentes el producto vuelve a ENVASADO", () => {
    expect(derive([elabDone(), env({ status: "en_curso", plannedQuantity: "1000", deliveries: [] })]).stage).toBe("ENVASADO");
  });
});

describe("caracterización: «pendiente» de otros módulos (D6) — misma aritmética max(0, solicitado - hecho)", () => {
  it("facturación: pendiente de entrega = pedido - entregado (redondeo 6)", () => {
    expect(computeBalances({ requested: 5000, delivered: 2640, invoiced: 0 })).toEqual({ pendingDelivery: 2360, pendingInvoice: 2640 });
    expect(computeBalances({ requested: 1000, delivered: 1235, invoiced: 0 }).pendingDelivery).toBe(0);
    expect(computeBalances({ requested: null, delivered: 10, invoiced: 0 }).pendingDelivery).toBeNull();
  });
  it("calendario Entregas: pendiente = planificado - entregado, nunca negativo", () => {
    const item = { quantity: "1000", works: [{ cancelled: false, plannedQuantity: "1000", finishedQty: "900", deliveredQty: 400, operationalStatus: "en_curso", delivered: false, realDeliveries: [] }] } as never;
    expect(itemQuantities(item)).toMatchObject({ planned: 1000, delivered: 400, pending: 600 });
    const over = { quantity: "1000", works: [{ cancelled: false, plannedQuantity: "1000", finishedQty: "900", deliveredQty: 1100, operationalStatus: "entregado", delivered: true, realDeliveries: [] }] } as never;
    expect(itemQuantities(over).pending).toBe(0);
  });
});
