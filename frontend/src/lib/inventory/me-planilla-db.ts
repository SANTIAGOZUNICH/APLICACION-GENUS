/**
 * Planillas de Depósito ME sobre Postgres — escritura TRANSACCIONAL (Etapa 2).
 *
 * A diferencia del camino en memoria (hidratar todo → modificar → re-escribir), acá cada operación:
 *  - bloquea las filas que toca (SELECT … FOR UPDATE) y verifica la versión que vio el usuario (`updatedAt`): si otro
 *    usuario guardó antes, CONFLICTO y no se pisa nada;
 *  - serializa todo lo que mueve el stock de un código con un candado transaccional por código (pg_advisory_xact_lock):
 *    una edición de cantidades y un ajuste del mismo código nunca se cruzan;
 *  - valida TODAS las celdas antes de escribir (una inválida ⇒ no se guarda ninguna);
 *  - deja auditoría (inv_audit) con valor anterior, nuevo, usuario y motivo en la MISMA transacción.
 *
 * El stock NO se guarda como dato editable: se calcula con `computeMeStock` (ingresos − salidas que descuentan +
 * ajustes). Se corrige con un AJUSTE (motivo, historial, stock esperado) o corrigiendo el movimiento de origen.
 */
import { ensureMeReinicio } from "./me-reinicio";
import { triggerMeControlSync } from "@/lib/me-control/trigger";
import "server-only";

import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { invAjustes, invAudit, invMeIngresos, invMeMaterials, invMeSalidas } from "@/lib/db/schema";
import { formatMeBultosDisplay, meIngresoTotal, meRowSinMovimiento, multiplyTotal } from "./calcs";
import { InventoryForbiddenError, InventoryNotFoundError, InventoryValidationError, type InventoryActor } from "./inventory-service";
import { normalizeMeCodigo } from "./me-codigo";
import {
  ME_INVENTARIO_OPERATION_FIELDS,
  ME_SHEET_AUTO_ADJUST_REASON,
  MAX_ME_SHEET_CHANGES,
  MIN_AJUSTE_MOTIVO,
  ME_AJUSTE_TIPOS,
  ME_STOCK_FIELDS,
  isMeSheetField,
  manualSalidaStockError,
  meSalidaMotivo,
  meSheetModule,
  meSheetProtection,
  validateMeSheetValue,
  type MeSheetChange,
  type MeSheetResource,
  type MeSheetResult,
} from "./me-sheet-edit";
import { buildMeMovements, computeMeStock, type MeMovement } from "./me-stock-calc";
import type { StockAjuste } from "./memory-repo";
import { canReadInventory, canWriteInventory } from "./rbac";
import { reprocessIngreso } from "./me-producto-link";
import { alReinicio } from "./me-reparacion";
import { assertNoNewNegatives, MeNegativeStockError } from "./me-stock-guard";
import type { InventoryAudit, MeIngresoRow, MeInventarioViewRow, MeMaterial, MeSalidaRow } from "./types";

type Tx = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];
type AnyRow = Record<string, unknown> & { id: string; updatedAt: string };

export { MeNegativeStockError };
export class MeSheetConflictError extends Error {
  status = 409;
  code = "CONFLICT";
  constructor(message: string, readonly current?: unknown) {
    super(message);
    this.name = "MeSheetConflictError";
  }
}
/** Celdas rechazadas: nada se escribió. */
export class MeSheetPatchError extends Error {
  status: number;
  code = "CELLS_REJECTED";
  constructor(readonly results: MeSheetResult[]) {
    const firstReal = results.find((r) => !r.ok && !r.message.startsWith("No se guardó: otra celda")) ?? results.find((r) => !r.ok);
    super(firstReal && !firstReal.ok ? firstReal.message : "No se guardó.");
    this.status = results.some((r) => !r.ok && r.code === "CONFLICT") ? 409 : results.some((r) => !r.ok && r.code === "PROTECTED") ? 403 : 422;
  }
}

const tableOf = (resource: MeSheetResource) => (resource === "me_ingresos" ? invMeIngresos : resource === "me_salidas" ? invMeSalidas : invMeMaterials);
const nextVersion = (prev: string) => new Date(Math.max(Date.now(), new Date(prev).getTime() + 1 || 0)).toISOString();

function assertWrite(actor: InventoryActor, module: Parameters<typeof canWriteInventory>[1]) {
  if (actor.isSuperadmin) return;
  if (!canWriteInventory(actor.sector, module)) throw new InventoryForbiddenError(`Sector ${actor.sector} no puede modificar ${module}.`);
}
function assertRead(actor: InventoryActor, module: Parameters<typeof canReadInventory>[1]) {
  if (actor.isSuperadmin) return;
  if (!canReadInventory(actor.sector, module)) throw new InventoryForbiddenError(`Sector ${actor.sector} no puede ver ${module}.`);
}

/** Ediciones de un registro posteriores al reinicio, en orden. */
async function auditoriaDesdeReinicio(tx: Tx, entityId: string): Promise<InventoryAudit[]> {
  const rows = await tx
    .select({ payload: invAudit.payload })
    .from(invAudit)
    .where(sql`${invAudit.payload}->>'entityId' = ${entityId} and ${invAudit.createdAt} > coalesce((select created_at from inv_me_reinicios order by created_at limit 1), 'infinity'::timestamptz)`)
    .orderBy(invAudit.createdAt);
  return rows.map((r) => r.payload as InventoryAudit);
}

/** Candado transaccional por código: todo lo que cambia el stock de un código se serializa. */
export async function lockCodigos(tx: Tx, codigos: Iterable<string>) {
  for (const c of [...new Set([...codigos].map(normalizeMeCodigo).filter(Boolean))].sort()) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`genus-me-stock:${c}`}))`);
  }
}

/** Mismo criterio que `normalizeMeCodigo` (trim, espacios colapsados, mayúsculas), evaluado en SQL. */
const codigoNormSql = (col: unknown) => sql`upper(regexp_replace(btrim(coalesce(${col}->>'codigo','')), '\\s+', ' ', 'g'))`;

/**
 * Libro mayor ME. Con `codes` se leen SOLO los movimientos y materiales de esos códigos (el cálculo de stock de un código solo mira lo suyo):
 * a escala real (miles de movimientos) evita traer y recorrer todo el historial por cada celda guardada.
 */
export async function loadLedgerInputs(tx: Tx | ReturnType<typeof getDb>, opts: { codes?: string[] } = {}) {
  const codes = opts.codes ? [...new Set(opts.codes.map((c) => normalizeMeCodigo(c)).filter(Boolean))] : null;
  if (codes) {
    if (!codes.length) return { ingresos: [] as MeIngresoRow[], salidas: [] as MeSalidaRow[], materials: [] as MeMaterial[], ajustes: [] as StockAjuste[] };
    const [ingresos, salidas, materials] = await Promise.all([
      tx.select({ payload: invMeIngresos.payload }).from(invMeIngresos).where(sql`${codigoNormSql(invMeIngresos.payload)} in (${sql.join(codes.map((c) => sql`${c}`), sql`, `)})`),
      tx.select({ payload: invMeSalidas.payload }).from(invMeSalidas).where(sql`${codigoNormSql(invMeSalidas.payload)} in (${sql.join(codes.map((c) => sql`${c}`), sql`, `)})`),
      tx.select({ payload: invMeMaterials.payload }).from(invMeMaterials).where(sql`${codigoNormSql(invMeMaterials.payload)} in (${sql.join(codes.map((c) => sql`${c}`), sql`, `)})`),
    ]);
    const mats = materials.map((r) => r.payload as MeMaterial);
    const ids = mats.map((m) => m.id);
    const ajustes = ids.length ? await tx.select({ payload: invAjustes.payload }).from(invAjustes).where(sql`${invAjustes.payload}->>'entityId' in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`) : [];
    return { ingresos: ingresos.map((r) => r.payload as MeIngresoRow), salidas: salidas.map((r) => r.payload as MeSalidaRow), materials: mats, ajustes: ajustes.map((r) => r.payload as StockAjuste) };
  }
  const [ingresos, salidas, materials, ajustes] = await Promise.all([
    tx.select({ payload: invMeIngresos.payload }).from(invMeIngresos),
    tx.select({ payload: invMeSalidas.payload }).from(invMeSalidas),
    tx.select({ payload: invMeMaterials.payload }).from(invMeMaterials),
    tx.select({ payload: invAjustes.payload }).from(invAjustes),
  ]);
  return {
    ingresos: ingresos.map((r) => r.payload as MeIngresoRow),
    salidas: salidas.map((r) => r.payload as MeSalidaRow),
    materials: materials.map((r) => r.payload as MeMaterial),
    ajustes: ajustes.map((r) => r.payload as StockAjuste),
  };
}
type LedgerInputs = Awaited<ReturnType<typeof loadLedgerInputs>>;
export function stockOf(codigo: string, data: LedgerInputs) {
  const c = normalizeMeCodigo(codigo);
  const materialIds = new Set(data.materials.filter((m) => normalizeMeCodigo(m.codigo) === c).map((m) => m.id));
  return { stock: computeMeStock(c, { ...data, materialIds }), materialIds };
}

export function auditRow(actor: InventoryActor, module: string, entityId: string, action: string, before: Record<string, unknown> | null, after: Record<string, unknown> | null, reason: string | null): InventoryAudit {
  return { id: randomUUID(), module, entityId, action, actor: actor.email, actorSector: actor.sector, reason, before, after, createdAt: new Date().toISOString() };
}

/** Material del código (o uno nuevo) — el inventario se agrupa por código. */
async function ensureMaterialForCodigo(tx: Tx, codigo: string, hint: { descripcion?: string; cliente?: string; ubicacion?: string; unidad?: string }, actor: InventoryActor): Promise<string> {
  const rows = await tx.select({ payload: invMeMaterials.payload }).from(invMeMaterials);
  const found = rows.map((r) => r.payload as MeMaterial).filter((m) => normalizeMeCodigo(m.codigo) === codigo).sort((a, b) => Number(Boolean(a.archived)) - Number(Boolean(b.archived)) || a.id.localeCompare(b.id))[0];
  if (found) {
    // Solo había un material ARCHIVADO con ese código: se reactiva (como el alta por servicio) para que el ingreso impacte en una fila visible de Inventario ME.
    if (found.archived) {
      const back: MeMaterial = { ...found, archived: false, archivedAt: null, archivedBy: null, archivedReason: null, updatedAt: new Date().toISOString() };
      await tx.update(invMeMaterials).set({ payload: back, updatedAt: new Date(back.updatedAt) }).where(eq(invMeMaterials.id, found.id));
      const a = auditRow(actor, "me_stock", found.id, "restore", { archived: true }, { archived: false }, "Reactivado por un ingreso con su código");
      await tx.insert(invAudit).values({ id: a.id, payload: a, createdAt: new Date(a.createdAt) });
    }
    return found.id;
  }
  const now = new Date().toISOString();
  const mat: MeMaterial = {
    id: randomUUID(), codigo, descripcion: hint.descripcion?.trim() || codigo, cliente: hint.cliente ?? "", ubicacion: hint.ubicacion ?? "", unidad: hint.unidad || "u",
    cantidadPorBulto: null, stockActual: 0, stockMinimo: null, puntoReposicion: null, responsable: "", observacion: "", updatedAt: now, archived: false, archivedAt: null, archivedBy: null, archivedReason: null,
  };
  await tx.insert(invMeMaterials).values({ id: mat.id, payload: mat, updatedAt: new Date(now) });
  await tx.insert(invAudit).values((() => { const a = auditRow(actor, "me_stock", mat.id, "create", null, { codigo }, "Alta automática por código nuevo en la planilla"); return { id: a.id, payload: a, createdAt: new Date(a.createdAt) }; })());
  return mat.id;
}

/**
 * Edición por celda de Ingresos / Salidas / Inventario ME. Todo-o-nada; devuelve las filas confirmadas por la base.
 * Lanza MeSheetPatchError con el resultado por celda si alguna se rechaza (nada se escribe).
 */
async function patchMeSheetCellsImpl(actor: InventoryActor, resource: MeSheetResource, changes: MeSheetChange[]): Promise<{ items: AnyRow[] }> {
  assertWrite(actor, meSheetModule(resource));
  if (!Array.isArray(changes) || changes.length === 0 || changes.length > MAX_ME_SHEET_CHANGES) {
    throw new InventoryValidationError(`Entre 1 y ${MAX_ME_SHEET_CHANGES} celdas por operación.`);
  }
  const table = tableOf(resource);
  const db = getDb();
  return db.transaction(async (tx) => {
    const ids = [...new Set(changes.map((c) => String(c?.id ?? "")))].filter((id) => /^[0-9a-f-]{36}$/i.test(id));
    // ORDEN DE BLOQUEOS (evita interbloqueos con el guardado por servicio y otras ediciones): primero los códigos (advisory, ordenados), después las filas.
    if (ids.length) {
      const peek = await tx.select({ payload: table.payload }).from(table).where(inArray(table.id, ids));
      const codes = peek.map((r) => String((r.payload as AnyRow).codigo ?? ""));
      for (const c of changes) if (c?.field === "codigo") codes.push(String(c.value ?? ""));
      await lockCodigos(tx, codes);
    }
    const found = ids.length ? await tx.select({ id: table.id, payload: table.payload }).from(table).where(inArray(table.id, ids)).for("update") : [];
    const rows = new Map(found.map((r) => [r.id, r.payload as AnyRow]));
    const results: MeSheetResult[] = changes.map(() => ({ ok: true }));
    const patches = new Map<string, Record<string, unknown>>();
    const reasons = new Map<string, string>();
    const ops: Array<{ i: number; c: MeSheetChange; row: AnyRow; value: string | number | boolean | null }> = [];
    changes.forEach((c, i) => {
      const row = rows.get(String(c?.id));
      if (!row) return void (results[i] = { ok: false, code: "NOT_FOUND", message: "El registro ya no existe." });
      if (!isMeSheetField(resource, c.field)) return void (results[i] = { ok: false, code: "PROTECTED", message: "Columna calculada: no se edita." });
      const prot = meSheetProtection(resource, row as never, c.field, actor.sector, actor.isSuperadmin);
      if (prot) return void (results[i] = { ok: false, code: "PROTECTED", message: prot });
      // Planilla: gana el último guardado en datos descriptivos (la fila se actualiza campo por campo y queda auditada).
      // La versión solo protege lo que mueve stock en Salidas. Inventario e Ingresos (como Ingresos MP): el stock ME es CALCULADO desde los ingresos y la fila queda bloqueada en la transacción → gana el último guardado, sin falsos conflictos.
      if (resource === "me_salidas" && ME_STOCK_FIELDS.has(c.field) && row.updatedAt !== c.expectedVersion) return void (results[i] = { ok: false, code: "CONFLICT", message: "Otro usuario modificó este registro mientras editabas. Recargá y revisá antes de guardar." });
      const v = validateMeSheetValue(resource, c.field, c.value);
      if (!v.ok) return void (results[i] = { ok: false, code: "INVALID", message: v.message });
      // INFORMACIÓN DESACTUALIZADA: la persona escribió en una celda que VEÍA vacía, pero otra sesión ya la completó. No se pisa en silencio el dato ajeno
      // (típico: dos personas cargan la misma fila en blanco con las pantallas sin refrescar). Se rechaza ese cambio y la planilla se actualiza; sin falsos
      // conflictos: solo aplica cuando el cliente informa explícitamente que la celda estaba vacía y hoy tiene otro valor.
      if ((resource === "me_ingresos" || resource === "me_inventario") && c.expectedValue === "" && c.field !== "stockTotal" && c.field !== "bultosStock") {
        const cur = (row as Record<string, unknown>)[c.field];
        const curEmpty = cur == null || (typeof cur === "string" && cur.trim() === "") || (typeof cur === "number" && cur === 0);
        if (!curEmpty && String(cur) !== String(v.value ?? "")) return void (results[i] = { ok: false, code: "CONFLICT", message: "Esa celda ya fue completada desde otra sesión: se actualizó la fila y no se pisó nada." });
      }
      if (resource === "me_inventario" && ME_INVENTARIO_OPERATION_FIELDS.has(c.field)) {
        // CÓDIGO / CANTIDAD TOTAL / BULTOS no son datos del material: son operaciones (renombrar, ajustar) que se aplican abajo.
        ops.push({ i, c, row, value: v.value });
        if (c.reason?.trim()) reasons.set(row.id, c.reason.trim());
        return;
      }
      const patch = patches.get(row.id) ?? {};
      patch[c.field] = c.field === "codigo" ? normalizeMeCodigo(String(v.value)) : v.value;
      patches.set(row.id, patch);
      if (c.reason?.trim()) reasons.set(row.id, c.reason.trim());
    });
    const reject = (): never => {
      changes.forEach((_, i) => {
        if (results[i]!.ok) results[i] = { ok: false, code: "INVALID", message: "No se guardó: otra celda del mismo cambio fue rechazada." };
      });
      throw new MeSheetPatchError(results);
    };
    if (results.some((r) => !r.ok)) reject();

    // TOTAL (= bultos × cantidad) es derivado: escribirlo corrige la cantidad por bulto (total ÷ bultos); el total se recalcula.
    for (const [id, patch] of patches) {
      if (!("total" in patch)) continue;
      const total = patch.total as number | null;
      delete patch.total;
      const bultos = "bultos" in patch ? (patch.bultos as number | null) : ((rows.get(id)!.bultos as number | null | undefined) ?? null);
      patch.cantidad = total == null ? null : bultos && bultos > 0 ? Math.round((total / bultos) * 1e6) / 1e6 : total;
      // Total escrito a mano en un ingreso sin bultos: se toma como 1 bulto.
      if (resource === "me_ingresos" && total != null && !(bultos && bultos > 0)) patch.bultos = 1;
    }
    // Armar cada fila nueva y validar reglas de negocio (anti doble descuento, duplicados).
    const prepared: Array<{ id: string; before: AnyRow; next: AnyRow; changed: string[] }> = [];
    // Solo si la edición puede crear un duplicado (remito / código / cantidades / fecha): editar proveedor, cliente… no lee toda la tabla.
    const needsDupScan = resource === "me_ingresos" && [...patches.values()].some((pt) => ["remitoNro", "codigo", "bultos", "cantidad", "total", "fecha"].some((f) => f in pt));
    const all = needsDupScan ? ((await tx.select({ payload: invMeIngresos.payload }).from(invMeIngresos)).map((r) => r.payload as MeIngresoRow)) : [];
    for (const [id, patch] of patches) {
      const before = rows.get(id)!;
      const next: AnyRow = { ...before, ...patch, updatedBy: actor.email, updatedAt: nextVersion(before.updatedAt) };
      const changed = Object.keys(patch).filter((f) => JSON.stringify(before[f] ?? null) !== JSON.stringify(next[f] ?? null));
      if (changed.length === 0) continue;
      if (resource !== "me_inventario") {
        const bultos = next.bultos as number | null;
        const cantidad = next.cantidad as number | null;
        if (resource === "me_salidas") next.total = multiplyTotal(bultos, cantidad) ?? cantidad ?? null;
        // Ingreso: el total solo se recalcula si cambian las cantidades (o recién se le pone código). Editar otra celda de un registro
        // viejo sin total no suma stock por sí solo: eso pasa por el diagnóstico y la recuperación autorizada.
        else if ("bultos" in patch || "cantidad" in patch || ("codigo" in patch && !String(before.codigo ?? "").trim())) next.total = meIngresoTotal(bultos, cantidad);
        // Cantidad escrita en una fila que al reinicio no la tenía (en blanco o a medio completar): es un movimiento nuevo.
        if (before.preReinicio && meRowSinMovimiento(alReinicio(before, await auditoriaDesdeReinicio(tx, id)))) delete next.preReinicio;
      }
      if (resource === "me_salidas") {
        if ("motivoSalida" in patch && !("descuentaStock" in patch)) {
          const m = meSalidaMotivo(next.motivoSalida as string);
          if (m) next.descuentaStock = m.descuenta;
        }
        // Solo si la edición toca campos que mueven stock: vaciar un comentario o un cliente nunca queda bloqueado por una regla de stock.
        const err = changed.some((f) => ME_STOCK_FIELDS.has(f)) ? manualSalidaStockError(next as never) : null;
        if (err) {
          changes.forEach((c, i) => { if (c.id === id) results[i] = { ok: false, code: "INVALID", message: err }; });
          continue;
        }
      }
      if (resource === "me_ingresos" && changed.some((f) => ["remitoNro", "codigo", "bultos", "cantidad", "fecha"].includes(f))) {
        const n = next as unknown as MeIngresoRow;
        const dup = n.remitoNro?.trim() && all.find((r) => r.id !== id && !r.anulado && r.remitoNro.trim().toUpperCase() === n.remitoNro.trim().toUpperCase() && normalizeMeCodigo(r.codigo) === normalizeMeCodigo(n.codigo) && (r.total ?? null) === (n.total ?? null) && r.fecha === n.fecha);
        if (dup) {
          changes.forEach((c, i) => { if (c.id === id) results[i] = { ok: false, code: "DUPLICATE", message: `Quedaría duplicado del ingreso ${dup.ingresoNro} (mismo remito, código, cantidad y fecha).` }; });
          continue;
        }
      }
      prepared.push({ id, before, next, changed });
    }
    if (results.some((r) => !r.ok)) reject();

    // Lo que mueve stock se serializa por código (viejo y nuevo).
    if (resource !== "me_inventario") {
      await lockCodigos(tx, prepared.flatMap((p) => [String(p.before.codigo ?? ""), String(p.next.codigo ?? "")]));
    }
    // Libro mayor ANTES (con los códigos ya bloqueados): la guarda de stock negativo compara contra esto.
    const affectedCodes = prepared.flatMap((p) => [String(p.before.codigo ?? ""), String(p.next.codigo ?? "")]);
    const ledgerBefore = resource !== "me_inventario" && prepared.length ? await loadLedgerInputs(tx, { codes: affectedCodes }) : null;
    for (const p of prepared) {
      if (resource !== "me_inventario" && p.changed.includes("codigo")) {
        p.next.materialId = await ensureMaterialForCodigo(tx, String(p.next.codigo), { descripcion: String(p.next.descripcionInsumo ?? p.next.descripcion ?? ""), cliente: String(p.next.cliente ?? ""), ubicacion: String(p.next.ubicacion ?? ""), unidad: String(p.next.unidad ?? "u") }, actor);
      }
      const res = await tx.update(table).set({ payload: p.next, updatedAt: new Date() }).where(and(eq(table.id, p.id), sql`${table.payload}->>'updatedAt' = ${p.before.updatedAt}`)).returning({ id: table.id });
      if (res.length === 0) throw new MeSheetConflictError("Otro usuario modificó este registro mientras editabas. Recargá y revisá.");
      const fields = [...p.changed, ...(p.changed.some((f) => f === "bultos" || f === "cantidad") ? ["total"] : [])];
      const a = auditRow(actor, meSheetModule(resource), p.id, "cell_edit", Object.fromEntries(fields.map((f) => [f, p.before[f] ?? null])), Object.fromEntries(fields.map((f) => [f, p.next[f] ?? null])), reasons.get(p.id) ?? null);
      await tx.insert(invAudit).values({ id: a.id, payload: a, createdAt: new Date(a.createdAt) });
    }
    if (ledgerBefore) {
      // Nunca stock negativo: editar/borrar un ingreso o subir una salida no puede dejar un código por debajo de 0 (todo-o-nada: se revierte la transacción).
      const ledgerAfter = await loadLedgerInputs(tx, { codes: affectedCodes });
      assertNoNewNegatives(affectedCodes, ledgerBefore, ledgerAfter);
    }
    // Ingreso editado (producto, cliente, código o cantidades): se resuelve su pedido por cliente + producto y se RECALCULA su
    // snapshot de DIFERENCIA (el resultado anterior queda en la auditoría). Sin tocar stock.
    if (resource === "me_ingresos") {
      for (const p of prepared) {
        if (!p.changed.some((f) => ["producto", "cliente", "codigo", "bultos", "cantidad", "total"].includes(f))) continue;
        await reprocessIngreso(tx, actor, p.id, { resetSnapshot: true });
      }
    }
    const items: AnyRow[] = prepared.map((p) => p.next);
    for (const op of ops) {
      const [fresh] = await tx.select({ payload: invMeMaterials.payload }).from(invMeMaterials).where(eq(invMeMaterials.id, op.row.id)).for("update");
      const mat = (fresh?.payload ?? op.row) as unknown as MeMaterial;
      const fail = (code: "INVALID" | "CONFLICT", message: string): never => {
        results[op.i] = { ok: false, code, message };
        return reject();
      };
      const oldCodigo = normalizeMeCodigo(mat.codigo);
      if (op.c.field === "codigo") {
        const nu = normalizeMeCodigo(String(op.value));
        if (!nu && oldCodigo) {
          // Quitar el código (Supr en la celda) NUNCA se bloquea: si el material tiene movimientos, estos se DESVINCULAN con él (quedan sin código, marcados con el
          // código de origen) y se re-vinculan solos al escribir un código (el mismo u otro). Nada se pierde: el historial y los ajustes siguen ligados al material.
          await lockCodigos(tx, [oldCodigo]);
          let detached = 0;
          const nowD = new Date();
          for (const tbl of [invMeIngresos, invMeSalidas] as const) {
            const rowsT = await tx.select({ id: tbl.id, payload: tbl.payload }).from(tbl).where(sql`${codigoNormSql(tbl.payload)} = ${oldCodigo}`);
            for (const r of rowsT) {
              const pl = r.payload as AnyRow;
              await tx.update(tbl).set({ payload: { ...pl, codigo: "", codigoDesvinculado: oldCodigo, updatedAt: nextVersion(pl.updatedAt) }, updatedAt: nowD }).where(eq(tbl.id, r.id));
              detached += 1;
            }
          }
          const cleared = { ...mat, codigo: "", codigoDesvinculado: detached > 0 ? oldCodigo : (mat as { codigoDesvinculado?: string | null }).codigoDesvinculado ?? null, updatedAt: nextVersion(mat.updatedAt) } as unknown as MeMaterial;
          await tx.update(invMeMaterials).set({ payload: cleared, updatedAt: new Date() }).where(eq(invMeMaterials.id, mat.id));
          const a0 = auditRow(actor, "me_stock", mat.id, "cell_edit", { codigo: oldCodigo }, { codigo: "", movimientosDesvinculados: detached }, reasons.get(mat.id) ?? "Código quitado desde la planilla de Inventario ME");
          await tx.insert(invAudit).values({ id: a0.id, payload: a0, createdAt: new Date(a0.createdAt) });
          const at0 = items.findIndex((x) => x.id === mat.id);
          if (at0 >= 0) items[at0] = { ...items[at0]!, codigo: "", updatedAt: cleared.updatedAt };
          else items.push(cleared as unknown as AnyRow);
          continue;
        }
        if (!nu || nu === oldCodigo) continue;
        await lockCodigos(tx, [oldCodigo, nu]);
        const mats = (await loadLedgerInputs(tx, { codes: [nu, oldCodigo] })).materials;
        if (mats.some((m) => m.id !== mat.id && !m.archived && normalizeMeCodigo(m.codigo) === nu)) return fail("INVALID", `El código ${nu} ya pertenece a otro material: no se pueden mezclar dos materiales.`);
        if (oldCodigo && mats.some((m) => m.id !== mat.id && !m.archived && normalizeMeCodigo(m.codigo) === oldCodigo)) return fail("INVALID", `Hay otro material con el mismo código ${oldCodigo}: unificalos antes de cambiar el código.`);
        const now = new Date();
        const next = { ...mat, codigo: nu, codigoDesvinculado: null, updatedAt: nextVersion(mat.updatedAt) };
        await tx.update(invMeMaterials).set({ payload: next, updatedAt: now }).where(eq(invMeMaterials.id, mat.id));
        // Los movimientos se identifican por código: se renombran con el material (el stock del código viejo pasa completo al nuevo).
        let moved = 0;
        // Una fila SIN código (en blanco) no tiene movimientos: nunca se «renombran» los registros vacíos de otras planillas.
        const desv = normalizeMeCodigo((mat as { codigoDesvinculado?: string | null }).codigoDesvinculado);
        for (const [tbl, label] of oldCodigo || desv ? ([[invMeIngresos, "ingresos"], [invMeSalidas, "salidas"]] as const) : []) {
          // Con código: sus movimientos. Sin código pero con movimientos desvinculados: SOLO los que él mismo dejó marcados (nunca los registros vacíos de otras planillas).
          const rowsT = await tx.select({ id: tbl.id, payload: tbl.payload }).from(tbl).where(oldCodigo ? sql`${codigoNormSql(tbl.payload)} = ${oldCodigo}` : sql`${codigoNormSql(tbl.payload)} = '' and upper(btrim(coalesce(${tbl.payload}->>'codigoDesvinculado',''))) = ${desv}`);
          for (const r of rowsT) {
            const pl = { ...(r.payload as AnyRow) };
            delete pl.codigoDesvinculado;
            await tx.update(tbl).set({ payload: { ...pl, codigo: nu, updatedAt: nextVersion(pl.updatedAt) }, updatedAt: now }).where(eq(tbl.id, r.id));
            moved += 1;
            void label;
          }
        }
        const a = auditRow(actor, "me_stock", mat.id, "cell_edit", { codigo: oldCodigo }, { codigo: nu, movimientosRenombrados: moved }, reasons.get(mat.id) ?? "Cambio de código desde la planilla de Inventario ME");
        await tx.insert(invAudit).values({ id: a.id, payload: a, createdAt: new Date(a.createdAt) });
        const at = items.findIndex((x) => x.id === mat.id);
        if (at >= 0) items[at] = { ...items[at]!, codigo: nu, updatedAt: next.updatedAt };
        else items.push(next as unknown as AnyRow);
        // Cantidad escrita ANTES del código: ahora que el material tiene código se carga como ajuste auditado (la cantidad llega a un código sin movimientos previos).
        const pend = mat.stockPendiente;
        if (pend != null && Number(pend) > 0) {
          const data = await loadLedgerInputs(tx, { codes: [nu] });
          const { stock } = stockOf(nu, data);
          const target = Number(pend);
          const cleared = { ...next, stockPendiente: null } as unknown as MeMaterial;
          await tx.update(invMeMaterials).set({ payload: cleared }).where(eq(invMeMaterials.id, mat.id));
          if (Math.abs(target - stock) > 1e-9) await adjustInTx(tx, actor, { materialId: mat.id, newStock: target, motivo: ME_SHEET_AUTO_ADJUST_REASON, tipo: "CORRECCION_ERROR_REGISTRO", stockNow: stock, material: cleared });
          const at2 = items.findIndex((x) => x.id === mat.id);
          const done = { ...cleared, stockActual: target } as unknown as AnyRow;
          if (at2 >= 0) items[at2] = { ...items[at2]!, ...done };
          else items.push(done);
        }
        continue;
      }
      // CANTIDAD TOTAL / BULTOS: el stock es calculado → se corrige con un AJUSTE auditado por la diferencia.
      if (!oldCodigo) {
        // Sin código todavía (fila en blanco): la cantidad queda anotada en la fila y se carga como ajuste auditado cuando se escriba el código. No se pierde ni se inventa stock.
        let pending = Number(op.value);
        if (op.c.field === "bultosStock") {
          const per = Number(mat.cantidadPorBulto ?? 0);
          if (!(per > 0)) return fail("INVALID", "Para escribir bultos completá antes «Cant. por bulto» del material (o escribí la CANTIDAD TOTAL).");
          pending = Math.round(pending * per * 1e6) / 1e6;
        }
        if (!(pending >= 0)) return fail("INVALID", "La cantidad tiene que ser un número ≥ 0.");
        const upd0 = { ...mat, stockPendiente: pending > 0 ? pending : null, updatedAt: nextVersion(mat.updatedAt) } as unknown as MeMaterial;
        await tx.update(invMeMaterials).set({ payload: upd0, updatedAt: new Date() }).where(eq(invMeMaterials.id, mat.id));
        const at0 = items.findIndex((x) => x.id === mat.id);
        if (at0 >= 0) items[at0] = { ...items[at0]!, ...(upd0 as unknown as AnyRow) };
        else items.push(upd0 as unknown as AnyRow);
        continue;
      }
      await lockCodigos(tx, [oldCodigo]);
      const data = await loadLedgerInputs(tx, { codes: [oldCodigo] });
      const { stock } = stockOf(oldCodigo, data);
      let target = Number(op.value);
      if (op.c.field === "bultosStock") {
        const per = Number(mat.cantidadPorBulto ?? 0);
        if (!(per > 0)) return fail("INVALID", "Para escribir bultos completá antes «Cant. por bulto» del material (o escribí la CANTIDAD TOTAL).");
        target = Math.round(target * per * 1e6) / 1e6;
      }
      // El valor escrito es el stock FINAL deseado y la diferencia contra el stock real queda en el ajuste auditado.
      if (Math.abs(target - stock) < 1e-9) continue; // ya es ese valor: nada que ajustar
      // …salvo que se haya escrito sobre un número VIEJO y el cambio venga de un ingreso/egreso ajeno: pisarlo lo borraría en silencio.
      // (Si lo último fue un ajuste de la misma persona —escribir dos veces seguidas— gana el último guardado.)
      if (op.c.expectedValue !== undefined) {
        const bultosCell = op.c.field === "bultosStock";
        const per = bultosCell ? Number(mat.cantidadPorBulto) : 1;
        const written = op.c.expectedValue.trim();
        const parsed = written === "" ? { ok: true as const, value: 0 } : validateMeSheetValue("me_inventario", op.c.field, written);
        /** ¿Lo que la persona veía en la celda corresponde a este stock? (BULTOS puede verse como «3 completos + 5 unidades»). */
        const sawStock = (n: number) => (parsed.ok ? Math.abs(Number(parsed.value ?? 0) * per - n) <= Math.max(1e-6, bultosCell ? per * 0.01 : 0) : written === formatMeBultosDisplay(n, per));
        if (!sawStock(stock)) {
          // Excepción: escribir dos veces seguidas. Vale solo si el stock es exactamente el que dejó mi último ajuste (nada ajeno entró después)
          // y lo que veía es el valor anterior de mi propia cadena de ajustes.
          const mine = data.ajustes.filter((x) => x.module === "ME" && !x.preReinicio && data.materials.some((m) => m.id === x.entityId)).sort((x, y) => y.createdAt.localeCompare(x.createdAt));
          let expectedNext = stock;
          let ownChain = false;
          for (const x of mine) {
            if (x.actor !== actor.email || Math.abs(x.cantidadNueva - expectedNext) > 1e-6) break;
            if (sawStock(x.cantidadAnterior)) {
              ownChain = true;
              break;
            }
            expectedNext = x.cantidadAnterior;
          }
          if (!ownChain) return fail("CONFLICT", `El stock de ${oldCodigo} cambió mientras editabas (ahora ${stock.toLocaleString("es-AR")}): no se pisó nada. Revisá el número y volvé a escribirlo.`);
        }
      }
      if (target < 0) return fail("INVALID", `El stock no puede quedar negativo (${oldCodigo}: se pidió ${target.toLocaleString("es-AR")}).`);
      await adjustInTx(tx, actor, { materialId: mat.id, newStock: target, motivo: reasons.get(mat.id) ?? ME_SHEET_AUTO_ADJUST_REASON, tipo: "CORRECCION_ERROR_REGISTRO", stockNow: stock, material: mat });
      const at = items.findIndex((x) => x.id === mat.id);
      const upd = { ...mat, stockActual: target } as unknown as AnyRow;
      if (at >= 0) items[at] = { ...items[at]!, stockActual: target };
      else items.push(upd);
    }
    return { items };
  });
}

export interface MeAjusteInput {
  materialId: string;
  /** Stock que el usuario vio al decidir el ajuste: si cambió en el medio, conflicto (no se ajusta sobre otro número). */
  expectedStock: number;
  /** Stock real después del ajuste (conteo / corrección). Nunca se fuerza a 0 automáticamente. */
  newStock: number;
  motivo: string;
  tipo: string;
}

/** Ajuste dentro de una transacción ya abierta (la planilla lo usa junto con las demás celdas; todo-o-nada). */
async function adjustInTx(
  tx: Tx,
  actor: InventoryActor,
  input: { materialId: string; newStock: number; motivo: string; tipo: string; stockNow: number; material: MeMaterial }
): Promise<{ stockAnterior: number; stockActual: number; ajuste: StockAjuste }> {
  const { material: mat, stockNow: stock, newStock, motivo } = input;
  const tipo = ME_AJUSTE_TIPOS.some((t) => t.id === input.tipo) ? input.tipo : "OTRO";
  const diferencia = Number((newStock - stock).toFixed(6));
  const now = new Date();
  const ajuste: StockAjuste & { tipo: string; actorName?: string } = {
    id: randomUUID(), module: "ME", entityId: mat.id, cantidadAnterior: stock, cantidadNueva: newStock, diferencia,
    motivo, tipo, actor: actor.email, actorName: actor.displayName, actorSector: actor.sector, createdAt: now.toISOString(),
  };
  await tx.insert(invAjustes).values({ id: ajuste.id, payload: ajuste, createdAt: now });
  const a = auditRow(actor, "me_ajustes", mat.id, "adjust", { stockActual: stock }, { stockActual: newStock, tipo }, motivo);
  await tx.insert(invAudit).values({ id: a.id, payload: a, createdAt: now });
  // Cache del saldo en el material (el valor de verdad es el cálculo). No cambia su versión de datos.
  await tx.update(invMeMaterials).set({ payload: { ...mat, codigo: normalizeMeCodigo(mat.codigo), stockActual: newStock }, updatedAt: now }).where(eq(invMeMaterials.id, mat.id));
  return { stockAnterior: stock, stockActual: newStock, ajuste };
}

/** Ajuste de inventario ME auditado: crea un movimiento AJUSTE (diferencia) — el stock sigue siendo calculado. */
async function adjustMeStockDbImpl(actor: InventoryActor, input: MeAjusteInput): Promise<{ stockAnterior: number; stockActual: number; ajuste: StockAjuste }> {
  assertWrite(actor, "me_ajustes");
  const motivo = String(input.motivo ?? "").trim();
  if (motivo.length < MIN_AJUSTE_MOTIVO) throw new InventoryValidationError(`El ajuste requiere un motivo (mín. ${MIN_AJUSTE_MOTIVO} caracteres).`);
  const newStock = Number(input.newStock);
  if (!Number.isFinite(newStock) || newStock < 0 || newStock > 1_000_000_000) throw new InventoryValidationError("El stock corregido debe ser un número ≥ 0.");
  const db = getDb();
  return db.transaction(async (tx) => {
    const [peek] = await tx.select({ payload: invMeMaterials.payload }).from(invMeMaterials).where(eq(invMeMaterials.id, input.materialId));
    if (peek) await lockCodigos(tx, [String((peek.payload as MeMaterial).codigo ?? "")]); // primero el código, después la fila (mismo orden que el resto)
    const [matRow] = await tx.select({ payload: invMeMaterials.payload }).from(invMeMaterials).where(eq(invMeMaterials.id, input.materialId)).for("update");
    if (!matRow) throw new InventoryNotFoundError("Material ME no encontrado.");
    const mat = matRow.payload as MeMaterial;
    if (mat.archived) throw new InventoryValidationError("Material archivado: no se ajusta.");
    const codigo = normalizeMeCodigo(mat.codigo);
    if (!codigo) throw new InventoryValidationError("El material no tiene código.");
    await lockCodigos(tx, [codigo]);
    const data = await loadLedgerInputs(tx, { codes: [codigo] });
    const { stock } = stockOf(codigo, data);
    if (Math.abs(stock - Number(input.expectedStock)) > 1e-9) {
      throw new MeSheetConflictError(`El stock de ${codigo} cambió mientras ajustabas (ahora ${stock}). Revisá antes de ajustar.`, { stockActual: stock });
    }
    if (Number((newStock - stock).toFixed(6)) === 0) throw new InventoryValidationError("El stock ya es ese valor: no hay nada que ajustar.");
    return adjustInTx(tx, actor, { materialId: mat.id, newStock, motivo, tipo: input.tipo, stockNow: stock, material: mat });
  });
}

/** Libro de movimientos (con saldo) del código de un material. */
export async function meMovementsDb(actor: InventoryActor, materialId: string): Promise<{ codigo: string; stockActual: number; movimientos: MeMovement[] }> {
  assertRead(actor, "me_stock");
  const db = getDb();
  const data = await loadLedgerInputs(db);
  const mat = data.materials.find((m) => m.id === materialId);
  if (!mat) throw new InventoryNotFoundError("Material ME no encontrado.");
  const codigo = normalizeMeCodigo(mat.codigo);
  const { stock, materialIds } = stockOf(codigo, data);
  return { codigo, stockActual: stock, movimientos: buildMeMovements(codigo, { ...data, materialIds }) };
}

/** Historial de cambios de un registro (ingreso, salida o material). */
export async function meHistoryDb(actor: InventoryActor, entityId: string): Promise<InventoryAudit[]> {
  assertRead(actor, "me_stock");
  const rows = await getDb().select({ payload: invAudit.payload }).from(invAudit).where(sql`${invAudit.payload}->>'entityId' = ${entityId}`).orderBy(desc(invAudit.createdAt)).limit(300);
  return rows.map((r) => r.payload as InventoryAudit);
}

export type MeDeletionEntry = { id: string; module: string; entityId: string; action: string; actor: string; createdAt: string; before: Record<string, unknown> | null };

/** Historial interno de eliminaciones de Depósito ME (bajas lógicas): quién, cuándo y cómo era el registro. Solo auditoría; no vuelve a las tablas. */
export async function meDeletionHistoryDb(actor: InventoryActor, module: "me_ingresos" | "me_salidas" | "me_stock", limit = 200): Promise<MeDeletionEntry[]> {
  assertRead(actor, module);
  const rows = await getDb()
    .select({ payload: invAudit.payload })
    .from(invAudit)
    .where(sql`${invAudit.payload}->>'module' = ${module} and ${invAudit.payload}->>'action' in ('anular','archive')`)
    .orderBy(desc(invAudit.createdAt))
    .limit(Math.min(Math.max(limit, 1), 500));
  return rows.map((r) => {
    const a = r.payload as InventoryAudit;
    return { id: a.id, module: a.module, entityId: a.entityId, action: a.action, actor: a.actor, createdAt: a.createdAt, before: (a.before as Record<string, unknown> | null) ?? null };
  });
}

/** Stock calculado por código directamente desde la base (para verificación y para la UI tras un ajuste). */
export async function meStockByCodigoDb(codigo: string): Promise<number> {
  return stockOf(codigo, await loadLedgerInputs(getDb())).stock;
}


export const MIN_RECUPERAR_MOTIVO = 5;
export type MeRecoverResult = {
  /** true = el ingreso ya estaba vigente (doble clic / otra sesión): no se hizo nada y el stock no cambió. */
  replayed: boolean;
  row: MeIngresoRow;
  /** Stock calculado del código DESPUÉS de recuperar (ingresos vigentes − salidas + ajustes). */
  stock: number;
  /** Estado del ingreso en el mapa de Ubicaciones: UBICADO = la cantidad sigue en el mapa; RETIRADO = se retiró al anularlo (hay que volver a ubicarla); null = nunca se ubicó. */
  ubicacion: "UBICADO" | "RETIRADO" | null;
};

/**
 * RECUPERAR un ingreso ME anulado (reactivarlo): transaccional, idempotente, con auditoría (quién / cuándo / motivo).
 * El stock ME es CALCULADO (Σ ingresos no anulados − salidas + ajustes): anular lo saca de la suma y recuperar lo vuelve a sumar
 * UNA sola vez; un segundo intento (doble clic, otra sesión) encuentra el ingreso ya vigente y no hace nada. Se rechaza si volver a
 * sumarlo duplicaría otro ingreso vigente (mismo remito, código, cantidad y fecha). El mapa de Ubicaciones NO se toca (su retiro
 * fue una acción explícita): se informa el estado para que Depósito lo vuelva a ubicar si hace falta.
 */
async function recoverMeIngresoImpl(actor: InventoryActor, input: { id: string; reason: string }): Promise<MeRecoverResult> {
  assertWrite(actor, "me_ingresos");
  const id = String(input.id ?? "");
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new InventoryValidationError("Ingreso inválido.");
  const motivo = String(input.reason ?? "").trim();
  if (motivo.length < MIN_RECUPERAR_MOTIVO) throw new InventoryValidationError(`Indicá el motivo de la recuperación (mín. ${MIN_RECUPERAR_MOTIVO} caracteres).`);
  return getDb().transaction(async (tx) => {
    const [found] = await tx.select({ payload: invMeIngresos.payload }).from(invMeIngresos).where(eq(invMeIngresos.id, id)).for("update");
    if (!found) throw new InventoryNotFoundError("Ingreso ME no encontrado.");
    const before = found.payload as MeIngresoRow;
    const codigo = normalizeMeCodigo(before.codigo);
    await lockCodigos(tx, [codigo]);
    const placement = async (): Promise<MeRecoverResult["ubicacion"]> => {
      const r = await tx.execute(sql`select status from deposito_ingreso_ubicacion where ingreso_id = ${id} limit 1`).catch(() => null);
      const st = (r?.rows?.[0] as { status?: string } | undefined)?.status;
      return st === "UBICADO" || st === "RETIRADO" ? st : null;
    };
    if (!before.anulado) {
      const data = await loadLedgerInputs(tx, { codes: [codigo] });
      return { replayed: true, row: before, stock: codigo ? stockOf(codigo, data).stock : 0, ubicacion: await placement() };
    }
    const all = (await tx.select({ payload: invMeIngresos.payload }).from(invMeIngresos)).map((r) => r.payload as MeIngresoRow);
    const dup = before.remitoNro?.trim() && all.find((r) => r.id !== id && !r.anulado && r.remitoNro.trim().toUpperCase() === before.remitoNro.trim().toUpperCase() && normalizeMeCodigo(r.codigo) === codigo && (r.total ?? null) === (before.total ?? null) && r.fecha === before.fecha);
    if (dup) throw new InventoryValidationError(`No se puede recuperar: duplicaría el ingreso vigente ${dup.ingresoNro} (mismo remito, código, cantidad y fecha). Anulá o corregí ese ingreso primero.`);
    const now = new Date().toISOString();
    const next: MeIngresoRow = {
      ...before,
      codigo: before.codigo,
      anulado: false,
      anuladoAt: null,
      anuladoReason: null,
      recoveredAt: now,
      recoveredBy: actor.email,
      recoveredReason: motivo,
      updatedBy: actor.email,
      updatedAt: nextVersion(before.updatedAt),
    };
    if (codigo && !next.materialId) next.materialId = await ensureMaterialForCodigo(tx, codigo, { descripcion: next.descripcionInsumo, cliente: next.cliente, ubicacion: next.ubicacion }, actor);
    const res = await tx.update(invMeIngresos).set({ payload: next, updatedAt: new Date() }).where(and(eq(invMeIngresos.id, id), sql`${invMeIngresos.payload}->>'updatedAt' = ${before.updatedAt}`)).returning({ id: invMeIngresos.id });
    if (res.length === 0) throw new MeSheetConflictError("Otro usuario modificó este ingreso mientras lo recuperabas. Recargá y revisá.");
    // El pedido y el snapshot de DIFERENCIA se resuelven de nuevo (un anulado no cuenta; al volver, sí).
    await reprocessIngreso(tx, actor, id, { resetSnapshot: true });
    const data = await loadLedgerInputs(tx, { codes: [codigo] });
    const stock = codigo ? stockOf(codigo, data).stock : 0;
    // Cache del saldo en el material (el valor de verdad es el cálculo).
    if (next.materialId) {
      const [mat] = await tx.select({ payload: invMeMaterials.payload }).from(invMeMaterials).where(eq(invMeMaterials.id, next.materialId)).for("update");
      if (mat) await tx.update(invMeMaterials).set({ payload: { ...(mat.payload as MeMaterial), stockActual: stock }, updatedAt: new Date() }).where(eq(invMeMaterials.id, next.materialId));
    }
    const a = auditRow(actor, "me_ingresos", id, "recover", { anulado: true, anuladoAt: before.anuladoAt ?? null, anuladoReason: before.anuladoReason ?? null }, { anulado: false, stockCodigo: codigo, stock }, motivo);
    await tx.insert(invAudit).values({ id: a.id, payload: a, createdAt: new Date(a.createdAt) });
    const [fresh] = await tx.select({ payload: invMeIngresos.payload }).from(invMeIngresos).where(eq(invMeIngresos.id, id));
    return { replayed: false, row: (fresh?.payload as MeIngresoRow) ?? next, stock, ubicacion: await placement() };
  });
}

export async function recoverMeIngresoDb(...args: Parameters<typeof recoverMeIngresoImpl>): ReturnType<typeof recoverMeIngresoImpl> {
  try {
    return await recoverMeIngresoImpl(...args);
  } finally {
    triggerMeControlSync();
  }
}

export async function patchMeSheetCells(...args: Parameters<typeof patchMeSheetCellsImpl>): ReturnType<typeof patchMeSheetCellsImpl> {
  try {
    await ensureMeReinicio();
    return await patchMeSheetCellsImpl(...args);
  } finally {
    triggerMeControlSync();
  }
}


export async function adjustMeStockDb(...args: Parameters<typeof adjustMeStockDbImpl>): ReturnType<typeof adjustMeStockDbImpl> {
  try {
    return await adjustMeStockDbImpl(...args);
  } finally {
    triggerMeControlSync();
  }
}

/**
 * Listado de Ingresos ME leído DIRECTO de PostgreSQL (orden de la hoja = load_seq). No hidrata ni reemplaza el repositorio en memoria del
 * proceso: una lectura nunca puede pisar ni retrasar una escritura de otra petición, y siempre ve lo último guardado.
 * Mismo resultado que `listMeIngresosHistorial` (incluye anulados, marcados; agrega la unidad del material).
 */
export async function listMeIngresosDb(actor: InventoryActor): Promise<Array<MeIngresoRow & { unidad: string }>> {
  await ensureMeReinicio();
  if (!actor.isSuperadmin && !canReadInventory(actor.sector, "me_ingresos")) throw new InventoryForbiddenError(`Sector ${actor.sector} no puede ver me_ingresos.`);
  const db = getDb();
  const [ings, mats] = await Promise.all([
    db.select({ payload: invMeIngresos.payload }).from(invMeIngresos).orderBy(invMeIngresos.loadSeq),
    db.select({ payload: invMeMaterials.payload }).from(invMeMaterials),
  ]);
  const byId = new Map<string, MeMaterial>();
  const byCode = new Map<string, MeMaterial>();
  for (const m of mats) {
    const mat = m.payload as MeMaterial;
    byId.set(mat.id, mat);
    if (!byCode.has(normalizeMeCodigo(mat.codigo))) byCode.set(normalizeMeCodigo(mat.codigo), mat);
  }
  return ings.map((r) => {
    const row = r.payload as MeIngresoRow;
    const mat = (row.materialId ? byId.get(row.materialId) : null) ?? byCode.get(normalizeMeCodigo(row.codigo));
    return { ...row, unidad: mat?.unidad ?? "" };
  });
}


/**
 * Listado de Inventario ME leído DIRECTO de PostgreSQL (igual que Stock MP e Ingresos ME): una pasada sobre el libro, sin hidratar toda la
 * memoria del proceso ni recalcular material por material contra TODOS los movimientos. Mismo resultado que `InventoryService.listMeInventario`
 * (una fila por código; las filas SIN código se conservan todas; orden de la hoja = load_seq), pero con costo lineal en el historial.
 */
export async function listMeInventarioDb(actor: InventoryActor): Promise<MeInventarioViewRow[]> {
  await ensureMeReinicio();
  if (!actor.isSuperadmin && !canReadInventory(actor.sector, "me_stock")) throw new InventoryForbiddenError(`Sector ${actor.sector} no puede ver me_inventario.`);
  const db = getDb();
  const [mats, ings, sals, ajs] = await Promise.all([
    db.select({ payload: invMeMaterials.payload }).from(invMeMaterials).orderBy(invMeMaterials.loadSeq),
    db.select({ payload: invMeIngresos.payload }).from(invMeIngresos),
    db.select({ payload: invMeSalidas.payload }).from(invMeSalidas),
    db.select({ payload: invAjustes.payload }).from(invAjustes).where(sql`${invAjustes.payload}->>'module' = 'ME'`),
  ]);
  const materials = mats.map((r) => r.payload as MeMaterial);
  // Movimientos de un material al que se le quitó el código: siguen en su fila (se ven y se re-vinculan al escribir un código).
  const detachedKey = (r: { codigo?: string; codigoDesvinculado?: string | null }) => (normalizeMeCodigo(r.codigo) ? "" : normalizeMeCodigo(r.codigoDesvinculado));
  const ingByCode = new Map<string, MeIngresoRow[]>();
  const ingDetached = new Map<string, MeIngresoRow[]>();
  for (const r of ings) {
    const row = r.payload as MeIngresoRow & { codigoDesvinculado?: string | null };
    const c = normalizeMeCodigo(row.codigo);
    if (c) (ingByCode.get(c) ?? ingByCode.set(c, []).get(c)!).push(row);
    else if (detachedKey(row)) (ingDetached.get(detachedKey(row)) ?? ingDetached.set(detachedKey(row), []).get(detachedKey(row))!).push({ ...row, codigo: detachedKey(row) });
  }
  const salByCode = new Map<string, MeSalidaRow[]>();
  const salDetached = new Map<string, MeSalidaRow[]>();
  for (const r of sals) {
    const row = r.payload as MeSalidaRow & { codigoDesvinculado?: string | null };
    const c = normalizeMeCodigo(row.codigo);
    if (c) (salByCode.get(c) ?? salByCode.set(c, []).get(c)!).push(row);
    else if (detachedKey(row)) (salDetached.get(detachedKey(row)) ?? salDetached.set(detachedKey(row), []).get(detachedKey(row))!).push({ ...row, codigo: detachedKey(row) });
  }
  const idsByCode = new Map<string, Set<string>>();
  for (const m of materials) {
    const c = normalizeMeCodigo(m.codigo);
    if (c) (idsByCode.get(c) ?? idsByCode.set(c, new Set()).get(c)!).add(m.id);
  }
  const ajByMat = new Map<string, StockAjuste[]>();
  for (const a of ajs) {
    const row = a.payload as StockAjuste;
    (ajByMat.get(row.entityId) ?? ajByMat.set(row.entityId, []).get(row.entityId)!).push(row);
  }
  const keep = new Map<string, MeMaterial>();
  for (const m of materials) {
    if (m.archived) continue;
    const key = normalizeMeCodigo(m.codigo) || `__blank:${m.id}`;
    const prev = keep.get(key);
    if (!prev || m.id.localeCompare(prev.id) < 0) keep.set(key, m);
  }
  return [...keep.values()].map((m) => {
    const c = normalizeMeCodigo(m.codigo);
    const ids = c ? (idsByCode.get(c) ?? new Set<string>()) : new Set<string>();
    const dk = !c ? normalizeMeCodigo((m as { codigoDesvinculado?: string | null }).codigoDesvinculado) : "";
    const stock = c
      ? computeMeStock(c, { ingresos: ingByCode.get(c) ?? [], salidas: salByCode.get(c) ?? [], ajustes: [...ids].flatMap((id) => ajByMat.get(id) ?? []), materialIds: ids })
      : dk
        ? computeMeStock(dk, { ingresos: ingDetached.get(dk) ?? [], salidas: salDetached.get(dk) ?? [], ajustes: ajByMat.get(m.id) ?? [], materialIds: new Set([m.id]) })
        : 0;
    const pendiente = !c && !dk && m.stockPendiente != null ? Number(m.stockPendiente) : null;
    return {
      materialId: m.id,
      codigo: c || m.codigo,
      cliente: m.cliente,
      producto: m.producto ?? "",
      insumo: m.descripcion,
      bultosDisplay: formatMeBultosDisplay(pendiente ?? stock, m.cantidadPorBulto),
      cantidadTotal: pendiente ?? stock,
      ubicacion: m.ubicacion,
      updatedAt: m.updatedAt,
      unidad: m.unidad,
      cantidadPorBulto: m.cantidadPorBulto,
      stockMinimo: m.stockMinimo,
      puntoReposicion: m.puntoReposicion,
    };
  });
}
