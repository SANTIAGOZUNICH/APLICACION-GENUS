import { describe, expect, it } from "vitest";
import { applyView, EMPTY_VIEW, isViewActive, nextSort } from "./grid-view";

const data = [["b", "10"], ["a", "9"], ["", "100"], ["c", ""]];
const valueAt = (i: number, k: string) => data[i]![k === "t" ? 0 : 1]!;
const kindOf = (k: string) => (k === "n" ? "number" : "text") as "number" | "text";

describe("grid-view", () => {
  it("sin vista devuelve el orden original", () => {
    expect(applyView(4, valueAt, kindOf, EMPTY_VIEW)).toEqual([0, 1, 2, 3]);
    expect(isViewActive(EMPTY_VIEW)).toBe(false);
  });
  it("ordena números por valor y deja los vacíos al final en ambos sentidos", () => {
    expect(applyView(4, valueAt, kindOf, { sort: { key: "n", dir: "asc" }, filters: {} })).toEqual([1, 0, 2, 3]);
    expect(applyView(4, valueAt, kindOf, { sort: { key: "n", dir: "desc" }, filters: {} })).toEqual([2, 0, 1, 3]);
  });
  it("ordena texto y filtra por contenido", () => {
    expect(applyView(4, valueAt, kindOf, { sort: { key: "t", dir: "asc" }, filters: {} })).toEqual([1, 0, 3, 2]);
    expect(applyView(4, valueAt, kindOf, { sort: null, filters: { t: "B" } })).toEqual([0]);
    expect(applyView(4, valueAt, kindOf, { sort: null, filters: { t: "a", n: "9" } })).toEqual([1]);
  });
  it("el filtro no distingue tildes ni mayúsculas (igual que el de la barra de la pantalla)", () => {
    const vals = ["Elaboración", "ENVASADO", "otro"];
    const at = (i: number) => vals[i]!;
    expect(applyView(3, at, () => "text", { sort: null, filters: { t: "elaboracion" } })).toEqual([0]);
    expect(applyView(3, at, () => "text", { sort: null, filters: { t: "envasádo" } })).toEqual([1]);
  });
  it("cicla el orden", () => {
    const a = nextSort(null, "x");
    expect(a).toEqual({ key: "x", dir: "asc" });
    const d = nextSort(a, "x");
    expect(d).toEqual({ key: "x", dir: "desc" });
    expect(nextSort(d, "x")).toBeNull();
    expect(nextSort(d, "y")).toEqual({ key: "y", dir: "asc" });
  });
});
