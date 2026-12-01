import { describe, expect, it } from "vitest";
import { buildCellsCommitResult, isPermanentCellCode, isPermanentHttpStatus } from "./sheet-commit-result";

const colOf = (f: string) => `COL-${f}`;

describe("clasificación de errores de guardado (reintentar solo lo transitorio)", () => {
  it("códigos por celda: validación, protegida, duplicado e inexistente son permanentes; conflicto de versión se re-sincroniza", () => {
    for (const c of ["PROTECTED", "INVALID", "DUPLICATE", "NOT_FOUND"]) expect(isPermanentCellCode(c)).toBe(true);
    expect(isPermanentCellCode("CONFLICT")).toBe(false);
    expect(isPermanentCellCode(undefined)).toBe(false);
  });

  it("HTTP: 4xx es rechazo salvo 408/409/425/429; 0, 5xx y sin estado son transitorios", () => {
    for (const s of [400, 401, 403, 404, 422]) expect(isPermanentHttpStatus(s)).toBe(true);
    for (const s of [408, 409, 425, 429, 500, 502, 503, 504, 0, undefined]) expect(isPermanentHttpStatus(s)).toBe(false);
  });

  it("todo bien → ok", () => {
    expect(buildCellsCommitResult([{ id: "a", field: "cliente" }], colOf, { ok: true, results: [{ ok: true }] })).toEqual({ ok: true });
  });

  it("celda protegida (ingreso anulado) → permanente, con la fila y columna", () => {
    const r = buildCellsCommitResult([{ id: "a", field: "cliente" }], colOf, { ok: false, results: [{ ok: false, code: "PROTECTED", message: "Ingreso anulado" }], error: "Ingreso anulado", status: 403 });
    expect(r.ok).toBe(false);
    expect(r.failures).toEqual([{ rowId: "a", columnKey: "COL-cliente", message: "Ingreso anulado", permanent: true }]);
  });

  it("conflicto de versión (409 por celda) NO es permanente: Reintentar re-sincroniza", () => {
    const r = buildCellsCommitResult([{ id: "a", field: "cliente" }], colOf, { ok: false, results: [{ ok: false, code: "CONFLICT", message: "Otro usuario" }], status: 409 });
    expect(r.failures?.[0]?.permanent).toBe(false);
  });

  it("sin resultados por celda: 5xx / red = transitorio; 4xx = permanente", () => {
    expect(buildCellsCommitResult([{ id: "a", field: "x" }], colOf, { ok: false, results: [], error: "boom", status: 503 }).permanent).toBe(false);
    expect(buildCellsCommitResult([{ id: "a", field: "x" }], colOf, { ok: false, results: [], error: "no", status: 403 }).permanent).toBe(true);
  });

  it("una columna que no se envía nunca se muestra como guardada", () => {
    const r = buildCellsCommitResult([], colOf, { ok: true, results: [] }, [{ rowId: "a", columnKey: "CALCULADA" }]);
    expect(r.ok).toBe(false);
    expect(r.failures?.[0]).toMatchObject({ rowId: "a", columnKey: "CALCULADA", permanent: true });
  });
});
