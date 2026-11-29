/**
 * Plan de lote — lógica PURA.
 *
 * Convierte «escribir estos valores en estas celdas» (pegado, cortado, relleno, borrado de un rango) en la lista de
 * cambios por celda que se guardan JUNTOS en una operación, separando lo que NO se puede tocar:
 *  - `skipped`: celdas protegidas / solo lectura / de columnas gestionadas por el servidor (se informan una por una);
 *  - `omitted`: celdas de columnas calculadas (`noFill`) que el pegado/relleno/cortado no pisan (se informa la cantidad).
 * El servidor revalida todo igual: esto evita pedir lo que se sabe rechazado y muestra el motivo a quien pega.
 */
import { coerceForKind, type CoerceKind } from "./cell-coerce";
import type { CellDiff } from "./grid-changes";

export interface BatchCell {
  rowId: string;
  rowLabel: string;
  columnKey: string;
  columnTitle: string;
  kind: CoerceKind;
  /** Valor actual (el que muestra la planilla, con el cambio optimista si lo hay). */
  current: string;
  /** Motivo de protección de ESTA celda (null = editable). */
  protectedReason: string | null;
  /** Columna calculada: el pegado/relleno/cortado no la pisan (borrar con Suprimir sí, como siempre). */
  noFill: string | null;
}

export interface BatchWrite {
  row: number;
  col: number;
  value: string;
}

export interface BatchResult {
  diffs: CellDiff[];
  skipped: { rowLabel: string; columnTitle: string; reason: string }[];
  /** Columna → cuántas celdas se omitieron por ser calculadas. */
  omitted: { columnTitle: string; reason: string; count: number }[];
  /** Celdas que ya tenían ese valor. */
  unchanged: number;
  /** Valores reescritos a la convención de la planilla (p. ej. «12.5» → «12,5»). */
  coerced: number;
}

export interface BatchOptions {
  /** Aplica la coerción por tipo (pegado). El relleno y el borrado ya traen el valor final. */
  coerce: boolean;
  /** Omite columnas calculadas (`noFill`). */
  skipNoFill: boolean;
}

export function planBatch(writes: BatchWrite[], resolve: (row: number, col: number) => BatchCell | null, opts: BatchOptions): BatchResult {
  const out: BatchResult = { diffs: [], skipped: [], omitted: [], unchanged: 0, coerced: 0 };
  const omittedBy = new Map<string, { columnTitle: string; reason: string; count: number }>();
  const seen = new Set<string>();
  for (const w of writes) {
    const cell = resolve(w.row, w.col);
    if (!cell) continue;
    const key = `${cell.rowId}\u0000${cell.columnKey}`;
    if (seen.has(key)) continue; // una celda se escribe una sola vez por lote
    seen.add(key);
    let value = w.value;
    if (opts.coerce) {
      const c = coerceForKind(value, cell.kind);
      if (c.changed && c.value !== value.trim()) out.coerced += 1;
      value = c.value;
    } else value = value.trim();
    if (cell.current.trim() === value) {
      out.unchanged += 1;
      continue;
    }
    if (cell.protectedReason) {
      out.skipped.push({ rowLabel: cell.rowLabel, columnTitle: cell.columnTitle, reason: cell.protectedReason });
      continue;
    }
    if (opts.skipNoFill && cell.noFill) {
      const prev = omittedBy.get(cell.columnKey);
      if (prev) prev.count += 1;
      else omittedBy.set(cell.columnKey, { columnTitle: cell.columnTitle, reason: cell.noFill, count: 1 });
      continue;
    }
    out.diffs.push({ rowId: cell.rowId, columnKey: cell.columnKey, oldValue: cell.current, newValue: value });
  }
  out.omitted = [...omittedBy.values()];
  return out;
}

/** Texto corto para el aviso: «3 celdas de columnas calculadas (Estado, Días) no se modificaron». */
export function describeOmitted(omitted: BatchResult["omitted"]): string | null {
  const total = omitted.reduce((s, o) => s + o.count, 0);
  if (total === 0) return null;
  const cols = omitted.map((o) => o.columnTitle).join(", ");
  return `${total} celda${total === 1 ? "" : "s"} de columnas calculadas (${cols}) no se modifican`;
}
