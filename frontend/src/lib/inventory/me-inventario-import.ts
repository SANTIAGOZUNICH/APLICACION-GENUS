/**
 * Importación MASIVA a Inventario ME («Pegar desde Excel»), en PostgreSQL y en UNA transacción por lote (no una petición por celda).
 *
 *  - Código existente → se actualiza el MATERIAL (sin duplicar); código nuevo → se crea; un archivado con ese código se reactiva.
 *  - La CANTIDAD pegada es el STOCK FINAL deseado: se carga como AJUSTE auditado por la diferencia contra el stock calculado (nunca se suma ni se pisa el libro).
 *  - Filas sin código se guardan igual (incompletas): sin stock ni mapa; la cantidad queda como pendiente hasta que se escriba el código.
 *  - Campos vacíos NO borran lo existente. Los ceros iniciales de los códigos se conservan (todo es texto).
 *  - Los materiales nuevos ocupan las filas en blanco de la cola (sin huecos). Todo queda auditado con el id de la importación.
 *  - DESHACER: ajustes inversos auditados (no revierte movimientos posteriores ajenos); los materiales creados por la importación y sin otros
 *    movimientos se archivan.
 */
import "server-only";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { invAjustes, invAudit, invMeMaterials } from "@/lib/db/schema";
import { InventoryForbiddenError, InventoryValidationError, type InventoryActor } from "./inventory-service";
import { normalizeMeCodigo } from "./me-codigo";
import { auditRow, loadLedgerInputs, lockCodigos, stockOf } from "./me-planilla-db";
import { ME_AJUSTE_TIPOS, validateMeSheetValue } from "./me-sheet-edit";
import { canWriteInventory } from "./rbac";
import { ME_SHEET_ORDER_LOCK, placeImportedMaterials, tailBlankMaterialIds } from "./sheet-rows";
import type { StockAjuste } from "./memory-repo";
import type { MeMaterial } from "./types";

export const ME_IMPORT_MAX_ROWS = 500;
export type MeImportRow = Record<string, string | number | null | undefined>;
export type MeImportResult = {
  importId: string;
  creados: number;
  actualizados: number;
  sinCambios: number;
  incompletas: number;
  ajustes: number;
  errores: Array<{ fila: number; mensaje: string }>;
  /** Materiales con ubicación escrita: el mapa se sincroniza después de confirmar. */
  paraMapa: string[];
};

type Tx = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];
const TEXT_FIELDS = ["descripcion", "cliente", "producto", "ubicacion", "unidad", "responsable", "observacion"] as const;
const NUM_FIELDS = ["cantidadPorBulto", "stockMinimo", "puntoReposicion"] as const;
const isBlank = (v: unknown) => v == null || String(v).trim() === "";
const CHUNK = 250;
const importReason = (importId: string) => `Importación desde Excel (${importId.slice(0, 8)})`;

function assertWrite(actor: InventoryActor) {
  if (actor.isSuperadmin) return;
  if (!canWriteInventory(actor.sector, "me_stock")) throw new InventoryForbiddenError(`Sector ${actor.sector} no puede modificar me_stock.`);
}

async function bulkUpdateMaterials(tx: Tx, rows: Array<{ id: string; payload: MeMaterial }>) {
  for (let i = 0; i < rows.length; i += CHUNK) {
    const part = rows.slice(i, i + CHUNK);
    const values = sql.join(part.map((r) => sql`(${r.id}::uuid, ${JSON.stringify(r.payload)}::jsonb)`), sql`, `);
    await tx.execute(sql`update inv_me_materials m set payload = v.payload, updated_at = now() from (values ${values}) as v(id, payload) where m.id = v.id`);
  }
}

export async function importMeInventarioDb(actor: InventoryActor, input: { importId?: string; rows: MeImportRow[] }): Promise<MeImportResult> {
  assertWrite(actor);
  const rowsIn = Array.isArray(input.rows) ? input.rows : [];
  if (rowsIn.length === 0 || rowsIn.length > ME_IMPORT_MAX_ROWS) throw new InventoryValidationError(`Entre 1 y ${ME_IMPORT_MAX_ROWS} filas por lote.`);
  const importId = /^[0-9a-f-]{36}$/i.test(String(input.importId ?? "")) ? String(input.importId) : randomUUID();
  const errores: MeImportResult["errores"] = [];

  // 1) Normalizar y validar fila por fila (un valor inválido se informa y se ignora; la fila se importa igual).
  type Clean = { fila: number; codigo: string; text: Partial<Record<(typeof TEXT_FIELDS)[number], string>>; num: Partial<Record<(typeof NUM_FIELDS)[number], number | null>>; cantidad: number | null };
  const byCode = new Map<string, Clean>();
  const noCode: Clean[] = [];
  rowsIn.forEach((raw, idx) => {
    const fila = idx + 1;
    const c: Clean = { fila, codigo: normalizeMeCodigo(String(raw.codigo ?? "")), text: {}, num: {}, cantidad: null };
    for (const f of TEXT_FIELDS) if (!isBlank(raw[f])) c.text[f] = String(raw[f]).trim().slice(0, 200);
    for (const f of NUM_FIELDS) {
      if (isBlank(raw[f])) continue;
      const v = validateMeSheetValue("me_inventario", f, raw[f]);
      if (v.ok) c.num[f] = v.value as number | null; else errores.push({ fila, mensaje: `${f}: ${v.message}` });
    }
    if (!isBlank(raw.cantidad)) {
      const v = validateMeSheetValue("me_inventario", "stockTotal", raw.cantidad);
      if (v.ok && typeof v.value === "number") c.cantidad = v.value; else errores.push({ fila, mensaje: `cantidad: ${v.ok ? "valor inválido" : v.message}` });
    }
    const empty = !c.codigo && Object.keys(c.text).length === 0 && Object.keys(c.num).length === 0 && c.cantidad == null;
    if (empty) return;
    if (!c.codigo) return void noCode.push(c);
    const prev = byCode.get(c.codigo);
    // Mismo código dos veces en el pegado: se funden (lo último no vacío gana) — un solo material.
    byCode.set(c.codigo, prev ? { fila: prev.fila, codigo: c.codigo, text: { ...prev.text, ...c.text }, num: { ...prev.num, ...c.num }, cantidad: c.cantidad ?? prev.cantidad } : c);
  });
  // Orden EXACTO del Excel (por número de fila pegada): ni por código ni los sin código al final.
  const clean = [...byCode.values(), ...noCode].sort((a, b) => a.fila - b.fila);
  if (clean.length === 0) return { importId, creados: 0, actualizados: 0, sinCambios: 0, incompletas: 0, ajustes: 0, errores, paraMapa: [] };

  const codes = [...byCode.keys()];
  const db = getDb();
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${ME_SHEET_ORDER_LOCK}))`);
    await lockCodigos(tx, codes);
    const data = codes.length ? await loadLedgerInputs(tx, { codes }) : { ingresos: [], salidas: [], materials: [], ajustes: [] };
    // Materiales de esos códigos, bloqueados para que una edición por celda concurrente no se pierda.
    const idsOfCodes = data.materials.map((m) => m.id);
    const fresh = idsOfCodes.length
      ? (((await tx.execute(sql`select id::text as id, payload from inv_me_materials where id in (${sql.join(idsOfCodes.map((i) => sql`${i}::uuid`), sql`, `)}) order by id for update`)) as unknown as { rows: Array<{ id: string; payload: MeMaterial }> }).rows)
      : [];
    const mats = new Map<string, MeMaterial[]>();
    for (const r of fresh) { const c = normalizeMeCodigo(r.payload.codigo); (mats.get(c) ?? mats.set(c, []).get(c)!).push({ ...r.payload, id: r.id }); }
    const ledger = { ...data, materials: fresh.map((r) => ({ ...r.payload, id: r.id })) };

    const nowIso = new Date().toISOString();
    const updates: Array<{ id: string; payload: MeMaterial }> = [];
    const inserts: Array<{ id: string; payload: MeMaterial }> = [];
    const ajustes: StockAjuste[] = [];
    const audits: Array<ReturnType<typeof auditRow>> = [];
    const paraMapa = new Set<string>();
    let creados = 0, actualizados = 0, sinCambios = 0, incompletas = 0;
    const needNew = clean.filter((c) => !c.codigo || !(mats.get(c.codigo) ?? []).length).length;
    const blanks = await tailBlankMaterialIds(tx as never, needNew);
    let blankAt = 0;
    const placed: string[] = []; // materiales NUEVOS en el orden del Excel

    const patchOf = (m: MeMaterial, c: Clean): MeMaterial => ({
      ...m, ...c.text, ...c.num, unidad: c.text.unidad ?? (m.unidad || "u"), updatedAt: nowIso,
    } as MeMaterial);
    const addAjuste = (m: MeMaterial, from: number, to: number) => {
      const a = { id: randomUUID(), module: "ME", entityId: m.id, cantidadAnterior: from, cantidadNueva: to, diferencia: Number((to - from).toFixed(6)), motivo: importReason(importId), tipo: ME_AJUSTE_TIPOS[1].id, actor: actor.email, actorName: actor.displayName, actorSector: actor.sector, createdAt: nowIso, importId } as StockAjuste & Record<string, unknown>;
      ajustes.push(a);
      audits.push(auditRow(actor, "me_ajustes", m.id, "adjust", { stockActual: from }, { stockActual: to, tipo: a.tipo, importId }, importReason(importId)));
    };

    for (const c of clean) {
      const existing = c.codigo ? (mats.get(c.codigo) ?? []).sort((a, b) => Number(Boolean(a.archived)) - Number(Boolean(b.archived)) || a.id.localeCompare(b.id))[0] : undefined;
      if (existing) {
        const stock = stockOf(c.codigo, ledger).stock;
        let next = patchOf(existing, c);
        if (existing.archived) next = { ...next, archived: false, archivedAt: null, archivedBy: null, archivedReason: null };
        const target = c.cantidad;
        const stockChanges = target != null && Math.abs(target - stock) > 1e-9;
        const changed = existing.archived || TEXT_FIELDS.some((f) => c.text[f] !== undefined && c.text[f] !== (existing as unknown as Record<string, unknown>)[f]) || NUM_FIELDS.some((f) => c.num[f] !== undefined && c.num[f] !== (existing as unknown as Record<string, unknown>)[f]);
        if (stockChanges) { addAjuste(existing, stock, target!); next = { ...next, stockActual: target! }; }
        if (changed || stockChanges) {
          updates.push({ id: existing.id, payload: next });
          const prevVals: Record<string, unknown> = {};
          const nextVals: Record<string, unknown> = {};
          for (const f of [...TEXT_FIELDS, ...NUM_FIELDS]) {
            const incoming = (c.text as Record<string, unknown>)[f] ?? (c.num as Record<string, unknown>)[f];
            if (incoming !== undefined && incoming !== (existing as unknown as Record<string, unknown>)[f]) { prevVals[f] = (existing as unknown as Record<string, unknown>)[f] ?? null; nextVals[f] = incoming; }
          }
          audits.push(auditRow(actor, "me_stock", existing.id, "import_update", prevVals, { fila: c.fila, ...nextVals, cantidad: c.cantidad, importId }, importReason(importId)));
          actualizados += 1;
        } else sinCambios += 1;
        if (next.ubicacion?.trim() && (c.text.ubicacion !== undefined || stockChanges || c.text.cliente !== undefined)) paraMapa.add(existing.id);
        continue;
      }
      // Material NUEVO (código nuevo) o fila incompleta (sin código).
      const slot = blanks[blankAt++];
      const id = slot ?? randomUUID();
      const m: MeMaterial = {
        id, codigo: c.codigo, descripcion: c.text.descripcion ?? (c.codigo || ""), cliente: c.text.cliente ?? "", producto: c.text.producto ?? "", ubicacion: c.text.ubicacion ?? "", unidad: c.text.unidad || "u",
        cantidadPorBulto: c.num.cantidadPorBulto ?? null, stockActual: 0, stockMinimo: c.num.stockMinimo ?? null, puntoReposicion: c.num.puntoReposicion ?? null,
        responsable: c.text.responsable ?? "", observacion: c.text.observacion ?? "", updatedAt: nowIso, archived: false, archivedAt: null, archivedBy: null, archivedReason: null,
        ...(c.codigo ? {} : { stockPendiente: c.cantidad && c.cantidad > 0 ? c.cantidad : null }),
      };
      if (c.codigo && c.cantidad != null && c.cantidad > 0) { addAjuste(m, 0, c.cantidad); m.stockActual = c.cantidad; }
      (slot ? updates : inserts).push({ id, payload: m });
      placed.push(id);
      audits.push(auditRow(actor, "me_stock", id, "import_create", null, { fila: c.fila, codigo: c.codigo, importId }, importReason(importId)));
      if (c.codigo) { creados += 1; if (m.ubicacion.trim() && (m.stockActual > 0)) paraMapa.add(id); } else incompletas += 1;
    }

    await bulkUpdateMaterials(tx, updates);
    for (let i = 0; i < inserts.length; i += CHUNK) await tx.insert(invMeMaterials).values(inserts.slice(i, i + CHUNK).map((r) => ({ id: r.id, payload: r.payload, updatedAt: new Date(nowIso) })));
    for (let i = 0; i < ajustes.length; i += CHUNK) await tx.insert(invAjustes).values(ajustes.slice(i, i + CHUNK).map((a) => ({ id: a.id, payload: a, createdAt: new Date(nowIso) })));
    // Filas consecutivas, en el orden del Excel, a continuación de la última escrita (sin huecos de filas vacías) y con vacías disponibles al final.
    await placeImportedMaterials(tx as never, placed);
    const summary = auditRow(actor, "me_stock", importId, "import", null, { filas: rowsIn.length, creados, actualizados, sinCambios, incompletas, ajustes: ajustes.length, errores: errores.length, importId }, importReason(importId));
    for (let i = 0; i < audits.length; i += CHUNK) await tx.insert(invAudit).values([...audits.slice(i, i + CHUNK), ...(i === 0 ? [summary] : [])].map((a) => ({ id: a.id, payload: a, createdAt: new Date(a.createdAt) })));
    if (audits.length === 0) await tx.insert(invAudit).values({ id: summary.id, payload: summary, createdAt: new Date(summary.createdAt) });
    return { importId, creados, actualizados, sinCambios, incompletas, ajustes: ajustes.length, errores, paraMapa: [...paraMapa] };
  });
}

export type MeImportUndoResult = { importId: string; revertidos: number; archivados: number; omitidos: Array<{ codigo: string; motivo: string }>; paraMapa: string[] };

/** Deshace una importación con AJUSTES inversos auditados: no toca movimientos posteriores (ingresos, egresos, OA) ajenos a ella. */
export async function undoMeImportDb(actor: InventoryActor, importId: string): Promise<MeImportUndoResult> {
  assertWrite(actor);
  if (!/^[0-9a-f-]{36}$/i.test(String(importId))) throw new InventoryValidationError("Importación inválida.");
  const db = getDb();
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${ME_SHEET_ORDER_LOCK}))`);
    const orig = ((await tx.execute(sql`select id::text as id, payload from inv_ajustes where payload->>'importId' = ${importId} and coalesce(payload->>'undoOf','') = '' order by created_at, id`)) as unknown as { rows: Array<{ id: string; payload: StockAjuste }> }).rows;
    const done = new Set(((await tx.execute(sql`select payload->>'undoOf' as u from inv_ajustes where payload->>'undoOfImport' = ${importId}`)) as unknown as { rows: Array<{ u: string }> }).rows.map((r) => r.u));
    const todo = orig.filter((o) => !done.has(o.id));
    const created = ((await tx.execute(sql`select payload->>'entityId' as id from inv_audit where payload->>'action' = 'import_create' and payload->'after'->>'importId' = ${importId}`)) as unknown as { rows: Array<{ id: string }> }).rows.map((r) => r.id);
    const matIds = [...new Set([...todo.map((o) => o.payload.entityId), ...created])];
    if (matIds.length === 0) return { importId, revertidos: 0, archivados: 0, omitidos: [], paraMapa: [] };
    const matRows = ((await tx.execute(sql`select id::text as id, payload from inv_me_materials where id in (${sql.join(matIds.map((i) => sql`${i}::uuid`), sql`, `)}) order by id for update`)) as unknown as { rows: Array<{ id: string; payload: MeMaterial }> }).rows;
    const matById = new Map(matRows.map((r) => [r.id, { ...r.payload, id: r.id }]));
    const codes = [...new Set(matRows.map((r) => normalizeMeCodigo(r.payload.codigo)).filter(Boolean))];
    await lockCodigos(tx, codes);
    const data = await loadLedgerInputs(tx, { codes });
    const nowIso = new Date().toISOString();
    const omitidos: MeImportUndoResult["omitidos"] = [];
    const out: StockAjuste[] = [];
    const updates: Array<{ id: string; payload: MeMaterial }> = [];
    const audits: Array<ReturnType<typeof auditRow>> = [];
    const running = new Map<string, number>();
    for (const o of todo) {
      const m = matById.get(o.payload.entityId);
      if (!m) continue;
      const code = normalizeMeCodigo(m.codigo);
      const base = running.get(code) ?? stockOf(code, { ...data, ajustes: [...data.ajustes, ...out] }).stock;
      let diff = -o.payload.diferencia;
      if (base + diff < -1e-9) { omitidos.push({ codigo: code, motivo: "El stock actual ya es menor: se deja en 0 (hubo egresos posteriores)." }); diff = -base; }
      if (Math.abs(diff) < 1e-9) continue;
      const a = { id: randomUUID(), module: "ME", entityId: m.id, cantidadAnterior: base, cantidadNueva: Number((base + diff).toFixed(6)), diferencia: Number(diff.toFixed(6)), motivo: `Deshacer importación desde Excel (${importId.slice(0, 8)})`, tipo: ME_AJUSTE_TIPOS[1].id, actor: actor.email, actorName: actor.displayName, actorSector: actor.sector, createdAt: nowIso, undoOf: o.id, undoOfImport: importId } as StockAjuste & Record<string, unknown>;
      out.push(a);
      running.set(code, a.cantidadNueva);
      updates.push({ id: m.id, payload: { ...m, stockActual: a.cantidadNueva, updatedAt: nowIso } });
      audits.push(auditRow(actor, "me_ajustes", m.id, "adjust", { stockActual: base }, { stockActual: a.cantidadNueva, undoOf: o.id }, a.motivo));
    }
    // Datos descriptivos que la importación CAMBIÓ en materiales existentes: se restauran solo si nadie los cambió después (lo posterior ajeno no se pisa).
    const edited = ((await tx.execute(sql`select payload from inv_audit where payload->>'action' = 'import_update' and payload->'after'->>'importId' = ${importId}`)) as unknown as { rows: Array<{ payload: { entityId: string; before: Record<string, unknown> | null; after: Record<string, unknown> } }> }).rows;
    const editedIds = [...new Set(edited.map((e) => e.payload.entityId).filter((i) => !matById.has(i)))];
    if (editedIds.length) {
      const more = ((await tx.execute(sql`select id::text as id, payload from inv_me_materials where id in (${sql.join(editedIds.map((i) => sql`${i}::uuid`), sql`, `)}) order by id for update`)) as unknown as { rows: Array<{ id: string; payload: MeMaterial }> }).rows;
      for (const r of more) matById.set(r.id, { ...r.payload, id: r.id });
    }
    for (const e of edited) {
      const m = matById.get(e.payload.entityId);
      if (!m) continue;
      const cur = updates.find((u) => u.id === m.id)?.payload ?? m;
      const restored: Record<string, unknown> = { ...(cur as unknown as Record<string, unknown>) };
      let any = false;
      for (const [f, prev] of Object.entries(e.payload.before ?? {})) {
        if ((cur as unknown as Record<string, unknown>)[f] === e.payload.after[f]) { restored[f] = prev ?? ((NUM_FIELDS as readonly string[]).includes(f) ? null : f === "unidad" ? "u" : ""); any = true; }
      }
      if (!any) continue;
      const at = updates.findIndex((u) => u.id === m.id);
      const payload = { ...(restored as unknown as MeMaterial), updatedAt: nowIso };
      if (at >= 0) updates[at] = { id: m.id, payload }; else updates.push({ id: m.id, payload });
    }
    // Los materiales que CREÓ la importación y no tienen otros movimientos vuelven a quedar fuera de la planilla (archivados; la identidad se conserva).
    let archivados = 0;
    const paraMapa: string[] = [];
    for (const id of created) {
      const m = matById.get(id);
      if (!m || m.archived) continue;
      const code = normalizeMeCodigo(m.codigo);
      const other = code && (data.ingresos.some((r) => normalizeMeCodigo(r.codigo) === code && !r.preReinicio) || data.salidas.some((r) => normalizeMeCodigo(r.codigo) === code && !r.preReinicio));
      const stockNow = code ? (running.get(code) ?? stockOf(code, { ...data, ajustes: [...data.ajustes, ...out] }).stock) : 0;
      if (other || Math.abs(stockNow) > 1e-9) continue;
      const upd = { ...(updates.find((u) => u.id === id)?.payload ?? m), archived: true, archivedAt: nowIso, archivedBy: actor.email, archivedReason: `Deshacer importación (${importId.slice(0, 8)})`, ubicacion: "", stockActual: 0, updatedAt: nowIso } as MeMaterial;
      const at = updates.findIndex((u) => u.id === id);
      if (at >= 0) updates[at] = { id, payload: upd }; else updates.push({ id, payload: upd });
      audits.push(auditRow(actor, "me_stock", id, "import_undo_archive", { archived: false }, { archived: true }, `Deshacer importación (${importId.slice(0, 8)})`));
      archivados += 1;
      paraMapa.push(id);
    }
    await bulkUpdateMaterials(tx, updates);
    for (let i = 0; i < out.length; i += CHUNK) await tx.insert(invAjustes).values(out.slice(i, i + CHUNK).map((a) => ({ id: a.id, payload: a, createdAt: new Date(nowIso) })));
    for (let i = 0; i < audits.length; i += CHUNK) await tx.insert(invAudit).values(audits.slice(i, i + CHUNK).map((a) => ({ id: a.id, payload: a, createdAt: new Date(a.createdAt) })));
    const s = auditRow(actor, "me_stock", importId, "import_undo", null, { revertidos: out.length, archivados, omitidos: omitidos.length }, `Deshacer importación (${importId.slice(0, 8)})`);
    await tx.insert(invAudit).values({ id: s.id, payload: s, createdAt: new Date(s.createdAt) });
    return { importId, revertidos: out.length, archivados, omitidos, paraMapa: [...new Set([...paraMapa, ...updates.map((u) => u.id)])] };
  });
}
