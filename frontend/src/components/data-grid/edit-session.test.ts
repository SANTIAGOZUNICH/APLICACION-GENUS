import { describe, expect, it } from "vitest";
import { EditSessionGuard, PENDING_GRACE_MS, relocateActiveRow, sameIdOrder } from "./edit-session";

const rows = (...ids: string[]) => ids.map((__id) => ({ __id }));

describe("EditSessionGuard", () => {
  it("una tecla que abre la edición sostiene la hoja desde ese instante (antes de que el motor confirme)", () => {
    const g = new EditSessionGuard();
    expect(g.holding()).toBe(false);
    g.begin({ row: 3, col: 2 }, 1000);
    expect(g.holding()).toBe(true);
    expect(g.current).toBe("pending");
    g.confirm({ row: 3, col: 2 });
    expect(g.current).toBe("active");
    expect(g.end({ row: 3, col: 2 })).toBe(true);
    expect(g.holding()).toBe(false);
  });
  it("si el motor nunca abre la edición (celda protegida) la sesión vence sola", () => {
    const g = new EditSessionGuard();
    g.begin({ row: 0, col: 0 }, 0);
    expect(g.expire(PENDING_GRACE_MS - 1)).toBe(false);
    expect(g.holding()).toBe(true);
    expect(g.expire(PENDING_GRACE_MS)).toBe(true);
    expect(g.holding()).toBe(false);
  });
  it("una sesión confirmada NO vence por tiempo", () => {
    const g = new EditSessionGuard();
    g.begin({ row: 0, col: 0 }, 0);
    g.confirm({ row: 0, col: 0 });
    expect(g.expire(60_000)).toBe(false);
    expect(g.holding()).toBe(true);
  });
  it("el aviso tardío de fin de la celda ANTERIOR no cierra la sesión de la celda que ya se está escribiendo", () => {
    const g = new EditSessionGuard();
    g.begin({ row: 1, col: 1 }, 0);
    g.confirm({ row: 1, col: 1 });
    // Enter confirma la fila 1 y el usuario ya tipea en la fila 2 antes de que llegue el aviso de la 1
    g.begin({ row: 2, col: 1 }, 10);
    expect(g.end({ row: 1, col: 1 })).toBe(false);
    expect(g.holding()).toBe(true);
    expect(g.editingCell).toEqual({ row: 2, col: 1 });
    expect(g.end({ row: 2, col: 1 })).toBe(true);
  });
  it("end() sin celda cierra siempre", () => {
    const g = new EditSessionGuard();
    g.confirm({ row: 5, col: 0 });
    expect(g.end()).toBe(true);
    expect(g.holding()).toBe(false);
  });
});

describe("estructura de filas", () => {
  it("sameIdOrder detecta altas, bajas y reordenamientos", () => {
    expect(sameIdOrder(rows("a", "b"), rows("a", "b"))).toBe(true);
    expect(sameIdOrder(rows("a", "b"), rows("b", "a"))).toBe(false);
    expect(sameIdOrder(rows("a", "b"), rows("a", "b", "c"))).toBe(false);
    expect(sameIdOrder(rows("a", "b"), rows("a", "x"))).toBe(false);
  });
  it("relocateActiveRow sigue al registro cuando la recarga movió las filas", () => {
    expect(relocateActiveRow(rows("a", "b", "c"), 1, "b")).toBeNull();
    expect(relocateActiveRow(rows("n", "a", "b", "c"), 1, "b")).toBe(2);
    expect(relocateActiveRow(rows("a", "c"), 1, "b")).toBeNull();
    expect(relocateActiveRow(rows("a", "b"), 0, null)).toBeNull();
  });
});
