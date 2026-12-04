/**
 * Filas en blanco al final de la planilla (como Excel): se escribe directo en ellas y recién cuando la fila está
 * COMPLETA se crea el registro en el servidor. Mientras está incompleta vive solo en el navegador (nunca se guarda una
 * fila a medias en la base) y se conserva en el almacenamiento local para no perder lo escrito ante un corte de conexión.
 */
export type DraftRow = {
  /** Identificador estable: también es el id del registro que se crea, así un reintento NUNCA duplica. */
  id: string;
  values: Record<string, string>;
  status: "editing" | "saving" | "error";
  error?: string;
  /** El rechazo no se arregla reintentando lo mismo (validación, duplicado…): no se ofrece Reintentar, se corrige la fila. */
  permanent?: boolean;
  /** --- Persistencia en PostgreSQL (solo con `remote`): ver `draft-sync.ts`. --- */
  /** Última versión del servidor; `undefined` = todavía no existe en el servidor. */
  version?: number;
  /** Valores tal como los tiene el servidor (base para calcular qué celdas cambió el usuario y el valor esperado). */
  base?: Record<string, string>;
  /** Venía solo del navegador (localStorage): se importa al servidor (idempotente por id) y recién entonces se limpia la copia local. */
  restored?: boolean;
  /** Otra sesión lo está confirmando ahora mismo. */
  confirming?: boolean;
  /** Último guardado/sincronización con el servidor (ms). */
  syncedAt?: number;
  /** Quién lo tocó por última vez (servidor). */
  editor?: string;
  /** Fallo de sincronización transitorio (sin red…): se reintenta solo. */
  syncError?: string;
  /** Fila pedida a mano («+ 10 filas»): se conserva AUNQUE esté vacía (no la recorta ninguna sincronización) y se guarda como borrador en el servidor. */
  pinned?: boolean;
};

export const DRAFT_PREFIX = "__draft:";
export const isDraftRowId = (id: string) => id.startsWith(DRAFT_PREFIX);
export const draftIdOf = (rowId: string) => rowId.slice(DRAFT_PREFIX.length);

export const hasAnyValue = (d: DraftRow) => Object.values(d.values).some((v) => v.trim() !== "");

export function newDraft(makeId: () => string, pinned = false): DraftRow {
  return { id: makeId(), values: {}, status: "editing", ...(pinned ? { pinned: true } : {}) };
}

/** Fila vacía que se CONSERVA siempre: pedida a mano o ya guardada en el servidor. Solo se quita borrándola a mano. */
export const isKeptBlank = (d: DraftRow) => !hasAnyValue(d) && d.status === "editing" && (d.pinned === true || d.version !== undefined);

/** Claves obligatorias que todavía están vacías (en el orden dado). */
export function missingRequired(d: DraftRow, requiredKeys: readonly string[]): string[] {
  return requiredKeys.filter((k) => (d.values[k] ?? "").trim() === "");
}

export const isDraftComplete = (d: DraftRow, requiredKeys: readonly string[]) => missingRequired(d, requiredKeys).length === 0;

/**
 * Mantiene SIEMPRE al menos `minBlank` filas totalmente vacías al final (las usadas quedan arriba, en el orden en que se escribieron).
 * Las filas vacías pedidas a mano («+ 10 filas») o guardadas en el servidor NUNCA se recortan: antes este recorte las hacía
 * desaparecer en la primera sincronización (a los ~5 s) porque dejaba solo `minBlank` en blanco.
 */
export function topUpDrafts(drafts: DraftRow[], minBlank: number, makeId: () => string): DraftRow[] {
  const used = drafts.filter((d) => hasAnyValue(d) || d.status !== "editing");
  const blanks = drafts.filter((d) => !(hasAnyValue(d) || d.status !== "editing"));
  const kept = blanks.filter(isKeptBlank);
  const spare = blanks.filter((d) => !isKeptBlank(d)).slice(0, Math.max(0, minBlank - kept.length));
  const blanksOut = blanks.filter((d) => kept.includes(d) || spare.includes(d));
  const out = [...used, ...blanksOut];
  while (out.length - used.length < minBlank) out.push(newDraft(makeId));
  return out;
}

/** Serializa solo lo que vale la pena conservar (filas con contenido). */
export function serializeDrafts(drafts: DraftRow[], keep: (d: DraftRow) => boolean = () => true): string {
  return JSON.stringify(drafts.filter((d) => (hasAnyValue(d) || d.pinned === true) && keep(d)).map((d) => ({ id: d.id, values: d.values, ...(d.pinned ? { pinned: true } : {}) })));
}

export function parseDrafts(raw: string | null, restored = false): DraftRow[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: DraftRow[] = [];
    for (const it of parsed as Array<{ id?: unknown; values?: unknown; pinned?: unknown }>) {
      if (typeof it?.id !== "string" || !it.values || typeof it.values !== "object") continue;
      const values: Record<string, string> = {};
      for (const [k, v] of Object.entries(it.values as Record<string, unknown>)) if (typeof v === "string") values[k] = v;
      out.push({ id: it.id, values, status: "editing", ...(it.pinned === true ? { pinned: true } : {}), ...(restored ? { restored: true } : {}) });
    }
    return out;
  } catch {
    return [];
  }
}

export type PasteCol = {
  key: string;
  title: string;
  editable: boolean;
  /** Columna calculada que ocupa su lugar al pegar sin encabezados (su valor se descarta y las demás no se corren). */
  positional?: boolean;
};

const norm = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Texto del portapapeles (Excel/Sheets: tabulaciones y saltos de línea) → matriz de celdas. */
export function parseClipboardMatrix(text: string): string[][] {
  const lines = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n");
  return lines.map((l) => l.split("\t").map((c) => c.trim().replace(/^"([\s\S]*)"$/, "$1")));
}

/**
 * Pegado en filas en blanco: devuelve un registro por fila pegada.
 * - Si la primera fila trae encabezados que coinciden con ≥ 2 columnas (p. ej. «Lote», «Cantidad»), se mapea POR NOMBRE
 *   y esa fila no se carga.
 * - Si no, los valores se reparten en las columnas EDITABLES consecutivas desde la columna activa (se saltean las
 *   columnas calculadas/protegidas, así «Fecha, Descripción, Proveedor…» no cae en «Ingreso Nº»).
 */
export function mapPastedToDrafts(matrix: string[][], columns: PasteCol[], startCol: number): Array<Record<string, string>> {
  if (matrix.length === 0) return [];
  const byTitle = new Map(columns.filter((c) => c.editable).map((c) => [norm(c.title), c.key] as const));
  const head = matrix[0]!.map((c) => byTitle.get(norm(c)) ?? null);
  if (head.filter(Boolean).length >= 2 && matrix.length > 1) {
    return matrix.slice(1).map((cells) => {
      const rec: Record<string, string> = {};
      cells.forEach((v, i) => {
        const key = head[i];
        if (key && v !== "") rec[key] = v;
      });
      return rec;
    });
  }
  const tail = columns.slice(startCol);
  // Con columnas calculadas «posicionales» (p. ej. TOTAL) el pegado de filas completas conserva el orden de la hoja de origen.
  const editable = tail.some((c) => c.positional) ? tail : tail.filter((c) => c.editable);
  return matrix.map((cells) => {
    const rec: Record<string, string> = {};
    cells.forEach((v, i) => {
      const c = editable[i];
      if (c && c.editable && v !== "") rec[c.key] = v;
    });
    return rec;
  });
}

/** Aplica los registros pegados sobre las filas en blanco desde `startIndex`, agregando filas libres si hacen falta. */
export function applyPastedToDrafts(drafts: DraftRow[], startIndex: number, records: Array<Record<string, string>>, makeId: () => string): { drafts: DraftRow[]; touchedIds: string[] } {
  const out = [...drafts];
  while (out.length < startIndex + records.length) out.push(newDraft(makeId));
  const touchedIds: string[] = [];
  records.forEach((rec, k) => {
    if (Object.keys(rec).length === 0) return;
    const d = out[startIndex + k]!;
    out[startIndex + k] = { ...d, values: { ...d.values, ...rec }, status: "editing", error: undefined };
    touchedIds.push(d.id);
  });
  return { drafts: out, touchedIds };
}
