import { describe, expect, it } from "vitest";
import { planEdgeFill } from "./fill-edge";

const v = (r: number, c: number) => `${r}:${c}`;
const size = { rows: 10, cols: 5 };
describe("planEdgeFill", () => {
  it("abajo con varias filas copia la primera a las demás", () => {
    const w = planEdgeFill({ min: { row: 2, col: 1 }, max: { row: 4, col: 2 } }, "down", v, size);
    expect(w).toEqual([{ row: 3, col: 1, value: "2:1" }, { row: 4, col: 1, value: "2:1" }, { row: 3, col: 2, value: "2:2" }, { row: 4, col: 2, value: "2:2" }]);
  });
  it("abajo con una fila copia la de arriba; en la primera fila no hace nada", () => {
    expect(planEdgeFill({ min: { row: 3, col: 0 }, max: { row: 3, col: 0 } }, "down", v, size)).toEqual([{ row: 3, col: 0, value: "2:0" }]);
    expect(planEdgeFill({ min: { row: 0, col: 0 }, max: { row: 0, col: 1 } }, "down", v, size)).toEqual([]);
  });
  it("derecha", () => {
    expect(planEdgeFill({ min: { row: 1, col: 1 }, max: { row: 2, col: 3 } }, "right", v, size).map((x) => `${x.row},${x.col}=${x.value}`)).toEqual(["1,2=1:1", "1,3=1:1", "2,2=2:1", "2,3=2:1"]);
    expect(planEdgeFill({ min: { row: 1, col: 2 }, max: { row: 1, col: 2 } }, "right", v, size)).toEqual([{ row: 1, col: 2, value: "1:1" }]);
    expect(planEdgeFill({ min: { row: 1, col: 0 }, max: { row: 1, col: 0 } }, "right", v, size)).toEqual([]);
  });
});
