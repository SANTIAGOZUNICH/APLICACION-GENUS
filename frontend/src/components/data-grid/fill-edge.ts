/**
 * Rellenar abajo (Ctrl+D) / a la derecha (Ctrl+R) — lógica PURA, como Google Sheets:
 *  - con varias filas (columnas) seleccionadas, la primera fila (columna) se copia a las demás;
 *  - con una sola, se copia la celda de arriba (de la izquierda).
 */
export interface EdgeRange {
  min: { row: number; col: number };
  max: { row: number; col: number };
}
export interface EdgeWrite {
  row: number;
  col: number;
  value: string;
}

export function planEdgeFill(range: EdgeRange, dir: "down" | "right", valueAt: (row: number, col: number) => string, size: { rows: number; cols: number }): EdgeWrite[] {
  const writes: EdgeWrite[] = [];
  if (dir === "down") {
    const multi = range.max.row > range.min.row;
    const srcRow = multi ? range.min.row : range.min.row - 1;
    if (srcRow < 0 || srcRow >= size.rows) return writes;
    for (let c = range.min.col; c <= range.max.col; c += 1) {
      const value = valueAt(srcRow, c);
      for (let r = multi ? range.min.row + 1 : range.min.row; r <= range.max.row; r += 1) writes.push({ row: r, col: c, value });
    }
  } else {
    const multi = range.max.col > range.min.col;
    const srcCol = multi ? range.min.col : range.min.col - 1;
    if (srcCol < 0 || srcCol >= size.cols) return writes;
    for (let r = range.min.row; r <= range.max.row; r += 1) {
      const value = valueAt(r, srcCol);
      for (let c = multi ? range.min.col + 1 : range.min.col; c <= range.max.col; c += 1) writes.push({ row: r, col: c, value });
    }
  }
  return writes;
}
