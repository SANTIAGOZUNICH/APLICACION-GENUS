import { describe, expect, it } from "vitest";
import { buildOverview, type RawDeliveryRow, type RawEventRow, type RawWorkRow } from "@/lib/portal/overview";
import { resolvePedidoEstadosFromFacts } from "./estado-real-rules";

const NOW = new Date("2026-10-19T15:00:00Z");
const CLIENT = "00000000-0000-4000-8000-0000000000c1";
const PED = "PEDIDO-PIELLE";
// Estado del Portal (id comercial) que corresponde a cada estado de GENUS OS. EN_CODIFICADO es interno: el cliente ve «En envasado».
const PORTAL_ID: Record<string, number> = { INGRESO: 2, EN_ELABORACION: 3, EN_ENVASADO: 4, EN_CODIFICADO: 4, LISTO_PARA_ENTREGAR: 5, ENTREGADO: 6 };

const w = (over: Partial<RawWorkRow>): RawWorkRow => ({
  id: "w", client: "PIELLE", product: "SERUM AH+NIA+PDRN", sector: "ELABORACION", operationalStatus: "en_curso", source: "native", createdAt: "2026-10-05T13:00:00Z",
  completedAt: null, progressUpdatedAt: null, sentToCodificadoAt: null, viaCodificado: false, plannedQuantity: "6000", unit: "un.", finishedQty: null, deliverableUnits: null,
  packagingTotalUnits: null, productionPedidoId: PED, pedidoOp: "OP-PIELLE", pedidoProducto: "SERUM AH+NIA+PDRN", pedidoEstado: "EN_ENVASADO", ...over,
});
const ev = (workItemId: string, type: string, at = "2026-10-14T10:00:00Z"): RawEventRow => ({ workItemId, type, at });
const dl = (workItemId: string, quantity: number | null, key = `line:${workItemId}:${quantity}`): RawDeliveryRow => ({ key, workItemId, at: "2026-10-16T10:00:00Z", quantity, unit: "un." });

/** Estado de GENUS OS y del Portal con LA MISMA entrada: tienen que coincidir. */
function both(works: RawWorkRow[], events: RawEventRow[] = [], deliveries: RawDeliveryRow[] = []) {
  const genus = resolvePedidoEstadosFromFacts({ works, events, deliveries }).get(PED) ?? null;
  const portal = buildOverview({ clientId: CLIENT, works, events, deliveries, marks: [], confirmations: new Map(), now: NOW }).products[0]!;
  expect(genus).not.toBeNull();
  expect(portal.commercial.id, `GENUS OS ${genus} vs Portal ${portal.commercial.label}`).toBe(PORTAL_ID[genus!]);
  return { genus: genus!, portal };
}

const elab = (over: Partial<RawWorkRow> = {}) => w({ id: "e1", operationalStatus: "completo", ...over });
const envPremium = (over: Partial<RawWorkRow> = {}) => w({ id: "v1", sector: "ENVASADO_PREMIUM", operationalStatus: "pendiente", plannedDate: "2026-10-15", ...over }); // fecha asignada al sector (ya llegó): el cliente ve «En envasado»
const handoff = [ev("e1", "ITEM_ASSIGNED", "2026-10-05T13:00:00Z"), ev("e1", "SENT_TO_ENVASADO"), ev("v1", "RECEIVED_FROM_ELABORACION")];

describe("estado real de GENUS OS = Portal (caso PIELLE · SERUM AH+NIA+PDRN · 6.000 u · Envasado Premium)", () => {
  it("secuencia completa: Elaboración → Envasado → Codificado (interno) → Listo → Entregado, con el estado persistido adelantado desde el inicio", () => {
    // (1) Envasado Premium asignado y estado persistido EN_ENVASADO (dato heredado), Elaboración NO entregó.
    let r = both([elab({ operationalStatus: "en_curso" }), envPremium()], [ev("e1", "ITEM_ASSIGNED", "2026-10-05T13:00:00Z")]);
    expect(r.genus).toBe("EN_ELABORACION");
    expect(r.portal.stage).toBe("ELABORACION");
    // (2) Elaboración entrega.
    r = both([elab(), envPremium()], handoff);
    expect(r.genus).toBe("EN_ENVASADO");
    // (3) Envasado entrega a Codificado (traspaso real): interno EN CODIFICADO; el Portal sigue «En envasado».
    const cod = w({ id: "c1", sector: "CODIFICADO", parentWorkItemId: "v1", viaCodificado: true, operationalStatus: "en_curso", progressUpdatedAt: "2026-10-17T10:00:00Z" });
    r = both([elab(), envPremium({ operationalStatus: "completo", sentToCodificadoAt: "2026-10-17T09:00:00Z" }), cod], handoff);
    expect(r.genus).toBe("EN_CODIFICADO");
    expect(r.portal).toMatchObject({ stage: "ENVASADO", commercial: { label: "En envasado" } });
    // (4) el último sector (Codificado) entrega TODO.
    r = both([elab(), envPremium({ operationalStatus: "completo", sentToCodificadoAt: "2026-10-17T09:00:00Z" }), { ...cod, operationalStatus: "entregado" }], handoff, [dl("c1", 6000)]);
    expect(r.genus).toBe("LISTO_PARA_ENTREGAR");
    // (5) entrega efectiva al cliente (Producción marca el pedido ENTREGADO).
    const delivered = [elab({ pedidoEstado: "ENTREGADO" }), envPremium({ operationalStatus: "completo", sentToCodificadoAt: "2026-10-17T09:00:00Z", pedidoEstado: "ENTREGADO" }), { ...cod, operationalStatus: "entregado", pedidoEstado: "ENTREGADO" }];
    r = both(delivered, handoff, [dl("c1", 6000)]);
    expect(r.genus).toBe("ENTREGADO");
  });

  it("el estado persistido adelantado NO es evidencia: EN_ENVASADO / EN_CODIFICADO / LISTO_PARA_ENTREGAR sin entrega real muestran Elaboración", () => {
    for (const adelantado of ["EN_ENVASADO", "EN_CODIFICADO", "LISTO_PARA_ENTREGAR"]) {
      const r = both([elab({ operationalStatus: "en_curso", pedidoEstado: adelantado }), envPremium({ pedidoEstado: adelantado })], [ev("e1", "ITEM_ASSIGNED")]);
      expect(r.genus).toBe("EN_ELABORACION");
    }
  });

  it("varios lotes de Elaboración: avanza recién cuando TODOS entregaron", () => {
    const e2 = elab({ id: "e2" });
    const only1 = both([elab(), e2, envPremium()], [ev("e1", "SENT_TO_ENVASADO"), ev("v1", "RECEIVED_FROM_ELABORACION")]);
    expect(only1.genus).toBe("EN_ELABORACION"); // e2 todavía no entregó
    const all = both([elab(), e2, envPremium()], [...handoff, ev("e2", "SENT_TO_ENVASADO")]);
    expect(all.genus).toBe("EN_ENVASADO");
  });

  it("entrega parcial del último sector (circuito A): pedido NO listo, disponible = entregado", () => {
    const r = both([elab(), envPremium({ operationalStatus: "completo", finishedQty: "6000" })], handoff, [dl("v1", 2500)]);
    expect(r.genus).toBe("EN_ENVASADO");
    expect(r.portal.quantities).toMatchObject({ available: 2500, pending: 3500 });
  });

  it("circuito A (sin Codificado): la entrega final de Envasado completa deja LISTO", () => {
    const r = both([elab(), envPremium({ operationalStatus: "entregado", finishedQty: "6000" })], handoff, [dl("v1", 6000)]);
    expect(r.genus).toBe("LISTO_PARA_ENTREGAR");
  });

  it("«Rehacer» sobre Elaboración retrocede a EN ELABORACIÓN; anular la entrega final vuelve a EN ENVASADO", () => {
    const rework = both([elab({ reworkOpen: true }), envPremium({ operationalStatus: "entregado", finishedQty: "6000" })], handoff, [dl("v1", 6000)]);
    expect(rework.genus).toBe("EN_ELABORACION");
    const annulled = both([elab(), envPremium({ operationalStatus: "completo", finishedQty: "6000" })], handoff, []); // entrega anulada: sin líneas activas
    expect(annulled.genus).toBe("EN_ENVASADO");
  });

  it("pedido sin trabajos vivos: no hay evidencia, no aparece en el resultado (se conserva lo cargado por Producción)", () => {
    expect(resolvePedidoEstadosFromFacts({ works: [], events: [], deliveries: [] }).size).toBe(0);
  });

  it("producto asignado solo a Envasado, sin que nadie arranque: INGRESO (programado), aunque el estado guardado diga EN_ENVASADO", () => {
    const g = resolvePedidoEstadosFromFacts({ works: [envPremium({ pedidoEstado: "EN_ENVASADO" })], events: [], deliveries: [] }).get(PED);
    expect(g).toBe("INGRESO");
  });
});
