import { describe, expect, it } from "vitest";
import { autofitWidth, clampWidth, MAX_COL_WIDTH, MIN_COL_WIDTH, parseWidths } from "./column-width";

const measure = (t: string) => t.length * 8;
describe("column-width", () => {
  it("acota el ancho", () => {
    expect(clampWidth(5)).toBe(MIN_COL_WIDTH);
    expect(clampWidth(5000)).toBe(MAX_COL_WIDTH);
    expect(clampWidth(Number.NaN)).toBe(MIN_COL_WIDTH);
  });
  it("autoajusta al texto más ancho o al encabezado", () => {
    expect(autofitWidth("Cant", ["1", "123456789012"], measure)).toBe(12 * 8 + 28);
    expect(autofitWidth("Encabezado largo", ["1"], measure)).toBe(16 * 8 + 44);
    expect(autofitWidth("A", ["x".repeat(500)], measure)).toBe(MAX_COL_WIDTH);
  });
  it("lee anchos guardados e ignora basura", () => {
    expect(parseWidths('{"a":200,"b":"x","c":1}')).toEqual({ a: 200, c: MIN_COL_WIDTH });
    expect(parseWidths("no json")).toEqual({});
    expect(parseWidths(null)).toEqual({});
  });
});
