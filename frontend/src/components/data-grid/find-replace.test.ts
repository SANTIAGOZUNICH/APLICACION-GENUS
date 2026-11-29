import { describe, expect, it } from "vitest";
import { findMatches, planReplace, stepMatch, type FindCell } from "./find-replace";

const cell = (row: number, col: number, value: string, extra: Partial<FindCell> = {}): FindCell => ({ row, col, rowId: `r${row}`, columnKey: `c${col}`, value, protectedReason: null, noFill: false, real: true, ...extra });
const cells = [cell(0, 0, "Alfa ALFA"), cell(0, 1, "beta"), cell(1, 0, "alfa", { protectedReason: "Bloqueada" }), cell(1, 1, "alfa", { noFill: true }), cell(2, 0, "xalfax"), cell(3, 0, "alfa", { real: false })];
const opts = { needle: "alfa", matchCase: false, wholeCell: false };

describe("findMatches", () => {
  it("busca sin distinguir mayúsculas, en orden de lectura", () => {
    const m = findMatches(cells, opts);
    expect(m.map((x) => `${x.row},${x.col}`)).toEqual(["0,0", "1,0", "1,1", "2,0", "3,0"]);
    expect(m[0]!.occurrences).toBe(2);
  });
  it("distingue mayúsculas y celda completa", () => {
    expect(findMatches(cells, { ...opts, matchCase: true }).map((x) => x.rowId)).toEqual(["r1", "r1", "r2", "r3"]);
    expect(findMatches(cells, { needle: "beta", matchCase: true, wholeCell: true })).toHaveLength(1);
    expect(findMatches(cells, { ...opts, wholeCell: true }).map((x) => x.rowId)).toEqual(["r1", "r1", "r3"]);
  });
  it("respeta el alcance (rango y columna) y trata los caracteres especiales como texto", () => {
    expect(findMatches(cells, opts, { range: { min: { row: 1, col: 0 }, max: { row: 2, col: 0 } } })).toHaveLength(2);
    expect(findMatches(cells, opts, { columnKey: "c1" })).toHaveLength(1);
    expect(findMatches([cell(0, 0, "a.b (x)")], { needle: ".b (", matchCase: true, wholeCell: false })).toHaveLength(1);
    expect(findMatches(cells, { ...opts, needle: "" })).toEqual([]);
  });
});

describe("planReplace", () => {
  it("reemplaza solo las editables y cuenta las bloqueadas por separado", () => {
    const p = planReplace(cells, opts, "Z");
    expect(p.diffs.map((d) => [d.rowId, d.newValue])).toEqual([["r0", "Z Z"], ["r2", "xZx"]]);
    expect(p.blockedProtected).toBe(1);
    expect(p.blockedCalculated).toBe(1);
    expect(p.rows).toBe(2);
  });
  it("una sola celda y reemplazo por vacío", () => {
    expect(planReplace(cells, opts, "", {}, { rowId: "r2", columnKey: "c0" }).diffs[0]!.newValue).toBe("xx");
    expect(planReplace(cells, opts, "Z", {}, { rowId: "r1", columnKey: "c0" }).diffs).toEqual([]);
  });
  it("no genera cambios si el reemplazo no modifica nada", () => {
    expect(planReplace([cell(0, 0, "a")], { needle: "a", matchCase: true, wholeCell: false }, "a").diffs).toEqual([]);
  });
});

describe("stepMatch", () => {
  it("es circular", () => {
    expect(stepMatch(-1, 3, 1)).toBe(0);
    expect(stepMatch(-1, 3, -1)).toBe(2);
    expect(stepMatch(2, 3, 1)).toBe(0);
    expect(stepMatch(0, 3, -1)).toBe(2);
    expect(stepMatch(0, 0, 1)).toBe(-1);
  });
});
