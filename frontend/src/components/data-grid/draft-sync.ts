/**
 * Sincronización de borradores con PostgreSQL — lógica PURA (sin React ni red), testeable.
 *
 * Cada borrador guarda `base` (lo último que sabe el servidor) y `version`. Lo que el usuario cambió = diferencia entre `values` y `base`:
 * se envía por celda con el valor esperado (`base`), así celdas distintas de dos usuarios se combinan y la misma celda no se pisa.
 */
import { hasAnyValue, newDraft, type DraftRow } from "./draft-rows";

export type Vals = Record<string, string>;
export interface RemoteDraft {
  id: string;
  values: Vals;
  version: number;
  status: "DRAFT" | "CONFIRMING";
  createdBy: string;
  updatedBy: string;
  updatedAt: string;
}
export interface SaveItem {
  id: string;
  set: Vals;
  expected: Vals;
}
export type SaveResult =
  | { id: string; ok: true; version: number; values: Vals; status: "DRAFT" | "CONFIRMING"; created: boolean }
  | { id: string; ok: false; code: "CONFLICT"; version: number; values: Vals; conflicts: Array<{ key: string; current: string; attempted: string }> }
  | { id: string; ok: false; code: "SETTLED"; settled: "CONFIRMED" | "DELETED" | "CONFIRMING" };
export type ImportResult = { id: string; ok: true; imported: boolean; version: number; values: Vals } | { id: string; ok: false; settled: "CONFIRMED" | "DELETED" | "CONFIRMING" };

const v = (x: Vals | undefined, k: string) => x?.[k] ?? "";

/** Celdas cuyo valor local difiere de lo que tiene el servidor. */
export function dirtyKeys(d: DraftRow): string[] {
  const keys = new Set([...Object.keys(d.values), ...Object.keys(d.base ?? {})]);
  return [...keys].filter((k) => v(d.values, k) !== v(d.base, k));
}
/** Existe en el servidor y está al día. */
export const isSynced = (d: DraftRow) => d.version !== undefined && !d.restored && dirtyKeys(d).length === 0;
/** Conviene conservar una copia en el navegador (no está confirmado por el servidor). */
export const needsLocalCopy = (d: DraftRow) => (hasAnyValue(d) || d.pinned === true) && !isSynced(d);

export type DraftSyncLabel = "synced" | "pending" | "error";
export function syncLabel(d: DraftRow): DraftSyncLabel {
  if (d.syncError) return "error";
  return isSynced(d) ? "synced" : "pending";
}

/** Pedido de guardado de un borrador nuevo o modificado (null = nada que enviar). */
export function buildSaveItem(d: DraftRow): SaveItem | null {
  if (d.restored) return null; // primero se importa
  const keys = dirtyKeys(d);
  // Fila vacía pedida a mano que todavía no existe en el servidor: se crea el borrador vacío (no afecta stock: no es un registro real).
  if (keys.length === 0) return d.pinned && d.version === undefined ? { id: d.id, set: {}, expected: {} } : null;
  const set: Vals = {};
  const expected: Vals = {};
  for (const k of keys) {
    set[k] = v(d.values, k);
    expected[k] = v(d.base, k);
  }
  return { id: d.id, set, expected };
}

/**
 * Una fila guardada que quedó vacía YA NO se elimina sola: permanece como fila en blanco (persistida) hasta que alguien la borre a mano.
 * (Antes se borraba en el servidor y se reemplazaba por otra: las filas «desaparecían» sin que nadie las quitara.)
 */
export const isEmptiedRemote = (_d: DraftRow) => false;

/** Aplica el resultado de un guardado. `sent` = lo que se había enviado (ediciones posteriores del usuario se conservan). */
export function applySaveResult(d: DraftRow, sent: SaveItem, res: SaveResult, now: number): { draft: DraftRow | null; overwritten: Array<{ key: string; mine: string; theirs: string }> } {
  if (res.ok === false && res.code === "SETTLED") {
    if (res.settled === "CONFIRMING") return { draft: { ...d, confirming: true }, overwritten: [] };
    return { draft: null, overwritten: [] };
  }
  const conflictKeys = new Set(res.ok ? [] : res.conflicts.map((c) => c.key));
  // La base pasa a ser lo que el servidor acepta: las celdas enviadas (salvo conflicto) y todo lo que otros ya cambiaron y yo no toqué.
  const base: Vals = { ...(d.base ?? {}) };
  for (const [k, val] of Object.entries(sent.set)) if (!conflictKeys.has(k)) (val.trim() === "" ? delete base[k] : (base[k] = val));
  const values: Vals = { ...d.values };
  const overwritten: Array<{ key: string; mine: string; theirs: string }> = [];
  const dirtyNow = new Set(dirtyKeys({ ...d, base }));
  for (const k of new Set([...Object.keys(res.values), ...Object.keys(base)])) {
    const server = v(res.values, k);
    if (conflictKeys.has(k)) {
      base[k] = server;
      if (server === "") delete base[k];
      if (v(d.values, k) === v(sent.set, k)) {
        overwritten.push({ key: k, mine: v(sent.set, k), theirs: server });
        if (server === "") delete values[k];
        else values[k] = server;
      }
    } else if (!dirtyNow.has(k)) {
      // Celda que yo no tengo pendiente: se adopta lo del servidor (cambios de otros usuarios).
      if (server === "") {
        delete base[k];
        delete values[k];
      } else {
        base[k] = server;
        values[k] = server;
      }
    }
  }
  return { draft: { ...d, values, base, version: res.version, syncedAt: now, syncError: undefined, restored: false, confirming: res.ok ? res.status === "CONFIRMING" : false }, overwritten };
}

/** Aplica el resultado de importar un borrador que venía del navegador. */
export function applyImportResult(d: DraftRow, res: ImportResult, now: number): DraftRow | null {
  if (res.ok === false) return res.settled === "CONFIRMING" ? { ...d, confirming: true } : null;
  const base: Vals = { ...res.values };
  const values: Vals = { ...res.values };
  // Lo escrito después de restaurar (antes de importar) se conserva como pendiente.
  for (const k of Object.keys(d.values)) if (v(d.values, k) !== "" && v(res.values, k) === "") values[k] = d.values[k]!;
  return { ...d, values, base, version: res.version, restored: false, syncedAt: now, syncError: undefined };
}

/**
 * Combina la lista del servidor con las filas locales. Sin pisar lo que el usuario tiene pendiente: las celdas sucias conservan su
 * valor esperado ORIGINAL, así si otro usuario cambió la misma celda el próximo guardado lo detecta como conflicto.
 */
export function reconcileRemote(
  local: DraftRow[],
  remote: RemoteDraft[],
  opts: { listStartedAt: number; now: number; hasRealRow: (id: string) => boolean }
): { drafts: DraftRow[]; toFinish: string[] } {
  const byId = new Map(remote.map((r) => [r.id, r] as const));
  const localById = new Map(local.map((d) => [d.id, d] as const));
  const toFinish: string[] = [];
  const merged = new Map<string, DraftRow>();
  for (const d of local) {
    const rd = byId.get(d.id);
    if (rd) {
      if (opts.hasRealRow(d.id)) {
        toFinish.push(d.id);
        continue;
      }
      if (d.version === undefined || d.restored) {
        merged.set(d.id, d);
        continue;
      }
      const dk = new Set(dirtyKeys(d));
      const base: Vals = { ...rd.values };
      const values: Vals = { ...rd.values };
      for (const k of dk) {
        if (v(d.base, k) === "") delete base[k];
        else base[k] = d.base![k]!;
        if (v(d.values, k) === "") delete values[k];
        else values[k] = d.values[k]!;
      }
      merged.set(d.id, { ...d, values, base, version: rd.version, syncedAt: opts.now, editor: rd.updatedBy, confirming: rd.status === "CONFIRMING" });
    } else if (d.version !== undefined && !d.restored && d.status !== "saving" && (d.syncedAt ?? 0) < opts.listStartedAt) {
      // Ya no figura abierto en el servidor: otra sesión lo confirmó o lo eliminó.
      continue;
    } else {
      merged.set(d.id, d);
    }
  }
  const ordered: DraftRow[] = [];
  for (const rd of remote) {
    if (opts.hasRealRow(rd.id)) {
      if (!localById.has(rd.id)) toFinish.push(rd.id);
      continue;
    }
    const m = merged.get(rd.id);
    if (m) {
      ordered.push(m);
      merged.delete(rd.id);
    } else if (!localById.has(rd.id)) {
      ordered.push({ id: rd.id, values: { ...rd.values }, base: { ...rd.values }, version: rd.version, status: "editing", syncedAt: opts.now, editor: rd.updatedBy, confirming: rd.status === "CONFIRMING" });
    }
  }
  return { drafts: [...ordered, ...merged.values()], toFinish };
}

/** Reemplaza un borrador que quedó vacío por una fila libre nueva (id distinto: el anterior ya está eliminado en el servidor). */
export function replaceWithBlank(drafts: DraftRow[], id: string, makeId: () => string): DraftRow[] {
  return drafts.map((d) => (d.id === id ? newDraft(makeId) : d));
}

export type ClaimOutcome = { ok: true; values: Vals; version: number } | { ok: false; code: "NOT_FOUND" | "INCOMPLETE" | "IN_PROGRESS" | "ALREADY_CONFIRMED" | "DELETED"; message: string };

/** Acceso al servidor de borradores (lo implementa `sheet-drafts-client.ts`). Los fallos de red/servidor se lanzan como excepción. */
export interface DraftRemote {
  list(): Promise<RemoteDraft[]>;
  save(items: SaveItem[]): Promise<SaveResult[]>;
  import(items: Array<{ id: string; values: Vals }>): Promise<ImportResult[]>;
  claim(id: string): Promise<ClaimOutcome>;
  finish(id: string): Promise<void>;
  release(id: string): Promise<void>;
  remove(id: string): Promise<void>;
}
