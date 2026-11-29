import { describe, expect, it } from "vitest";
import { coerceForKind, parseLooseDate, parseLooseNumber } from "./cell-coerce";

describe("números (coma o punto decimal, miles)", () => {
  it.each([
    ["1.234,5", 1234.5],
    ["1,234.5", 1234.5],
    ["12,5", 12.5],
    ["12.5", 12.5],
    ["1.234", 1234],
    ["1.234.567", 1234567],
    ["1,234,567.89", 1234567.89],
    ["-3", -3],
    ["(12)", -12],
    ["$ 1.250,00", 1250],
    ["USD 10", 10],
    ["50%", 50],
    ["0,5", 0.5],
    ["26582", 26582],
  ])("%s → %s", (raw, n) => expect(parseLooseNumber(raw)).toBe(n));
  it.each(["abc", "1.2.3", "12a", "", "-", "1,23,4", "1.23.456"])("%s no es número", (raw) => expect(parseLooseNumber(raw)).toBeNull());
  it("columna numérica: formato de planilla (coma, sin miles); lo que no es número se conserva", () => {
    expect(coerceForKind("1.234,5", "number").value).toBe("1234,5");
    expect(coerceForKind("12.5", "number").value).toBe("12,5");
    expect(coerceForKind(" 7 ", "number").value).toBe("7");
    expect(coerceForKind("n/a", "number").value).toBe("n/a");
    expect(coerceForKind("", "number").value).toBe("");
  });
});

describe("fechas (dd/mm/aaaa e ISO, con hora)", () => {
  it.each([
    ["29/11/2026", "29/11/2026"],
    ["2026-11-29", "29/11/2026"],
    ["1/9/2026", "01/09/2026"],
    ["1/9/28", "01/09/2028"],
    ["29-11-2026", "29/11/2026"],
    ["29/11/2026 10:30", "29/11/2026"],
    ["2026-11-29T10:00:00Z", "29/11/2026"],
    ["2026-11-29 10:00:00", "29/11/2026"],
  ])("%s → %s", (raw, out) => expect(parseLooseDate(raw)).toBe(out));
  it("fecha inexistente o texto → null", () => {
    expect(parseLooseDate("31/02/2026")).toBeNull();
    expect(parseLooseDate("mañana")).toBeNull();
  });
  it("columna de fecha: normaliza; si no se entiende se conserva para que la validación lo rechace", () => {
    expect(coerceForKind("2026-03-05", "date").value).toBe("05/03/2026");
    expect(coerceForKind("hola", "date").value).toBe("hola");
  });
});

describe("texto y casillas", () => {
  it("texto: una sola línea y sin espacios de más; no convierte números", () => {
    expect(coerceForKind("  linea 1\r\nlinea 2 ", "text").value).toBe("linea 1 linea 2");
    expect(coerceForKind("007", "text").value).toBe("007");
    expect(coerceForKind("12/03/2026", "text").value).toBe("12/03/2026");
  });
  it("casilla: TRUE / FALSE", () => {
    expect(coerceForKind("verdadero", "bool").value).toBe("TRUE");
    expect(coerceForKind("0", "bool").value).toBe("FALSE");
    expect(coerceForKind("quizás", "bool").value).toBe("quizás");
  });
});
