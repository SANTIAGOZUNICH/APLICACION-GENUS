import { describe, expect, it } from "vitest";
import { deriveProductStage, type WorkFact } from "./stage-rules";

const work = (over: Partial<WorkFact>): WorkFact => ({
  id: "w", sector: "ENVASADO_PREMIUM", status: "en_curso", source: "native", createdAt: null, assignedAt: null, receivedFromElaboracionAt: null,
  completedAt: null, progressUpdatedAt: "2026-11-10T09:00:00Z", sentToCodificadoAt: null, viaCodificado: false,
  plannedQuantity: "5000", unit: "un.", finishedQty: null, deliverableUnits: null, packagingTotalUnits: null, deliveries: [], ...over,
});
const parent = work({ id: "p", hasCodificadoChild: true });
const child = (qty: number) => work({ id: "c", sector: "CODIFICADO", viaCodificado: true, packagingTotalUnits: qty, deliveries: [{ key: "line:1", at: "2026-11-11T10:00:00Z", quantity: qty, unit: "un." }] });

describe("Portal: lo pedido ya está listo aunque falte pulsar «Finalizar»", () => {
  it("el último sector entregó las 5.000 pedidas con trabajos todavía abiertos → Listo", () => {
    expect(deriveProductStage([parent, child(5000)], { pedidoQ: 5000, producedQty: 5000 })?.stage).toBe("LISTO");
  });
  it("con 2.500 de 5.000 sigue en envasado", () => {
    expect(deriveProductStage([parent, child(2500)], { pedidoQ: 5000, producedQty: 2500 })?.stage).toBe("ENVASADO");
  });
  it("retirado todo lo pedido → Entregado", () => {
    expect(deriveProductStage([parent, child(5000)], { pedidoQ: 5000, producedQty: 5000, clientDeliveredQty: 5000 })?.stage).toBe("ENTREGADO");
  });
});
