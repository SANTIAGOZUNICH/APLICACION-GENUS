import { describe, expect, it } from "vitest";
import { planSheetAction } from "./sheet-action";

type C = { rowId: string; columnKey: string; reason?: string };
const c = (rowId: string, columnKey: string): C => ({ rowId, columnKey });
const base = { isStockFill: (x: C) => x.columnKey === "kg", needsReason: (x: C) => x.columnKey === "lote", isSensitive: (x: C) => x.columnKey === "prod", autoReason: "Autocompletar" };

describe("planSheetAction", () => {
  it("todo normal: se guarda directo", () => {
    expect(planSheetAction([c("1", "obs"), c("2", "obs")], base).mode).toBe("direct");
  });
  it("mezcla normales + con motivo: UNA confirmación con TODAS las celdas; el motivo solo en las que lo piden", () => {
    const p = planSheetAction([c("1", "obs"), c("2", "lote"), c("3", "lote")], base);
    expect(p.mode).toBe("confirm");
    if (p.mode !== "confirm") return;
    expect(p.changes).toHaveLength(3);
    expect([...p.reasonKeys].sort()).toEqual(["2|lote", "3|lote"]);
    expect(p.plain).toHaveLength(1);
  });
  it("relleno de stock + normales + con motivo: el relleno lleva el motivo automático y entra en el MISMO lote", () => {
    const p = planSheetAction([c("1", "obs"), c("2", "kg"), c("3", "lote")], base);
    if (p.mode !== "confirm") throw new Error("debía confirmar");
    expect(p.changes.find((x) => x.columnKey === "kg")?.reason).toBe("Autocompletar");
    expect(p.changes.find((x) => x.columnKey === "obs")?.reason).toBeUndefined();
    expect(p.reasonKeys.has("2|kg")).toBe(false);
    expect(p.changes).toHaveLength(3);
  });
  it("sin motivo automático el relleno de stock no se trata aparte", () => {
    expect(planSheetAction([c("1", "kg")], { ...base, autoReason: undefined }).mode).toBe("direct");
  });
  it("una columna sensible pide confirmación aunque nada exija motivo", () => {
    const p = planSheetAction([c("1", "prod"), c("1", "obs")], base);
    expect(p.mode).toBe("confirm");
    if (p.mode === "confirm") expect(p.reasonKeys.size).toBe(0);
  });
});
