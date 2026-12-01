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

  it("invariante en una muestra sintética amplia: solicitado = Q del pedido; pendiente = Q - entregado; nunca negativo ni duplicado", () => {
    const sectors = ["ELABORACION", "ENVASADO_MASIVO", "ENVASADO_PREMIUM", "CODIFICADO"] as const;
    const units = ["un.", "kg", "l", "lote"];
    const estados = [null, "ENTREGADO", "EN_ELABORACION", "LISTO_PARA_ENTREGAR"];
    let n = 0;
    for (const q of [1, 260, 6000, 12345]) for (const nWorks of [1, 2, 3, 5]) for (const estado of estados) for (const unit of units) {
      const works: RawWorkRow[] = [];
      const events: RawEventRow[] = [];
      for (let i = 0; i < nWorks; i++) {
        const id = `w${i}`;
        works.push(row({ id, sector: sectors[i % sectors.length]!, plannedQuantity: String(Math.max(1, Math.floor(q / (i + 2)))), unit, pedidoQ: q, pedidoEstado: estado, operationalStatus: i % 2 ? "completo" : "en_curso" }));
        events.push(ev(id, i === 0 ? "ITEM_ASSIGNED" : "RECEIVED_FROM_ELABORACION"));
      }
      const deliveries: RawDeliveryRow[] = estado === "ENTREGADO" ? [{ key: "d1", workItemId: "w0", at: "2026-10-10T10:00:00Z", quantity: q * 2, unit }] : [];
      const o = build(works, events, deliveries);
      expect(o.products).toHaveLength(1);
      const x = o.products[0]!.quantities;
      expect(x.requested).toBe(q);
      expect(x.unit).toBe("un");
      expect(x.delivered).toBeGreaterThanOrEqual(0);
      expect(x.delivered).toBeLessThanOrEqual(q);
      expect(x.pending).toBe(Math.max(0, q - x.delivered));
      if (o.products[0]!.stage !== "ENTREGADO") expect(x.delivered).toBe(0);
      n++;
    }
    expect(n).toBe(4 * 4 * 4 * 4);
  });

  it("resolvePortalQuantities: entregado > solicitado no se muestra; pendiente nunca negativo", () => {
    const fb = { unit: "kg", requested: 10, delivered: 0, pending: 10, available: 3, mixedUnits: true };
    expect(resolvePortalQuantities({ pedidoQ: 100, clientDelivered: true, fallback: fb })).toMatchObject({ requested: 100, delivered: 100, pending: 0, available: 3, unit: "un", mixedUnits: false });
    expect(resolvePortalQuantities({ pedidoQ: undefined, clientDelivered: false, fallback: fb })).toBe(fb);
  });
});
