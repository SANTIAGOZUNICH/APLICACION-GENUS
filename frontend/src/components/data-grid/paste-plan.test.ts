import { describe, expect, it } from "vitest";
import { planPaste, type PasteRect } from "./paste-plan";

const sel = (r0: number, c0: number, r1 = r0, c1 = c0): PasteRect => ({ min: { row: r0, col: c0 }, max: { row: r1, col: c1 } });
const cells = (p: ReturnType<typeof planPaste>) => p!.writes.map((w) => `${w.row},${w.col}=${w.value}`);

describe("planPaste (como Google Sheets)", () => {
  it("un bloque se pega desde la celda activa con su propio tamaño", () => {
    const p = planPaste([["a", "b"], ["c", "d"]], sel(1, 1), { rows: 10, cols: 6 });
    expect(p!.mode).toBe("block");
    expect(cells(p)).toEqual(["1,1=a", "1,2=b", "2,1=c", "2,2=d"]);
    expect(p!.covered).toEqual(sel(1, 1, 2, 2));
  });
  it("un solo valor sobre un rango seleccionado lo llena completo", () => {
    const p = planPaste([["x"]], sel(2, 1, 4, 2), { rows: 10, cols: 6 });
    expect(p!.mode).toBe("single");
    expect(p!.writes).toHaveLength(6);
    expect(p!.writes.every((w) => w.value === "x")).toBe(true);
  });
  it("un bloque sobre un rango múltiplo exacto se repite en mosaico", () => {
    const p = planPaste([["a", "b"]], sel(0, 0, 3, 3), { rows: 10, cols: 6 });
    expect(p!.mode).toBe("tile");
    expect(cells(p).slice(0, 4)).toEqual(["0,0=a", "0,1=b", "0,2=a", "0,3=b"]);
    expect(p!.writes).toHaveLength(16);
  });
  it("rango que NO es múltiplo: se pega el bloque desde la esquina, sin repetir", () => {
    const p = planPaste([["a", "b"]], sel(0, 0, 2, 2), { rows: 10, cols: 6 });
    expect(p!.mode).toBe("block");
    expect(p!.writes).toHaveLength(2);
  });
  it("recorta lo que no entra en la hoja e informa cuánto", () => {
    const m = Array.from({ length: 5 }, (_, r) => [`${r}a`, `${r}b`, `${r}c`]);
    const p = planPaste(m, sel(8, 4), { rows: 10, cols: 6 });
    expect(p!.clippedRows).toBe(3);
    expect(p!.clippedCols).toBe(1);
    expect(p!.writes).toHaveLength(2 * 2);
    expect(p!.covered).toEqual(sel(8, 4, 9, 5));
  });
  it("pegado masivo 50 × 5", () => {
    const m = Array.from({ length: 50 }, (_, r) => Array.from({ length: 5 }, (_, c) => `${r}:${c}`));
    const p = planPaste(m, sel(0, 1), { rows: 80, cols: 9 });
    expect(p!.writes).toHaveLength(250);
    expect(p!.clippedRows + p!.clippedCols).toBe(0);
  });
  it("sin datos o sin hoja → null", () => {
    expect(planPaste([], sel(0, 0), { rows: 3, cols: 3 })).toBeNull();
    expect(planPaste([["a"]], sel(0, 0), { rows: 0, cols: 3 })).toBeNull();
    expect(planPaste([["a"]], sel(5, 0), { rows: 3, cols: 3 })).toBeNull();
  });
});
