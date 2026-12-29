/**
 * Filas de las planillas como en Excel: insertar una fila en blanco en cualquier lugar y mover filas, con orden manual
 * persistente (`load_seq`). Escribe en Postgres dentro de una transacción con el MISMO candado que las ediciones de la hoja
 * (MP: `genus-mp-inventory`; ME: `genus-me-sheet-order`), audita (usuario, fecha, antes/después) y NO toca stock ni payloads
 * existentes: mover solo reparte posiciones; insertar crea un registro vacío que no suma ni descuenta nada hasta que se lo completa.
 */
import "server-only";

import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { invAudit } from "@/lib/db/schema";
import { InventoryForbiddenError, InventoryNotFoundError, InventoryValidationError, type InventoryActor } from "./inventory-service";
import { canWriteInventory, type InventoryModule } from "./rbac";
import { ensureMpLoadOrderBackfill } from "./mp-load-order";
import { planMove, type SeqRow } from "./sheet-order";
import type { InventoryAudit } from "./types";

export const SHEET_ROW_RESOURCES = ["mp_stock", "mp_ingresos", "me_ingresos", "me_salidas", "me_inventario"] as const;
export type SheetRowResource = (typeof SHEET_ROW_RESOURCES)[number];

const TABLE: Record<SheetRowResource, string> = {
  mp_stock: "inv_mp_stock",
  mp_ingresos: "inv_mp_ingresos",
  me_ingresos: "inv_me_ingresos",
  me_salidas: "inv_me_salidas",
  me_inventario: "inv_me_materials",
};
const LOCK: Record<SheetRowResource, string> = {
  mp_stock: "genus-mp-inventory",
  mp_ingresos: "genus-mp-inventory",
  me_ingresos: "genus-me-sheet-order",
  me_salidas: "genus-me-sheet-order",
  me_inventario: "genus-me-sheet-order",
};
const MODULE: Record<SheetRowResource, InventoryModule> = {
  mp_stock: "mp_stock",
  mp_ingresos: "mp_ingresos",
  me_ingresos: "me_ingresos",
  me_salidas: "me_salidas",
  me_inventario: "me_stock",
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isSheetRowResource(v: unknown): v is SheetRowResource {
  return typeof v === "string" && (SHEET_ROW_RESOURCES as readonly string[]).includes(v);
}

/** Registro vacío de cada planilla: no tiene código, cantidad ni lote, por lo que no suma ni descuenta stock. */
export function blankSheetPayload(resource: SheetRowResource, id: string, actor: string, now: string): Record<string, unknown> {
  const base = { id, createdBy: actor, updatedBy: actor, createdAt: now, updatedAt: now };
  switch (resource) {
    case "mp_stock":
      return {
        ...base, proveedor: "", cliente: "", descripcion: "", cantidadKg: null, ubicacion: "", lote: "", vencimiento: "", estadoStock: "",
        diasAlVence: null, estadoVencimiento: "", origen: "planilla", codigo: "", codigoPendiente: false, productosAsociados: "", producto: "",
        estadoStockManual: "", estadoVencimientoManual: "", archived: false, archivedAt: null, archivedBy: null, archivedReason: null,
      };
    case "mp_ingresos":
      return {
        ...base, fecha: "", ingresoNro: "", proveedor: "", cliente: "", remitoNro: "", codigo: "", producto: "", descripcion: "", bultos: null,
        cantidad: null, total: null, ubicacion: "", lote: "", vencimiento: "", stockLotId: null, status: "BORRADOR", stockImpacted: false,
      };
    case "me_ingresos":
      return {
        ...base, fecha: "", ingresoNro: "", proveedor: "", cliente: "", remitoNro: "", codigo: "", descripcionInsumo: "", bultos: null,
        cantidad: null, total: null, ubicacion: "", materialId: null,
      };
    case "me_salidas":
      return {
        ...base, fecha: "", egresoNro: "", cliente: "", remitoNro: "", descripcion: "", bultos: null, cantidad: null, total: null, control: false,
        entregado: false, comentarios: "", materialId: null, codigo: "", unidad: "", origen: "MANUAL", descuentaStock: false, motivoSalida: null,
        oaId: null, oaNumber: null, oaVersion: null, materialLineId: null, idempotencyKey: null, reverted: false, revertedAt: null, revertReason: null,
      };
    case "me_inventario":
      return {
        id, codigo: "", descripcion: "", cliente: "", ubicacion: "", unidad: "u", cantidadPorBulto: null, stockActual: 0, stockMinimo: null,
        puntoReposicion: null, responsable: "", observacion: "", updatedAt: now, archived: false,
      };
  }
}

function assertWrite(actor: InventoryActor, resource: SheetRowResource) {
  if (actor.isSuperadmin) return;
  if (!canWriteInventory(actor.sector, MODULE[resource])) throw new InventoryForbiddenError(`Sector ${actor.sector} no puede modificar ${MODULE[resource]}.`);
}

type Tx = Parameters<Parameters<ReturnType<typeof getDb>["transaction"]>[0]>[0];

async function orderedRows(tx: Tx, table: string): Promise<SeqRow[]> {
  const res = (await tx.execute(sql.raw(`select id::text as id, load_seq::float8 as seq from "${table}" order by load_seq asc`))) as unknown as {
    rows: Array<{ id: string; seq: number }>;
  };
  return res.rows.map((r) => ({ id: r.id, seq: Number(r.seq) }));
}

/** Reparte posiciones sin chocar con el índice único: libera (negativas) y reasigna. */
async function applySeq(tx: Tx, table: string, changes: SeqRow[]) {
  if (changes.length === 0) return;
  for (const c of changes) if (!UUID.test(c.id) || !Number.isFinite(c.seq)) throw new InventoryValidationError("Orden inválido.");
  const ids = changes.map((c) => `'${c.id}'::uuid`).join(",");
  await tx.execute(sql.raw(`update "${table}" set load_seq = -load_seq where id in (${ids})`));
  const values = changes.map((c) => `('${c.id}'::uuid, ${Math.trunc(c.seq)})`).join(",");
  await tx.execute(sql.raw(`update "${table}" x set load_seq = v.seq from (values ${values}) as v(id, seq) where x.id = v.id`));
}

const audit = (actor: InventoryActor, resource: SheetRowResource, entityId: string, action: string, before: Record<string, unknown> | null, after: Record<string, unknown> | null): InventoryAudit => ({
  id: randomUUID(), module: MODULE[resource], entityId, action, actor: actor.email, actorSector: actor.sector, reason: null, before, after, createdAt: new Date().toISOString(),
});

async function open(actor: InventoryActor, resource: SheetRowResource) {
  if (!isSheetRowResource(resource)) throw new InventoryValidationError("Planilla inválida.");
  assertWrite(actor, resource);
  if (resource.startsWith("mp_")) await ensureMpLoadOrderBackfill({ force: true });
}

/** Mueve la fila `id` para que quede justo antes de `beforeId` (null/undefined = al final). Devuelve la posición (1-based) resultante. */
export async function moveSheetRow(actor: InventoryActor, resource: SheetRowResource, id: string, beforeId: string | null): Promise<{ position: number; moved: number }> {
  await open(actor, resource);
  if (!UUID.test(id) || (beforeId != null && !UUID.test(beforeId))) throw new InventoryValidationError("Fila inválida.");
  const table = TABLE[resource];
  return getDb().transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${LOCK[resource]}))`);
    const ordered = await orderedRows(tx, table);
    if (!ordered.some((r) => r.id === id)) throw new InventoryNotFoundError("La fila ya no existe.");
    if (beforeId != null && !ordered.some((r) => r.id === beforeId)) throw new InventoryNotFoundError("La fila de destino ya no existe.");
    const from = ordered.findIndex((r) => r.id === id) + 1;
    const changes = planMove(ordered, id, beforeId);
    await applySeq(tx, table, changes);
    const after = await orderedRows(tx, table);
    const position = after.findIndex((r) => r.id === id) + 1;
    if (changes.length > 0) {
      const a = audit(actor, resource, id, "move_row", { position: from }, { position });
      await tx.insert(invAudit).values({ id: a.id, payload: a, createdAt: new Date(a.createdAt) });
    }
    return { position, moved: changes.length };
  });
}

/** Inserta una fila en blanco justo antes de `beforeId` (null/undefined = al final, sin mover ninguna otra). */
export async function insertBlankSheetRow(actor: InventoryActor, resource: SheetRowResource, beforeId: string | null): Promise<{ id: string; position: number }> {
  await open(actor, resource);
  if (beforeId != null && !UUID.test(beforeId)) throw new InventoryValidationError("Fila inválida.");
  const table = TABLE[resource];
  const id = randomUUID();
  const now = new Date().toISOString();
  const payload = blankSheetPayload(resource, id, actor.email, now);
  return getDb().transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${LOCK[resource]}))`);
    if (beforeId != null) {
      const ordered = await orderedRows(tx, table);
      if (!ordered.some((r) => r.id === beforeId)) throw new InventoryNotFoundError("La fila de destino ya no existe.");
    }
    await tx.execute(
      sql`insert into ${sql.raw(`"${table}"`)} (id, payload, updated_at, seq_criterio) values (${id}::uuid, ${JSON.stringify(payload)}::jsonb, now(), 'alta')`
    );
    if (beforeId != null) {
      const ordered = await orderedRows(tx, table);
      await applySeq(tx, table, planMove(ordered, id, beforeId));
    }
    const after = await orderedRows(tx, table);
    const position = after.findIndex((r) => r.id === id) + 1;
    const a = audit(actor, resource, id, "insert_row", null, { position, blank: true });
    await tx.insert(invAudit).values({ id: a.id, payload: a, createdAt: new Date(a.createdAt) });
    return { id, position };
  });
}

type NewRowTable = "inv_mp_stock" | "inv_mp_ingresos";

const TEXT_FIELDS: Record<NewRowTable, string[]> = {
  inv_mp_stock: ["proveedor", "cliente", "descripcion", "ubicacion", "lote", "vencimiento", "codigo", "producto"],
  inv_mp_ingresos: ["fecha", "ingresoNro", "proveedor", "cliente", "remitoNro", "codigo", "producto", "descripcion", "ubicacion", "lote", "vencimiento"],
};
const NUMBER_FIELDS: Record<NewRowTable, string[]> = {
  inv_mp_stock: ["cantidadKg"],
  inv_mp_ingresos: ["bultos", "cantidad", "total"],
};

/**
 * Clasificación SQL de una fila de la planilla según lo que el usuario VE escrito:
 *  - 'hidden': archivada / anulada (no se ve, no cuenta ni como escrita ni como vacía);
 *  - 'blank': ninguna columna cargada a mano tiene datos (las columnas calculadas — estado, días, productos asociados — NO cuentan);
 *  - 'data': cualquier dato escrito.
 */
export function sheetRowKindSql(table: NewRowTable): string {
  // Vacío = sin texto, o la «fecha cero» que dejan las hojas de Excel importadas (1899/1900) en las columnas de fecha.
  const text = TEXT_FIELDS[table].map((f) =>
    /^(fecha|vencimiento)$/.test(f)
      ? `(coalesce(nullif(btrim(payload->>'${f}'), ''), '') = '' or payload->>'${f}' ~ '^(1899|1900)-')`
      : `coalesce(nullif(btrim(payload->>'${f}'), ''), '') = ''`
  );
  const nums = NUMBER_FIELDS[table].map((f) => `coalesce(nullif(btrim(payload->>'${f}'), ''), '0') ~ '^-?0*[.,]?0*$'`);
  const hidden = table === "inv_mp_stock" ? `coalesce(payload->>'archived', 'false') = 'true'` : `payload->>'status' = 'ANULADO'`;
  const draftOnly = table === "inv_mp_ingresos" ? ` and coalesce(payload->>'status', 'BORRADOR') = 'BORRADOR'` : "";
  return `case when ${hidden} then 'hidden' when ${[...text, ...nums].join(" and ")}${draftOnly} then 'blank' else 'data' end`;
}

/**
 * Como en una hoja Excel: un registro NUEVO de Stock MP / Ingresos MP ocupa la PRIMERA fila vacía que hay inmediatamente
 * debajo de la última fila con datos (según el orden manual de la planilla), no el final de todos los registros guardados.
 *  - Se identifica la última fila con datos y las filas vacías persistidas que le siguen (las ocultas se saltean).
 *  - El registro nuevo toma la posición de la primera vacía y esa fila vacía (sin datos) se retira: ni se duplica ni crece la
 *    planilla, y las demás vacías siguen debajo. Si no hay vacías, el registro queda a continuación de la última escrita.
 *  - Nunca toca filas con datos ni cambia el orden relativo de las ya escritas.
 * Debe correr dentro de la transacción de la operación (con el candado de MP tomado).
 */
export async function placeNewRowsAfterLastWritten(tx: Tx, table: NewRowTable, newIds: string[]): Promise<void> {
  if (newIds.length === 0) return;
  const res = (await tx.execute(
    sql.raw(`select id::text as id, load_seq::float8 as seq, (${sheetRowKindSql(table)}) as kind from "${table}" order by load_seq desc`)
  )) as unknown as { rows: Array<{ id: string; seq: number; kind: "hidden" | "blank" | "data" }> };
  const fresh = new Set(newIds);
  const blanks: string[] = []; // de arriba hacia abajo
  for (const r of res.rows) {
    if (fresh.has(r.id) || r.kind === "hidden") continue;
    if (r.kind === "data") break;
    blanks.unshift(r.id);
  }
  if (blanks.length === 0) return;
  let current = await orderedRows(tx, table);
  const sortedNew = newIds
    .map((id) => current.find((r) => r.id === id))
    .filter((r): r is SeqRow => Boolean(r))
    .sort((a, b) => a.seq - b.seq);
  for (const n of sortedNew) {
    const target = blanks.shift();
    if (!target) break; // sin más vacías: el resto queda a continuación de la última escrita (final)
    await applySeq(tx, table, planMove(current, n.id, target));
    // Solo se retira la fila vacía si NADA la referencia (ingresos o controles vinculados a ese lote).
    const guard = table === "inv_mp_stock" ? ` and not exists (select 1 from inv_mp_ingresos i where i.payload->>'stockLotId' = '${target}') and not exists (select 1 from inv_mp_control c where c.payload->>'stockLotId' = '${target}')` : "";
    await tx.execute(sql.raw(`delete from "${table}" where id = '${target}'::uuid and (${sheetRowKindSql(table)}) = 'blank'${guard}`));
    current = await orderedRows(tx, table);
  }
}

/** Una fila de Ingresos ME está «en blanco» si no tiene NADA escrito a mano (las anuladas no cuentan ni como vacías ni como escritas). */
const ME_INGRESO_BLANK_SQL = `case when coalesce(payload->>'anulado','false') = 'true' then 'hidden' when ${["fecha", "ingresoNro", "proveedor", "cliente", "producto", "remitoNro", "codigo", "descripcionInsumo", "ubicacion"]
  .map((f) => `coalesce(nullif(btrim(payload->>'${f}'), ''), '') = ''`)
  .join(" and ")} and ${["bultos", "cantidad", "total"].map((f) => `coalesce(nullif(btrim(payload->>'${f}'), ''), '0') ~ '^-?0*[.,]?0*$'`).join(" and ")} then 'blank' else 'data' end`;

/** Un material de Inventario ME está «en blanco» si no tiene NADA escrito a mano (sin código, textos, umbrales ni stock pendiente). Los archivados no cuentan. */
const ME_MATERIAL_BLANK_SQL = `case when coalesce(payload->>'archived','false') = 'true' then 'hidden' when ${["codigo", "descripcion", "cliente", "producto", "ubicacion"]
  .map((f) => `coalesce(nullif(btrim(payload->>'${f}'), ''), '') = ''`)
  .join(" and ")} and ${["cantidadPorBulto", "stockMinimo", "puntoReposicion", "stockPendiente", "stockActual"].map((f) => `coalesce(nullif(btrim(payload->>'${f}'), ''), '0') ~ '^-?0*[.,]?0*$'`).join(" and ")} then 'blank' else 'data' end`;
const blankSqlOf = (resource: "me_ingresos" | "me_inventario") => (resource === "me_inventario" ? ME_MATERIAL_BLANK_SQL : ME_INGRESO_BLANK_SQL);

/**
 * Filas en blanco al final de Ingresos ME / Inventario ME como FILAS REALES (la misma planilla que Ingresos MP: se escribe directo, sin «borradores»):
 * deja al menos `target` filas vacías a continuación de la última escrita. Idempotente y a prueba de concurrencia (dos depósitos a la vez
 * no duplican: la cuenta y el alta ocurren bajo el candado de la planilla). Una fila vacía no tiene código ni cantidad: no suma ni descuenta stock.
 */
export async function ensureBlankTail(actor: InventoryActor, resource: "me_ingresos" | "me_inventario", target: number, options: { append?: boolean } = {}): Promise<{ added: number }> {
  await open(actor, resource);
  const want = Math.max(1, Math.min(100, Math.trunc(Number.isFinite(target) ? target : 10)));
  const table = TABLE[resource];
  return getDb().transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${LOCK[resource]}))`);
    let have = 0;
    if (!options.append) {
      const res = (await tx.execute(sql.raw(`select (${blankSqlOf(resource)}) as kind from "${table}" order by load_seq desc`))) as unknown as { rows: Array<{ kind: "hidden" | "blank" | "data" }> };
      for (const r of res.rows) {
        if (r.kind === "hidden") continue;
        if (r.kind === "data") break;
        have += 1;
      }
    }
    const need = want - have;
    if (need <= 0) return { added: 0 };
    const now = new Date().toISOString();
    for (let i = 0; i < need; i++) {
      const id = randomUUID();
      const payload = blankSheetPayload(resource, id, actor.email, now);
      await tx.execute(sql`insert into ${sql.raw(`"${table}"`)} (id, payload, updated_at, seq_criterio) values (${id}::uuid, ${JSON.stringify(payload)}::jsonb, now(), 'alta')`);
    }
    const a = audit(actor, resource, "tail", "ensure_blank_rows", null, { added: need, target: want });
    await tx.insert(invAudit).values({ id: a.id, payload: a, createdAt: new Date(a.createdAt) });
    return { added: need };
  });
}

/**
 * Un ingreso ME NUEVO (formulario, Excel, remito) ocupa la primera fila en blanco inmediatamente debajo de la última escrita —como en Ingresos MP—
 * en vez de quedar al final, detrás de las filas en blanco y fuera de pantalla. Solo mueve filas que están DESPUÉS de esa cola de vacías (un alta);
 * una edición de una fila ya ubicada no se toca. La fila en blanco usada se retira (sin datos ni referencias). Idempotente, bajo el candado de la planilla.
 */
export async function placeNewMeIngresos(actor: InventoryActor, newIds: string[]): Promise<{ placed: number }> {
  return placeNewMeRows(actor, "me_ingresos", newIds);
}

/** Igual que `placeNewMeIngresos`, para materiales NUEVOS de Inventario ME (los crea la automatización al entrar un código nuevo). */
export async function placeNewMeMaterials(actor: InventoryActor, newIds: string[]): Promise<{ placed: number }> {
  return placeNewMeRows(actor, "me_inventario", newIds);
}

async function placeNewMeRows(actor: InventoryActor, resource: "me_ingresos" | "me_inventario", newIds: string[]): Promise<{ placed: number }> {
  const ids = newIds.filter((i) => UUID.test(i));
  if (ids.length === 0) return { placed: 0 };
  await open(actor, resource);
  const table = TABLE[resource];
  const BLANK = blankSqlOf(resource);
  return getDb().transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${LOCK[resource]}))`);
    const res = (await tx.execute(sql.raw(`select id::text as id, load_seq::float8 as seq, (${BLANK}) as kind from "${table}" order by load_seq desc`))) as unknown as {
      rows: Array<{ id: string; seq: number; kind: "hidden" | "blank" | "data" }>;
    };
    const fresh = new Set(ids);
    const blanks: Array<{ id: string; seq: number }> = []; // de arriba hacia abajo
    for (const r of res.rows) {
      if (fresh.has(r.id) || r.kind === "hidden") continue;
      if (r.kind === "data") break;
      blanks.unshift({ id: r.id, seq: Number(r.seq) });
    }
    if (blanks.length === 0) return { placed: 0 };
    let current = await orderedRows(tx, table);
    const sortedNew = ids
      .map((id) => current.find((r) => r.id === id))
      .filter((r): r is SeqRow => Boolean(r))
      .sort((a, b) => a.seq - b.seq);
    let placed = 0;
    for (const n of sortedNew) {
      const target = blanks[0];
      if (!target || n.seq < target.seq) continue; // ya está arriba de la cola de vacías: es una edición, no un alta al final
      blanks.shift();
      await applySeq(tx, table, planMove(current, n.id, target.id));
      await tx.execute(sql.raw(`delete from "${table}" where id = '${target.id}'::uuid and (${BLANK}) = 'blank'`));
      current = await orderedRows(tx, table);
      placed += 1;
    }
    return { placed };
  });
}

/**
 * Ids de las primeras `n` filas en blanco de la cola de Inventario ME (de arriba hacia abajo), para que una importación masiva las ocupe en lugar de
 * dejarlas huecas entre los materiales nuevos. Se llama dentro de una transacción que ya tomó el candado de la planilla (`LOCK`).
 */
export async function tailBlankMaterialIds(tx: { execute: (q: never) => Promise<unknown> } & Record<string, unknown>, n: number): Promise<string[]> {
  if (n <= 0) return [];
  const res = (await (tx as unknown as { execute: (q: unknown) => Promise<{ rows: Array<{ id: string; kind: string }> }> }).execute(
    sql.raw(`select id::text as id, (${ME_MATERIAL_BLANK_SQL}) as kind from "inv_me_materials" order by load_seq desc`)
  ));
  const blanks: string[] = [];
  for (const r of res.rows) {
    if (r.kind === "hidden") continue;
    if (r.kind === "data") break;
    blanks.unshift(r.id);
  }
  return blanks.slice(0, n);
}
export const ME_SHEET_ORDER_LOCK = LOCK.me_inventario;

type MatKind = "hidden" | "blank" | "data";

/** Reasigna `load_seq` para que las filas `final` (orden deseado de TODAS) queden así; solo toca desde la primera diferencia y reutiliza las mismas posiciones. */
async function applyFinalOrder(tx: Tx, table: string, current: SeqRow[], final: string[]): Promise<number> {
  let i = 0;
  while (i < final.length && current[i]?.id === final[i]) i += 1;
  if (i >= final.length) return 0;
  const seqs = current.slice(i).map((r) => r.seq); // ya ascendentes
  const changes: SeqRow[] = final.slice(i).map((id, k) => ({ id, seq: seqs[k]! }));
  await applySeq(tx, table, changes);
  return changes.length;
}

const MIN_BLANK_TAIL = 10;

/**
 * Importación masiva de Inventario ME: deja los materiales NUEVOS (`orderedIds`, en el orden exacto del Excel) en filas CONSECUTIVAS a continuación de la
 * última fila escrita, sin bloques de filas vacías intercalados, y mantiene al menos MIN_BLANK_TAIL filas vacías disponibles al final.
 * Nunca cambia el orden relativo de las filas ya escritas. Debe correr dentro de la transacción de la importación (candado de la planilla tomado).
 */
export async function placeImportedMaterials(tx: Tx, orderedIds: string[]): Promise<void> {
  const table = "inv_me_materials";
  const res = (await tx.execute(sql.raw(`select id::text as id, load_seq::float8 as seq, (${ME_MATERIAL_BLANK_SQL}) as kind from "${table}" order by load_seq asc`))) as unknown as {
    rows: Array<{ id: string; seq: number; kind: MatKind }>;
  };
  const current: SeqRow[] = res.rows.map((r) => ({ id: r.id, seq: Number(r.seq) }));
  const kindOf = new Map(res.rows.map((r) => [r.id, r.kind]));
  const mine = new Set(orderedIds);
  const rest = res.rows.filter((r) => !mine.has(r.id));
  let lastData = -1;
  rest.forEach((r, i) => { if (r.kind === "data") lastData = i; });
  const final = [...rest.slice(0, lastData + 1).map((r) => r.id), ...orderedIds.filter((id) => kindOf.has(id)), ...rest.slice(lastData + 1).map((r) => r.id)];
  await applyFinalOrder(tx, table, current, final);
  // Vacías disponibles al final.
  let blanks = 0;
  for (let i = final.length - 1; i >= 0; i--) { const k = kindOf.get(final[i]!); if (k === "hidden") continue; if (k === "blank") blanks += 1; else break; }
  const need = MIN_BLANK_TAIL - blanks;
  if (need > 0) {
    const now = new Date().toISOString();
    for (let i = 0; i < need; i++) {
      const id = randomUUID();
      await tx.execute(sql`insert into inv_me_materials (id, payload, updated_at, seq_criterio) values (${id}::uuid, ${JSON.stringify(blankSheetPayload("me_inventario", id, "import", now))}::jsonb, now(), 'alta')`);
    }
  }
}

/** Longitud mínima de un bloque de filas vacías ENTRE filas escritas que se considera un hueco de importación (no una fila vacía puesta a propósito). */
const GAP_MIN = 8;

/**
 * Repara Inventario ME ya importado: los bloques de GAP_MIN o más filas vacías entre materiales se mandan al final (sin borrar ni modificar nada; el orden relativo
 * de las filas escritas se conserva). Idempotente; devuelve cuántas filas vacías se movieron.
 */
export async function compactMeInventarioGaps(actor: InventoryActor): Promise<{ moved: number }> {
  await open(actor, "me_inventario");
  const table = "inv_me_materials";
  return getDb().transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${LOCK.me_inventario}))`);
    const res = (await tx.execute(sql.raw(`select id::text as id, load_seq::float8 as seq, (${ME_MATERIAL_BLANK_SQL}) as kind from "${table}" order by load_seq asc`))) as unknown as {
      rows: Array<{ id: string; seq: number; kind: MatKind }>;
    };
    const lastData = res.rows.map((r) => r.kind).lastIndexOf("data");
    const keep: string[] = []; const tail: string[] = [];
    let run: string[] = [];
    const flush = (toTail: boolean) => { if (toTail && run.length >= GAP_MIN) tail.push(...run); else keep.push(...run); run = []; };
    res.rows.forEach((r, i) => {
      if (r.kind === "blank" && i < lastData) { run.push(r.id); return; }
      flush(true);
      keep.push(r.id);
    });
    flush(false);
    if (tail.length === 0) return { moved: 0 };
    const current: SeqRow[] = res.rows.map((r) => ({ id: r.id, seq: Number(r.seq) }));
    const final = [...keep.slice(0, keep.length), ...tail];
    // las filas vacías finales originales (después de lastData) ya están en `keep` al final; las movidas van detrás: orden total estable.
    await applyFinalOrder(tx, table, current, final);
    const a = audit(actor, "me_inventario", "tail", "compact_blank_gaps", null, { moved: tail.length });
    await tx.insert(invAudit).values({ id: a.id, payload: a, createdAt: new Date(a.createdAt) });
    return { moved: tail.length };
  });
}
