/**
 * Plan de pegado «como Google Sheets» — lógica PURA.
 *
 * Dado lo copiado (matriz), la selección destino y el tamaño de la hoja, calcula QUÉ celda recibe QUÉ valor:
 *  - un único valor sobre un rango seleccionado → se replica en todo el rango;
 *  - un bloque sobre un rango que es múltiplo exacto del bloque → se repite en mosaico;
 *  - cualquier otro caso → el bloque se pega desde la celda superior izquierda de la selección;
 *  - lo que no entra en la hoja (más filas o columnas que las existentes) se recorta y se informa cuánto.
 * No decide permisos ni tipos: eso lo hace quien aplica el plan (celdas protegidas, validación, coerción).
 */
import type { Matrix } from "./clipboard-tsv";

export interface PasteRect {
  min: { row: number; col: number };
  max: { row: number; col: number };
}
export interface PasteWrite {
  row: number;
  col: number;
  value: string;
}
export interface PastePlan {
  writes: PasteWrite[];
  mode: "single" | "tile" | "block";
  /** Filas / columnas del origen que no entraron en la hoja. */
  clippedRows: number;
  clippedCols: number;
  /** Rango realmente cubierto por el pegado (para seleccionarlo después, como Sheets). */
  covered: PasteRect;
}

export function planPaste(matrix: Matrix, selection: PasteRect, grid: { rows: number; cols: number }): PastePlan | null {
  const srcRows = matrix.length;
  const srcCols = matrix.reduce((m, r) => Math.max(m, r.length), 0);
  if (srcRows === 0 || srcCols === 0 || grid.rows <= 0 || grid.cols <= 0) return null;
  const selRows = selection.max.row - selection.min.row + 1;
  const selCols = selection.max.col - selection.min.col + 1;
  const at = (r: number, c: number) => matrix[r % srcRows]?.[c % srcCols] ?? "";

  let mode: PastePlan["mode"] = "block";
  let outRows = srcRows;
  let outCols = srcCols;
  if (srcRows === 1 && srcCols === 1 && (selRows > 1 || selCols > 1)) {
    mode = "single";
    outRows = selRows;
    outCols = selCols;
  } else if ((selRows > srcRows || selCols > srcCols) && selRows % srcRows === 0 && selCols % srcCols === 0) {
    mode = "tile";
    outRows = selRows;
    outCols = selCols;
  }

  const r0 = selection.min.row;
  const c0 = selection.min.col;
  const lastRow = Math.min(grid.rows - 1, r0 + outRows - 1);
  const lastCol = Math.min(grid.cols - 1, c0 + outCols - 1);
  const writes: PasteWrite[] = [];
  for (let r = r0; r <= lastRow; r += 1) {
    for (let c = c0; c <= lastCol; c += 1) writes.push({ row: r, col: c, value: at(r - r0, c - c0) });
  }
  if (writes.length === 0) return null;
  return {
    writes,
    mode,
    clippedRows: Math.max(0, r0 + outRows - 1 - lastRow),
    clippedCols: Math.max(0, c0 + outCols - 1 - lastCol),
    covered: { min: { row: r0, col: c0 }, max: { row: lastRow, col: lastCol } },
  };
}
