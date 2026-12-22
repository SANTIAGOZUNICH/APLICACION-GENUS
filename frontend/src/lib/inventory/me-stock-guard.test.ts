import { describe, expect, it } from "vitest";
import { assertNoNewNegatives, findNewNegatives, MeNegativeStockError, type MeLedger } from "./me-stock-guard";
import type { MeIngresoRow, MeMaterial, MeSalidaRow } from "./types";

const mat = { id: "m1", codigo: "ENV-001" } as MeMaterial;
const ing = (total: number, id = "i1") => ({ id, codigo: "ENV-001", total, anulado: false, materialId: "m1" }) as unknown as MeIngresoRow;
const sal = (total: number, id = "s1") => ({ id, codigo: "ENV-001", total, cantidad: total, origen: "MANUAL", descuentaStock: true, reverted: false, materialId: "m1" }) as unknown as MeSalidaRow;
const L = (i: MeIngresoRow[], s: MeSalidaRow[] = []): MeLedger => ({ ingresos: i, salidas: s, materials: [mat], ajustes: [] });

describe("guarda de stock negativo ME", () => {
  it("5000 − 1200 = 3800 no se rechaza", () => {
    expect(findNewNegatives(["ENV-001"], L([ing(5000)]), L([ing(5000)], [sal(1200)]))).toEqual([]);
  });
  it("500 − 700 se rechaza con disponible y faltante", () => {
    const s = findNewNegatives(["ENV-001"], L([ing(500)]), L([ing(500)], [sal(700)]));
    expect(s).toEqual([{ codigo: "ENV-001", available: 500, after: -200, missing: 200 }]);
    expect(() => assertNoNewNegatives(["ENV-001"], L([ing(500)]), L([ing(500)], [sal(700)]))).toThrow(MeNegativeStockError);
  });
  it("consumir todo deja 0 y es válido", () => {
    expect(findNewNegatives(["ENV-001"], L([ing(300)]), L([ing(300)], [sal(300)]))).toEqual([]);
  });
  it("un negativo histórico que NO empeora no bloquea; si empeora, sí", () => {
    const before = L([ing(100)], [sal(300)]); // −200 histórico
    expect(findNewNegatives(["ENV-001"], before, L([ing(150)], [sal(300)]))).toEqual([]);
    expect(findNewNegatives(["ENV-001"], before, L([ing(100)], [sal(350)]))).toHaveLength(1);
  });
  it("bajar un ingreso ya consumido se rechaza; los códigos se normalizan (espacios/mayúsculas)", () => {
    expect(findNewNegatives([" env-001 "], L([ing(1000)], [sal(800)]), L([ing(500)], [sal(800)]))).toHaveLength(1);
  });
});
