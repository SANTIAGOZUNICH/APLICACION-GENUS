import { describe, expect, it } from "vitest";
import { DRAFT_SHEETS, applyCellPatch, isBlankDraft, isDraftSheetResource, mergeImported, missingDraftKeys, sanitizeDraftValues } from "./sheet-drafts";

describe("borradores de Insumos: reglas puras", () => {
  it("hojas con borrador y permisos por módulo", () => {
    expect(Object.keys(DRAFT_SHEETS).sort()).toEqual(["me_ingresos", "me_inventario", "me_salidas", "mp_ingresos", "mp_stock"]);
    expect(isDraftSheetResource("me_ingresos")).toBe(true);
    expect(isDraftSheetResource("mp_compras")).toBe(false);
    expect(DRAFT_SHEETS.me_inventario.module).toBe("me_stock");
  });
  it("sanitiza: solo columnas de la hoja, solo texto, sin vacíos (salvo borrar celda)", () => {
    expect(sanitizeDraftValues("me_ingresos", { "CÓDIGO": "000789", HACK: "x", CANTIDAD: 5, FECHA: "  " })).toEqual({ "CÓDIGO": "000789" });
    expect(sanitizeDraftValues("me_ingresos", { FECHA: "" }, true)).toEqual({ FECHA: "" });
    expect(sanitizeDraftValues("me_ingresos", { "CÓDIGO": "x".repeat(5000) }).CÓDIGO).toHaveLength(1000);
  });
  it("faltantes obligatorios por hoja (ME ingresos: FECHA, CÓDIGO, CANTIDAD)", () => {
    expect(missingDraftKeys("me_ingresos", { "CÓDIGO": "1" })).toEqual(["FECHA", "CANTIDAD"]);
    expect(missingDraftKeys("me_ingresos", { FECHA: "1", "CÓDIGO": "1", CANTIDAD: "1" })).toEqual([]);
    expect(isBlankDraft({})).toBe(true);
  });
  it("cambios por celda con valor esperado: celdas distintas se combinan, la misma celda no se pisa", () => {
    const cur = { A: "1", B: "2" };
    expect(applyCellPatch(cur, { A: "9" }, { A: "1" })).toMatchObject({ values: { A: "9", B: "2" }, conflicts: [], changed: true });
    const c = applyCellPatch(cur, { A: "9", B: "7" }, { A: "0", B: "2" });
    expect(c.values).toEqual({ A: "1", B: "7" });
    expect(c.conflicts).toEqual([{ key: "A", current: "1", attempted: "9" }]);
    expect(applyCellPatch(cur, { A: "1" }, { A: "0" })).toMatchObject({ conflicts: [], changed: false }); // ya tiene ese valor
    expect(applyCellPatch(cur, { B: "" }, { B: "2" }).values).toEqual({ A: "1" });
  });
  it("importar sobre uno existente solo completa lo vacío", () => {
    expect(mergeImported({ A: "srv" }, { A: "local", B: "nuevo" })).toEqual({ values: { A: "srv", B: "nuevo" }, changed: true });
    expect(mergeImported({ A: "srv" }, { A: "local" }).changed).toBe(false);
  });
});
