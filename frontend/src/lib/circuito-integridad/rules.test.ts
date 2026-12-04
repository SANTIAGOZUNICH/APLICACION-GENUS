import { describe, expect, it } from "vitest";
import { buildNameIndex } from "@/lib/portal/client-link-rules";
import {
  baMinutesSinceMidnight, commercialRankOfOs, evaluatePedido, isoWeekKey, pushOrderKeyOfOp, ruleR01, ruleR02, ruleR03, ruleR04, ruleR05a, ruleR05b, ruleR05c, ruleR06, ruleR06b, ruleR07a, ruleR07b, ruleR07c,
  ruleR07d, ruleR08, ruleR12, ruleR13, ruleR14, ruleR15, ruleR16, ruleR17, ruleR18, ruleR09, ruleR09c, ruleR10, ruleR11, statusRank, type OutboxRow, type PedidoEvidence,
} from "./rules";
import { RULE_CATALOG, RULE_CODES, alertSectorsFor } from "./types";

const NOW = new Date("2026-12-02T15:00:00.000Z"); // 12:00 en Buenos Aires
const ev = (over: Partial<PedidoEvidence> = {}): PedidoEvidence => ({
  id: "p1", op: "26492", cliente: "PIELLE", producto: "SERUM", portalClientId: "c1", estadoGuardado: "EN_ENVASADO", estadoAt: "2026-12-01T10:00:00.000Z", q: 5000,
  derived: "EN_ENVASADO", produced: 0, adjustments: 0, clientDelivered: 0, finalUnit: "un", elab: null, push: null, ...over,
});
const ctx = { now: NOW, since: "2026-11-30" };

describe("catálogo", () => {
  it("define las 19 claves de regla con severidad y bandera de autocorrección", () => {
    expect(RULE_CODES).toHaveLength(26);
    for (const c of RULE_CODES) expect(RULE_CATALOG[c].label.length).toBeGreaterThan(3);
    // Solo estas cinco reglas autocorrigen (las demás nunca).
    expect(RULE_CODES.filter((c) => RULE_CATALOG[c].autofix).sort()).toEqual(["R05b", "R06", "R07a", "R09a", "R09c"]);
  });
  it("las alertas: BAJA no alerta; MEDIA solo Producción; ALTA/CRÍTICA a las tres áreas", () => {
    expect(alertSectorsFor("BAJA")).toEqual([]);
    expect(alertSectorsFor("MEDIA")).toEqual(["PRODUCCION"]);
    expect(alertSectorsFor("ALTA")).toEqual(["PRODUCCION", "ADMINISTRACION", "DIRECCION"]);
  });
  it("utilidades de estado y hora", () => {
    expect(statusRank("EN_CODIFICADO")).toBe(3);
    expect(statusRank(null)).toBe(0);
    expect(statusRank("EN_PROCESO")).toBeNull();
    expect(baMinutesSinceMidnight(new Date("2026-12-02T03:05:00.000Z"))).toBe(5); // 00:05 BA
    expect(isoWeekKey(new Date("2026-12-02T00:00:00Z"))).toBe("2026-W49");
    expect(commercialRankOfOs("EN_CODIFICADO")).toBe(4);
    expect(pushOrderKeyOfOp(" 26492 ")).toMatch(/^op:/);
    expect(pushOrderKeyOfOp("  ")).toBeNull();
  });
});

describe("R01 — pedido cerrado con producción incompleta / sin registrar", () => {
  it("caso 26492: cerrado con 2.640 de 5.000 → hallazgo ALTA (variante a)", () => {
    const c = ruleR01(ev({ estadoGuardado: "ENTREGADO", produced: 2640, clientDelivered: 0 }), ctx)!;
    expect(c.ruleCode).toBe("R01");
    expect(c.severity).toBe("ALTA");
    expect(c.details).toMatchObject({ variant: "a", solicitado: 5000, producido: 2640, diferencia: 2360 });
    expect(c.dedupeKey).toBe("R01|p1|a:5000:2640");
    expect(c.autofix).toBeUndefined();
  });
  it("cerrado con todo lo pedido producido y registrado → nada", () => {
    expect(ruleR01(ev({ estadoGuardado: "ENTREGADO", produced: 5000, clientDelivered: 5000 }), ctx)).toBeNull();
  });
  it("no cerrado → nada (aunque falte producción)", () => {
    expect(ruleR01(ev({ estadoGuardado: "EN_ENVASADO", produced: 100 }), ctx)).toBeNull();
  });
  it("variante b: producido completo pero no registrado como retirado, cierre posterior a `since`", () => {
    const c = ruleR01(ev({ estadoGuardado: "ENTREGADO", produced: 5000, clientDelivered: 2000 }), ctx)!;
    expect(c.details).toMatchObject({ variant: "b" });
    expect(ruleR01(ev({ estadoGuardado: "ENTREGADO", produced: 5000, clientDelivered: 2000, estadoAt: "2026-11-01T10:00:00.000Z" }), ctx)).toBeNull();
  });
  it("sin cantidad pedida solo aplica la variante b", () => {
    expect(ruleR01(ev({ estadoGuardado: "ENTREGADO", q: null, produced: 10, clientDelivered: 10 }), ctx)).toBeNull();
  });
  it("la huella cambia con los valores (otro producido = otro hallazgo)", () => {
    const a = ruleR01(ev({ estadoGuardado: "ENTREGADO", produced: 2640 }), ctx)!;
    const b = ruleR01(ev({ estadoGuardado: "ENTREGADO", produced: 2700 }), ctx)!;
    expect(a.dedupeKey).not.toBe(b.dedupeKey);
  });
});

describe("R02 — entregado al cliente excede", () => {
  it("entregado > producido (disponible negativo oculto) → ALTA", () => {
    const c = ruleR02(ev({ produced: 1000, clientDelivered: 1500 }))!;
    expect(c.severity).toBe("ALTA");
    expect(c.details).toMatchObject({ excedeProducido: true });
  });
  it("EXCEDENTE legítimo: entregado > solicitado pero cubierto por lo producido NO es error (pedido 5.000, producidas y entregadas 6.200)", () => {
    expect(ruleR02(ev({ q: 5000, produced: 6200, clientDelivered: 6200 }))).toBeNull();
    expect(ruleR02(ev({ q: 5000, produced: 6000, clientDelivered: 5500 }))).toBeNull();
    expect(ruleR02(ev({ q: 5000, produced: 6000, clientDelivered: 6200 }))?.details).toMatchObject({ excedeProducido: true }); // 200 inexistentes sí
  });
  it("entregado ≤ producido y ≤ solicitado → nada; sin entregas → nada", () => {
    expect(ruleR02(ev({ produced: 3000, clientDelivered: 3000 }))).toBeNull();
    expect(ruleR02(ev({ produced: 0, clientDelivered: 0 }))).toBeNull();
  });
});

describe("R03 — producido supera lo solicitado", () => {
  it("excedente legítimo: solo queda registrado (BAJA, sin alerta), con o sin regularización", () => {
    expect(ruleR03(ev({ produced: 5200 }))?.severity).toBe("BAJA");
    expect(ruleR03(ev({ produced: 5200 }))?.details).toMatchObject({ legitimo: true });
    expect(ruleR03(ev({ produced: 5200, adjustments: 200 }))?.severity).toBe("BAJA");
  });
  it("igual a lo pedido → nada; kg dentro de 0,5 % → nada; kg por encima → hallazgo", () => {
    expect(ruleR03(ev({ produced: 5000 }))).toBeNull();
    expect(ruleR03(ev({ produced: 5020, finalUnit: "kg" }))).toBeNull();
    expect(ruleR03(ev({ produced: 5100, finalUnit: "kg" }))).not.toBeNull();
  });
});

describe("R04 — estado guardado incompatible", () => {
  it("adelantado (guardado EN_ENVASADO, derivado EN_ELABORACION) → MEDIA", () => {
    const c = ruleR04(ev({ estadoGuardado: "EN_ENVASADO", derived: "EN_ELABORACION" }))!;
    expect(c.severity).toBe("MEDIA");
    expect(c.details).toMatchObject({ subtipo: "ADELANTADO" });
  });
  it("atrasado → BAJA", () => {
    expect(ruleR04(ev({ estadoGuardado: "EN_ELABORACION", derived: "EN_CODIFICADO" }))?.severity).toBe("BAJA");
  });
  it("iguales, sin evidencia, INGRESO↔EN_ELABORACION (fecha), LISTO/ENTREGADO guardado y estados legados → nada", () => {
    expect(ruleR04(ev({ estadoGuardado: "EN_ENVASADO", derived: "EN_ENVASADO" }))).toBeNull();
    expect(ruleR04(ev({ derived: null }))).toBeNull();
    expect(ruleR04(ev({ estadoGuardado: "EN_ELABORACION", derived: "INGRESO" }))).toBeNull();
    expect(ruleR04(ev({ estadoGuardado: "LISTO_PARA_ENTREGAR", derived: "EN_ENVASADO" }))).toBeNull();
    expect(ruleR04(ev({ estadoGuardado: "ENTREGADO", derived: "EN_ENVASADO" }))).toBeNull();
    expect(ruleR04(ev({ estadoGuardado: "EN_PROCESO", derived: "EN_ENVASADO" }))).toBeNull();
  });
});

describe("R10 — guardado LISTO sin evidencia de cierre", () => {
  it("guardado LISTO con derivado EN_ENVASADO → hallazgo", () => {
    expect(ruleR10(ev({ estadoGuardado: "LISTO_PARA_ENTREGAR", derived: "EN_ENVASADO" }))?.ruleCode).toBe("R10");
  });
  it("derivado LISTO/ENTREGADO, sin evidencia o guardado distinto → nada", () => {
    expect(ruleR10(ev({ estadoGuardado: "LISTO_PARA_ENTREGAR", derived: "LISTO_PARA_ENTREGAR" }))).toBeNull();
    expect(ruleR10(ev({ estadoGuardado: "LISTO_PARA_ENTREGAR", derived: "ENTREGADO" }))).toBeNull();
    expect(ruleR10(ev({ estadoGuardado: "LISTO_PARA_ENTREGAR", derived: null }))).toBeNull();
    expect(ruleR10(ev({ estadoGuardado: "EN_ENVASADO", derived: "EN_ELABORACION" }))).toBeNull();
  });
});

describe("R06 / R06b — programado vencido", () => {
  const due = { dueDate: "2026-12-01", advanced: false };
  const push = { pilotEnabled: true, lastRank: 1, hasElabEvent: false };
  const base = ev({ estadoGuardado: "INGRESO", derived: "EN_ELABORACION", elab: due, push });
  it("fecha vencida, piloto, rango < 3 y sin evento → R06 con autofix del worker", () => {
    const c = ruleR06(base, NOW)!;
    expect(c.severity).toBe("MEDIA");
    expect(c.autofix).toEqual({ kind: "RUN_PUSH_WORKER", clientId: "c1" });
    expect(c.dedupeKey).toBe("R06|p1|2026-12-01");
  });
  it("cada condición negativa apaga la regla", () => {
    expect(ruleR06({ ...base, push: { ...push, pilotEnabled: false } }, NOW)).toBeNull();
    expect(ruleR06({ ...base, push: { ...push, lastRank: 3 } }, NOW)).toBeNull();
    expect(ruleR06({ ...base, push: { ...push, hasElabEvent: true } }, NOW)).toBeNull();
    expect(ruleR06({ ...base, push: null }, NOW)).toBeNull();
    expect(ruleR06({ ...base, elab: { dueDate: "2026-12-03", advanced: false } }, NOW)).toBeNull(); // fecha futura
    expect(ruleR06({ ...base, elab: { dueDate: "2026-12-01", advanced: true } }, NOW)).toBeNull(); // ya avanzó
    expect(ruleR06({ ...base, derived: "INGRESO" }, NOW)).toBeNull();
    expect(ruleR06({ ...base, portalClientId: null }, NOW)).toBeNull();
    expect(ruleR06({ ...base, op: null }, NOW)).toBeNull();
  });
  it("el mismo día se espera 10 minutos del cambio de día de Buenos Aires", () => {
    const today = { ...base, elab: { dueDate: "2026-12-02", advanced: false } };
    expect(ruleR06(today, new Date("2026-12-02T03:05:00.000Z"))).toBeNull(); // 00:05 BA
    expect(ruleR06(today, new Date("2026-12-02T03:11:00.000Z"))).not.toBeNull(); // 00:11 BA
  });
  it("R06b: guardado INGRESO con fecha vencida y derivado EN_ELABORACION (BAJA); si ya está avanzado el guardado, nada", () => {
    expect(ruleR06b(base, NOW)?.severity).toBe("BAJA");
    expect(ruleR06b({ ...base, estadoGuardado: "EN_ELABORACION" }, NOW)).toBeNull();
    expect(ruleR06b({ ...base, derived: "INGRESO" }, NOW)).toBeNull();
  });
});

describe("evaluatePedido", () => {
  it("combina las reglas por pedido; un pedido sano no genera nada", () => {
    expect(evaluatePedido(ev({ estadoGuardado: "EN_ENVASADO", derived: "EN_ENVASADO", produced: 1000 }), ctx)).toEqual([]);
    const codes = evaluatePedido(ev({ estadoGuardado: "ENTREGADO", derived: "ENTREGADO", produced: 2640, clientDelivered: 3000 }), ctx).map((c) => c.ruleCode).sort();
    expect(codes).toEqual(["R01", "R02"]);
  });
});

describe("R05a / R05b / R05c — duplicados", () => {
  it("R05a: solo grupos con 2+ líneas", () => {
    const rows = [
      { workItemId: "w1", pedidoId: "p1", at: "2026-12-01T10:00:00.000Z", quantity: 500, count: 2, lineIds: ["a", "b"] },
      { workItemId: "w2", pedidoId: "p1", at: "2026-12-01T10:00:00.000Z", quantity: 500, count: 1, lineIds: ["c"] },
    ];
    const out = ruleR05a(rows);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ ruleCode: "R05a", severity: "ALTA", subjectId: "w1" });
    expect(out[0]!.autofix).toBeUndefined();
  });
  const e = (id: string, key: string, by = "u@x", at = "2026-12-01T10:00:00.001Z") => ({ id, key, registeredBy: by, createdAt: at });
  it("R05b: repetidas sin clave del cliente y del mismo usuario → corregible (se conserva la primera)", () => {
    const [c] = ruleR05b([{ pedidoId: "p1", quantity: 100, minute: "2026-12-01T10:00", entries: [e("b", "auto:2", "u@x", "2026-12-01T10:00:00.002Z"), e("a", "auto:1")] }]);
    expect(c!.autofix).toEqual({ kind: "VOID_CLIENT_DELIVERIES", pedidoId: "p1", keepId: "a", ids: ["b"] });
    expect(c!.severity).toBe("MEDIA");
  });
  it("R05b: con clave del cliente o de otro usuario → solo alerta (sin autofix)", () => {
    expect(ruleR05b([{ pedidoId: "p1", quantity: 100, minute: "m", entries: [e("a", "auto:1"), e("b", "ui-123")] }])[0]!.autofix).toBeNull();
    expect(ruleR05b([{ pedidoId: "p1", quantity: 100, minute: "m", entries: [e("a", "auto:1", "u@x"), e("b", "auto:2", "otro@x", "2026-12-01T10:00:00.002Z")] }])[0]!.autofix).toBeNull();
    expect(ruleR05b([{ pedidoId: "p1", quantity: 100, minute: "m", entries: [e("a", "auto:1")] }])).toEqual([]);
  });
  it("R05c: entregas finales en padre E hijo → hallazgo; solo en uno → nada", () => {
    expect(ruleR05c([{ parentWorkId: "w1", childWorkId: "w2", pedidoId: "p1", parentLines: 2, childLines: 1 }])).toHaveLength(1);
    expect(ruleR05c([{ parentWorkId: "w1", childWorkId: "w2", pedidoId: "p1", parentLines: 2, childLines: 0 }])).toEqual([]);
  });
});

describe("R07 — circuito push", () => {
  const ob = (over: Partial<OutboxRow>): OutboxRow => ({ id: "o1", clientId: "c1", orderRef: "26492", eventType: "LISTO", status: "PENDIENTE", nextAttemptAt: "2026-12-02T14:30:00.000Z", claimedAt: null, processedAt: null, createdAt: "2026-12-02T14:00:00.000Z", lastError: null, attempts: 0, stateRank: 5, ...over });
  it("R07a: pendiente > 15 min o procesando huérfano > 10 min → ALTA con autofix del worker", () => {
    const [c] = ruleR07a([ob({})], NOW);
    expect(c).toMatchObject({ ruleCode: "R07a", severity: "ALTA", autofix: { kind: "RUN_PUSH_WORKER", clientId: "c1" } });
    expect(ruleR07a([ob({ status: "PROCESANDO", claimedAt: "2026-12-02T14:45:00.000Z" })], NOW)).toHaveLength(1);
  });
  it("R07a: reciente, enviada o de prueba → nada", () => {
    expect(ruleR07a([ob({ nextAttemptAt: "2026-12-02T14:55:00.000Z" })], NOW)).toEqual([]);
    expect(ruleR07a([ob({ status: "PROCESANDO", claimedAt: "2026-12-02T14:55:00.000Z" })], NOW)).toEqual([]);
    expect(ruleR07a([ob({ status: "ENVIADA" })], NOW)).toEqual([]);
    expect(ruleR07a([ob({ eventType: "prueba" })], NOW)).toEqual([]);
  });
  it("R07b: FALLIDA (48 h) y EXPIRADA «aviso vencido» (7 días) → ALTA sin autofix; simulada/otro motivo/viejas → nada", () => {
    const failed = ruleR07b([ob({ status: "FALLIDA", processedAt: "2026-12-02T10:00:00.000Z", lastError: "410" })], NOW);
    expect(failed[0]).toMatchObject({ ruleCode: "R07b", severity: "ALTA" });
    expect(failed[0]!.autofix).toBeUndefined();
    expect(ruleR07b([ob({ status: "EXPIRADA", lastError: "aviso vencido", processedAt: "2026-12-01T10:00:00.000Z" })], NOW)).toHaveLength(1);
    expect(ruleR07b([ob({ status: "EXPIRADA", lastError: "piloto deshabilitado", processedAt: "2026-12-02T10:00:00.000Z" })], NOW)).toEqual([]);
    expect(ruleR07b([ob({ status: "SIMULADA" })], NOW)).toEqual([]);
    expect(ruleR07b([ob({ status: "FALLIDA", processedAt: "2026-11-20T10:00:00.000Z" })], NOW)).toEqual([]);
    expect(ruleR07b([ob({ status: "EXPIRADA", lastError: "aviso vencido", processedAt: "2026-11-20T10:00:00.000Z" })], NOW)).toEqual([]);
  });
  it("R07c: cron sin latido > 6 min o con error → CRÍTICA, una clave por caída; sano o sin fila → nada", () => {
    const stale = ruleR07c({ exists: true, lastCronAt: "2026-12-02T14:40:00.000Z", lastCronOk: true, lastCronError: null }, NOW)!;
    expect(stale.severity).toBe("CRITICA");
    const later = ruleR07c({ exists: true, lastCronAt: "2026-12-02T14:40:00.000Z", lastCronOk: true, lastCronError: null }, new Date("2026-12-02T15:30:00.000Z"))!;
    expect(later.dedupeKey).toBe(stale.dedupeKey);
    expect(ruleR07c({ exists: true, lastCronAt: "2026-12-02T14:58:00.000Z", lastCronOk: false, lastCronError: "x" }, NOW)?.details).toMatchObject({ motivo: "error del cron" });
    expect(ruleR07c({ exists: true, lastCronAt: "2026-12-02T14:58:00.000Z", lastCronOk: true, lastCronError: null }, NOW)).toBeNull();
    expect(ruleR07c({ exists: false, lastCronAt: null, lastCronOk: null, lastCronError: null }, NOW)).toBeNull();
  });
  it("R07d: envío real sin dispositivos válidos y con avisos SIN_DISPOSITIVOS recientes → BAJA", () => {
    expect(ruleR07d([{ clientId: "c1", clientName: "A", validSubscriptions: 0, recentSinDispositivos: 2 }], NOW)[0]).toMatchObject({ ruleCode: "R07d", severity: "BAJA" });
    expect(ruleR07d([{ clientId: "c1", clientName: "A", validSubscriptions: 1, recentSinDispositivos: 2 }], NOW)).toEqual([]);
    expect(ruleR07d([{ clientId: "c1", clientName: "A", validSubscriptions: 0, recentSinDispositivos: 0 }], NOW)).toEqual([]);
  });
});

describe("R08 — GENUS OS vs Portal", () => {
  const view = (rank: number, req = 5000, del = 0, avail = 0, pend: number | null = 0) => ({ statusRank: rank, quantities: { requested: req, delivered: del, available: avail, pending: pend } });
  it("iguales → nada; ambos ausentes → nada", () => {
    expect(ruleR08({ pedidoId: "p1", op: "1", clientId: "c1", portal: view(4), os: view(4) })).toBeNull();
    expect(ruleR08({ pedidoId: "p1", op: "1", clientId: "c1", portal: undefined, os: undefined })).toBeNull();
  });
  it("estado o cantidades distintas / ausencia de un lado → hallazgo ALTA", () => {
    expect(ruleR08({ pedidoId: "p1", op: "1", clientId: "c1", portal: view(4), os: view(5) })?.details).toMatchObject({ diferencias: ["estado"] });
    expect(ruleR08({ pedidoId: "p1", op: "1", clientId: "c1", portal: view(5, 5000, 0, 100), os: view(5, 5000, 0, 90) })?.details).toMatchObject({ diferencias: ["disponible"] });
    expect(ruleR08({ pedidoId: "p1", op: "1", clientId: "c1", portal: undefined, os: view(4) })?.details).toMatchObject({ diferencias: ["ausente en el Portal"] });
    expect(ruleR08({ pedidoId: "p1", op: "1", clientId: "c1", portal: view(4), os: undefined })?.severity).toBe("ALTA");
  });
});

describe("R09 — vínculo por ID", () => {
  const index = buildNameIndex(
    [{ id: "cA", displayName: "Cliente Único" }, { id: "cB", displayName: "Gemelo SA" }, { id: "cC", displayName: "Gemelo SA" }],
    []
  );
  const ped = (id: string, cliente: string, op = id) => ({ id, op, cliente, producto: "X" });
  it("R09a: nombre inequívoco → autofix de vínculo; R09b ambiguo → MEDIA agrupado por nombre; sin coincidencia → BAJA", () => {
    const out = ruleR09([ped("p1", "Cliente Único"), ped("p2", "Gemelo SA"), ped("p3", "Gemelo SA"), ped("p4", "Nadie Conocido")], index);
    const a = out.filter((c) => c.ruleCode === "R09a");
    expect(a).toHaveLength(1);
    expect(a[0]!.autofix).toEqual({ kind: "LINK_PEDIDO", pedidoId: "p1", clientId: "cA" });
    const b = out.filter((c) => c.ruleCode === "R09b");
    expect(b).toHaveLength(2);
    const amb = b.find((c) => c.details.tipo === "ambiguous")!;
    expect(amb.severity).toBe("MEDIA");
    expect(amb.details).toMatchObject({ pedidosSinId: 2 });
    expect(amb.autofix).toBeUndefined();
    expect(b.find((c) => c.details.tipo === "none")!.severity).toBe("BAJA");
  });
  it("R09c: IDs distintos → autofix de alineación (prevalece el del pedido); iguales → nada", () => {
    const [c] = ruleR09c([{ workId: "w1", pedidoId: "p1", workClientId: "cA", pedidoClientId: "cB" }]);
    expect(c!.autofix).toEqual({ kind: "ALIGN_WORK_CLIENT", workId: "w1", pedidoId: "p1", clientId: "cB" });
    expect(ruleR09c([{ workId: "w1", pedidoId: "p1", workClientId: "cA", pedidoClientId: "cA" }])).toEqual([]);
  });
});

describe("R11 — objetivo divergente", () => {
  it("embaladas < finalizadas → BAJA; ≥ o sin dato numérico → nada", () => {
    expect(ruleR11([{ workId: "w1", pedidoId: "p1", packagingTotalUnits: 4800, finishedQty: "5000", sector: "ENVASADO_MASIVO" }])[0]).toMatchObject({ ruleCode: "R11", severity: "BAJA" });
    expect(ruleR11([{ workId: "w1", pedidoId: null, packagingTotalUnits: 5000, finishedQty: "5000", sector: "ENVASADO_MASIVO" }])).toEqual([]);
    expect(ruleR11([{ workId: "w1", pedidoId: null, packagingTotalUnits: 10, finishedQty: "abc", sector: "ENVASADO_MASIVO" }])).toEqual([]);
    expect(ruleR11([{ workId: "w1", pedidoId: null, packagingTotalUnits: null, finishedQty: "5000", sector: "ENVASADO_MASIVO" }])).toEqual([]);
  });
});

describe("R12/R13/R14 — veracidad de lo que ve el cliente", () => {
  it("R12: un pedido ENTREGADO solo por el cierre automático genera hallazgo (ALTA, una vez por pedido)", () => {
    const c = ruleR12([{ pedidoId: "p1", op: "26500", cliente: "ACME", producto: "Shampoo", q: 6000, autoClosedAt: "2026-12-01T10:00:00Z", clientId: "c1" }]);
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ ruleCode: "R12", severity: "ALTA", subjectId: "p1", dedupeKey: "R12|p1", clientId: "c1" });
  });
  it("R13: producto o cliente sin ninguna palabra en común = cruce; presentaciones parecidas no", () => {
    const base = { workId: "w1", pedidoId: "p1", op: "1", workClient: "ACME SA", pedidoClient: "ACME", workProduct: "Shampoo Plus 500 ml", pedidoProduct: "Shampoo Plus" };
    expect(ruleR13([base])).toEqual([]);
    expect(ruleR13([{ ...base, workProduct: "Crema nutritiva" }])[0]).toMatchObject({ ruleCode: "R13", dedupeKey: "R13|w1|p1" });
    expect(ruleR13([{ ...base, workClient: "Otro Cliente SRL" }])).toHaveLength(1);
    expect(ruleR13([{ ...base, workProduct: null }])).toEqual([]);
  });
  it("R14: pedidos idénticos = un hallazgo estable por grupo; uno solo no", () => {
    const row = { ids: ["b", "a"], op: "26500", cliente: "ACME", producto: "Shampoo", q: 6000, estados: ["ENTREGADO", "INGRESO"], clientId: null };
    expect(ruleR14([row])[0]).toMatchObject({ ruleCode: "R14", subjectId: "a", dedupeKey: "R14|a,b" });
    expect(ruleR14([{ ...row, ids: ["a"] }])).toEqual([]);
  });
});

describe("R15 — trabajos huérfanos", () => {
  const w = { workId: "w1", sector: "ENVASADO_MASIVO", client: "ACME", product: "Crema", status: "en_curso", plannedQuantity: "100", pedidoId: null, pedidoDeleted: false };
  it("sin pedido: BAJA (solo registro); con pedido eliminado: MEDIA", () => {
    expect(ruleR15([w])[0]).toMatchObject({ ruleCode: "R15", severity: "BAJA", dedupeKey: "R15|w1|none" });
    expect(ruleR15([{ ...w, pedidoId: "p9", pedidoDeleted: true }])[0]).toMatchObject({ severity: "MEDIA", dedupeKey: "R15|w1|del" });
  });
});

describe("R16 — OP compartido por clientes distintos", () => {
  const o = (id: string, cliente: string, pid: string | null = null) => ({ id, cliente, portalClientId: pid, producto: "X", estado: null });
  it("26422: THELMA Y LOUISE y PIELLE = un hallazgo estable; variantes del mismo cliente o líneas del mismo cliente = nada", () => {
    const c = ruleR16([{ op: "26422", owners: [o("b", "PIELLE"), o("a", "THELMA Y LOUISE")] }]);
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ ruleCode: "R16", severity: "ALTA", subjectId: "a", dedupeKey: "R16|26422|a,b" });
    expect(ruleR16([{ op: "1", owners: [o("a", "PIELLE"), o("b", "Pielle S.A.")] }])).toEqual([]);
    expect(ruleR16([{ op: "1", owners: [o("a", "A", "c1"), o("b", "B", "c1")] }])).toEqual([]);
  });
});

describe("R17/R18 — stock de Materias Primas", () => {
  it("R17: saldo negativo = hallazgo ALTA por código; cero o positivo = nada", () => {
    expect(ruleR17([{ codigo: "MP-1", descripcion: "Glicerina", stockActual: -12.5 }])[0]).toMatchObject({ ruleCode: "R17", severity: "ALTA", dedupeKey: "R17|MP-1|-12.5" });
    expect(ruleR17([{ codigo: "MP-1", descripcion: null, stockActual: 0 }, { codigo: "MP-2", descripcion: null, stockActual: 3 }])).toEqual([]);
  });
  it("R18: movimientos iguales con claves distintas = un hallazgo estable; uno solo = nada", () => {
    const row = { codigo: "MP-1", kind: "EGRESO", quantity: 25, lote: "L1", refId: "oe-9", ids: ["b", "a"], first: "t0", last: "t1" };
    expect(ruleR18([row])[0]).toMatchObject({ ruleCode: "R18", dedupeKey: "R18|a,b", subjectId: "a" });
    expect(ruleR18([{ ...row, ids: ["a"] }])).toEqual([]);
  });
});
