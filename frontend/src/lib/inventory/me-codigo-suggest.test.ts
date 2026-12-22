import { describe, expect, it } from "vitest";
import { matchMeCodigo, type MeCodigoOption } from "@/lib/inventory/me-codigo-suggest";

const o = (id: string, codigo: string, descripcion: string, cliente: string, stock = 10): MeCodigoOption => ({ id, codigo, descripcion, cliente, stockActual: stock, unidad: "u" });
const LIST = [
  o("1", "ENV-001", "Envase 30 ml", "Cliente A", 5000),
  o("2", "ENV-0010", "Envase 50 ml", "Cliente B"),
  o("3", "ENV-002", "Envase 100 ml", "Cliente B"),
  o("4", "0045", "Tapa blanca", "Cliente A"),
  o("5", "DUP-1", "Caja chica", "Cliente A"),
  o("6", "DUP-1", "Caja chica (otra)", "Cliente B"),
];

describe("matchMeCodigo", () => {
  it("exacto único: lo reconoce, ignora espacios y mayúsculas", () => {
    expect(matchMeCodigo(LIST, "  env-001 ", "").exact?.id).toBe("1");
    expect(matchMeCodigo(LIST, "ENV-001", "Cliente B").suggestions).toEqual([]);
  });
  it("conserva ceros iniciales y guiones: '45' NO es '0045'", () => {
    expect(matchMeCodigo(LIST, "0045", "").exact?.id).toBe("4");
    expect(matchMeCodigo(LIST, "45", "").exact).toBeNull();
    expect(matchMeCodigo(LIST, "ENV001", "").exact).toBeNull();
  });
  it("incompleto/incorrecto: sugiere sin autoseleccionar", () => {
    const m = matchMeCodigo(LIST, "ENV-00", "");
    expect(m.exact).toBeNull();
    expect(m.suggestions.map((x) => x.id)).toEqual(["1", "2", "3"]);
  });
  it("busca por descripción y por cliente; prioriza el cliente de la OA", () => {
    expect(matchMeCodigo(LIST, "tapa", "").suggestions.map((x) => x.id)).toEqual(["4"]);
    const prio = matchMeCodigo(LIST, "ENV-00", "Cliente B").suggestions.map((x) => x.id);
    expect(prio.slice(0, 2).sort()).toEqual(["2", "3"]);
    expect(prio[2]).toBe("1");
  });
  it("código repetido: ambiguo, exige elegir", () => {
    const m = matchMeCodigo(LIST, "dup-1", "");
    expect(m.exact).toBeNull();
    expect(m.ambiguous.map((x) => x.id)).toEqual(["5", "6"]);
  });
  it("vacío o sin resultados: nada", () => {
    expect(matchMeCodigo(LIST, "   ", "")).toEqual({ exact: null, ambiguous: [], suggestions: [] });
    expect(matchMeCodigo(LIST, "ZZZ", "").suggestions).toEqual([]);
  });
});
