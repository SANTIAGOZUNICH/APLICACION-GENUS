import { describe, expect, it } from "vitest";
import { isBlankMatrix, parseHtmlTable, parseTsv, serializeTsv } from "./clipboard-tsv";

describe("serializeTsv (copiar hacia Sheets / Excel)", () => {
  it("filas con \\n y columnas con tabulador, sin salto final", () => {
    expect(serializeTsv([["a", "b"], ["c", "d"]])).toBe("a\tb\nc\td");
  });
  it("celdas con tab, salto de línea o comillas van entre comillas", () => {
    expect(serializeTsv([["uno\ndos", 'di "hola"', "a\tb", "x"]])).toBe('"uno\ndos"\t"di ""hola"""\t"a\tb"\tx');
  });
});

describe("parseTsv (pegar desde Sheets / Excel)", () => {
  it("matriz simple, \\r\\n de Windows y salto final de Excel", () => {
    expect(parseTsv("a\tb\r\nc\td\r\n")).toEqual([["a", "b"], ["c", "d"]]);
    expect(parseTsv("a\tb\nc\td\n")).toEqual([["a", "b"], ["c", "d"]]);
    expect(parseTsv("a\tb\rc\td")).toEqual([["a", "b"], ["c", "d"]]);
  });
  it("una sola celda y texto vacío", () => {
    expect(parseTsv("hola")).toEqual([["hola"]]);
    expect(parseTsv("")).toEqual([[""]]);
    expect(parseTsv("hola\n")).toEqual([["hola"]]);
  });
  it("celda entre comillas con salto de línea, tabulador y comillas dobles", () => {
    expect(parseTsv('"uno\ndos"\t"di ""hola"""\tx\n"a\tb"\ty\tz')).toEqual([["uno\ndos", 'di "hola"', "x"], ["a\tb", "y", "z"]]);
    expect(parseTsv('"uno\r\ndos"\tx')).toEqual([["uno\r\ndos", "x"]]);
  });
  it("una comilla en medio de un texto es un carácter común", () => {
    expect(parseTsv('5" de largo\tx')).toEqual([['5" de largo', "x"]]);
    expect(parseTsv('"sin cierre\tx')).toEqual([['"sin cierre\tx']]);
  });
  it("celdas vacías y filas de distinto largo se rellenan (matriz rectangular)", () => {
    expect(parseTsv("a\t\tc\nd")).toEqual([["a", "", "c"], ["d", "", ""]]);
    expect(parseTsv("\t\n")).toEqual([["", ""]]);
  });
  it("ida y vuelta: lo copiado se pega idéntico", () => {
    const m = [["1", 'a "b"', "x\ny"], ["", "t\tu", "z"]];
    expect(parseTsv(serializeTsv(m))).toEqual(m);
  });
  it("50 × 5 grande", () => {
    const m = Array.from({ length: 50 }, (_, r) => Array.from({ length: 5 }, (_, c) => `${r}-${c}`));
    expect(parseTsv(serializeTsv(m) + "\r\n")).toEqual(m);
  });
});

describe("parseHtmlTable (si no hay texto plano)", () => {
  it("lee celdas, <br> y entidades", () => {
    const html = "<meta><table><tr><td>a&amp;b</td><td>uno<br/>dos</td></tr><tr><td>3</td><th>x</th></tr></table>";
    expect(parseHtmlTable(html)).toEqual([["a&b", "uno\ndos"], ["3", "x"]]);
    expect(parseHtmlTable("<p>nada</p>")).toBeNull();
  });
  it("isBlankMatrix", () => {
    expect(isBlankMatrix([["", ""]])).toBe(true);
    expect(isBlankMatrix([["", "x"]])).toBe(false);
  });
});
