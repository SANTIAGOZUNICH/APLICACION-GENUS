/**
 * Guardia de la sesión de edición de la grilla (lógica pura, sin React ni DOM).
 *
 * Mientras el usuario EDITA una celda (o está a punto de hacerlo: apretó una tecla que abre la edición y el motor
 * todavía no la abrió), una recarga del servidor no puede cambiar la estructura de la hoja (insertar/borrar/reordenar
 * filas): el motor identifica la celda activa por POSICIÓN, así que un cambio de orden movería la edición a otro
 * registro y se perdería lo escrito. El guardia dice cuándo «sostener» las filas y cuándo soltarlas.
 *
 * Estados: idle → pending (tecla/doble clic que abre la edición; vence solo si el motor no la abre, p. ej. celda
 * protegida) → active (el motor confirmó la edición) → idle (la edición terminó: Enter/Tab/Escape/clic afuera).
 */

export interface SessionCell {
  row: number;
  col: number;
}
export type SessionState = "idle" | "pending" | "active";

export const PENDING_GRACE_MS = 700;

const same = (a: SessionCell | null, b: SessionCell | null) => !!a && !!b && a.row === b.row && a.col === b.col;

export class EditSessionGuard {
  private state: SessionState = "idle";
  private cell: SessionCell | null = null;
  private pendingUntil = 0;

  /** Una tecla / gesto abre la edición de `cell`. */
  begin(cell: SessionCell, now: number, graceMs = PENDING_GRACE_MS) {
    this.state = "pending";
    this.cell = { ...cell };
    this.pendingUntil = now + graceMs;
  }

  /** El motor abrió la edición de `cell` (si no hubo `begin` previo —p. ej. clic en la celda activa— se abre igual). */
  confirm(cell: SessionCell) {
    this.state = "active";
    this.cell = { ...cell };
    this.pendingUntil = 0;
  }

  /**
   * La edición de `cell` terminó. Un aviso tardío de OTRA celda (el usuario ya empezó a escribir en la siguiente) se
   * ignora. Devuelve true si la sesión se cerró.
   */
  end(cell?: SessionCell | null): boolean {
    if (cell && this.cell && !same(cell, this.cell)) return false;
    this.state = "idle";
    this.cell = null;
    this.pendingUntil = 0;
    return true;
  }

  /** El motor no abrió la edición a tiempo (celda protegida, tecla sin efecto): se suelta. true si cambió. */
  expire(now: number): boolean {
    if (this.state === "pending" && now >= this.pendingUntil) {
      this.state = "idle";
      this.cell = null;
      return true;
    }
    return false;
  }

  /** ¿Hay una edición en curso o inminente? */
  holding(): boolean {
    return this.state !== "idle";
  }
  get current(): SessionState {
    return this.state;
  }
  get editingCell(): SessionCell | null {
    return this.cell ? { ...this.cell } : null;
  }
}

/** Misma secuencia de ids (mismo orden, mismas filas): los valores pueden cambiar sin mover la edición. */
export function sameIdOrder(a: ReadonlyArray<{ __id: string }>, b: ReadonlyArray<{ __id: string }>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i]!.__id !== b[i]!.__id) return false;
  return true;
}

/**
 * Tras una recarga que movió filas, índice nuevo de la celda activa para que siga sobre el MISMO registro.
 * null = no hace falta mover (o el registro ya no está).
 */
export function relocateActiveRow(
  rows: ReadonlyArray<{ __id: string }>,
  activeRow: number,
  activeId: string | null
): number | null {
  if (!activeId) return null;
  if (rows[activeRow]?.__id === activeId) return null;
  const idx = rows.findIndex((r) => r.__id === activeId);
  return idx >= 0 ? idx : null;
}
