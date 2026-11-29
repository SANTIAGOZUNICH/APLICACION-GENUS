/**
 * Buscar y reemplazar — lógica PURA.
 *
 * Recorre las celdas en orden de lectura (filas, luego columnas), dentro de un alcance (toda la tabla, una columna o un
 * rango seleccionado). Las coincidencias se resaltan en cualquier celda; el reemplazo solo escribe en celdas editables:
 * las protegidas / solo lectura / de columnas gestionadas por el servidor se cuentan aparte y las calculadas (`noFill`)
 * también. Todo el reemplazo masivo viaja como UN lote (lo arma quien llama con `diffs`).
 */
export interface FindCell {
  row: number;
  col: number;
  rowId: string;
  columnKey: string;
  value: string;
  /** Motivo de protección (null = editable). */
  protectedReason: string | null;
  /** Columna calculada: no se reemplaza. */
  noFill: boolean;
  /** Registro real (las filas en blanco del final no se tocan). */
  real: boolean;
}

export interface FindScope {
  /** Rango de celdas; ausente = toda la tabla. */
  range?: { min: { row: number; col: number }; max: { row: number; col: number } };
  /** Columna; ausente = todas. */
  columnKey?: string;
}

export interface FindOptions {
  needle: string;
  matchCase: boolean;
  /** La celda entera debe ser igual a lo buscado. */
  wholeCell: boolean;
}

export interface FindMatch {
  row: number;
  col: number;
  rowId: string;
  columnKey: string;
  /** Cantidad de apariciones dentro de la celda. */
  occurrences: number;
}

export interface ReplaceDiff {
  rowId: string;
  columnKey: string;
  oldValue: string;
  newValue: string;
}

export interface ReplacePlan {
  diffs: ReplaceDiff[];
  rows: number;
  /** Coincidencias en celdas que NO se pueden tocar. */
  blockedProtected: number;
  blockedCalculated: number;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function matcher(opts: FindOptions): RegExp | null {
  if (!opts.needle) return null;
  const body = escapeRe(opts.needle);
  return new RegExp(opts.wholeCell ? `^${body}$` : body, opts.matchCase ? "g" : "gi");
}

function inScope(cell: FindCell, scope: FindScope): boolean {
  if (scope.columnKey && cell.columnKey !== scope.columnKey) return false;
  const r = scope.range;
  if (!r) return true;
  return cell.row >= r.min.row && cell.row <= r.max.row && cell.col >= r.min.col && cell.col <= r.max.col;
}

/** Coincidencias en orden de lectura. Las celdas llegan ya ordenadas por fila y columna. */
export function findMatches(cells: FindCell[], opts: FindOptions, scope: FindScope = {}): FindMatch[] {
  const re = matcher(opts);
  if (!re) return [];
  const out: FindMatch[] = [];
  for (const cell of cells) {
    if (!inScope(cell, scope)) continue;
    const text = opts.wholeCell ? cell.value.trim() : cell.value;
    re.lastIndex = 0;
    const found = text.match(re);
    if (found && found.length > 0) out.push({ row: cell.row, col: cell.col, rowId: cell.rowId, columnKey: cell.columnKey, occurrences: found.length });
  }
  return out;
}

function replaceIn(value: string, opts: FindOptions, replacement: string): string {
  const re = matcher(opts);
  if (!re) return value;
  return (opts.wholeCell ? value.trim() : value).replace(re, () => replacement).trim();
}

/** Qué se escribiría si se reemplaza todo (o solo `only`): las celdas editables con coincidencia. */
export function planReplace(cells: FindCell[], opts: FindOptions, replacement: string, scope: FindScope = {}, only?: { rowId: string; columnKey: string }): ReplacePlan {
  const re = matcher(opts);
  const plan: ReplacePlan = { diffs: [], rows: 0, blockedProtected: 0, blockedCalculated: 0 };
  if (!re) return plan;
  const rowSet = new Set<string>();
  for (const cell of cells) {
    if (!inScope(cell, scope) || !cell.real) continue;
    if (only && (cell.rowId !== only.rowId || cell.columnKey !== only.columnKey)) continue;
    const text = opts.wholeCell ? cell.value.trim() : cell.value;
    re.lastIndex = 0;
    if (!re.test(text)) continue;
    if (cell.protectedReason) {
      plan.blockedProtected += 1;
      continue;
    }
    if (cell.noFill) {
      plan.blockedCalculated += 1;
      continue;
    }
    const next = replaceIn(cell.value, opts, replacement);
    if (next === cell.value.trim()) continue;
    plan.diffs.push({ rowId: cell.rowId, columnKey: cell.columnKey, oldValue: cell.value, newValue: next });
    rowSet.add(cell.rowId);
  }
  plan.rows = rowSet.size;
  return plan;
}

/** Siguiente/anterior coincidencia, circular. `index` = posición actual en `matches` (-1 = ninguna). */
export function stepMatch(index: number, count: number, dir: 1 | -1): number {
  if (count <= 0) return -1;
  if (index < 0) return dir === 1 ? 0 : count - 1;
  return (index + dir + count) % count;
}
