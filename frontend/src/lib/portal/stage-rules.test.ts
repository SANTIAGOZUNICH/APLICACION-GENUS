import { describe, expect, it } from "vitest";
import { deriveProductStage, workTarget, type DeliveryFact, type WorkFact } from "./stage-rules";

/**
 * ASIGNAR NO ES ENTREGAR. El estado productivo sale SOLO de entregas reales entre sectores:
 *   Elaboración → Envasado:  evento SENT_TO_ENVASADO (Elaboración) / RECEIVED_FROM_ELABORACION (Envasado)
 *   Envasado → Codificado:   traspaso interno (NO es listo)
 *   LISTO:                   entrega final del ÚLTIMO sector (líneas de entrega) por todo lo pedido
 *   ENTREGADO:               entrega efectiva al cliente (contexto `clientDelivered`)
 */
let seq = 0;
function work(over: Partial<WorkFact> = {}): WorkFact {
  return {
    id: `w${++seq}`,
    sector: "ELABORACION",
    status: "pendiente",
    source: "native",
    createdAt: "2026-10-05T13:00:00Z",
    assignedAt: "2026-10-05T13:00:00Z",
    receivedFromElaboracionAt: null,
    completedAt: null,
    progressUpdatedAt: null,
    sentToCodificadoAt: null,
    viaCodificado: false,
    plannedQuantity: "5000",
    unit: "un.",
    finishedQty: null,
    deliverableUnits: null,
    packagingTotalUnits: null,
    deliveries: [],
    ...over,
  };
}
const delivery = (key: string, quantity: number, at = "2026-10-19T12:00:00Z"): DeliveryFact => ({ key, at, quantity, unit: "un." });
const derive = (works: WorkFact[], ctx = {}) => deriveProductStage(works, ctx)!;

/** Elaboración que YA entregó a Envasado (evento real) + el trabajo de Envasado receptor. */
const handed = () => work({ status: "completo", unit: "kg", plannedQuantity: "300", sentToEnvasadoAt: "2026-10-14T10:00:00Z", completedAt: "2026-10-14T10:00:00Z" });
const envasado = (over: Partial<WorkFact> = {}) => work({ sector: "ENVASADO_MASIVO", receivedFromElaboracionAt: "2026-10-14T10:00:05Z", assignedAt: "2026-10-14T10:00:05Z", ...over });

describe("1) asignar NO es entregar", () => {
  it("trabajo asignado a Envasado SIN que Elaboración entregue → sigue en Elaboración (conserva el estado previo)", () => {
    const elab = work({ status: "en_curso", unit: "kg", plannedQuantity: "300", progressUpdatedAt: "2026-10-10T10:00:00Z" });
    const asignadoEnvasado = work({ sector: "ENVASADO_MASIVO", status: "pendiente", assignedAt: "2026-10-12T09:00:00Z", plannedQuantity: "5000" });
    const s = derive([elab, asignadoEnvasado]);
    expect(s).toMatchObject({ stage: "ELABORACION", internalStage: "ELABORACION" });
    expect(s.circuit).toBeNull();
    expect(s.readyWorks).toEqual([]);
  });

  it("Elaboración terminada pero todavía NO entregada a Envasado, con el trabajo de Envasado ya asignado → Elaboración (en traspaso)", () => {
    const elab = work({ status: "revision", unit: "kg", plannedQuantity: "300" });
    const asignado = work({ sector: "ENVASADO_PREMIUM", status: "pendiente", plannedQuantity: "5000" });
    expect(derive([elab, asignado])).toMatchObject({ stage: "ELABORACION", substage: "TERMINADA_EN_TRASPASO" });
  });

  it("asignación, fecha planificada, programación y orden de envasado tampoco cuentan aunque el trabajo de Envasado aparezca en su tabla", () => {
    const elab = work({ status: "en_curso", unit: "kg", progressUpdatedAt: "2026-10-10T10:00:00Z" });
    const env = work({ sector: "ENVASADO_MASIVO", status: "pendiente", assignedAt: "2026-10-01T09:00:00Z", createdAt: "2026-10-01T09:00:00Z" });
    expect(derive([elab, env]).stage).toBe("ELABORACION");
    // lo mismo asignado a Codificado
    const cod = work({ sector: "CODIFICADO", status: "pendiente" });
    expect(derive([elab, env, cod]).stage).toBe("ELABORACION");
  });

  it("sin fecha verificable (trabajo importado de una hoja) no se inventa el inicio", () => {
    const s = derive([work({ source: "import_sheets", assignedAt: null })]);
    expect(s.stageStartedAt).toBeNull();
    expect(s.stageStartSource).toBeNull();
    expect(derive([work({ source: "native", assignedAt: null })])).toMatchObject({ stageStartedAt: "2026-10-05T13:00:00Z", stageStartSource: "carga_nativa" });
  });
});

describe("2) Elaboración entrega a Envasado → EN ENVASADO", () => {
  it("evento real de entrega: Envasado, con el ingreso real del circuito", () => {
    const s = derive([handed(), envasado()]);
    expect(s).toMatchObject({ stage: "ENVASADO", internalStage: "ENVASADO", substage: null, circuit: "A", stageStartedAt: "2026-10-14T10:00:05Z", stageStartSource: "ingreso_envasado" });
    expect(s.quantities.requested).toBe(5000);
  });

  it("Rehacer sobre Elaboración retira la entrega: el producto vuelve a Elaboración", () => {
    const rehacer = work({ status: "en_curso", unit: "kg", sentToEnvasadoAt: "2026-10-14T10:00:00Z", reworkOpen: true });
    expect(derive([rehacer, envasado()])).toMatchObject({ stage: "ELABORACION", internalStage: "ELABORACION" });
  });

  it("varios lotes de Elaboración: avanza recién cuando TODOS entregaron", () => {
    const lote1 = handed();
    const lote2 = work({ status: "en_curso", unit: "kg", plannedQuantity: "200", progressUpdatedAt: "2026-10-15T10:00:00Z" });
    expect(derive([lote1, lote2, envasado()]).stage).toBe("ELABORACION");
    expect(derive([lote1, { ...lote2, status: "completo", sentToEnvasadoAt: "2026-10-16T10:00:00Z" }, envasado()]).stage).toBe("ENVASADO");
  });

  it("producto SIN Elaboración: la asignación no alcanza; ingresa cuando el sector ejecuta (avance real)", () => {
    expect(derive([envasado({ receivedFromElaboracionAt: null, status: "pendiente" })]).stage).toBe("ELABORACION");
    expect(derive([envasado({ receivedFromElaboracionAt: null, status: "en_curso", progressUpdatedAt: "2026-10-15T08:00:00Z" })])).toMatchObject({ stage: "ENVASADO", stageStartedAt: "2026-10-15T08:00:00Z" });
  });

  it("registros anteriores al evento SENT_TO_ENVASADO: Envasado recibió por el circuito y Elaboración terminó", () => {
    const elab = work({ status: "completo", unit: "kg" });
    expect(derive([elab, envasado()]).stage).toBe("ENVASADO");
  });
});

describe("3/4/5) Circuito B (con Codificado): Envasado → Codificado NO es listo; solo la entrega final de Codificado", () => {
  it("asignar a Codificado sin traspaso real → no avanza nada", () => {
    const s = derive([handed(), envasado({ status: "en_curso" }), work({ sector: "CODIFICADO", status: "pendiente" })]);
    expect(s).toMatchObject({ stage: "ENVASADO", internalStage: "ENVASADO" });
  });

  it("Envasado entrega a Codificado (traspaso): internamente EN CODIFICADO, para el cliente sigue en Envasado, NO listo", () => {
    const cod = envasado({ sector: "CODIFICADO", status: "en_curso", viaCodificado: true, sentToCodificadoAt: "2026-10-16T09:00:00Z" });
    const s = derive([handed(), cod]);
    expect(s).toMatchObject({ stage: "ENVASADO", internalStage: "CODIFICADO", substage: "FINALIZACION", circuit: "B" });
    expect(s.quantities.available).toBe(0);
    expect(s.readyWorks).toEqual([]);
  });

  it("Codificado terminó pero todavía no registró su entrega final → NO listo", () => {
    const cod = envasado({ sector: "CODIFICADO", status: "revision", viaCodificado: true, sentToCodificadoAt: "2026-10-16T09:00:00Z", completedAt: "2026-10-17T09:00:00Z" });
    expect(derive([handed(), cod]).stage).toBe("ENVASADO");
  });

  it("Codificado registra su entrega final completa → LISTO (circuito B)", () => {
    const cod = envasado({ sector: "CODIFICADO", status: "entregado", viaCodificado: true, sentToCodificadoAt: "2026-10-16T09:00:00Z", deliveries: [delivery("line:c1", 5000)] });
    const s = derive([handed(), cod]);
    expect(s).toMatchObject({ stage: "LISTO", internalStage: "LISTO", circuit: "B", lastDeliveryAt: "2026-10-19T12:00:00Z" });
    expect(s.quantities).toMatchObject({ requested: 5000, delivered: 0, available: 5000, pending: 0 });
    expect(s.milestones.listo).toBe("2026-10-19T12:00:00Z");
  });

  it("traspasos parciales: el trabajo de Envasado cuyo total pasó a Codificado es de tránsito; manda Codificado", () => {
    const parent = envasado({ status: "completo", hasCodificadoChild: true, plannedQuantity: "5000" });
    const child = work({ sector: "CODIFICADO", status: "en_curso", viaCodificado: true, plannedQuantity: "5000", packagingTotalUnits: 5000 });
    expect(derive([handed(), parent, child])).toMatchObject({ stage: "ENVASADO", internalStage: "CODIFICADO", circuit: "B" });
    const childDone = { ...child, status: "entregado", deliveries: [delivery("line:c2", 5000)] };
    const s = derive([handed(), parent, childDone]);
    expect(s).toMatchObject({ stage: "LISTO", circuit: "B" });
    expect(s.quantities.requested).toBe(5000); // sin contar dos veces lo que pasó a Codificado
  });
});

describe("Codificado: planificación duplicada", () => {
  it("un trabajo de Codificado solo asignado (sin avance) NO bloquea el LISTO cuando otro ya recibió el traspaso real y entregó", () => {
    const parent = envasado({ status: "completo", hasCodificadoChild: true });
    const child = work({ sector: "CODIFICADO", status: "entregado", viaCodificado: true, deliveries: [delivery("line:c9", 5000)] });
    const stub = work({ sector: "CODIFICADO", status: "pendiente", plannedQuantity: "5000" });
    expect(derive([handed(), parent, child, stub]).stage).toBe("LISTO");
    // sin ninguna recepción real, el trabajo asignado sigue contando como pendiente
    expect(derive([handed(), envasado({ status: "entregado", deliveries: [delivery("line:z", 5000)] }), stub]).stage).toBe("ENVASADO");
  });
});

describe("6) Circuito A (sin Codificado): la entrega final de Envasado deja el producto LISTO", () => {
  it("Envasado terminado SIN registrar la entrega final: NO listo", () => {
    for (const hours of [0.1, 3, 500]) {
      const done = envasado({ sector: "ENVASADO_PREMIUM", status: "revision", completedAt: new Date(Date.now() - hours * 3_600_000).toISOString() });
      expect(derive([handed(), done])).toMatchObject({ stage: "ENVASADO", circuit: "A" });
    }
  });

  it("Envasado registra la entrega final completa → LISTO, no entregado al cliente", () => {
    const env = envasado({ status: "entregado", deliveries: [delivery("line:e1", 5000)] });
    const s = derive([handed(), env]);
    expect(s).toMatchObject({ stage: "LISTO", circuit: "A" });
    expect(s.quantities).toMatchObject({ delivered: 0, available: 5000, pending: 0 });
    expect(s.availableSince).toBe("2026-10-19T12:00:00Z");
    expect(s.readyWorks).toEqual([{ workItemId: env.id, markId: "line:e1", available: 5000, readySince: "2026-10-19T12:00:00Z" }]);
  });

  it("marcado «entregado» SIN entrega real registrada no cuenta (no hay prueba)", () => {
    expect(derive([handed(), envasado({ status: "entregado" })]).stage).toBe("ENVASADO");
  });
});

describe("7) entregas parciales y casos especiales", () => {
  it("entrega parcial (2.000 de 5.000): el producto NO es listo; se conserva lo disponible y lo pendiente", () => {
    const env = envasado({ status: "en_curso", deliveries: [delivery("line:p1", 2000)] });
    const s = derive([handed(), env]);
    expect(s).toMatchObject({ stage: "ENVASADO", partialDelivery: true });
    expect(s.quantities).toMatchObject({ requested: 5000, available: 2000, pending: 3000, delivered: 0 });
  });

  it("dos tandas (Masivo y Premium): una entregada y otra en proceso → etapa menos avanzada, con lo disponible aparte", () => {
    const a = envasado({ status: "entregado", plannedQuantity: "3000", deliveries: [delivery("line:a", 3000)] });
    const b = envasado({ sector: "ENVASADO_PREMIUM", status: "en_curso", plannedQuantity: "2000" });
    const s = derive([handed(), a, b]);
    expect(s.stage).toBe("ENVASADO");
    expect(s.quantities).toMatchObject({ requested: 5000, available: 3000, pending: 2000 });
  });

  it("dos tandas entregadas por completo → LISTO", () => {
    const a = envasado({ status: "entregado", plannedQuantity: "3000", deliveries: [delivery("line:a", 3000)] });
    const b = envasado({ sector: "ENVASADO_PREMIUM", status: "entregado", plannedQuantity: "2000", deliveries: [delivery("line:b", 2000, "2026-10-20T09:00:00Z")] });
    const s = derive([handed(), a, b]);
    expect(s.stage).toBe("LISTO");
    expect(s.milestones.listo).toBe("2026-10-20T09:00:00Z");
  });

  it("Rehacer sobre el trabajo del último sector (sin entregas) impide el LISTO", () => {
    const env = envasado({ status: "en_curso", reworkOpen: true, plannedQuantity: "5000" });
    expect(derive([handed(), env]).stage).toBe("ENVASADO");
  });

  it("no suma entre unidades distintas (kg y unidades)", () => {
    const s = derive([handed(), envasado({ unit: "kg", plannedQuantity: "100" }), envasado({ sector: "ENVASADO_PREMIUM", unit: "un.", plannedQuantity: "50" })]);
    expect(s.quantities).toMatchObject({ mixedUnits: true, requested: null, pending: null });
  });

  it("la cantidad a entregar usa lo embalado antes que lo planificado", () => {
    expect(workTarget({ status: "completo", plannedQuantity: "5000", finishedQty: "4800", deliverableUnits: 4700, packagingTotalUnits: 4750 })).toBe(4700);
    expect(workTarget({ status: "en_curso", plannedQuantity: "5000", finishedQty: "1200", deliverableUnits: null, packagingTotalUnits: null })).toBe(5000);
  });
});

describe("9) ENTREGADO = entrega efectiva al cliente (no la entrega final del sector)", () => {
  const listo = () => [handed(), envasado({ status: "entregado", deliveries: [delivery("line:e1", 5000)] })];

  it("con la entrega final pero sin entrega efectiva: LISTO", () => {
    expect(derive(listo()).stage).toBe("LISTO");
  });

  it("entrega efectiva registrada: ENTREGADO, con la fecha de la entrega efectiva", () => {
    const s = derive(listo(), { clientDelivered: true, clientDeliveredAt: "2026-10-21T10:00:00Z" });
    expect(s).toMatchObject({ stage: "ENTREGADO", internalStage: "ENTREGADO", lastDeliveryAt: "2026-10-19T12:00:00Z" });
    expect(s.quantities).toMatchObject({ delivered: 5000, available: 0, pending: 0 });
    expect(s.milestones).toMatchObject({ listo: "2026-10-19T12:00:00Z", entregado: "2026-10-21T10:00:00Z" });
    expect(s.readyWorks).toEqual([]);
  });

  it("la entrega efectiva NO adelanta nada si el último sector no entregó todo (entregas parciales)", () => {
    const parcial = [handed(), envasado({ status: "en_curso", deliveries: [delivery("line:p1", 2000)] })];
    expect(derive(parcial, { clientDelivered: true }).stage).toBe("ENVASADO");
  });
});

describe("hitos y sin trabajos", () => {
  it("hitos con fecha real: nunca se inventan los que no se pueden verificar", () => {
    const e = work({ source: "import_sheets", assignedAt: null, status: "completo", sentToEnvasadoAt: "2026-10-14T10:00:00Z" });
    const v = work({ sector: "ENVASADO_MASIVO", source: "import_sheets", assignedAt: null, status: "en_curso", receivedFromElaboracionAt: null });
    expect(derive([e, v]).milestones).toEqual({ elaboracion: null, envasado: "2026-10-14T10:00:00Z", listo: null, entregado: null });
  });

  it("sin trabajos no hay etapa", () => {
    expect(deriveProductStage([])).toBeNull();
  });
});
