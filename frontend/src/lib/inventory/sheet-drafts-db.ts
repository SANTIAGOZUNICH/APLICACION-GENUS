/**
 * Borradores de las hojas de Insumos sobre PostgreSQL (`inv_sheet_drafts`, 0101). Ver `sheet-drafts.ts`.
 *
 * Garantías:
 *  - un borrador nunca toca stock, inventario ni la auditoría de stock (tabla aparte);
 *  - alta idempotente por (resource, id) generado en el cliente (INSERT … ON CONFLICT DO NOTHING + SELECT … FOR UPDATE);
 *  - edición por celda con valor esperado: celdas distintas se combinan, la misma celda cambiada por otro no se pisa;
 *  - confirmación en dos pasos idempotentes: `claim` (una sola sesión gana, el resto recibe 409) → el cliente crea el registro real con
 *    el MISMO id → `finish` (verifica que el registro real exista; recién ahí el borrador pasa a CONFIRMED);
 *  - eliminar = borrado lógico auditado (DELETED, con los valores en la auditoría); un borrador confirmado nunca se elimina.
 */
import "server-only";

import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { invAudit, invMeIngresos, invMeMaterials, invMeSalidas, invMpIngresos, invMpStock, invSheetDrafts } from "@/lib/db/schema";
import { InventoryForbiddenError, InventoryValidationError, type InventoryActor } from "./inventory-service";
import { canReadInventory, canWriteInventory } from "./rbac";
import {
  DRAFT_CLAIM_TTL_MS,
  DRAFT_SHEETS,
  MAX_DRAFT_BATCH,
  UUID_RE,
  applyCellPatch,
  isBlankDraft,
  mergeImported,
  missingDraftKeys,
  sanitizeDraftValues,
  type CellConflict,
  type DraftRecordDto,
  type DraftSheetResource,
  type DraftValues,
} from "./sheet-drafts";

type Tx = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

export class DraftHttpError extends Error {
  constructor(readonly status: number, message: string, readonly code: string) {
    super(message);
    this.name = "DraftHttpError";
  }
}

const REAL_TABLE = { me_ingresos: invMeIngresos, me_salidas: invMeSalidas, me_inventario: invMeMaterials, mp_stock: invMpStock, mp_ingresos: invMpIngresos } as const;

function assertAccess(actor: InventoryActor, resource: DraftSheetResource, write: boolean) {
  if (actor.isSuperadmin) return;
  const mod = DRAFT_SHEETS[resource].module;
  if (write ? !canWriteInventory(actor.sector, mod) : !canReadInventory(actor.sector, mod)) {
    throw new InventoryForbiddenError(`Sector ${actor.sector} no puede ${write ? "modificar" : "ver"} los borradores de ${DRAFT_SHEETS[resource].label}.`);
  }
}
function assertId(id: unknown): string {
  if (typeof id !== "string" || !UUID_RE.test(id)) throw new InventoryValidationError("Identificador de fila inválido.");
  return id.toLowerCase();
}

const isStaleClaim = (claimedAt: Date | null) => !claimedAt || Date.now() - claimedAt.getTime() > DRAFT_CLAIM_TTL_MS;
type DraftRow = typeof invSheetDrafts.$inferSelect;
const effectiveStatus = (r: DraftRow): DraftRow["status"] => (r.status === "CONFIRMING" && isStaleClaim(r.claimedAt) ? "DRAFT" : r.status);
const toDto = (r: DraftRow): DraftRecordDto => ({
  id: r.id,
  values: (r.values ?? {}) as DraftValues,
  version: r.version,
  status: effectiveStatus(r) === "CONFIRMING" ? "CONFIRMING" : "DRAFT",
  createdBy: r.createdBy,
  updatedBy: r.updatedBy,
  updatedAt: r.updatedAt.toISOString(),
});

async function writeAudit(tx: Tx, actor: InventoryActor, resource: DraftSheetResource, id: string, action: string, before: unknown, after: unknown, reason: string | null) {
  const a = { id: randomUUID(), module: "sheet_drafts", entityId: id, action, actor: actor.email, actorSector: actor.sector, reason, before, after: { resource, ...(after as object) }, createdAt: new Date().toISOString() };
  await tx.insert(invAudit).values({ id: a.id, payload: a, createdAt: new Date(a.createdAt) });
}

async function lockRow(tx: Tx, resource: DraftSheetResource, id: string): Promise<DraftRow | undefined> {
  const [row] = await tx.select().from(invSheetDrafts).where(and(eq(invSheetDrafts.resource, resource), eq(invSheetDrafts.id, id))).for("update");
  return row;
}

/** Borradores abiertos de la hoja (visibles para todos los sectores que pueden ver la hoja). */
export async function listDraftsDb(actor: InventoryActor, resource: DraftSheetResource): Promise<DraftRecordDto[]> {
  assertAccess(actor, resource, false);
  const rows = await getDb()
    .select()
    .from(invSheetDrafts)
    .where(and(eq(invSheetDrafts.resource, resource), inArray(invSheetDrafts.status, ["DRAFT", "CONFIRMING"]), sql`${invSheetDrafts.values} <> '{}'::jsonb`))
    .orderBy(asc(invSheetDrafts.createdAt), asc(invSheetDrafts.id));
  return rows.map(toDto);
}

export interface SaveItem {
  id: string;
  set: DraftValues;
  expected: DraftValues;
}
export type SaveResult =
  | { id: string; ok: true; version: number; values: DraftValues; status: "DRAFT" | "CONFIRMING"; created: boolean }
  | { id: string; ok: false; code: "CONFLICT"; version: number; values: DraftValues; conflicts: CellConflict[] }
  | { id: string; ok: false; code: "SETTLED"; settled: "CONFIRMED" | "DELETED" | "CONFIRMING" };

/** Guarda celdas de uno o varios borradores (crea el borrador si no existe: idempotente por id). */
export async function saveDraftCellsDb(actor: InventoryActor, resource: DraftSheetResource, items: SaveItem[]): Promise<SaveResult[]> {
  assertAccess(actor, resource, true);
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_DRAFT_BATCH) throw new InventoryValidationError("Lote de borradores inválido.");
  const prepared = items.map((it) => ({ id: assertId(it.id), set: sanitizeDraftValues(resource, it.set, true), expected: sanitizeDraftValues(resource, it.expected, true) }));
  return getDb().transaction(async (tx) => {
    const out: SaveResult[] = [];
    for (const it of prepared) {
      const now = new Date();
      const createValues = sanitizeDraftValues(resource, it.set);
      const inserted = await tx
        .insert(invSheetDrafts)
        .values({ resource, id: it.id, values: createValues, version: 1, status: "DRAFT", createdBy: actor.email, updatedBy: actor.email, createdAt: now, updatedAt: now })
        .onConflictDoNothing()
        .returning();
      if (inserted[0]) {
        out.push({ id: it.id, ok: true, version: 1, values: createValues, status: "DRAFT", created: true });
        continue;
      }
      const row = await lockRow(tx, resource, it.id);
      if (!row) throw new DraftHttpError(409, "El borrador cambió mientras se guardaba. Reintentá.", "RETRY");
      const st = effectiveStatus(row);
      if (st !== "DRAFT") {
        out.push({ id: it.id, ok: false, code: "SETTLED", settled: st as "CONFIRMED" | "DELETED" | "CONFIRMING" });
        continue;
      }
      const cur = (row.values ?? {}) as DraftValues;
      const { values, conflicts, changed } = applyCellPatch(cur, it.set, it.expected);
      let version = row.version;
      if (changed) {
        version += 1;
        await tx.update(invSheetDrafts).set({ values, version, updatedBy: actor.email, updatedAt: now, status: "DRAFT", claimedBy: null, claimedAt: null }).where(and(eq(invSheetDrafts.resource, resource), eq(invSheetDrafts.id, it.id)));
      }
      if (conflicts.length) out.push({ id: it.id, ok: false, code: "CONFLICT", version, values, conflicts });
      else out.push({ id: it.id, ok: true, version, values, status: "DRAFT", created: false });
    }
    return out;
  });
}

export type ImportResult = { id: string; ok: true; imported: boolean; version: number; values: DraftValues } | { id: string; ok: false; settled: "CONFIRMED" | "DELETED" | "CONFIRMING" };

/**
 * Importa borradores que estaban SOLO en el navegador. Idempotente por id: repetirlo (otro dispositivo, recarga, reintento) no duplica ni
 * pisa; si el servidor ya tiene ese borrador, solo se completan las celdas que allá están vacías.
 */
export async function importDraftsDb(actor: InventoryActor, resource: DraftSheetResource, items: Array<{ id: string; values: DraftValues }>): Promise<ImportResult[]> {
  assertAccess(actor, resource, true);
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_DRAFT_BATCH) throw new InventoryValidationError("Lote de borradores inválido.");
  const prepared = items.map((it) => ({ id: assertId(it.id), values: sanitizeDraftValues(resource, it.values) }));
  return getDb().transaction(async (tx) => {
    const out: ImportResult[] = [];
    for (const it of prepared) {
      const now = new Date();
      const inserted = await tx
        .insert(invSheetDrafts)
        .values({ resource, id: it.id, values: it.values, version: 1, status: "DRAFT", createdBy: actor.email, updatedBy: actor.email, createdAt: now, updatedAt: now, importedFrom: actor.email })
        .onConflictDoNothing()
        .returning();
      if (inserted[0]) {
        out.push({ id: it.id, ok: true, imported: true, version: 1, values: it.values });
        continue;
      }
      const row = await lockRow(tx, resource, it.id);
      if (!row) throw new DraftHttpError(409, "El borrador cambió mientras se importaba. Reintentá.", "RETRY");
      const st = effectiveStatus(row);
      if (st !== "DRAFT") {
        out.push({ id: it.id, ok: false, settled: st as "CONFIRMED" | "DELETED" | "CONFIRMING" });
        continue;
      }
      const { values, changed } = mergeImported((row.values ?? {}) as DraftValues, it.values);
      let version = row.version;
      if (changed) {
        version += 1;
        await tx.update(invSheetDrafts).set({ values, version, updatedBy: actor.email, updatedAt: now }).where(and(eq(invSheetDrafts.resource, resource), eq(invSheetDrafts.id, it.id)));
      }
      out.push({ id: it.id, ok: true, imported: false, version, values });
    }
    return out;
  });
}

export type ClaimResult =
  | { ok: true; id: string; values: DraftValues; version: number }
  | { ok: false; code: "NOT_FOUND" | "INCOMPLETE" | "IN_PROGRESS" | "ALREADY_CONFIRMED" | "DELETED"; message: string; missing?: string[] };

/** Reserva el borrador para confirmarlo: una sola sesión lo consigue (el resto recibe «en curso» / «ya confirmado»). */
export async function claimDraftDb(actor: InventoryActor, resource: DraftSheetResource, idRaw: string): Promise<ClaimResult> {
  assertAccess(actor, resource, true);
  const id = assertId(idRaw);
  return getDb().transaction(async (tx): Promise<ClaimResult> => {
    const row = await lockRow(tx, resource, id);
    if (!row) return { ok: false, code: "NOT_FOUND", message: "El borrador no existe en el servidor." };
    if (row.status === "CONFIRMED") return { ok: false, code: "ALREADY_CONFIRMED", message: "Esta fila ya fue confirmada." };
    if (row.status === "DELETED") return { ok: false, code: "DELETED", message: "Este borrador fue eliminado." };
    if (row.status === "CONFIRMING" && !isStaleClaim(row.claimedAt)) return { ok: false, code: "IN_PROGRESS", message: "Otra sesión (o un doble clic) ya la está confirmando." };
    const values = (row.values ?? {}) as DraftValues;
    const missing = missingDraftKeys(resource, values);
    if (missing.length) return { ok: false, code: "INCOMPLETE", message: `Faltan datos obligatorios: ${missing.join(", ")}.`, missing };
    await tx.update(invSheetDrafts).set({ status: "CONFIRMING", claimedBy: actor.email, claimedAt: new Date() }).where(and(eq(invSheetDrafts.resource, resource), eq(invSheetDrafts.id, id)));
    return { ok: true, id, values, version: row.version };
  });
}

/** El registro real ya se creó con el mismo id: el borrador pasa a CONFIRMED (idempotente). */
export async function finishDraftDb(actor: InventoryActor, resource: DraftSheetResource, idRaw: string): Promise<{ status: "CONFIRMED"; replayed: boolean }> {
  assertAccess(actor, resource, true);
  const id = assertId(idRaw);
  return getDb().transaction(async (tx) => {
    const row = await lockRow(tx, resource, id);
    if (!row) throw new DraftHttpError(404, "El borrador no existe.", "NOT_FOUND");
    if (row.status === "CONFIRMED") return { status: "CONFIRMED" as const, replayed: true };
    if (row.status === "DELETED") throw new DraftHttpError(409, "Este borrador fue eliminado.", "DELETED");
    const table = REAL_TABLE[resource];
    const [real] = await tx.select({ id: table.id }).from(table).where(eq(table.id, id)).limit(1);
    if (!real) throw new DraftHttpError(409, "El registro real todavía no existe: el borrador se conserva.", "NOT_CREATED");
    const now = new Date();
    await tx.update(invSheetDrafts).set({ status: "CONFIRMED", confirmedAt: now, confirmedBy: actor.email, updatedAt: now }).where(and(eq(invSheetDrafts.resource, resource), eq(invSheetDrafts.id, id)));
    await writeAudit(tx, actor, resource, id, "draft_confirm", { values: row.values }, { recordId: id }, null);
    return { status: "CONFIRMED" as const, replayed: false };
  });
}

/** Falló la creación del registro real: el borrador vuelve a estar disponible (sin perder nada). */
export async function releaseDraftDb(actor: InventoryActor, resource: DraftSheetResource, idRaw: string): Promise<void> {
  assertAccess(actor, resource, true);
  const id = assertId(idRaw);
  await getDb().transaction(async (tx) => {
    const row = await lockRow(tx, resource, id);
    if (row && row.status === "CONFIRMING") {
      await tx.update(invSheetDrafts).set({ status: "DRAFT", claimedBy: null, claimedAt: null }).where(and(eq(invSheetDrafts.resource, resource), eq(invSheetDrafts.id, id)));
    }
  });
}

/** Borrado LÓGICO auditado de un borrador (nunca de un registro real confirmado). */
export async function deleteDraftDb(actor: InventoryActor, resource: DraftSheetResource, idRaw: string, reason: string | null): Promise<{ deleted: boolean }> {
  assertAccess(actor, resource, true);
  const id = assertId(idRaw);
  return getDb().transaction(async (tx) => {
    const row = await lockRow(tx, resource, id);
    if (!row || row.status === "DELETED") return { deleted: false };
    if (row.status === "CONFIRMED") throw new DraftHttpError(409, "Esta fila ya es un ingreso confirmado: no se elimina como borrador.", "ALREADY_CONFIRMED");
    if (row.status === "CONFIRMING" && !isStaleClaim(row.claimedAt)) throw new DraftHttpError(409, "La fila se está confirmando.", "IN_PROGRESS");
    const now = new Date();
    await tx.update(invSheetDrafts).set({ status: "DELETED", deletedAt: now, deletedBy: actor.email, updatedAt: now }).where(and(eq(invSheetDrafts.resource, resource), eq(invSheetDrafts.id, id)));
    // Las filas vacías (sin datos) no ensucian la auditoría: solo se audita cuando había contenido.
    if (!isBlankDraft((row.values ?? {}) as DraftValues)) await writeAudit(tx, actor, resource, id, "draft_delete", { values: row.values }, null, reason);
    return { deleted: true };
  });
}

