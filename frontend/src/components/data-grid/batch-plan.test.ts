import { describe, expect, it } from "vitest";
import { describeOmitted, planBatch, type BatchCell } from "./batch-plan";

const grid: Record<string, Partial<BatchCell>> = {
  "0,0": { columnKey: "cant", columnTitle: "Cantidad", kind: "number", current: "10" },
  "0,1": { columnKey: "fecha", columnTitle: "Fecha", kind: "date", current: "" },
  "0,2": { columnKey: "estado", columnTitle: "Estado", kind: "text", current: "ok", noFill: "Calculada." },
  "0,3": { columnKey: "nro", columnTitle: "N° correlativo", kind: "text", current: "7", protectedReason: "Lo asigna el servidor." },
  "1,0": { columnKey: "cant", columnTitle: "Cantidad", kind: "number", current: "" },
  "1,1": { columnKey: "fecha", columnTitle: "Fecha", kind: "date", current: "01/01/2026" },
  "1,2": { columnKey: "estado", columnTitle: "Estado", kind: "text", current: "", noFill: "Calculada." },
  "1,3": { columnKey: "nro", columnTitle: "N° correlativo", kind: "text", current: "8", protectedReason: "Lo asigna el servidor." },
};
const resolve = (r: number, c: number): BatchCell | null => {
  const g = grid[`${r},${c}`];
  return g ? ({ rowId: `r${r}`, rowLabel: `Fila ${r}`, protectedReason: null, noFill: null, ...g } as BatchCell) : null;
};

describe("planBatch", () => {
  it("pegado: coerción por tipo, protegidas y calculadas NO se pisan, sin cambios se omiten", () => {
    const writes = [
      { row: 0, col: 0, value: "1.234,5" },
      { row: 0, col: 1, value: "2026-03-05" },
      { row: 0, col: 2, value: "zzz" },
      { row: 0, col: 3, value: "999" },
      { row: 1, col: 0, value: "3,5" },
      { row: 1, col: 1, value: "1/1/2026" },
      { row: 1, col: 2, value: "q" },
      { row: 1, col: 3, value: "8" },
    ];
    const r = planBatch(writes, resolve, { coerce: true, skipNoFill: true });
    expect(r.diffs).toEqual([
      { rowId: "r0", columnKey: "cant", oldValue: "10", newValue: "1234,5" },
      { rowId: "r0", columnKey: "fecha", oldValue: "", newValue: "05/03/2026" },
      { rowId: "r1", columnKey: "cant", oldValue: "", newValue: "3,5" },
    ]);
    expect(r.skipped).toEqual([{ rowLabel: "Fila 0", columnTitle: "N° correlativo", reason: "Lo asigna el servidor." }]);
    expect(r.omitted).toEqual([{ columnTitle: "Estado", reason: "Calculada.", count: 2 }]);
    expect(r.unchanged).toBe(2); // 1/1/2026 ya estaba y «8» en la columna del servidor
    expect(describeOmitted(r.omitted)).toMatch(/2 celdas de columnas calculadas \(Estado\)/);
  });
  it("borrar / cortar: vacía editables, informa protegidas y omite calculadas si se pide", () => {
    const writes = Object.keys(grid).map((k) => ({ row: Number(k[0]), col: Number(k[2]), value: "" }));
    const r = planBatch(writes, resolve, { coerce: false, skipNoFill: true });
    expect(r.diffs.map((d) => `${d.rowId}.${d.columnKey}`)).toEqual(["r0.cant", "r1.fecha"]);
    expect(r.skipped).toHaveLength(2);
    expect(r.omitted[0]).toMatchObject({ columnTitle: "Estado", count: 1 });
  });
  it("una celda se escribe una sola vez por lote", () => {
    const r = planBatch([{ row: 0, col: 0, value: "1" }, { row: 0, col: 0, value: "2" }], resolve, { coerce: false, skipNoFill: false });
    expect(r.diffs).toHaveLength(1);
    expect(r.diffs[0]!.newValue).toBe("1");
  });
  it("celdas fuera de la hoja se ignoran", () => {
    expect(planBatch([{ row: 9, col: 9, value: "x" }], resolve, { coerce: true, skipNoFill: true }).diffs).toEqual([]);
  });
});
