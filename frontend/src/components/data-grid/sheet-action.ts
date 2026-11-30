/**
 * Planificación PURA de una acción en modo planilla (pegar, rellenar, reemplazar, borrar un rango).
 *
 * Regla: UNA acción = UN lote = UN Deshacer. Si TODA la acción es de celdas normales se guarda directo. Si alguna celda exige
 * confirmación (motivo, existencias reales o columna sensible) la acción ENTERA se confirma una sola vez y se guarda junta:
 * el motivo viaja solo en las celdas que lo piden (`reasonKeys`); las de relleno de stock llevan el motivo automático.
 */
export interface ActionChange {
  rowId: string;
  columnKey: string;
  reason?: string;
}

export const changeKey = (c: { rowId: string; columnKey: string }): string => `${c.rowId}|${c.columnKey}`;

export interface SheetActionOptions<C extends ActionChange> {
  /** Relleno que mueve existencias reales (lleva el motivo automático). */
  isStockFill: (c: C) => boolean;
  needsReason: (c: C) => boolean;
  isSensitive: (c: C) => boolean;
  autoReason?: string;
}

export type SheetActionPlan<C extends ActionChange> =
  | { mode: "direct"; changes: C[] }
  | { mode: "confirm"; changes: C[]; moving: C[]; plain: C[]; stockFill: C[]; sensitiveHit: boolean; reasonKeys: Set<string> };

export function planSheetAction<C extends ActionChange>(changes: C[], o: SheetActionOptions<C>): SheetActionPlan<C> {
  const stockFill = o.autoReason ? changes.filter(o.isStockFill) : [];
  const rest = o.autoReason ? changes.filter((c) => !o.isStockFill(c)) : changes;
  const moving = rest.filter(o.needsReason);
  const plain = rest.filter((c) => !o.needsReason(c));
  const sensitiveHit = changes.some(o.isSensitive);
  if (moving.length === 0 && stockFill.length === 0 && !sensitiveHit) return { mode: "direct", changes };
  const fillKeys = new Set(stockFill.map(changeKey));
  return {
    mode: "confirm",
    changes: changes.map((c) => (fillKeys.has(changeKey(c)) ? { ...c, reason: o.autoReason } : c)),
    moving,
    plain,
    stockFill,
    sensitiveHit,
    reasonKeys: new Set(moving.map(changeKey)),
  };
}
