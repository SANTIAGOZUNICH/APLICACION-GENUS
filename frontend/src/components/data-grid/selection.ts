/**
 * Lógica pura de selección y navegación de la grilla (sin React ni DOM): testeable con Vitest.
 * Replica lo que hace Google Sheets con Ctrl+flechas, con la esquina móvil de un rango y con Shift+Enter.
 */

export interface GridCell {
  row: number;
  col: number;
}
export interface GridRange {
  min: GridCell;
  max: GridCell;
}
export type NavDir = "up" | "down" | "left" | "right";

const STEP: Record<NavDir, GridCell> = {
  up: { row: -1, col: 0 },
  down: { row: 1, col: 0 },
  left: { row: 0, col: -1 },
  right: { row: 0, col: 1 },
};

/**
 * Ctrl+flecha como en Google Sheets:
 * - desde una celda con dato cuya vecina también tiene dato → salta al ÚLTIMO dato de ese bloque contiguo;
 * - desde una celda vacía, o con dato pero vecina vacía → salta al PRIMER dato siguiente en esa dirección;
 * - si no hay más datos → va al borde de la tabla;
 * - ya en el borde → se queda.
 */
export function jumpToEdge(
  from: GridCell,
  dir: NavDir,
  isEmpty: (row: number, col: number) => boolean,
  rowCount: number,
  colCount: number
): GridCell {
  const s = STEP[dir];
  const inBounds = (c: GridCell) => c.row >= 0 && c.row < rowCount && c.col >= 0 && c.col < colCount;
  const move = (c: GridCell): GridCell => ({ row: c.row + s.row, col: c.col + s.col });
  if (!inBounds(from)) return from;
  const next = move(from);
  if (!inBounds(next)) return from;
  let pos = next;
  if (!isEmpty(from.row, from.col) && !isEmpty(next.row, next.col)) {
    // dentro de un bloque: avanzar hasta el último dato contiguo
    for (;;) {
      const n = move(pos);
      if (!inBounds(n) || isEmpty(n.row, n.col)) return pos;
      pos = n;
    }
  }
  // vacía (o fin de bloque): buscar el próximo dato; si no hay, el borde
  for (;;) {
    if (!isEmpty(pos.row, pos.col)) return pos;
    const n = move(pos);
    if (!inBounds(n)) return pos;
    pos = n;
  }
}

/** Esquina «móvil» de un rango: la opuesta a la celda activa (la que extienden Shift+flechas / Shift+Ctrl+flechas). */
export function movingCorner(active: GridCell, range: GridRange | null): GridCell {
  if (!range) return active;
  return {
    row: active.row === range.min.row ? range.max.row : range.min.row,
    col: active.col === range.min.col ? range.max.col : range.min.col,
  };
}

export const clampCell = (c: GridCell, rowCount: number, colCount: number): GridCell => ({
  row: Math.max(0, Math.min(rowCount - 1, c.row)),
  col: Math.max(0, Math.min(colCount - 1, c.col)),
});

/** Rango normalizado (min ≤ max) entre dos celdas. */
export function rangeBetween(a: GridCell, b: GridCell): GridRange {
  return {
    min: { row: Math.min(a.row, b.row), col: Math.min(a.col, b.col) },
    max: { row: Math.max(a.row, b.row), col: Math.max(a.col, b.col) },
  };
}
