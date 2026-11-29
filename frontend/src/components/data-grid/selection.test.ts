import { describe, expect, it } from "vitest";
import { clampCell, jumpToEdge, movingCorner, rangeBetween } from "./selection";

/** Columna única: «x» = dato, «.» = vacío. */
const col = (s: string) => (row: number) => s[row] === ".";
const down = (s: string, from: number) => jumpToEdge({ row: from, col: 0 }, "down", (r) => col(s)(r), s.length, 1).row;
const up = (s: string, from: number) => jumpToEdge({ row: from, col: 0 }, "up", (r) => col(s)(r), s.length, 1).row;

describe("jumpToEdge (Ctrl+flecha como Google Sheets)", () => {
  it("dentro de un bloque salta al último dato contiguo", () => {
    expect(down("..xxx..xx.", 2)).toBe(4);
    expect(down("..xxx..xx.", 3)).toBe(4);
  });
  it("al final del bloque salta al primer dato del siguiente", () => {
    expect(down("..xxx..xx.", 4)).toBe(7);
  });
  it("desde una celda vacía salta al primer dato siguiente", () => {
    expect(down("..xxx..xx.", 0)).toBe(2);
    expect(down("..xxx..xx.", 5)).toBe(7);
  });
  it("sin más datos va al borde y en el borde se queda", () => {
    expect(down("..xxx..xx.", 8)).toBe(9);
    expect(down("..xxx..xx.", 9)).toBe(9);
    expect(down("xxxxx", 0)).toBe(4);
  });
  it("hacia arriba es simétrico", () => {
    expect(up("..xxx..xx.", 4)).toBe(2);
    expect(up("..xxx..xx.", 2)).toBe(0);
    expect(up("..xxx..xx.", 8)).toBe(7);
    expect(up("..xxx..xx.", 7)).toBe(4);
    expect(up("xxxxx", 4)).toBe(0);
  });
  it("funciona en horizontal", () => {
    const row = "x.xx.";
    expect(jumpToEdge({ row: 0, col: 0 }, "right", (_r, c) => row[c] === ".", 1, row.length).col).toBe(2);
    expect(jumpToEdge({ row: 0, col: 2 }, "right", (_r, c) => row[c] === ".", 1, row.length).col).toBe(3);
    expect(jumpToEdge({ row: 0, col: 3 }, "left", (_r, c) => row[c] === ".", 1, row.length).col).toBe(2);
  });
  it("celda fuera de rango o tabla vacía no se mueve", () => {
    expect(jumpToEdge({ row: 5, col: 0 }, "down", () => false, 3, 1)).toEqual({ row: 5, col: 0 });
    expect(jumpToEdge({ row: 0, col: 0 }, "down", () => true, 1, 1)).toEqual({ row: 0, col: 0 });
  });
});

describe("rangos", () => {
  it("la esquina móvil es la opuesta a la celda activa", () => {
    const r = { min: { row: 2, col: 1 }, max: { row: 5, col: 3 } };
    expect(movingCorner({ row: 2, col: 1 }, r)).toEqual({ row: 5, col: 3 });
    expect(movingCorner({ row: 5, col: 3 }, r)).toEqual({ row: 2, col: 1 });
    expect(movingCorner({ row: 2, col: 3 }, r)).toEqual({ row: 5, col: 1 });
    expect(movingCorner({ row: 4, col: 4 }, null)).toEqual({ row: 4, col: 4 });
  });
  it("rangeBetween normaliza y clampCell acota", () => {
    expect(rangeBetween({ row: 5, col: 1 }, { row: 2, col: 4 })).toEqual({ min: { row: 2, col: 1 }, max: { row: 5, col: 4 } });
    expect(clampCell({ row: -3, col: 99 }, 10, 4)).toEqual({ row: 0, col: 3 });
  });
});
