/**
 * Portapapeles tipo planilla (TSV) — lógica PURA, sin React ni DOM.
 *
 * Google Sheets / Excel intercambian rangos como texto separado por tabuladores (filas separadas por salto de línea). Las
 * celdas que contienen tabulador, salto de línea o comillas viajan entre comillas dobles (con `""` para una comilla).
 * Este módulo serializa (copiar) y parsea (pegar) ese formato sin perder saltos de línea dentro de una celda y tolerando
 * `\r\n` (Windows/Excel), `\n` y `\r`.
 */

/** Matriz de texto: filas × columnas. */
export type Matrix = string[][];

const NEEDS_QUOTES = /[\t\r\n"]/;

/** Celda → texto TSV (entre comillas si hace falta). */
export function serializeCell(value: string): string {
  return NEEDS_QUOTES.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** Matriz → TSV como lo escribe Google Sheets (sin salto de línea final). */
export function serializeTsv(matrix: Matrix): string {
  return matrix.map((row) => row.map(serializeCell).join("\t")).join("\n");
}

/**
 * TSV → matriz. Reglas:
 *  - una celda que EMPIEZA con `"` es «entre comillas» hasta la comilla de cierre que va seguida de tab / salto / fin
 *    (`""` dentro = una comilla); dentro puede haber tabuladores y saltos de línea;
 *  - una comilla en medio de una celda sin comillas es un carácter común;
 *  - un único salto de línea final (que Excel agrega siempre) no genera una fila vacía;
 *  - las filas pueden tener distinto largo: se completan con "" hasta el ancho máximo (matriz rectangular).
 */
export function parseTsv(text: string): Matrix {
  const src = text ?? "";
  if (src === "") return [[""]];
  const rows: string[][] = [];
  let row: string[] = [];
  let i = 0;
  const n = src.length;
  let field = "";
  const pushField = () => {
    row.push(field);
    field = "";
  };
  const pushRow = () => {
    pushField();
    rows.push(row);
    row = [];
  };
  while (i < n) {
    const ch = src[i]!;
    // campo entre comillas (solo si la comilla abre el campo)
    if (ch === '"' && field === "" && isFieldStart(src, i)) {
      let j = i + 1;
      let value = "";
      let closed = false;
      while (j < n) {
        const c = src[j]!;
        if (c === '"') {
          if (src[j + 1] === '"') {
            value += '"';
            j += 2;
            continue;
          }
          const after = src[j + 1];
          if (after === undefined || after === "\t" || after === "\n" || after === "\r") {
            closed = true;
            j += 1;
            break;
          }
          // comilla suelta dentro del campo: se conserva
          value += '"';
          j += 1;
          continue;
        }
        value += c;
        j += 1;
      }
      if (!closed) {
        // sin cierre: se trata como texto común (la comilla inicial se conserva)
        field = src.slice(i, j);
        i = j;
        continue;
      }
      field = value;
      i = j;
      continue;
    }
    if (ch === "\t") {
      pushField();
      i += 1;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && src[i + 1] === "\n") i += 1;
      i += 1;
      // un salto de línea final no abre una fila nueva
      if (i >= n) {
        pushRow();
        return finish(rows);
      }
      pushRow();
      continue;
    }
    field += ch;
    i += 1;
  }
  pushRow();
  return finish(rows);
}

/** ¿La comilla en `i` abre un campo (está al inicio de la línea o justo después de un tabulador)? */
function isFieldStart(src: string, i: number): boolean {
  if (i === 0) return true;
  const prev = src[i - 1];
  return prev === "\t" || prev === "\n" || prev === "\r";
}

function finish(rows: string[][]): Matrix {
  const width = rows.reduce((m, r) => Math.max(m, r.length), 0);
  return rows.map((r) => (r.length < width ? [...r, ...Array.from({ length: width - r.length }, () => "")] : r));
}

/** ¿La matriz es un único valor (1×1)? */
export const isSingleValue = (m: Matrix): boolean => m.length === 1 && m[0]!.length === 1;

/** ¿Está vacía (sin texto en ninguna celda)? */
export const isBlankMatrix = (m: Matrix): boolean => m.every((r) => r.every((c) => c === ""));

const HTML_ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#039;": "'", "&#39;": "'", "&nbsp;": " " };
const decodeEntities = (s: string): string =>
  s
    .replace(/&(amp|lt|gt|quot|nbsp|#0?39);/g, (m) => HTML_ENTITIES[m] ?? m)
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)));

/**
 * Tabla HTML (lo que ponen Sheets/Excel/Word como `text/html`) → matriz. Se usa SOLO si el portapapeles no trae
 * `text/plain`. Sin DOM: lee `<tr>`/`<td>`/`<th>`, `<br>` = salto de línea dentro de la celda.
 */
export function parseHtmlTable(html: string): Matrix | null {
  const table = /<table[\s\S]*?<\/table>/i.exec(html ?? "");
  if (!table) return null;
  const rows: string[][] = [];
  for (const tr of table[0].match(/<tr[\s\S]*?<\/tr>/gi) ?? []) {
    const cells: string[] = [];
    for (const td of tr.match(/<t[dh][\s\S]*?<\/t[dh]>/gi) ?? []) {
      const inner = td.replace(/^<t[dh][^>]*>/i, "").replace(/<\/t[dh]>$/i, "");
      const text = decodeEntities(
        inner
          .replace(/<br\s*\/?>/gi, "\n")
          .replace(/<\/(p|div)>/gi, "\n")
          .replace(/<[^>]+>/g, "")
      ).replace(/\n+$/, "");
      cells.push(text);
    }
    rows.push(cells);
  }
  return rows.length ? finish(rows) : null;
}
