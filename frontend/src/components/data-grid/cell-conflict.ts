/**
 * Valor esperado por celda — lógica PURA.
 *
 * Una edición (o un deshacer/rehacer) se hizo sobre un valor que el usuario VIO («valor esperado» = `oldValue`).
 * Antes de enviarla se compara con lo que la hoja tiene AHORA (la última versión cargada del registro): si otra persona
 * cambió esa celda mientras tanto, la celda NO se envía (no se pisa) y se informa. Es independiente de la versión del
 * registro: un cambio ajeno en OTRA celda de la misma fila no es conflicto (la versión más reciente se manda igual y el
 * servidor sigue validando `expectedVersion`).
 */

export interface ExpectedChange {
  rowId: string;
  columnKey: string;
  /** Valor esperado: el que tenía la celda cuando se editó / el que dejó el guardado anterior. */
  oldValue: string;
  newValue: string;
}

export interface ConflictInfo<C extends ExpectedChange> {
  change: C;
  /** Valor actual de la celda; null = el registro ya no existe. */
  current: string | null;
}

export type ValueKind = "text" | "number" | "date" | "bool";

const TRUE_RE = /^(true|verdadero|si|sí|1|x|✓|✔)$/i;

/** Dos textos de celda son «el mismo valor» (ignora espacios de los bordes; las casillas por su verdad). */
export function sameCellValue(a: string, b: string, kind: ValueKind = "text"): boolean {
  if (kind === "bool") return TRUE_RE.test(a.trim()) === TRUE_RE.test(b.trim());
  return a.trim() === b.trim();
}

/**
 * Separa lo que se puede enviar de lo que cambió por otro usuario.
 * `lastOwn` tolera el instante en que el guardado propio anterior todavía no se refleja en la lista: si la celda aún muestra
 * el valor previo a NUESTRO último guardado, no es un cambio ajeno.
 */
export function splitByExpected<C extends ExpectedChange>(
  changes: C[],
  currentOf: (rowId: string, columnKey: string) => string | null,
  kindOf: (columnKey: string) => ValueKind,
  lastOwn?: ReadonlyMap<string, { oldValue: string; newValue: string }>
): { ok: C[]; conflicts: ConflictInfo<C>[] } {
  const ok: C[] = [];
  const conflicts: ConflictInfo<C>[] = [];
  for (const change of changes) {
    const current = currentOf(change.rowId, change.columnKey);
    // La fila no está en la lista que se ve AHORA: casi siempre es una recarga/orden en curso (la lista se reemplaza), no un
    // borrado. No se declara conflicto: se envía y el servidor responde NOT_FOUND solo si el registro de verdad ya no existe.
    if (current === null) {
      ok.push(change);
      continue;
    }
    const kind = kindOf(change.columnKey);
    // Datos descriptivos (texto, fecha, casilla): gana la última edición válida, como en una planilla. La lista que ve la
    // pantalla puede ir DETRÁS de lo que ya guardamos (sincronización lenta, respuestas fuera de orden): compararla con lo
    // esperado producía «conflictos» contra las propias ediciones. Solo las cantidades se comparan; el servidor las protege igual.
    if (kind !== "number") {
      ok.push(change);
      continue;
    }
    if (sameCellValue(current, change.oldValue, kind)) {
      ok.push(change);
      continue;
    }
    // La celda YA dice lo que se quiere guardar (un reintento cuyo primer envío sí llegó, respuesta perdida): no hay nada que pisar, no es un conflicto.
    if (sameCellValue(current, change.newValue, kind)) {
      ok.push(change);
      continue;
    }
    // Editar encima de NUESTRO propio último guardado nunca es un conflicto, cualquiera sea el estado de la lista.
    const own = lastOwn?.get(`${change.rowId}\u0000${change.columnKey}`);
    if (own && sameCellValue(change.oldValue, own.newValue, kind)) {
      ok.push(change);
      continue;
    }
    conflicts.push({ change, current });
  }
  return { ok, conflicts };
}

/**
 * Cambio inverso (deshacer/rehacer) de lo ya guardado. Su valor esperado es lo que la hoja MUESTRA tras guardar
 * (`observed`): el servidor puede normalizar («12.5» → «12,5») y el deshacer no debe tomarlo por un cambio ajeno.
 * Si lo observado es todavía el valor anterior (la lista no se refrescó) se usa el enviado.
 */
export function reverseForUndo<C extends ExpectedChange>(saved: C[], observed: (rowId: string, columnKey: string) => string | null): C[] {
  return saved.map((c) => {
    const seen = observed(c.rowId, c.columnKey);
    const expected = seen !== null && seen.trim() !== c.oldValue.trim() ? seen : c.newValue;
    return { ...c, oldValue: expected, newValue: c.oldValue };
  });
}

/** Texto para el aviso: «3 celdas no se tocaron porque otra persona las cambió (Cantidad de Lote 1: ahora dice «5»)». */
export function describeConflicts<C extends ExpectedChange & { rowLabel?: string; columnTitle?: string }>(conflicts: ConflictInfo<C>[]): string {
  const first = conflicts[0];
  if (!first) return "";
  const where = `${first.change.rowLabel ?? first.change.rowId} · ${first.change.columnTitle ?? first.change.columnKey}`;
  const now = first.current === null ? "el registro ya no existe" : `ahora dice «${first.current}»`;
  const n = conflicts.length;
  return `${n} celda${n === 1 ? "" : "s"} no se ${n === 1 ? "tocó" : "tocaron"} porque otra persona ${n === 1 ? "la" : "las"} cambió (${where}: ${now}${n > 1 ? ` · y ${n - 1} más` : ""})`;
}
