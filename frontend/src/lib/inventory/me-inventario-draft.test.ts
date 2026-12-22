import { describe, expect, it } from "vitest";
import { ME_INVENTARIO_DRAFT_CREATE_KEYS, ME_INVENTARIO_DRAFT_REQUIRED_KEYS, meInventarioPayloadFromDraft } from "./me-draft-rows";

describe("alta directa en Inventario ME (fila en blanco)", () => {
  it("solo el CÓDIGO es obligatorio y CANTIDAD TOTAL es una columna de la fila", () => {
    expect(ME_INVENTARIO_DRAFT_REQUIRED_KEYS).toEqual(["CÓDIGO"]);
    expect(ME_INVENTARIO_DRAFT_CREATE_KEYS).toContain("CANTIDAD TOTAL");
  });
  it("sin descripción toma el código y sin cantidad arranca en 0", () => {
    const r = meInventarioPayloadFromDraft("id", { "CÓDIGO": "ENV-001" });
    expect(r.ok && r.payload).toMatchObject({ codigo: "ENV-001", descripcion: "ENV-001", stockInicial: 0 });
  });
  it("CANTIDAD TOTAL es el stock final deseado (stockInicial)", () => {
    const r = meInventarioPayloadFromDraft("id", { "CÓDIGO": "ENV-001", INSUMO: "Envase 30 ml", "CANTIDAD TOTAL": "5000", "UBICACIÓN": "B02" });
    expect(r.ok && r.payload).toMatchObject({ descripcion: "Envase 30 ml", stockInicial: 5000, ubicacion: "B02" });
  });
  it("rechaza cantidades negativas o inválidas y código vacío", () => {
    expect(meInventarioPayloadFromDraft("id", { "CÓDIGO": "A", "CANTIDAD TOTAL": "-3" }).ok).toBe(false);
    expect(meInventarioPayloadFromDraft("id", { "CÓDIGO": "A", "CANTIDAD TOTAL": "abc" }).ok).toBe(false);
    expect(meInventarioPayloadFromDraft("id", { INSUMO: "x" }).ok).toBe(false);
  });
});
