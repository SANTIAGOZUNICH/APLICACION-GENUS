import { describe, expect, it } from "vitest";
import { describeConflicts, reverseForUndo, sameCellValue, splitByExpected } from "./cell-conflict";

const ch = (rowId: string, columnKey: string, oldValue: string, newValue: string) => ({ rowId, columnKey, oldValue, newValue, rowLabel: `L-${rowId}`, columnTitle: columnKey });

describe("splitByExpected", () => {
  const data: Record<string, string> = { "r1|a": "1", "r2|a": "9", "r3|a": "3" };
  const cur = (r: string, c: string) => data[`${r}|${c}`] ?? null;
  const kind = () => "text" as const;

  it("deja pasar lo que coincide con el valor esperado y frena lo que cambió otra persona", () => {
    const { ok, conflicts } = splitByExpected([ch("r1", "a", "1", "x"), ch("r2", "a", "2", "x"), ch("r3", "a", " 3 ", "x")], cur, kind);
    expect(ok.map((c) => c.rowId)).toEqual(["r1", "r3"]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]!.current).toBe("9");
  });
  it("un registro que ya no existe es conflicto", () => {
    const { conflicts } = splitByExpected([ch("zz", "a", "1", "2")], cur, kind);
    expect(conflicts[0]!.current).toBeNull();
    expect(describeConflicts(conflicts)).toContain("ya no existe");
  });
  it("tolera la lista que aún no refleja nuestro guardado anterior", () => {
    const own = new Map([["r1\u0000a", { oldValue: "1", newValue: "5" }]]);
    // la hoja todavía dice 1; el segundo cambio espera 5 (lo que escribimos nosotros)
    expect(splitByExpected([ch("r1", "a", "5", "7")], cur, kind, own).ok).toHaveLength(1);
    // pero si lo que esperaba el cambio NO es lo nuestro, es conflicto
    expect(splitByExpected([ch("r1", "a", "6", "7")], cur, kind, own).conflicts).toHaveLength(1);
  });
  it("casillas: compara por verdad", () => {
    expect(sameCellValue("Sí", "TRUE", "bool")).toBe(true);
    expect(sameCellValue("FALSE", "x", "bool")).toBe(false);
  });
});

describe("reverseForUndo", () => {
  it("invierte y espera lo que la hoja muestra tras guardar (normalización del servidor)", () => {
    const saved = [ch("r1", "a", "1", "12.5")];
    const [rev] = reverseForUndo(saved, () => "12,5");
    expect(rev).toMatchObject({ oldValue: "12,5", newValue: "1" });
  });
  it("si la lista no se refrescó, espera lo enviado", () => {
    const [rev] = reverseForUndo([ch("r1", "a", "1", "2")], () => "1");
    expect(rev).toMatchObject({ oldValue: "2", newValue: "1" });
  });
});
