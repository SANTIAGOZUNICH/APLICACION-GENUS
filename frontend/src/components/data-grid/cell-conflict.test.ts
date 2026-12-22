import { describe, expect, it } from "vitest";
import { describeConflicts, reverseForUndo, sameCellValue, splitByExpected } from "./cell-conflict";

const ch = (rowId: string, columnKey: string, oldValue: string, newValue: string) => ({ rowId, columnKey, oldValue, newValue, rowLabel: `L-${rowId}`, columnTitle: columnKey });

describe("splitByExpected", () => {
  const data: Record<string, string> = { "r1|a": "1", "r2|a": "9", "r3|a": "3" };
  const cur = (r: string, c: string) => data[`${r}|${c}`] ?? null;
  const kind = () => "number" as const;
  const text = () => "text" as const;

  it("deja pasar lo que coincide con el valor esperado y frena lo que cambió otra persona", () => {
    const { ok, conflicts } = splitByExpected([ch("r1", "a", "1", "x"), ch("r2", "a", "2", "x"), ch("r3", "a", " 3 ", "x")], cur, kind);
    expect(ok.map((c) => c.rowId)).toEqual(["r1", "r3"]);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]!.current).toBe("9");
  });
  it("la celda ya dice lo que se quiere guardar (reintento con respuesta perdida): no es conflicto", () => {
    // r2 ya dice 9; el cambio esperaba 2 y quiere dejar 9
    const { ok, conflicts } = splitByExpected([ch("r2", "a", "2", "9")], cur, kind);
    expect(ok).toHaveLength(1);
    expect(conflicts).toHaveLength(0);
  });
  it("fila ausente de la lista visible (recarga en curso): no es conflicto, el servidor decide", () => {
    const { ok, conflicts } = splitByExpected([ch("zz", "a", "1", "2")], cur, kind);
    expect(ok).toHaveLength(1);
    expect(conflicts).toHaveLength(0);
  });
  it("tolera la lista que aún no refleja nuestro guardado anterior", () => {
    const own = new Map([["r1\u0000a", { oldValue: "1", newValue: "5" }]]);
    // la hoja todavía dice 1; el segundo cambio espera 5 (lo que escribimos nosotros)
    expect(splitByExpected([ch("r1", "a", "5", "7")], cur, kind, own).ok).toHaveLength(1);
    // pero si lo que esperaba el cambio NO es lo nuestro, es conflicto
    expect(splitByExpected([ch("r1", "a", "6", "7")], cur, kind, own).conflicts).toHaveLength(1);
  });
  it("editar encima de lo propio nunca es conflicto aunque la lista vaya atrás o adelante (h → vacío, 9 → vacío)", () => {
    const own = new Map([["r1\u0000a", { oldValue: "", newValue: "h" }]]);
    // lista atrasada ("1"), distinta de lo esperado y de lo anterior propio: igual pasa porque el cambio parte de lo que guardamos
    expect(splitByExpected([ch("r1", "a", "h", "")], cur, kind, own).ok).toHaveLength(1);
  });
  it("texto/fecha/casilla: gana la última edición, sin comparar con la lista (borrar una letra no da 409)", () => {
    // la lista dice "9", el usuario veía "h" y borra: se envía igual
    expect(splitByExpected([ch("r2", "a", "h", "")], cur, text).ok).toHaveLength(1);
    expect(splitByExpected([ch("r2", "a", "h", "")], cur, () => "date").conflicts).toHaveLength(0);
  });
  it("casillas: compara por verdad", () => {
    expect(sameCellValue("Sí", "TRUE", "bool")).toBe(true);
    expect(sameCellValue("FALSE", "x", "bool")).toBe(false);
  });
});

describe("reverseForUndo", () => {
  it("invierte y espera lo que la hoja muestra tras guardar (normalización del servidor)", () => {
    const saved = [ch("r1", "a", "1", "12.5")];
    const [rev] = reverseForUndo(saved, () => "12,5");
    expect(rev).toMatchObject({ oldValue: "12,5", newValue: "1" });
  });
  it("si la lista no se refrescó, espera lo enviado", () => {
    const [rev] = reverseForUndo([ch("r1", "a", "1", "2")], () => "1");
    expect(rev).toMatchObject({ oldValue: "2", newValue: "1" });
  });
});
