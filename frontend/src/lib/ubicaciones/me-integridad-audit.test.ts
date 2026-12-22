import { describe, expect, it } from "vitest";
import { auditMeIntegridad } from "./me-integridad-audit";
import type { MeIngresoRow, MeMaterial, MeSalidaRow } from "@/lib/inventory/types";

const mat = (o: Partial<MeMaterial> = {}) => ({ id: "m1", codigo: "ENV-001", descripcion: "Envase", cliente: "A", ubicacion: "", unidad: "u", stockActual: 0, archived: false, ...o }) as MeMaterial;
const ing = (o: Partial<MeIngresoRow> = {}) => ({ id: "i1", codigo: "ENV-001", total: 100, anulado: false, materialId: "m1", remitoNro: "R1", fecha: "2026-11-01", ingresoNro: "1", ubicacion: "", ...o }) as MeIngresoRow;
const sal = (o: Partial<MeSalidaRow> = {}) => ({ id: "s1", codigo: "ENV-001", total: 10, cantidad: 10, origen: "MANUAL", descuentaStock: true, reverted: false, materialId: "m1", ...o }) as MeSalidaRow;
const base = { materials: [mat({ stockActual: 100 })], ingresos: [ing()], salidas: [] as MeSalidaRow[], ajustes: [], mapItems: [], mapLocationCodes: ["B02"] };
const tipos = (x: ReturnType<typeof auditMeIntegridad>) => x.map((h) => h.tipo);

describe("auditoría de integridad ME (solo lectura)", () => {
  it("datos sanos: sin hallazgos", () => expect(auditMeIntegridad(base)).toEqual([]));
  it("ingreso cuyo único material está archivado / no existe", () => {
    expect(tipos(auditMeIntegridad({ ...base, materials: [mat({ archived: true, stockActual: 100 })] }))).toContain("INGRESO_SIN_IMPACTO_VISIBLE");
    expect(tipos(auditMeIntegridad({ ...base, materials: [] }))).toContain("INGRESO_SIN_MATERIAL");
  });
  it("ingresos y egresos duplicados, materiales duplicados, negativos y ficha desactualizada", () => {
    const h = auditMeIntegridad({ ...base, materials: [mat({ stockActual: 5 }), mat({ id: "m2" })], ingresos: [ing(), ing({ id: "i2" })], salidas: [sal({ idempotencyKey: "k" }), sal({ id: "s2", idempotencyKey: "k", total: 500, cantidad: 500 })] });
    expect(tipos(h)).toEqual(expect.arrayContaining(["INGRESO_DUPLICADO", "EGRESO_DUPLICADO", "MATERIAL_DUPLICADO", "STOCK_NEGATIVO", "STOCK_GUARDADO_DISTINTO"]));
    expect(h.every((x) => x.propuesta.length > 10)).toBe(true);
  });
  it("consumo de OA sin material; ubicaciones fuera del mapa; ubicado > stock; material repetido en una posición", () => {
    const h = auditMeIntegridad({
      ...base,
      materials: [mat({ stockActual: 100, ubicacion: "Z9" })],
      ingresos: [ing({ ubicacion: "q1" })],
      salidas: [sal({ id: "s9", origen: "OA", oaId: "oa", materialId: null, codigo: "" })],
      mapItems: [
        { id: "a", locationCode: "B02", codigo: "ENV-001", meMaterialId: "m1", quantity: 80, clientKey: "a" },
        { id: "b", locationCode: "B02", codigo: "ENV-001", meMaterialId: "m1", quantity: 80, clientKey: "a" },
      ],
    });
    expect(tipos(h)).toEqual(expect.arrayContaining(["CONSUMO_OA_SIN_MATERIAL", "UBICACION_PLANILLA_AUSENTE_EN_MAPA", "UBICADO_DISTINTO_DE_STOCK", "MATERIAL_DUPLICADO_EN_MAPA"]));
  });
});
