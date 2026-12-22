import { describe, expect, it } from "vitest";
import { auditOaMeDuplicates } from "@/lib/inventory/me-oa-audit";
import type { MeIngresoRow, MeMaterial, MeSalidaRow } from "@/lib/inventory/types";

const mat = (id: string, codigo: string, stockActual = 0, archived = false) => ({ id, codigo, descripcion: "d", cliente: "c", stockActual, archived }) as unknown as MeMaterial;
const sal = (id: string, o: Partial<MeSalidaRow>) => ({ id, origen: "OA", reverted: false, ...o }) as unknown as MeSalidaRow;

describe("auditOaMeDuplicates (solo lectura)", () => {
  it("detecta duplicados, huérfanos, negativos y consumos repetidos sin mutar la entrada", () => {
    const input = {
      materials: [mat("1", "A-1", 5), mat("2", "A-1"), mat("3", "B-1", -1200), mat("4", "C-1", 10)],
      ingresos: [{ id: "i1", codigo: "A-1", materialId: "1", anulado: false }, { id: "i4", codigo: "C-1", materialId: "4", anulado: false }] as unknown as MeIngresoRow[],
      salidas: [
        sal("s1", { materialId: "3", codigo: "B-1", oaId: "o", materialLineId: "l" }),
        sal("s2", { materialId: "4", codigo: "C-1", oaId: "o2", materialLineId: "l" }),
        sal("s3", { materialId: "4", codigo: "C-1", oaId: "o2", materialLineId: "l" }),
        sal("s4", { materialId: null, codigo: "ZZ" }),
        sal("s5", { materialId: "4", codigo: "OTRO" }),
      ],
    };
    const snap = JSON.stringify(input);
    const tipos = auditOaMeDuplicates(input).map((f) => f.tipo).sort();
    expect(tipos).toEqual(["CODIGO_DUPLICADO", "MATERIAL_SIN_INGRESOS", "SALIDA_OA_CODIGO_DISTINTO", "SALIDA_OA_DUPLICADA", "SALIDA_OA_SIN_MATERIAL", "STOCK_NEGATIVO"]);
    expect(JSON.stringify(input)).toBe(snap);
  });
});
