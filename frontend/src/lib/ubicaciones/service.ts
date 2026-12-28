/**
 * DEPÓSITO › UBICACIONES — servicio (Postgres, migración 0092). Dónde está cada pallet: NO es stock. Este módulo nunca escribe en tablas de stock
 * (ME/MP/Cajas/Insumos); solo LEE `inv_me_*` para validar el tope cuando el contenido está vinculado a un material ME.
 *
 * Garantías:
 *  - Cada operación es UNA transacción (si falla un renglón no queda nada a medias).
 *  - Candados de transacción por posición en orden estable (sin interbloqueos) + control de versión (bloqueo optimista) opcional.
 *  - Idempotencia por clave: reintento / doble toque / carrera con la misma clave ⇒ una sola aplicación (los reintentos devuelven `replayed`).
 *  - El historial (`deposito_ubicacion_movements`) solo se inserta: nunca se actualiza ni se borra, y guarda el snapshot de los códigos.
 */
import "server-only";

import { randomUUID } from "node:crypto";
import { asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import { getDb, isDatabaseConfigured } from "@/lib/db/client";
import { depositoIngresoUbicacion, depositoMapaConfig, depositoMapaShapes, depositoUbicacionClientes, depositoUbicacionItems, depositoUbicacionMovements, depositoUbicaciones, invMeMaterials } from "@/lib/db/schema";
import { loadLedgerInputs, stockOf } from "@/lib/inventory/me-planilla-db";
import { OrdersForbiddenError, OrdersNotFoundError, OrdersUnavailableError, OrdersValidationError } from "@/lib/orders/types";
import type { MeMaterial } from "@/lib/inventory/types";
import {
  MAX_LINES,
  MAX_OBSERVATIONS,
  SHAPE_KINDS,
  canConfigUbicaciones,
  canReadUbicaciones,
  canRemoveAssignedClient,
  canRetireOrRename,
  canWriteUbicaciones,
  checkStockCap,
  clientKeyOf,
  cleanLabel,
  computeIndicators,
  findOverlap,
  identityOf,
  locationClients,
  parseClientName,
  ingresoDelta,
  fromMilli,
  mergeQuantity,
  normalizeMaterialCode,
  normalizeText,
  parseGeometry,
  parseLineInput,
  parseLocationCode,
  parsePolygon,
  planMove,
  toMilli,
  type MoveRequestLine,
  type ShapeKind,
} from "./rules";
import type { MapConfigView, MapView, MaterialOption, MovementLine, MovementView, ShapeView, UbicacionView, UbActor } from "./types";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- la transacción se pasa entre funciones (misma convención que Cajas / Insumos)
type AnyTx = any;

export class UbicacionesConflictError extends Error {
  readonly status = 409;
  readonly code = "UBICACIONES_CONFLICT";
  constructor(message: string) {
    super(message);
    this.name = "UbicacionesConflictError";
  }
}

function db() {
  if (!isDatabaseConfigured()) throw new OrdersUnavailableError("La base de datos no está configurada: las ubicaciones necesitan Postgres.");
  return getDb();
}
function assertRead(a: UbActor) {
  if (!canReadUbicaciones(a.sector)) throw new OrdersForbiddenError("Tu sector no puede consultar las ubicaciones del depósito.");
}
function assertWrite(a: UbActor) {
  if (!canWriteUbicaciones(a.sector)) throw new OrdersForbiddenError("Solo Depósito puede asignar, mover o liberar ubicaciones. Tu sector puede consultarlas.");
}
function assertConfig(a: UbActor) {
  if (!canConfigUbicaciones(a.sector)) throw new OrdersForbiddenError("Solo Depósito y Dirección pueden configurar el mapa.");
}
function fail(message: string): never {
  throw new OrdersValidationError(message);
}
function checkKey(raw: unknown): string {
  const k = typeof raw === "string" ? raw.trim() : "";
  if (k.length < 8 || k.length > 120) fail("Falta la clave de la operación (se genera sola al tocar el botón).");
  return k;
}

// ───────────────────────── Lectura ─────────────────────────

type LocRow = typeof depositoUbicaciones.$inferSelect;
type ItemRow = typeof depositoUbicacionItems.$inferSelect;
type ClientRow = typeof depositoUbicacionClientes.$inferSelect;

const num = (v: string | number | null): number | null => (v == null ? null : Number(v));
const iso = (d: Date | null) => (d ? d.toISOString() : null);

function toView(l: LocRow, items: ItemRow[], assigned: ClientRow[] = []): UbicacionView {
  const itemViews = items
    .filter((i) => i.locationId === l.id)
    .sort((a, b) => a.clientName.localeCompare(b.clientName) || a.materialName.localeCompare(b.materialName))
    .map((i) => ({ id: i.id, clientKey: i.clientKey, clientName: i.clientName, materialKey: i.materialKey, material: i.materialName, codigo: i.codigo, meMaterialId: i.meMaterialId, unit: i.unit, quantity: num(i.quantity), verified: Boolean(i.meMaterialId) }));
  const assignedViews = assigned
    .filter((c) => c.locationId === l.id)
    .sort((a, b) => a.clientName.localeCompare(b.clientName))
    .map((c) => ({ id: c.id, clientKey: c.clientKey, clientName: c.clientName, assignedAt: c.createdAt.toISOString(), assignedBy: c.assignedByName ?? c.assignedBy }));
  return {
    id: l.id,
    code: l.code,
    zone: l.zone,
    x: l.x,
    y: l.y,
    w: l.w,
    h: l.h,
    sortOrder: l.sortOrder,
    active: l.active,
    version: l.version,
    observations: l.observations,
    lastModifiedAt: iso(l.lastContentAt) ?? iso(l.updatedAt),
    lastModifiedBy: l.lastContentByName ?? l.lastContentBy ?? l.updatedBy,
    items: itemViews,
    assignedClients: assignedViews,
    clients: locationClients({ items: itemViews, assignedClients: assignedViews }),
  };
}

async function loadConfig(tx: AnyTx): Promise<MapConfigView> {
  const [row] = await tx.select().from(depositoMapaConfig).where(eq(depositoMapaConfig.id, "main")).limit(1);
  return { width: row?.viewWidth ?? 400, height: row?.viewHeight ?? 740, title: row?.title ?? "Planta alta · Depósito" };
}

export async function getMap(actor: UbActor): Promise<MapView> {
  assertRead(actor);
  const d = db();
  const [config, shapes, locs, items, assigned] = await Promise.all([
    loadConfig(d),
    d.select().from(depositoMapaShapes).orderBy(asc(depositoMapaShapes.sortOrder), asc(depositoMapaShapes.id)),
    d.select().from(depositoUbicaciones).orderBy(asc(depositoUbicaciones.sortOrder), asc(depositoUbicaciones.code)),
    d.select().from(depositoUbicacionItems),
    d.select().from(depositoUbicacionClientes),
  ]);
  const locations = (locs as LocRow[]).map((l) => toView(l, items as ItemRow[], assigned as ClientRow[]));
  return {
    config,
    shapes: (shapes as Array<typeof depositoMapaShapes.$inferSelect>).map(
      (s): ShapeView => ({ id: s.id, kind: s.kind as ShapeKind, label: s.label, sublabel: s.sublabel, x: s.x, y: s.y, w: s.w, h: s.h, points: (s.points as Array<[number, number]> | null) ?? null, rotation: s.rotation, sortOrder: s.sortOrder, active: s.active })
    ),
    locations,
    indicators: computeIndicators(locations),
    capabilities: { read: true, write: canWriteUbicaciones(actor.sector), config: canConfigUbicaciones(actor.sector) },
    serverTime: new Date().toISOString(),
  };
}

function toMovementView(r: typeof depositoUbicacionMovements.$inferSelect): MovementView {
  return {
    id: r.id,
    seq: r.seq,
    kind: r.kind,
    fromLocationId: r.fromLocationId,
    fromCode: r.fromCode,
    toLocationId: r.toLocationId,
    toCode: r.toCode,
    lines: (r.lines as MovementLine[]) ?? [],
    note: r.note,
    detail: (r.detail as Record<string, unknown>) ?? {},
    actorEmail: r.actorEmail,
    actorName: r.actorName,
    actorSector: r.actorSector,
    createdAt: r.createdAt.toISOString(),
  };
}

export async function listMovements(actor: UbActor, f: { locationId?: string; kind?: string; limit?: number } = {}): Promise<MovementView[]> {
  assertRead(actor);
  const lim = Math.min(Math.max(f.limit ?? 200, 1), 500);
  const d = db();
  const where = f.locationId
    ? or(eq(depositoUbicacionMovements.fromLocationId, f.locationId), eq(depositoUbicacionMovements.toLocationId, f.locationId))
    : undefined;
  const rows = await d.select().from(depositoUbicacionMovements).where(f.kind ? (where ? sql`${where} and ${depositoUbicacionMovements.kind} = ${f.kind}` : eq(depositoUbicacionMovements.kind, f.kind)) : where).orderBy(desc(depositoUbicacionMovements.seq)).limit(lim);
  return rows.map(toMovementView);
}

/** Clientes conocidos (maestro del portal + pedidos + trabajos + materiales ME + los ya ubicados), unificados por la clave compartida. */
export async function listClients(actor: UbActor): Promise<Array<{ name: string; key: string }>> {
  assertRead(actor);
  const res = await db().execute(sql`
    select name from (
      select btrim(display_name) as name from portal_clients
      union select btrim(client_name) from deposito_ubicacion_items
      union select btrim(client_name) from deposito_ubicacion_clientes
      union select btrim(payload->>'cliente') from inv_me_materials
      union select btrim(client) from work_items where client is not null and deleted_at is null
      union select btrim(cliente) from production_pedidos where cliente is not null and deleted_at is null
    ) x where name is not null and name <> '' limit 800`);
  const byKey = new Map<string, string>();
  for (const r of res.rows as Array<{ name: string }>) {
    const k = clientKeyOf(r.name);
    if (!k) continue;
    const cur = byKey.get(k);
    if (!cur || r.name.length < cur.length) byKey.set(k, r.name);
  }
  return [...byKey.entries()].map(([key, name]) => ({ key, name })).sort((a, b) => a.name.localeCompare(b.name));
}

/** Materiales ME existentes (autocompletar) con su stock disponible y lo ya distribuido en ubicaciones. */
export async function listMaterials(actor: UbActor, q?: string): Promise<MaterialOption[]> {
  assertRead(actor);
  const d = db();
  const ledger = await loadLedgerInputs(d);
  const needle = normalizeText(q ?? "");
  const rows = await d.select({ codigo: depositoUbicacionItems.codigo, quantity: depositoUbicacionItems.quantity }).from(depositoUbicacionItems).where(sql`${depositoUbicacionItems.codigo} is not null and ${depositoUbicacionItems.meMaterialId} is not null`);
  const dist = new Map<string, number>();
  for (const r of rows) dist.set(r.codigo as string, (dist.get(r.codigo as string) ?? 0) + toMilli(Number(r.quantity ?? 0)));
  const seen = new Set<string>();
  const out: MaterialOption[] = [];
  for (const m of ledger.materials.filter((x) => !x.archived)) {
    const codigo = normalizeMaterialCode(m.codigo);
    if (!codigo || seen.has(codigo)) continue;
    if (needle && !normalizeText(`${codigo} ${m.descripcion} ${m.cliente}`).includes(needle)) continue;
    seen.add(codigo);
    out.push({ id: m.id, codigo, descripcion: m.descripcion, cliente: m.cliente, unit: m.unidad || "u", stock: stockOf(codigo, ledger).stock, distributed: fromMilli(dist.get(codigo) ?? 0) });
    if (out.length >= 40) break;
  }
  return out.sort((a, b) => a.codigo.localeCompare(b.codigo));
}

// ───────────────────────── Piezas de bajo nivel ─────────────────────────

async function lockKeys(tx: AnyTx, keys: Iterable<string>): Promise<void> {
  for (const k of [...new Set(keys)].sort()) await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${k}))`);
}
/** Primero las posiciones (orden estable), después los códigos de material, después la configuración: orden global fijo ⇒ sin interbloqueos. */
async function lockAll(tx: AnyTx, o: { locations?: string[]; codes?: string[]; ingresos?: string[]; config?: boolean }): Promise<void> {
  await lockKeys(tx, (o.locations ?? []).map((id) => `ubicaciones:loc:${id}`));
  await lockKeys(tx, (o.codes ?? []).map((c) => `ubicaciones:cap:${c}`));
  await lockKeys(tx, (o.ingresos ?? []).map((id) => `ubicaciones:ingreso:${id}`));
  if (o.config) await lockKeys(tx, ["ubicaciones:config"]);
}

async function replayOf(tx: AnyTx, key: string) {
  const [m] = await tx.select().from(depositoUbicacionMovements).where(eq(depositoUbicacionMovements.idempotencyKey, key)).limit(1);
  return m as typeof depositoUbicacionMovements.$inferSelect | undefined;
}

type MovementInput = { kind: string; key: string; from?: LocRow | null; to?: LocRow | null; lines?: MovementLine[]; note?: string | null; detail?: Record<string, unknown> };
async function insertMovement(tx: AnyTx, actor: UbActor, m: MovementInput): Promise<string> {
  const [row] = await tx
    .insert(depositoUbicacionMovements)
    .values({
      kind: m.kind,
      fromLocationId: m.from?.id ?? null,
      fromCode: m.from?.code ?? null,
      toLocationId: m.to?.id ?? null,
      toCode: m.to?.code ?? null,
      lines: (m.lines ?? []) as never,
      note: m.note ?? null,
      detail: (m.detail ?? {}) as never,
      idempotencyKey: m.key,
      actorEmail: actor.email,
      actorName: actor.displayName ?? null,
      actorSector: actor.sector,
    })
    .returning({ id: depositoUbicacionMovements.id });
  return row.id as string;
}

async function getLocation(tx: AnyTx, id: unknown, opts: { activeOnly?: boolean } = {}): Promise<LocRow> {
  if (typeof id !== "string" || !id) fail("Elegí una ubicación.");
  const [l] = await tx.select().from(depositoUbicaciones).where(eq(depositoUbicaciones.id, id)).limit(1);
  if (!l) throw new OrdersNotFoundError("La ubicación no existe.");
  if (opts.activeOnly && !l.active) fail(`La ubicación ${l.code} está desactivada.`);
  return l as LocRow;
}
const itemsOf = async (tx: AnyTx, locationId: string): Promise<ItemRow[]> => tx.select().from(depositoUbicacionItems).where(eq(depositoUbicacionItems.locationId, locationId));
const assignedOf = async (tx: AnyTx, locationId: string): Promise<ClientRow[]> => tx.select().from(depositoUbicacionClientes).where(eq(depositoUbicacionClientes.locationId, locationId));

function checkVersion(l: LocRow, expected: unknown) {
  if (expected === undefined || expected === null) return;
  if (!Number.isInteger(expected)) fail("Versión inválida.");
  if (expected !== l.version) throw new UbicacionesConflictError(`La ubicación ${l.code} fue modificada por otra persona. Actualizamos la pantalla: revisá y volvé a intentar.`);
}

async function touch(tx: AnyTx, l: LocRow, actor: UbActor, patch: Partial<typeof depositoUbicaciones.$inferInsert> = {}) {
  const now = new Date();
  await tx
    .update(depositoUbicaciones)
    .set({ ...patch, version: l.version + 1, updatedAt: now, updatedBy: actor.email, lastContentAt: now, lastContentBy: actor.email, lastContentByName: actor.displayName ?? actor.email })
    .where(eq(depositoUbicaciones.id, l.id));
}

async function viewsOf(tx: AnyTx, ids: string[]): Promise<UbicacionView[]> {
  const locs = (await tx.select().from(depositoUbicaciones).where(inArray(depositoUbicaciones.id, ids))) as LocRow[];
  const items = (await tx.select().from(depositoUbicacionItems).where(inArray(depositoUbicacionItems.locationId, ids))) as ItemRow[];
  const assigned = (await tx.select().from(depositoUbicacionClientes).where(inArray(depositoUbicacionClientes.locationId, ids))) as ClientRow[];
  return locs.map((l) => toView(l, items, assigned));
}

const lineOf = (i: Pick<ItemRow, "clientName" | "clientKey" | "materialName" | "codigo" | "meMaterialId" | "unit">, quantity: number | null, remaining?: number | null): MovementLine => ({
  clientName: i.clientName,
  clientKey: i.clientKey,
  material: i.materialName,
  codigo: i.codigo,
  meMaterialId: i.meMaterialId,
  unit: i.unit,
  quantity,
  verified: Boolean(i.meMaterialId),
  ...(remaining !== undefined ? { remaining } : {}),
});

export type OpResult = { replayed: boolean; movementId: string; locations: UbicacionView[]; /** Posición donde quedó (o ya estaba) el ingreso ubicado. */ placedIn?: string };
const done = async (tx: AnyTx, replayed: boolean, movementId: string, ids: string[]): Promise<OpResult> => ({ replayed, movementId, locations: await viewsOf(tx, ids) });

/** Tope por stock: cada material vinculado a ME no puede tener más cantidad distribuida que su stock disponible. Requiere el candado del código. */
async function assertStockCap(tx: AnyTx, adds: Array<{ codigo: string | null; meMaterialId: string | null; quantity: number | null; material: string }>): Promise<void> {
  // El tope solo cuenta cantidades VERIFICADAS (vinculadas a un material ME por id): el texto libre no respalda ni consume stock.
  const linked = adds.filter((a) => a.codigo && a.meMaterialId && a.quantity != null);
  if (!linked.length) return;
  const mats = (await tx.select({ payload: invMeMaterials.payload }).from(invMeMaterials)) as Array<{ payload: MeMaterial }>;
  const ledger = await loadLedgerInputs(tx);
  const byCode = new Map<string, number>();
  for (const a of linked) byCode.set(a.codigo!, (byCode.get(a.codigo!) ?? 0) + toMilli(a.quantity!));
  for (const a of linked) {
    const m = mats.map((r) => r.payload).find((p) => (a.meMaterialId ? p.id === a.meMaterialId : false));
    if (a.meMaterialId && (!m || normalizeMaterialCode(m.codigo) !== a.codigo)) fail(`El material «${a.material}» no coincide con el inventario ME. Elegilo de nuevo de la lista.`);
  }
  for (const [codigo, addMilli] of byCode) {
    const rows = (await tx.select({ quantity: depositoUbicacionItems.quantity }).from(depositoUbicacionItems).where(sql`${depositoUbicacionItems.codigo} = ${codigo} and ${depositoUbicacionItems.meMaterialId} is not null`)) as Array<{ quantity: string | null }>;
    const elsewhere = rows.reduce((acc, r) => acc + toMilli(Number(r.quantity ?? 0)), 0);
    const label = linked.find((l) => l.codigo === codigo)!.material;
    const res = checkStockCap({ available: stockOf(codigo, ledger).stock, elsewhere: fromMilli(elsewhere), adding: fromMilli(addMilli), label });
    if (!res.ok) fail(res.message);
  }
}

type PreparedLine = ReturnType<typeof parseLineInput> extends infer R ? (R extends { ok: true; value: infer V } ? V : never) : never;
function parseLines(raw: unknown): PreparedLine[] {
  if (!Array.isArray(raw) || raw.length === 0) fail("Agregá al menos un material.");
  if (raw.length > MAX_LINES) fail(`No se pueden cargar más de ${MAX_LINES} materiales a la vez.`);
  const out: PreparedLine[] = [];
  for (const r of raw) {
    const p = parseLineInput(r);
    if (!p.ok) fail(p.message);
    out.push(p.value);
  }
  return out;
}

/**
 * Suma las líneas a la posición. IDENTIDAD, no texto: un material ME (id) se suma a SU renglón (mismo id + mismo cliente); un material libre crea SU
 * renglón con lote propio y solo se incrementa eligiendo explícitamente ese renglón (`mergeIntoItemId`). Devuelve el renglón resultante de cada línea.
 */
async function upsertLines(tx: AnyTx, loc: LocRow, lines: PreparedLine[], actor: UbActor, ingresoId?: string): Promise<ItemRow[]> {
  const current = await itemsOf(tx, loc.id);
  const out: ItemRow[] = [];
  for (const ln of lines) {
    let ex: ItemRow | undefined;
    if (ln.meMaterialId) ex = current.find((i) => i.meMaterialId === ln.meMaterialId && i.clientKey === ln.clientKey);
    else if (ln.mergeIntoItemId) {
      ex = current.find((i) => i.id === ln.mergeIntoItemId);
      if (!ex || ex.meMaterialId) fail("El renglón al que querés sumar ya no está en la ubicación. Actualizá la pantalla.");
      if (ex.clientKey !== ln.clientKey) fail("El renglón elegido es de otro cliente.");
    }
    if (ex) {
      const q = mergeQuantity(num(ex.quantity), ln.quantity == null ? null : toMilli(ln.quantity));
      const [upd] = await tx
        .update(depositoUbicacionItems)
        .set({ quantity: q == null ? null : String(q), updatedAt: new Date(), updatedBy: actor.email })
        .where(eq(depositoUbicacionItems.id, ex.id))
        .returning();
      current.splice(current.indexOf(ex), 1, upd);
      out.push(upd);
    } else {
      const lotKey = ln.meMaterialId ? null : randomUUID();
      const [ins] = await tx
        .insert(depositoUbicacionItems)
        .values({ locationId: loc.id, clientKey: ln.clientKey, clientName: ln.clientName, materialKey: ln.meMaterialId ? `me:${ln.meMaterialId}` : `t:${lotKey}`, materialName: ln.material, codigo: ln.codigo, meMaterialId: ln.meMaterialId, lotKey, unit: ln.unit, quantity: ln.quantity == null ? null : String(ln.quantity), ingresoId: ingresoId ?? null, updatedBy: actor.email })
        .returning();
      current.push(ins);
      out.push(ins);
    }
  }
  return out;
}

const linesOfPrepared = (lines: PreparedLine[]): MovementLine[] =>
  lines.map((l) => ({ clientName: l.clientName, clientKey: l.clientKey, material: l.material, codigo: l.codigo, meMaterialId: l.meMaterialId, unit: l.unit, quantity: l.quantity, verified: Boolean(l.meMaterialId) }));

// ───────────────────────── Operaciones de contenido (solo Depósito) ─────────────────────────

/** Asigna cliente(s) y material(es) a la posición, o agrega más a una ocupada. Varias líneas (de varios clientes) en una sola operación. */
export async function addContent(actor: UbActor, input: { key: unknown; locationId: unknown; expectedVersion?: unknown; lines: unknown; observations?: unknown }): Promise<OpResult> {
  assertWrite(actor);
  const key = checkKey(input.key);
  const lines = parseLines(input.lines);
  const locationId = String(input.locationId ?? "");
  const obs = input.observations === undefined ? undefined : cleanObs(input.observations);
  const codes = lines.map((l) => l.codigo).filter((c): c is string => Boolean(c));
  return db().transaction(async (tx: AnyTx) => {
    await lockAll(tx, { locations: [locationId], codes });
    const prev = await replayOf(tx, key);
    if (prev) return done(tx, true, prev.id, [locationId]);
    const loc = await getLocation(tx, locationId, { activeOnly: true });
    checkVersion(loc, input.expectedVersion);
    const wasEmpty = (await itemsOf(tx, loc.id)).length === 0;
    await assertStockCap(tx, lines.map((l) => ({ codigo: l.codigo, meMaterialId: l.meMaterialId, quantity: l.quantity, material: l.material })));
    await upsertLines(tx, loc, lines, actor);
    await touch(tx, loc, actor, obs === undefined ? {} : { observations: obs });
    const id = await insertMovement(tx, actor, { kind: wasEmpty ? "ASIGNACION" : "AGREGADO", key, to: loc, lines: linesOfPrepared(lines), detail: obs === undefined ? {} : { observations: obs } });
    return done(tx, false, id, [loc.id]);
  });
}

function cleanObs(raw: unknown): string {
  const t = typeof raw === "string" ? raw.replace(/\r\n/g, "\n").trim() : "";
  if (t.length > MAX_OBSERVATIONS) fail(`Las observaciones no pueden superar ${MAX_OBSERVATIONS} caracteres.`);
  return t;
}

function parseMoveLines(raw: unknown): MoveRequestLine[] {
  if (!Array.isArray(raw)) fail("Elegí qué materiales mover.");
  return (raw as Array<Record<string, unknown>>).map((r) => ({ itemId: String(r?.itemId ?? ""), quantity: r?.quantity === undefined || r?.quantity === null || r?.quantity === "" ? null : (r.quantity as number) }));
}

/** Retira (total o parcialmente) materiales de una posición. Un renglón que llega a cero desaparece; la posición queda libre si no queda nada. */
export async function removeContent(actor: UbActor, input: { key: unknown; locationId: unknown; expectedVersion?: unknown; lines: unknown }): Promise<OpResult> {
  assertWrite(actor);
  const key = checkKey(input.key);
  const req = parseMoveLines(input.lines);
  const locationId = String(input.locationId ?? "");
  return db().transaction(async (tx: AnyTx) => {
    await lockAll(tx, { locations: [locationId] });
    const prev = await replayOf(tx, key);
    if (prev) return done(tx, true, prev.id, [locationId]);
    const loc = await getLocation(tx, locationId);
    checkVersion(loc, input.expectedVersion);
    const items = await itemsOf(tx, loc.id);
    const plan = planMove(items.map((i) => ({ id: i.id, quantity: num(i.quantity), material: i.materialName })), req);
    if (!plan.ok) fail(plan.message);
    const lines: MovementLine[] = [];
    for (const p of plan.value) {
      const it = items.find((i) => i.id === p.itemId)!;
      lines.push(lineOf(it, p.moveMilli == null ? null : fromMilli(p.moveMilli), p.remainMilli == null ? null : fromMilli(p.remainMilli)));
      if (p.whole) await tx.delete(depositoUbicacionItems).where(eq(depositoUbicacionItems.id, it.id));
      else await tx.update(depositoUbicacionItems).set({ quantity: String(fromMilli(p.remainMilli!)), updatedAt: new Date(), updatedBy: actor.email }).where(eq(depositoUbicacionItems.id, it.id));
    }
    await touch(tx, loc, actor);
    const id = await insertMovement(tx, actor, { kind: "RETIRO", key, from: loc, lines });
    return done(tx, false, id, [loc.id]);
  });
}

export async function setObservations(actor: UbActor, input: { key: unknown; locationId: unknown; expectedVersion?: unknown; observations: unknown }): Promise<OpResult> {
  assertWrite(actor);
  const key = checkKey(input.key);
  const obs = cleanObs(input.observations);
  const locationId = String(input.locationId ?? "");
  return db().transaction(async (tx: AnyTx) => {
    await lockAll(tx, { locations: [locationId] });
    const prev = await replayOf(tx, key);
    if (prev) return done(tx, true, prev.id, [locationId]);
    const loc = await getLocation(tx, locationId, { activeOnly: true });
    checkVersion(loc, input.expectedVersion);
    await touch(tx, loc, actor, { observations: obs });
    const id = await insertMovement(tx, actor, { kind: "OBSERVACION", key, to: loc, detail: { before: loc.observations, after: obs } });
    return done(tx, false, id, [loc.id]);
  });
}

/** Traslada TODO el contenido (`all: true`) o renglones elegidos (completos o con cantidad parcial) a otra posición. Conserva el total. */
export async function transferContent(actor: UbActor, input: { key: unknown; fromId: unknown; toId: unknown; expectedVersion?: unknown; expectedToVersion?: unknown; all?: unknown; lines?: unknown }): Promise<OpResult> {
  assertWrite(actor);
  const key = checkKey(input.key);
  const fromId = String(input.fromId ?? "");
  const toId = String(input.toId ?? "");
  if (!fromId || !toId) fail("Elegí la ubicación de origen y la de destino.");
  if (fromId === toId) fail("El origen y el destino tienen que ser distintos.");
  return db().transaction(async (tx: AnyTx) => {
    await lockAll(tx, { locations: [fromId, toId] });
    const prev = await replayOf(tx, key);
    if (prev) return done(tx, true, prev.id, [fromId, toId]);
    const from = await getLocation(tx, fromId);
    const to = await getLocation(tx, toId, { activeOnly: true });
    checkVersion(from, input.expectedVersion);
    checkVersion(to, input.expectedToVersion);
    const srcItems = await itemsOf(tx, from.id);
    if (!srcItems.length) fail(`La ubicación ${from.code} está libre: no hay nada para trasladar.`);
    const req: MoveRequestLine[] = input.all ? srcItems.map((i) => ({ itemId: i.id, quantity: null })) : parseMoveLines(input.lines);
    const plan = planMove(srcItems.map((i) => ({ id: i.id, quantity: num(i.quantity), material: i.materialName })), req);
    if (!plan.ok) fail(plan.message);
    const dst = await itemsOf(tx, to.id);
    const slots = new Map(dst.map((i) => [identityOf(i), i]));
    const lines: MovementLine[] = [];
    for (const p of plan.value) {
      const src = srcItems.find((i) => i.id === p.itemId)!;
      lines.push(lineOf(src, p.moveMilli == null ? null : fromMilli(p.moveMilli), p.remainMilli == null ? null : fromMilli(p.remainMilli)));
      // Origen: primero se descuenta; después se suma al destino (todo en la misma transacción).
      if (p.whole) await tx.delete(depositoUbicacionItems).where(eq(depositoUbicacionItems.id, src.id));
      else await tx.update(depositoUbicacionItems).set({ quantity: String(fromMilli(p.remainMilli!)), updatedAt: new Date(), updatedBy: actor.email }).where(eq(depositoUbicacionItems.id, src.id));
      // El destino fusiona SOLO por identidad (mismo material ME + cliente, o el mismo lote libre): nunca por texto. La condición (verificado / sin verificar) viaja con el renglón.
      const slot = identityOf(src);
      const ex = slots.get(slot);
      if (ex) {
        const q = mergeQuantity(num(ex.quantity), p.moveMilli);
        await tx.update(depositoUbicacionItems).set({ quantity: q == null ? null : String(q), updatedAt: new Date(), updatedBy: actor.email }).where(eq(depositoUbicacionItems.id, ex.id));
        slots.set(slot, { ...ex, quantity: q == null ? null : String(q) });
      } else {
        const lotKey = src.meMaterialId ? null : (src.lotKey ?? src.id);
        const [ins] = await tx
          .insert(depositoUbicacionItems)
          .values({ locationId: to.id, clientKey: src.clientKey, clientName: src.clientName, materialKey: src.meMaterialId ? `me:${src.meMaterialId}` : `t:${lotKey}`, materialName: src.materialName, codigo: src.codigo, meMaterialId: src.meMaterialId, lotKey, unit: src.unit, quantity: p.moveMilli == null ? null : String(fromMilli(p.moveMilli)), ingresoId: src.ingresoId, updatedBy: actor.email })
          .returning();
        slots.set(slot, ins);
      }
    }
    await touch(tx, from, actor);
    await touch(tx, to, actor);
    const id = await insertMovement(tx, actor, { kind: "TRASLADO", key, from, to, lines });
    return done(tx, false, id, [from.id, to.id]);
  });
}

/** Libera la posición: quita todo su contenido (queda en el historial) y limpia sus observaciones. */
export async function releaseLocation(actor: UbActor, input: { key: unknown; locationId: unknown; expectedVersion?: unknown }): Promise<OpResult> {
  assertWrite(actor);
  const key = checkKey(input.key);
  const locationId = String(input.locationId ?? "");
  return db().transaction(async (tx: AnyTx) => {
    await lockAll(tx, { locations: [locationId] });
    const prev = await replayOf(tx, key);
    if (prev) return done(tx, true, prev.id, [locationId]);
    const loc = await getLocation(tx, locationId);
    checkVersion(loc, input.expectedVersion);
    const items = await itemsOf(tx, loc.id);
    const assigned = await assignedOf(tx, loc.id);
    if (!items.length && !assigned.length) fail(`La ubicación ${loc.code} ya está libre.`);
    await tx.delete(depositoUbicacionItems).where(eq(depositoUbicacionItems.locationId, loc.id));
    await tx.delete(depositoUbicacionClientes).where(eq(depositoUbicacionClientes.locationId, loc.id));
    await touch(tx, loc, actor, { observations: "" });
    const id = await insertMovement(tx, actor, { kind: "LIBERACION", key, from: loc, lines: items.map((i) => lineOf(i, num(i.quantity))), detail: { observations: loc.observations, assignedClients: assigned.map((c) => c.clientName) } });
    return done(tx, false, id, [loc.id]);
  });
}

// ───────────────────────── Clientes asignados directamente (sin materiales) ─────────────────────────

/**
 * Asigna y/o quita clientes de una posición SIN cargar materiales ni cantidades. La posición con ≥ 1 cliente asignado queda OCUPADA.
 *  - `add`: nombres (se normalizan con la clave compartida; ya asignados = se ignoran).
 *  - `remove`: claves de cliente asignado. No se puede quitar un cliente que aún tiene materiales en la posición (422).
 * Transaccional, con candado por posición, versión opcional e idempotente por clave. Historial INSERT-only (ASIGNACION / RETIRO con detail.action
 * = cliente_asignado / cliente_quitado) con usuario y fecha.
 */
export async function setLocationClients(actor: UbActor, input: { key: unknown; locationId: unknown; expectedVersion?: unknown; add?: unknown; remove?: unknown }): Promise<OpResult> {
  assertWrite(actor);
  const key = checkKey(input.key);
  const locationId = String(input.locationId ?? "");
  const addRaw = input.add === undefined || input.add === null ? [] : input.add;
  const removeRaw = input.remove === undefined || input.remove === null ? [] : input.remove;
  if (!Array.isArray(addRaw) || !Array.isArray(removeRaw)) fail("Pedido inválido.");
  if (addRaw.length + removeRaw.length === 0) fail("Indicá qué cliente asignar o quitar.");
  if (addRaw.length + removeRaw.length > MAX_LINES) fail(`No se pueden modificar más de ${MAX_LINES} clientes a la vez.`);
  const toAdd = new Map<string, { clientName: string; clientKey: string }>();
  for (const raw of addRaw) {
    const p = parseClientName(typeof raw === "string" ? raw : (raw as { clientName?: unknown } | null)?.clientName);
    if (!p.ok) fail(p.message);
    if (!toAdd.has(p.value.clientKey)) toAdd.set(p.value.clientKey, p.value);
  }
  const toRemove = new Set<string>();
  for (const raw of removeRaw) {
    const k = typeof raw === "string" ? raw.trim() : "";
    if (!k) fail("Cliente a quitar inválido.");
    toRemove.add(k);
  }
  for (const k of toRemove) if (toAdd.has(k)) fail("Un cliente no puede asignarse y quitarse a la vez.");
  const keyAdd = `${key}#asig`;
  const keyRem = `${key}#quit`;
  return db().transaction(async (tx: AnyTx) => {
    await lockAll(tx, { locations: [locationId] });
    const prev = (await replayOf(tx, keyAdd)) ?? (await replayOf(tx, keyRem));
    if (prev) return done(tx, true, prev.id, [locationId]);
    const loc = await getLocation(tx, locationId, { activeOnly: true });
    checkVersion(loc, input.expectedVersion);
    const items = await itemsOf(tx, loc.id);
    const assigned = await assignedOf(tx, loc.id);
    // Primero validar todo (nada queda a medias).
    const removing: ClientRow[] = [];
    for (const k of toRemove) {
      const row = assigned.find((c) => c.clientKey === k);
      const blocked = canRemoveAssignedClient({ items }, k);
      if (!blocked.ok) throw new UbicacionesConflictError(`${items.find((i) => i.clientKey === k)?.clientName ?? row?.clientName ?? "El cliente"}: ${blocked.message}`);
      if (!row) fail("Ese cliente no está asignado a la ubicación. Actualizá la pantalla.");
      removing.push(row);
    }
    const adding = [...toAdd.values()].filter((c) => !assigned.some((a) => a.clientKey === c.clientKey));
    if (!adding.length && !removing.length) fail("Esos clientes ya están asignados a la ubicación.");
    const lineOfClient = (c: { clientName: string; clientKey: string }): MovementLine => ({ clientName: c.clientName, clientKey: c.clientKey, material: "", codigo: null, meMaterialId: null, unit: "u", quantity: null });
    let lastId = "";
    if (adding.length) {
      await tx.insert(depositoUbicacionClientes).values(adding.map((c) => ({ locationId: loc.id, clientKey: c.clientKey, clientName: c.clientName, assignedBy: actor.email, assignedByName: actor.displayName ?? null })));
      lastId = await insertMovement(tx, actor, { kind: "ASIGNACION", key: keyAdd, to: loc, lines: adding.map(lineOfClient), detail: { action: "cliente_asignado", clients: adding.map((c) => c.clientName) } });
    }
    if (removing.length) {
      await tx.delete(depositoUbicacionClientes).where(inArray(depositoUbicacionClientes.id, removing.map((r) => r.id)));
      lastId = await insertMovement(tx, actor, { kind: "RETIRO", key: keyRem, from: loc, lines: removing.map(lineOfClient), detail: { action: "cliente_quitado", clients: removing.map((c) => c.clientName) } });
    }
    await touch(tx, loc, actor);
    return done(tx, false, lastId, [loc.id]);
  });
}

// ───────────────────────── Vincular un renglón a un material ME ─────────────────────────

/**
 * Convierte un renglón SIN VERIFICAR (texto libre) en VERIFICADO vinculándolo a un material del inventario ME. Valida en backend el tope por stock
 * (lo ya verificado + este renglón ≤ stock disponible), es transaccional e idempotente por clave, y queda en el historial.
 */
export async function linkContent(actor: UbActor, input: { key: unknown; locationId: unknown; itemId: unknown; meMaterialId: unknown; expectedVersion?: unknown }): Promise<OpResult> {
  assertWrite(actor);
  const key = checkKey(input.key);
  const locationId = String(input.locationId ?? "");
  const itemId = String(input.itemId ?? "");
  const meMaterialId = typeof input.meMaterialId === "string" ? input.meMaterialId.trim() : "";
  if (!meMaterialId) fail("Elegí el material del inventario ME.");
  const mats = (await db().select({ payload: invMeMaterials.payload }).from(invMeMaterials)) as Array<{ payload: MeMaterial }>;
  const mat = mats.map((r) => r.payload).find((m) => m.id === meMaterialId && !m.archived);
  if (!mat) throw new OrdersNotFoundError("El material del inventario ME no existe o está archivado.");
  const codigo = normalizeMaterialCode(mat.codigo);
  if (!codigo) fail("El material ME no tiene código.");
  return db().transaction(async (tx: AnyTx) => {
    await lockAll(tx, { locations: [locationId], codes: [codigo] });
    const prev = await replayOf(tx, key);
    if (prev) return done(tx, true, prev.id, [locationId]);
    const loc = await getLocation(tx, locationId);
    checkVersion(loc, input.expectedVersion);
    const items = await itemsOf(tx, loc.id);
    const row = items.find((i) => i.id === itemId);
    if (!row) fail("El renglón ya no está en la ubicación. Actualizá la pantalla.");
    if (row.meMaterialId) fail("Este renglón ya está vinculado al inventario ME.");
    const qty = num(row.quantity);
    if (qty == null) fail("Para vincular a un material ME el renglón necesita cantidad.");
    await assertStockCap(tx, [{ codigo, meMaterialId, quantity: qty, material: row.materialName }]);
    const twin = items.find((i) => i.meMaterialId === meMaterialId && i.clientKey === row.clientKey);
    if (twin) {
      await tx.update(depositoUbicacionItems).set({ quantity: String(mergeQuantity(num(twin.quantity), toMilli(qty))), updatedAt: new Date(), updatedBy: actor.email }).where(eq(depositoUbicacionItems.id, twin.id));
      await tx.delete(depositoUbicacionItems).where(eq(depositoUbicacionItems.id, row.id));
    } else {
      await tx.update(depositoUbicacionItems).set({ meMaterialId, codigo, materialKey: `me:${meMaterialId}`, lotKey: null, updatedAt: new Date(), updatedBy: actor.email }).where(eq(depositoUbicacionItems.id, row.id));
    }
    await touch(tx, loc, actor);
    const id = await insertMovement(tx, actor, {
      kind: "AGREGADO",
      key,
      to: loc,
      lines: [{ ...lineOf({ ...row, meMaterialId, codigo }, qty), verifiedBefore: false }],
      detail: { action: "vincular", itemId, meMaterialId, codigo, merged: Boolean(twin) },
    });
    return done(tx, false, id, [loc.id]);
  });
}

// ───────────────────────── Ingresos de ME: ubicar después, anulados y modificados ─────────────────────────

type RegRow = typeof depositoIngresoUbicacion.$inferSelect;
export type IngresoPendiente = { ingresoId: string; fecha: string; ingresoNro: string; codigo: string; material: string; cliente: string; total: number; unit: string };
export type IngresoReview = { ingresoId: string; locationId: string; locationCode: string; reason: "ANULADO" | "MODIFICADO"; applied: number; current: number; diff: number; ingresoNro: string; material: string; cliente: string; unit: string };

async function readIngreso(tx: AnyTx, id: string): Promise<Record<string, unknown> | null> {
  const r = await tx.execute(sql`select payload from inv_me_ingresos where id = ${id}::uuid`);
  return ((r.rows[0] as { payload?: Record<string, unknown> } | undefined)?.payload as Record<string, unknown> | undefined) ?? null;
}
const checkIngresoId = (raw: unknown): string => {
  const id = String(raw ?? "");
  if (!/^[0-9a-f-]{36}$/i.test(id)) fail("El ingreso no es válido.");
  return id.toLowerCase();
};

/** Registro por ingreso (fuente de verdad). Una ubicación hecha antes de 0093 (solo movimiento INGRESO_ME) se registra acá, con la misma cantidad y lugar. */
async function loadPlacement(tx: AnyTx, ingresoId: string): Promise<RegRow | null> {
  const [reg] = await tx.select().from(depositoIngresoUbicacion).where(eq(depositoIngresoUbicacion.ingresoId, ingresoId)).limit(1);
  if (reg) return reg as RegRow;
  const [mv] = await tx.select().from(depositoUbicacionMovements).where(eq(depositoUbicacionMovements.idempotencyKey, `ingreso-me:${ingresoId}`)).limit(1);
  const line = ((mv?.lines as MovementLine[] | undefined) ?? [])[0];
  if (!mv || !mv.toLocationId || !line) return null;
  const items = await itemsOf(tx, mv.toLocationId);
  const item = items.find((i) => i.ingresoId === ingresoId) ?? items.find((i) => (line.meMaterialId ? i.meMaterialId === line.meMaterialId && i.clientKey === line.clientKey : i.clientKey === line.clientKey && i.materialName === line.material));
  const [row] = await tx
    .insert(depositoIngresoUbicacion)
    .values({ ingresoId, locationId: mv.toLocationId, locationCode: mv.toCode ?? "", status: "UBICADO", appliedQuantity: String(line.quantity ?? 0), clientKey: line.clientKey, clientName: line.clientName, materialName: line.material, codigo: line.codigo, meMaterialId: line.meMaterialId, lotKey: line.meMaterialId ? null : (item ? (item.lotKey ?? item.id) : null), unit: line.unit, movementId: mv.id, createdBy: mv.actorEmail })
    .onConflictDoNothing()
    .returning();
  if (row) return row as RegRow;
  const [again] = await tx.select().from(depositoIngresoUbicacion).where(eq(depositoIngresoUbicacion.ingresoId, ingresoId)).limit(1);
  return (again as RegRow | undefined) ?? null;
}

/** Dónde está hoy el renglón de este ingreso en su ubicación de registro (por identidad, nunca por texto; los registros anteriores caen al texto). */
function rowOfRegistry(items: ItemRow[], reg: RegRow): ItemRow | undefined {
  if (reg.meMaterialId) return items.find((i) => i.meMaterialId === reg.meMaterialId && i.clientKey === reg.clientKey);
  if (reg.lotKey) return items.find((i) => !i.meMaterialId && (i.lotKey ?? i.id) === reg.lotKey);
  return items.find((i) => !i.meMaterialId && i.clientKey === reg.clientKey && i.materialName === reg.materialName);
}

async function peekPlacement(ingresoId: string): Promise<{ locationId: string; codigo: string | null } | null> {
  const d = db();
  const [reg] = await d.select().from(depositoIngresoUbicacion).where(eq(depositoIngresoUbicacion.ingresoId, ingresoId)).limit(1);
  let locationId: string | null = reg?.locationId ?? null;
  let codigo: string | null = reg?.codigo ?? null;
  if (!locationId) {
    const [mv] = await d.select().from(depositoUbicacionMovements).where(eq(depositoUbicacionMovements.idempotencyKey, `ingreso-me:${ingresoId}`)).limit(1);
    locationId = mv?.toLocationId ?? null;
    codigo = ((mv?.lines as MovementLine[] | undefined) ?? [])[0]?.codigo ?? null;
  }
  return locationId ? { locationId, codigo } : null;
}

const withPlaced = (r: OpResult, code: string): OpResult => ({ ...r, placedIn: code });

/**
 * Ubica un INGRESO de ME ya creado. Lee el ingreso de Postgres (cliente / material / cantidad: el cliente no manda cantidades) y suma el total a la
 * posición UNA sola vez: el registro `deposito_ingreso_ubicacion` por ingresoId es la fuente de verdad. Reintentos, doble clic y pedidos concurrentes
 * devuelven lo ya registrado (`replayed`) aunque se pida otra posición: mover después es un traslado normal, nunca una re-suma.
 * NO es atómico con el ingreso (el inventario ME persiste por su propio mecanismo): si falla, el ingreso queda y se ubica después desde la lista
 * «Ingresos ME sin ubicar» (o de nuevo desde el formulario).
 */
export async function placeIngresoMe(actor: UbActor, input: { ingresoId: unknown; locationId: unknown; clientName?: unknown }): Promise<OpResult> {
  assertWrite(actor);
  const ingresoId = checkIngresoId(input.ingresoId);
  const locationId = String(input.locationId ?? "");
  const pre = await readIngreso(db(), ingresoId);
  if (!pre) throw new OrdersNotFoundError("El ingreso todavía no está registrado: guardalo primero.");
  const codigo0 = normalizeMaterialCode(pre.codigo) || null;
  const mats = codigo0 ? ((await db().select({ payload: invMeMaterials.payload }).from(invMeMaterials)) as Array<{ payload: MeMaterial }>).map((r) => r.payload).filter((m) => normalizeMaterialCode(m.codigo) === codigo0) : [];
  return db().transaction(async (tx: AnyTx) => {
    await lockAll(tx, { locations: [locationId], codes: codigo0 ? [codigo0] : [], ingresos: [ingresoId] });
    const reg = await loadPlacement(tx, ingresoId);
    if (reg) return withPlaced(await done(tx, true, reg.movementId ?? "", [reg.locationId]), reg.locationCode);
    const ing = await readIngreso(tx, ingresoId);
    if (!ing) throw new OrdersNotFoundError("El ingreso todavía no está registrado: guardalo primero.");
    if (ing.anulado) fail("El ingreso está anulado: no se puede ubicar.");
    const total = Number(ing.total ?? 0);
    if (!(total > 0)) fail("El ingreso no tiene cantidad total: cargá BULTOS y CANTIDAD para ubicarlo.");
    const clientName = cleanLabel(ing.cliente) || cleanLabel(input.clientName) || ME_SIN_CLIENTE;
    const mat = mats.find((m) => m.id === ing.materialId) ?? mats.find((m) => !m.archived) ?? mats[0];
    const parsed = parseLineInput({ clientName, material: cleanLabel(ing.descripcionInsumo) || codigo0 || "Material de envase", quantity: total, unit: mat?.unidad || "u", codigo: mat ? codigo0 : null, meMaterialId: mat?.id ?? null });
    if (!parsed.ok) fail(parsed.message);
    const line = parsed.value;
    const loc = await getLocation(tx, locationId, { activeOnly: true });
    await assertStockCap(tx, [{ codigo: line.codigo, meMaterialId: line.meMaterialId, quantity: line.quantity, material: line.material }]);
    const [row] = await upsertLines(tx, loc, [line], actor, ingresoId);
    await touch(tx, loc, actor);
    const id = await insertMovement(tx, actor, { kind: "INGRESO_ME", key: `ingreso-me:${ingresoId}`, to: loc, lines: linesOfPrepared([line]), detail: { ingresoId, ingresoNro: ing.ingresoNro ?? null, action: "ubicar" } });
    await tx.insert(depositoIngresoUbicacion).values({ ingresoId, locationId: loc.id, locationCode: loc.code, status: "UBICADO", appliedQuantity: String(total), clientKey: line.clientKey, clientName: line.clientName, materialName: line.material, codigo: line.codigo, meMaterialId: line.meMaterialId, lotKey: line.meMaterialId ? null : (row!.lotKey ?? row!.id), unit: line.unit, movementId: id, createdBy: actor.email });
    return withPlaced(await done(tx, false, id, [loc.id]), loc.code);
  });
}

/** Ingreso modificado después de ubicarlo: ajusta SOLO la diferencia contra lo aplicado (idempotente: sin diferencia no hace nada; nunca re-suma el total). */
export async function adjustIngresoMe(actor: UbActor, input: { ingresoId: unknown }): Promise<OpResult> {
  assertWrite(actor);
  const ingresoId = checkIngresoId(input.ingresoId);
  const peek = await peekPlacement(ingresoId);
  if (!peek) throw new OrdersNotFoundError("Este ingreso todavía no fue ubicado: usá «Ubicar».");
  const pre = await readIngreso(db(), ingresoId);
  const codigo = normalizeMaterialCode(pre?.codigo) || peek.codigo;
  return db().transaction(async (tx: AnyTx) => {
    await lockAll(tx, { locations: [peek.locationId], codes: codigo ? [codigo] : [], ingresos: [ingresoId] });
    const reg = await loadPlacement(tx, ingresoId);
    if (!reg) throw new OrdersNotFoundError("Este ingreso todavía no fue ubicado: usá «Ubicar».");
    if (reg.status === "RETIRADO") fail("La cantidad de este ingreso ya fue retirada del mapa.");
    const ing = await readIngreso(tx, ingresoId);
    if (!ing) throw new OrdersNotFoundError("El ingreso no existe.");
    if (ing.anulado) fail("El ingreso está anulado: usá «Retirar cantidad» para sacarlo del mapa.");
    const applied = Number(reg.appliedQuantity);
    const total = Number(ing.total ?? 0);
    const d = ingresoDelta(total, applied);
    if (d.kind === "IGUAL") return withPlaced(await done(tx, true, reg.movementId ?? "", [reg.locationId]), reg.locationCode);
    const loc = await getLocation(tx, reg.locationId, { activeOnly: d.kind === "AUMENTO" });
    const items = await itemsOf(tx, loc.id);
    const row = rowOfRegistry(items, reg);
    const absMilli = Math.abs(d.diffMilli);
    if (d.kind === "AUMENTO") {
      await assertStockCap(tx, [{ codigo: reg.codigo, meMaterialId: reg.meMaterialId, quantity: fromMilli(absMilli), material: reg.materialName }]);
      if (row) await tx.update(depositoUbicacionItems).set({ quantity: String(mergeQuantity(num(row.quantity), absMilli)), updatedAt: new Date(), updatedBy: actor.email }).where(eq(depositoUbicacionItems.id, row.id));
      else {
        const lotKey = reg.meMaterialId ? null : (reg.lotKey ?? randomUUID());
        await tx.insert(depositoUbicacionItems).values({ locationId: loc.id, clientKey: reg.clientKey, clientName: reg.clientName, materialKey: reg.meMaterialId ? `me:${reg.meMaterialId}` : `t:${lotKey}`, materialName: reg.materialName, codigo: reg.codigo, meMaterialId: reg.meMaterialId, lotKey, unit: reg.unit, quantity: String(fromMilli(absMilli)), ingresoId, updatedBy: actor.email });
      }
    } else {
      const have = row?.quantity == null ? 0 : toMilli(Number(row.quantity));
      if (!row || have < absMilli) fail(`El ingreso bajó ${fmtQtyServer(fromMilli(absMilli))} pero en ${loc.code} no queda tanto de este material (hay ${fmtQtyServer(fromMilli(have))}). Traelo de vuelta o retiralo a mano y volvé a ajustar.`);
      if (have === absMilli) await tx.delete(depositoUbicacionItems).where(eq(depositoUbicacionItems.id, row.id));
      else await tx.update(depositoUbicacionItems).set({ quantity: String(fromMilli(have - absMilli)), updatedAt: new Date(), updatedBy: actor.email }).where(eq(depositoUbicacionItems.id, row.id));
    }
    await touch(tx, loc, actor);
    const line: MovementLine = { clientName: reg.clientName, clientKey: reg.clientKey, material: reg.materialName, codigo: reg.codigo, meMaterialId: reg.meMaterialId, unit: reg.unit, quantity: fromMilli(absMilli), verified: Boolean(reg.meMaterialId) };
    const id = await insertMovement(tx, actor, { kind: "INGRESO_ME", key: `ingreso-ajuste:${ingresoId}:${reg.rev}`, to: loc, lines: [line], detail: { action: "ajuste_ingreso", ingresoId, before: applied, after: total, direction: d.kind } });
    await tx.update(depositoIngresoUbicacion).set({ appliedQuantity: String(total), rev: reg.rev + 1, updatedAt: new Date() }).where(eq(depositoIngresoUbicacion.ingresoId, ingresoId));
    return withPlaced(await done(tx, false, id, [loc.id]), loc.code);
  });
}

const fmtQtyServer = (n: number) => n.toLocaleString("es-AR", { maximumFractionDigits: 3 });

/** Ingreso anulado después de ubicarlo: retira del mapa la cantidad registrada (queda en el historial; no se borra ningún registro). Idempotente. */
export async function retireAnuladoIngreso(actor: UbActor, input: { ingresoId: unknown }): Promise<OpResult> {
  assertWrite(actor);
  const ingresoId = checkIngresoId(input.ingresoId);
  const peek = await peekPlacement(ingresoId);
  if (!peek) throw new OrdersNotFoundError("Este ingreso no fue ubicado en el mapa.");
  return db().transaction(async (tx: AnyTx) => {
    await lockAll(tx, { locations: [peek.locationId], ingresos: [ingresoId] });
    const reg = await loadPlacement(tx, ingresoId);
    if (!reg) throw new OrdersNotFoundError("Este ingreso no fue ubicado en el mapa.");
    if (reg.status === "RETIRADO") return withPlaced(await done(tx, true, reg.movementId ?? "", [reg.locationId]), reg.locationCode);
    const ing = await readIngreso(tx, ingresoId);
    if (!ing?.anulado) fail("El ingreso no está anulado: no hay nada que retirar por esta vía.");
    const loc = await getLocation(tx, reg.locationId);
    const items = await itemsOf(tx, loc.id);
    const row = rowOfRegistry(items, reg);
    const applied = toMilli(Number(reg.appliedQuantity));
    const have = row?.quantity == null ? 0 : toMilli(Number(row.quantity));
    if (applied > 0 && (!row || have < applied)) fail(`En ${loc.code} no queda toda la cantidad de este ingreso (hay ${fmtQtyServer(fromMilli(have))} y hay que retirar ${fmtQtyServer(fromMilli(applied))}). Traela de vuelta o retirala a mano.`);
    if (row && applied > 0) {
      if (have === applied) await tx.delete(depositoUbicacionItems).where(eq(depositoUbicacionItems.id, row.id));
      else await tx.update(depositoUbicacionItems).set({ quantity: String(fromMilli(have - applied)), updatedAt: new Date(), updatedBy: actor.email }).where(eq(depositoUbicacionItems.id, row.id));
    }
    await touch(tx, loc, actor);
    const line: MovementLine = { clientName: reg.clientName, clientKey: reg.clientKey, material: reg.materialName, codigo: reg.codigo, meMaterialId: reg.meMaterialId, unit: reg.unit, quantity: fromMilli(applied), verified: Boolean(reg.meMaterialId) };
    const id = await insertMovement(tx, actor, { kind: "RETIRO", key: `ingreso-retiro:${ingresoId}`, from: loc, lines: [line], detail: { action: "ingreso_anulado", ingresoId } });
    await tx.update(depositoIngresoUbicacion).set({ status: "RETIRADO", appliedQuantity: "0", rev: reg.rev + 1, updatedAt: new Date() }).where(eq(depositoIngresoUbicacion.ingresoId, ingresoId));
    return withPlaced(await done(tx, false, id, [loc.id]), loc.code);
  });
}

/** Ingresos ME sin ubicar (no anulados, sin registro) y ubicados que hay que revisar (anulados o con cantidad modificada). */
export async function listIngresos(actor: UbActor, q?: string): Promise<{ unplaced: IngresoPendiente[]; review: IngresoReview[] }> {
  assertRead(actor);
  const d = db();
  const needle = (q ?? "").trim();
  const un = await d.execute(sql`
    select i.id::text as id, i.payload from inv_me_ingresos i
    where coalesce(i.payload->>'anulado', 'false') <> 'true'
      and jsonb_typeof(i.payload->'total') = 'number' and (i.payload->>'total')::numeric > 0
      and not exists (select 1 from deposito_ingreso_ubicacion r where r.ingreso_id = i.id::text)
      and not exists (select 1 from deposito_ubicacion_movements m where m.idempotency_key = 'ingreso-me:' || i.id::text)
      and (${needle} = '' or i.payload::text ilike '%' || ${needle} || '%')
    order by i.payload->>'fecha' desc nulls last, i.updated_at desc limit 100`);
  const unplaced = (un.rows as Array<{ id: string; payload: Record<string, unknown> }>).map((r) => ({
    ingresoId: r.id,
    fecha: String(r.payload.fecha ?? ""),
    ingresoNro: String(r.payload.ingresoNro ?? ""),
    codigo: String(r.payload.codigo ?? ""),
    material: String(r.payload.descripcionInsumo ?? r.payload.codigo ?? ""),
    cliente: String(r.payload.cliente ?? ""),
    total: Number(r.payload.total ?? 0),
    unit: String(r.payload.unidad ?? "u"),
  }));
  const rv = await d.execute(sql`
    select r.ingreso_id, r.location_id, r.location_code, r.applied_quantity, r.unit, r.material_name, r.client_name, i.payload
    from deposito_ingreso_ubicacion r join inv_me_ingresos i on i.id::text = r.ingreso_id where r.status = 'UBICADO'`);
  const review: IngresoReview[] = [];
  for (const r of rv.rows as Array<{ ingreso_id: string; location_id: string; location_code: string; applied_quantity: string; unit: string; material_name: string; client_name: string; payload: Record<string, unknown> }>) {
    const applied = Number(r.applied_quantity);
    const current = Number(r.payload.total ?? 0);
    const reason = r.payload.anulado ? "ANULADO" : toMilli(current) !== toMilli(applied) ? "MODIFICADO" : null;
    if (reason) review.push({ ingresoId: r.ingreso_id, locationId: r.location_id, locationCode: r.location_code, reason, applied, current, diff: fromMilli(toMilli(current) - toMilli(applied)), ingresoNro: String(r.payload.ingresoNro ?? ""), material: r.material_name, cliente: r.client_name, unit: r.unit });
  }
  return { unplaced, review };
}

// ───────────────────────── Sincronización automática con las planillas ME ─────────────────────────
//
// Fuente de verdad ÚNICA: el mapa (deposito_ubicacion_items + registro por ingreso). Las planillas (Ingresos ME / Inventario ME) lo reflejan
// y lo disparan: escribir una posición válida en una planilla la aplica al mapa; mover en el mapa actualiza las planillas.
// Nunca se crean posiciones por un error de tipeo (solo valen las existentes y activas), no se inventan cantidades y todo es idempotente.

/** Rótulo del renglón del mapa cuando el material no tiene cliente cargado (la ubicación se aplica igual, sin exigir datos adicionales). */
const ME_SIN_CLIENTE = "GENERAL";
export type MeSyncStatus = "aplicado" | "sin_posicion" | "pendiente" | "sin_cliente" | "sin_material" | "sin_stock" | "sin_cambios" | "revisar";
export type MeSyncResult = { status: MeSyncStatus; locationCode?: string; message?: string };

/** «b02» / « B02 » → B02 (mismo parser que el mapa). Texto vacío o con varias posiciones → null (no se interpreta). */
function locationTextToCode(raw: unknown): string | null {
  const t = typeof raw === "string" ? raw.trim() : "";
  if (!t || /[,;/]/.test(t)) return null;
  const p = parseLocationCode(t);
  return p.ok ? p.value : null;
}
async function activeLocationByCode(tx: AnyTx, code: string): Promise<LocRow | null> {
  const [l] = await tx.select().from(depositoUbicaciones).where(sql`upper(${depositoUbicaciones.code}) = ${code} and ${depositoUbicaciones.active} = true`).limit(1);
  return (l as LocRow | undefined) ?? null;
}

/** Mueve a otra posición SOLO la cantidad aplicada de este ingreso (no todo el stock del código). Idempotente por (ingreso, revisión). */
async function moveIngresoPlacement(actor: UbActor, ingresoId: string, toId: string): Promise<string> {
  const peek = await peekPlacement(ingresoId);
  if (!peek) throw new OrdersNotFoundError("Este ingreso todavía no fue ubicado.");
  return db().transaction(async (tx: AnyTx) => {
    await lockAll(tx, { locations: [peek.locationId, toId], codes: peek.codigo ? [peek.codigo] : [], ingresos: [ingresoId] });
    const reg = await loadPlacement(tx, ingresoId);
    if (!reg || reg.status !== "UBICADO") fail("Este ingreso no está ubicado en el mapa.");
    if (reg.locationId === toId) return reg.locationCode;
    const from = await getLocation(tx, reg.locationId);
    const to = await getLocation(tx, toId, { activeOnly: true });
    const src = rowOfRegistry(await itemsOf(tx, from.id), reg);
    const applied = toMilli(Number(reg.appliedQuantity));
    const have = src?.quantity == null ? 0 : toMilli(Number(src.quantity));
    if (!src || have < applied) fail(`En ${from.code} no queda toda la cantidad de este ingreso (hay ${fmtQtyServer(fromMilli(have))}, hay que mover ${fmtQtyServer(fromMilli(applied))}). Trasladalo desde el mapa.`);
    if (have === applied) await tx.delete(depositoUbicacionItems).where(eq(depositoUbicacionItems.id, src.id));
    else await tx.update(depositoUbicacionItems).set({ quantity: String(fromMilli(have - applied)), updatedAt: new Date(), updatedBy: actor.email }).where(eq(depositoUbicacionItems.id, src.id));
    const dst = (await itemsOf(tx, to.id)).find((i) => identityOf(i) === identityOf(src));
    if (dst) await tx.update(depositoUbicacionItems).set({ quantity: String(fromMilli(toMilli(Number(dst.quantity ?? 0)) + applied)), updatedAt: new Date(), updatedBy: actor.email }).where(eq(depositoUbicacionItems.id, dst.id));
    else {
      const lotKey = src.meMaterialId ? null : (src.lotKey ?? src.id);
      await tx.insert(depositoUbicacionItems).values({ locationId: to.id, clientKey: src.clientKey, clientName: src.clientName, materialKey: src.meMaterialId ? `me:${src.meMaterialId}` : `t:${lotKey}`, materialName: src.materialName, codigo: src.codigo, meMaterialId: src.meMaterialId, lotKey, unit: src.unit, quantity: String(fromMilli(applied)), createdBy: actor.email, updatedBy: actor.email } as never);
    }
    await touch(tx, from, actor);
    await touch(tx, to, actor);
    await insertMovement(tx, actor, { kind: "TRASLADO", key: `ingreso-traslado:${ingresoId}:${reg.rev}:${toId}`, from, to, lines: [lineOf(src, fromMilli(applied))], detail: { action: "ingreso_cambia_posicion", ingresoId } });
    await tx.update(depositoIngresoUbicacion).set({ locationId: to.id, locationCode: to.code, rev: reg.rev + 1, updatedAt: new Date() }).where(eq(depositoIngresoUbicacion.ingresoId, ingresoId));
    return to.code;
  });
}

/**
 * Ingresos ME → Mapa. Cuando el ingreso es válido (código, total > 0, cliente, no anulado) y su columna UBICACIÓN trae una posición existente,
 * se aplica al mapa: primera vez = ubica la cantidad; si ya estaba ubicado = ajusta la diferencia; si cambió la posición = mueve SOLO su cantidad.
 * Una posición escrita antes de completar el ingreso queda guardada y se aplica cuando se completa (esta función se vuelve a llamar).
 */
export async function syncIngresoToMap(actor: UbActor, ingresoId: string): Promise<MeSyncResult> {
  assertWrite(actor);
  const id = checkIngresoId(ingresoId);
  const d = db();
  const ing = await readIngreso(d, id);
  if (!ing) return { status: "sin_cambios" };
  const [reg] = await d.select().from(depositoIngresoUbicacion).where(eq(depositoIngresoUbicacion.ingresoId, id)).limit(1);
  if (ing.anulado) {
    if (reg?.status === "UBICADO") await retireAnuladoIngreso(actor, { ingresoId: id });
    return { status: "sin_cambios" };
  }
  const code = locationTextToCode(ing.ubicacion);
  if (!code) return { status: reg ? "sin_cambios" : "sin_posicion" };
  const target = await activeLocationByCode(d, code);
  if (!target) return { status: "sin_posicion", message: `La posición ${code} no existe en el mapa: no se creó ninguna.` };
  const total = Number(ing.total ?? 0);
  if (!normalizeMaterialCode(ing.codigo) || !(total > 0)) return { status: "pendiente", locationCode: code };
  const mats = ((await d.select({ payload: invMeMaterials.payload }).from(invMeMaterials)) as Array<{ payload: MeMaterial }>).map((r) => r.payload);
  if (!mats.some((m) => m.id === ing.materialId && !m.archived)) return { status: "sin_material", locationCode: code };
  try {
    if (!reg) {
      await placeIngresoMe(actor, { ingresoId: id, locationId: target.id });
    } else if (reg.status === "UBICADO") {
      if (toMilli(Number(reg.appliedQuantity)) !== toMilli(total)) await adjustIngresoMe(actor, { ingresoId: id });
      if (reg.locationId !== target.id) await moveIngresoPlacement(actor, id, target.id);
    } else return { status: "sin_cambios" };
  } catch (err) {
    return { status: "revisar", locationCode: code, message: err instanceof Error ? err.message : String(err) };
  }
  return { status: "aplicado", locationCode: code };
}

/**
 * Inventario ME → Mapa. Declarar la posición de un material (columna UBICACIÓN) lleva TODO su stock a esa posición: lo que ya estaba en el mapa se
 * traslada y lo que faltaba ubicar se suma (nunca más que el stock real). Idempotente: repetirlo no cambia nada.
 */
export async function syncMaterialToMap(actor: UbActor, materialId: string, text: unknown): Promise<MeSyncResult> {
  assertWrite(actor);
  const code = locationTextToCode(text);
  if (!code) return { status: "sin_posicion" };
  const d = db();
  const [row] = (await d.select({ payload: invMeMaterials.payload }).from(invMeMaterials).where(eq(invMeMaterials.id, materialId)).limit(1)) as Array<{ payload: MeMaterial }>;
  const mat = row?.payload;
  const codigo = normalizeMaterialCode(mat?.codigo);
  if (!mat || mat.archived || !codigo) return { status: "sin_material" };
  const target = await activeLocationByCode(d, code);
  if (!target) return { status: "sin_posicion", message: `La posición ${code} no existe en el mapa: no se creó ninguna.` };
  return d.transaction(async (tx: AnyTx) => {
    await lockAll(tx, { locations: [target.id], codes: [codigo] });
    const stock = stockOf(codigo, await loadLedgerInputs(tx, { codes: [codigo] })).stock;
    if (!(stock > 0)) return { status: "sin_stock" as const, locationCode: code };
    const loc = await getLocation(tx, target.id, { activeOnly: true });
    const linked = ((await tx.select().from(depositoUbicacionItems).where(sql`${depositoUbicacionItems.codigo} = ${codigo} and ${depositoUbicacionItems.meMaterialId} is not null`)) as ItemRow[]);
    const lines: MovementLine[] = [];
    let touched = false;
    const touchedLocs = new Map<string, LocRow>();
    // 1) lo que está en otras posiciones se traslada a la declarada (fusiona por identidad)
    for (const it of linked.filter((i) => i.locationId !== loc.id)) {
      const there = (await itemsOf(tx, loc.id)).find((i) => identityOf(i) === identityOf(it));
      const q = it.quantity == null ? null : toMilli(Number(it.quantity));
      if (there) await tx.update(depositoUbicacionItems).set({ quantity: String(fromMilli(toMilli(Number(there.quantity ?? 0)) + (q ?? 0))), updatedAt: new Date(), updatedBy: actor.email }).where(eq(depositoUbicacionItems.id, there.id));
      else await tx.update(depositoUbicacionItems).set({ locationId: loc.id, updatedAt: new Date(), updatedBy: actor.email }).where(eq(depositoUbicacionItems.id, it.id));
      if (there) await tx.delete(depositoUbicacionItems).where(eq(depositoUbicacionItems.id, it.id));
      lines.push(lineOf(it, q == null ? null : fromMilli(q)));
      touchedLocs.set(it.locationId, (await getLocation(tx, it.locationId)) as LocRow);
      touched = true;
    }
    // 2) lo que falta ubicar (stock − ubicado) se suma en la posición declarada
    const nowItems = (await tx.select().from(depositoUbicacionItems).where(sql`${depositoUbicacionItems.codigo} = ${codigo} and ${depositoUbicacionItems.meMaterialId} is not null`)) as ItemRow[];
    const located = nowItems.reduce((a, i) => a + toMilli(Number(i.quantity ?? 0)), 0);
    const missing = toMilli(stock) - located;
    if (missing > 0) {
      const clientName = cleanLabel(mat.cliente) || ME_SIN_CLIENTE;
      if (!clientName) return { status: touched ? ("aplicado" as const) : ("sin_cliente" as const), locationCode: code };
      const parsed = parseLineInput({ clientName, material: cleanLabel(mat.descripcion) || codigo, quantity: fromMilli(missing), unit: mat.unidad || "u", codigo, meMaterialId: mat.id });
      if (!parsed.ok) fail(parsed.message);
      await upsertLines(tx, loc, [parsed.value], actor);
      lines.push({ clientName: parsed.value.clientName, clientKey: parsed.value.clientKey, material: parsed.value.material, codigo, meMaterialId: mat.id, unit: parsed.value.unit, quantity: fromMilli(missing), verified: true });
      touched = true;
    }
    if (!touched) return { status: "sin_cambios" as const, locationCode: code };
    await touch(tx, loc, actor);
    for (const l of touchedLocs.values()) await touch(tx, l, actor);
    await insertMovement(tx, actor, { kind: "TRASLADO", key: `inv-ubicacion:${mat.id}:${randomUUID()}`, from: [...touchedLocs.values()][0] ?? null, to: loc, lines, detail: { action: "ubicacion_desde_inventario_me", codigo } });
    await tx.update(depositoIngresoUbicacion).set({ locationId: loc.id, locationCode: loc.code, rev: sql`${depositoIngresoUbicacion.rev} + 1`, updatedAt: new Date() }).where(sql`${depositoIngresoUbicacion.meMaterialId} = ${mat.id} and ${depositoIngresoUbicacion.status} = 'UBICADO'`);
    return { status: "aplicado" as const, locationCode: code };
  });
}

/**
 * El CLIENTE de un material ME se completó, cambió o se borró (Inventario ME o Ingresos ME): el renglón del mapa lo sigue. Mantiene la identidad del
 * material, su cantidad y su posición; si en esa posición ya hay un renglón del mismo material con el cliente nuevo, se fusionan (sin duplicar ni cambiar
 * el total). Sin cliente → «GENERAL». Idempotente.
 */
export async function syncMapClient(actor: UbActor, input: { materialId?: string; ingresoId?: string }): Promise<MeSyncResult> {
  assertWrite(actor);
  const d = db();
  let label = "";
  let materialId = input.materialId ?? "";
  let onlyRegistry: RegRow | null = null;
  if (input.ingresoId) {
    // Salida barata primero: un ingreso que nunca se ubicó en el mapa no tiene renglón que seguir (no leemos nada más).
    const [reg] = (await d.select().from(depositoIngresoUbicacion).where(eq(depositoIngresoUbicacion.ingresoId, input.ingresoId)).limit(1)) as RegRow[];
    if (!reg || reg.status !== "UBICADO" || !reg.meMaterialId) return { status: "sin_cambios" };
    const ing = await readIngreso(d, checkIngresoId(input.ingresoId));
    if (!ing) return { status: "sin_cambios" };
    label = cleanLabel(ing.cliente) || ME_SIN_CLIENTE;
    materialId = reg.meMaterialId;
    onlyRegistry = reg;
  } else {
    const [row] = (await d.select({ payload: invMeMaterials.payload }).from(invMeMaterials).where(eq(invMeMaterials.id, materialId)).limit(1)) as Array<{ payload: MeMaterial }>;
    if (!row?.payload || row.payload.archived) return { status: "sin_material" };
    label = cleanLabel(row.payload.cliente) || ME_SIN_CLIENTE;
  }
  const newKey = clientKeyOf(label);
  if (!materialId || !newKey) return { status: "sin_cambios" };
  const first = (await d.select().from(depositoUbicacionItems).where(eq(depositoUbicacionItems.meMaterialId, materialId))) as ItemRow[];
  const pending = first.filter((i) => (!onlyRegistry || (i.locationId === onlyRegistry.locationId && i.clientKey === onlyRegistry.clientKey)) && (i.clientKey !== newKey || i.clientName !== label));
  if (!pending.length) return { status: "sin_cambios" };
  const codes = [...new Set(first.map((i) => i.codigo).filter((c): c is string => Boolean(c)))];
  return d.transaction(async (tx: AnyTx) => {
    await lockAll(tx, { locations: [...new Set(pending.map((i) => i.locationId))].sort(), codes });
    const touched = new Map<string, LocRow>();
    const lines: MovementLine[] = [];
    for (const it0 of pending) {
      const [it] = (await tx.select().from(depositoUbicacionItems).where(eq(depositoUbicacionItems.id, it0.id)).limit(1)) as ItemRow[];
      if (!it || (it.clientKey === newKey && it.clientName === label)) continue;
      const oldKey = it.clientKey;
      const [twin] = (await tx.select().from(depositoUbicacionItems).where(sql`${depositoUbicacionItems.locationId} = ${it.locationId} and ${depositoUbicacionItems.clientKey} = ${newKey} and ${depositoUbicacionItems.materialKey} = ${it.materialKey} and ${depositoUbicacionItems.id} <> ${it.id}`).limit(1)) as ItemRow[];
      if (twin) {
        const sum = it.quantity == null && twin.quantity == null ? null : fromMilli(toMilli(Number(it.quantity ?? 0)) + toMilli(Number(twin.quantity ?? 0)));
        await tx.update(depositoUbicacionItems).set({ quantity: sum == null ? null : String(sum), clientName: label, updatedAt: new Date(), updatedBy: actor.email }).where(eq(depositoUbicacionItems.id, twin.id));
        await tx.delete(depositoUbicacionItems).where(eq(depositoUbicacionItems.id, it.id));
      } else {
        await tx.update(depositoUbicacionItems).set({ clientKey: newKey, clientName: label, updatedAt: new Date(), updatedBy: actor.email }).where(eq(depositoUbicacionItems.id, it.id));
      }
      // Los registros de ingreso de esa posición siguen a su renglón (se identifican por material + cliente).
      await tx.update(depositoIngresoUbicacion).set({ clientKey: newKey, clientName: label, rev: sql`${depositoIngresoUbicacion.rev} + 1`, updatedAt: new Date() }).where(sql`${depositoIngresoUbicacion.meMaterialId} = ${materialId} and ${depositoIngresoUbicacion.clientKey} = ${oldKey} and ${depositoIngresoUbicacion.locationId} = ${it.locationId}`);
      if (!touched.has(it.locationId)) touched.set(it.locationId, (await getLocation(tx, it.locationId)) as LocRow);
      lines.push(lineOf({ ...it, clientName: label, clientKey: newKey }, it.quantity == null ? null : Number(it.quantity)));
    }
    if (!lines.length) return { status: "sin_cambios" as const };
    for (const [, loc] of touched) await touch(tx, loc, actor);
    await insertMovement(tx, actor, { kind: "OBSERVACION", key: `inv-cliente:${materialId}:${randomUUID()}`, from: [...touched.values()][0] ?? null, lines, note: `Cliente actualizado a «${label}»`, detail: { action: "cliente_actualizado", meMaterialId: materialId, cliente: label } });
    return { status: "aplicado" as const };
  });
}

/**
 * Se BORRÓ la ubicación de un material ME: sale de TODAS las posiciones del mapa (queda el movimiento en el historial) y su stock total no cambia.
 * Las posiciones y lo ajeno a ME no se tocan. Idempotente.
 */
export async function unplaceMaterialFromMap(actor: UbActor, materialId: string, opts: { clearText?: boolean } = {}): Promise<MeSyncResult> {
  assertWrite(actor);
  const d = db();
  const first = (await d.select().from(depositoUbicacionItems).where(eq(depositoUbicacionItems.meMaterialId, materialId))) as ItemRow[];
  if (!first.length) return { status: "sin_cambios" };
  const codes = [...new Set(first.map((i) => i.codigo).filter((c): c is string => Boolean(c)))];
  return d.transaction(async (tx: AnyTx) => {
    await lockAll(tx, { locations: [...new Set(first.map((i) => i.locationId))].sort(), codes });
    const items = (await tx.select().from(depositoUbicacionItems).where(eq(depositoUbicacionItems.meMaterialId, materialId))) as ItemRow[];
    if (!items.length) return { status: "sin_cambios" as const };
    const byLoc = new Map<string, MovementLine[]>();
    for (const it of items) {
      await tx.delete(depositoUbicacionItems).where(eq(depositoUbicacionItems.id, it.id));
      byLoc.set(it.locationId, [...(byLoc.get(it.locationId) ?? []), lineOf(it, it.quantity == null ? null : Number(it.quantity), 0)]);
    }
    for (const [locId, lines] of byLoc) {
      const loc = await getLocation(tx, locId);
      await touch(tx, loc, actor);
      await insertMovement(tx, actor, { kind: "RETIRO", key: `inv-ubicacion-borrada:${materialId}:${randomUUID()}`, from: loc, lines, detail: { action: "ubicacion_borrada", meMaterialId: materialId } });
    }
    await tx.update(depositoIngresoUbicacion).set({ status: "RETIRADO", appliedQuantity: "0", rev: sql`${depositoIngresoUbicacion.rev} + 1`, updatedAt: new Date() }).where(sql`${depositoIngresoUbicacion.meMaterialId} = ${materialId} and ${depositoIngresoUbicacion.status} = 'UBICADO'`);
    if (opts.clearText) await tx.execute(sql`update inv_me_materials set payload = jsonb_set(payload, '{ubicacion}', '""'::jsonb) where id = ${materialId}::uuid`);
    return { status: "aplicado" as const };
  });
}

/**
 * Mapa → planillas y mapa ↔ stock real. Para cada código: (1) lo ubicado nunca supera el stock (si el stock bajó por un egreso / anulación / edición, se
 * descuenta del mapa; con stock 0 no quedan cantidades ficticias; el historial del mapa conserva todo); (2) la columna UBICACIÓN del material y la de los
 * ingresos ubicados reflejan la posición actual. No toca el stock ni la información histórica de recepción de ingresos no ubicados por el mapa.
 */
export async function reconcileMeCodes(actor: UbActor, codes: string[]): Promise<{ adjusted: number; reflected: number }> {
  const list = [...new Set(codes.map((c) => normalizeMaterialCode(c)).filter(Boolean))].sort();
  if (!list.length || !isDatabaseConfigured()) return { adjusted: 0, reflected: 0 };
  const sys: UbActor = { email: actor.email, sector: "DEPOSITO", displayName: actor.displayName ?? actor.email };
  return db().transaction(async (tx: AnyTx) => {
    await lockAll(tx, { codes: list });
    const ledger = await loadLedgerInputs(tx, { codes: list });
    let adjusted = 0;
    let reflected = 0;
    for (const codigo of list) {
      const stock = Math.max(0, stockOf(codigo, ledger).stock);
      const rows = ((await tx.select().from(depositoUbicacionItems).where(sql`${depositoUbicacionItems.codigo} = ${codigo} and ${depositoUbicacionItems.meMaterialId} is not null`)) as ItemRow[]).sort((a, b) => Number(b.quantity ?? 0) - Number(a.quantity ?? 0));
      let excess = rows.reduce((a, i) => a + toMilli(Number(i.quantity ?? 0)), 0) - toMilli(stock);
      const byLoc = new Map<string, MovementLine[]>();
      for (const it of rows) {
        if (excess <= 0) break;
        const have = toMilli(Number(it.quantity ?? 0));
        const take = Math.min(have, excess);
        if (take <= 0) continue;
        if (take === have) await tx.delete(depositoUbicacionItems).where(eq(depositoUbicacionItems.id, it.id));
        else await tx.update(depositoUbicacionItems).set({ quantity: String(fromMilli(have - take)), updatedAt: new Date(), updatedBy: sys.email }).where(eq(depositoUbicacionItems.id, it.id));
        byLoc.set(it.locationId, [...(byLoc.get(it.locationId) ?? []), lineOf(it, fromMilli(take), fromMilli(have - take))]);
        excess -= take;
        adjusted += 1;
      }
      for (const [locId, lines] of byLoc) {
        const loc = await getLocation(tx, locId);
        await touch(tx, loc, sys);
        await insertMovement(tx, sys, { kind: "RETIRO", key: `stock-sync:${codigo}:${randomUUID()}`, from: loc, lines, detail: { action: "stock_menor_que_lo_ubicado", codigo, stock } });
      }
      // Reflejo en las planillas: posición(es) actuales del material.
      const after = (await tx.select().from(depositoUbicacionItems).where(sql`${depositoUbicacionItems.codigo} = ${codigo} and ${depositoUbicacionItems.meMaterialId} is not null`)) as ItemRow[];
      const locs = after.length ? ((await tx.select().from(depositoUbicaciones).where(inArray(depositoUbicaciones.id, [...new Set(after.map((i) => i.locationId))]))) as LocRow[]) : [];
      const text = locs.map((l) => l.code).sort().join(", ");
      if (text) {
        const mats = (ledger.materials as MeMaterial[]).filter((m) => normalizeMaterialCode(m.codigo) === codigo && !m.archived);
        for (const m of mats) {
          if ((m.ubicacion ?? "") === text) continue;
          await tx.execute(sql`update inv_me_materials set payload = jsonb_set(payload, '{ubicacion}', to_jsonb(${text}::text)) where id = ${m.id}`);
          reflected += 1;
        }
      }
      const regs = (await tx.select().from(depositoIngresoUbicacion).where(sql`${depositoIngresoUbicacion.codigo} = ${codigo} and ${depositoIngresoUbicacion.status} = 'UBICADO'`)) as RegRow[];
      for (const r0 of regs) {
        let r = r0;
        // Si el material se trasladó a mano en el mapa, el registro del ingreso sigue a su material (si hoy está en UNA sola posición).
        if (!rowOfRegistry(after.filter((i) => i.locationId === r.locationId), r)) {
          const where = [...new Set(after.filter((i) => i.meMaterialId === r.meMaterialId).map((i) => i.locationId))];
          const dest = where.length === 1 ? locs.find((l) => l.id === where[0]) : undefined;
          if (dest) {
            await tx.update(depositoIngresoUbicacion).set({ locationId: dest.id, locationCode: dest.code, rev: r.rev + 1, updatedAt: new Date() }).where(eq(depositoIngresoUbicacion.ingresoId, r.ingresoId));
            r = { ...r, locationId: dest.id, locationCode: dest.code };
          }
        }
        const r2 = await tx.execute(sql`update inv_me_ingresos set payload = jsonb_set(payload, '{ubicacion}', to_jsonb(${r.locationCode}::text)) where id = ${r.ingresoId}::uuid and coalesce(payload->>'ubicacion','') <> ${r.locationCode}`);
        if ((r2 as { rowCount?: number }).rowCount) reflected += 1;
      }
    }
    return { adjusted, reflected };
  });
}

// ───────────────────────── Configuración del mapa (Depósito y Dirección) ─────────────────────────

async function configMovement(tx: AnyTx, actor: UbActor, loc: LocRow | null, detail: Record<string, unknown>) {
  await insertMovement(tx, actor, { kind: "CONFIG", key: `cfg:${randomUUID()}`, to: loc, detail });
}

const snap = (l: LocRow) => ({ code: l.code, zone: l.zone, x: l.x, y: l.y, w: l.w, h: l.h, sortOrder: l.sortOrder, active: l.active });

export async function createLocation(actor: UbActor, input: { code: unknown; zone?: unknown; x: unknown; y: unknown; w: unknown; h: unknown; sortOrder?: unknown }): Promise<UbicacionView> {
  assertConfig(actor);
  const code = parseLocationCode(input.code);
  if (!code.ok) fail(code.message);
  return db().transaction(async (tx: AnyTx) => {
    await lockAll(tx, { config: true });
    const canvas = await loadConfig(tx);
    const geo = parseGeometry(input as never, canvas);
    if (!geo.ok) fail(geo.message);
    const dup = await tx.select({ id: depositoUbicaciones.id }).from(depositoUbicaciones).where(sql`upper(${depositoUbicaciones.code}) = ${code.value}`).limit(1);
    if (dup.length) fail(`Ya existe una ubicación con el código ${code.value} (puede estar desactivada).`);
    const others = (await tx.select().from(depositoUbicaciones).where(eq(depositoUbicaciones.active, true))) as LocRow[];
    const hit = findOverlap(geo.value, others);
    if (hit) fail(`La posición se superpone con ${hit.code}. Elegí otras coordenadas.`);
    const [max] = await tx.select({ m: sql<number>`coalesce(max(${depositoUbicaciones.sortOrder}), 0)` }).from(depositoUbicaciones);
    const sortOrder = Number.isInteger(input.sortOrder) ? (input.sortOrder as number) : Number(max?.m ?? 0) + 1;
    const [row] = await tx
      .insert(depositoUbicaciones)
      .values({ id: `ubi-${code.value.toLowerCase()}-${randomUUID().slice(0, 6)}`, code: code.value, zone: cleanLabel(input.zone), ...geo.value, sortOrder, updatedBy: actor.email })
      .returning();
    await configMovement(tx, actor, row, { action: "crear", after: snap(row) });
    return toView(row, [], []);
  });
}

/**
 * Cambia código, zona, geometría, orden o estado. Renombrar o desactivar solo con la posición VACÍA (la trazabilidad del contenido no se rompe;
 * los movimientos guardan además el snapshot del código). La geometría y el orden se pueden cambiar siempre.
 */
export async function updateLocation(actor: UbActor, input: { id: unknown; expectedVersion?: unknown; code?: unknown; zone?: unknown; x?: unknown; y?: unknown; w?: unknown; h?: unknown; sortOrder?: unknown; active?: unknown }): Promise<UbicacionView> {
  assertConfig(actor);
  const id = String(input.id ?? "");
  return db().transaction(async (tx: AnyTx) => {
    await lockAll(tx, { locations: [id], config: true });
    const loc = await getLocation(tx, id);
    checkVersion(loc, input.expectedVersion);
    const items = await itemsOf(tx, loc.id);
    const assigned = await assignedOf(tx, loc.id);
    const patch: Partial<typeof depositoUbicaciones.$inferInsert> = {};
    if (input.code !== undefined) {
      const c = parseLocationCode(input.code);
      if (!c.ok) fail(c.message);
      if (c.value !== loc.code) {
        if (!canRetireOrRename({ items, assignedClients: assigned })) fail(`La ubicación ${loc.code} está ocupada: liberala antes de cambiarle el código.`);
        const dup = await tx.select({ id: depositoUbicaciones.id }).from(depositoUbicaciones).where(sql`upper(${depositoUbicaciones.code}) = ${c.value} and ${depositoUbicaciones.id} <> ${loc.id}`).limit(1);
        if (dup.length) fail(`Ya existe una ubicación con el código ${c.value}.`);
        patch.code = c.value;
      }
    }
    if (input.zone !== undefined) patch.zone = cleanLabel(input.zone);
    if (["x", "y", "w", "h"].some((k) => (input as Record<string, unknown>)[k] !== undefined)) {
      const canvas = await loadConfig(tx);
      const geo = parseGeometry({ x: input.x ?? loc.x, y: input.y ?? loc.y, w: input.w ?? loc.w, h: input.h ?? loc.h }, canvas);
      if (!geo.ok) fail(geo.message);
      Object.assign(patch, geo.value);
    }
    if (input.sortOrder !== undefined) {
      if (!Number.isInteger(input.sortOrder)) fail("El orden tiene que ser un número entero.");
      patch.sortOrder = input.sortOrder as number;
    }
    if (input.active !== undefined) {
      if (typeof input.active !== "boolean") fail("Estado inválido.");
      if (!input.active && loc.active && (items.length || assigned.length)) fail(`La ubicación ${loc.code} está ocupada: liberala antes de desactivarla.`);
      patch.active = input.active;
    }
    if ((patch.active ?? loc.active) && (patch.x !== undefined || patch.active === true)) {
      const rect = { id: loc.id, x: patch.x ?? loc.x, y: patch.y ?? loc.y, w: patch.w ?? loc.w, h: patch.h ?? loc.h };
      const hit = findOverlap(rect, (await tx.select().from(depositoUbicaciones).where(eq(depositoUbicaciones.active, true))) as LocRow[]);
      if (hit) fail(`La posición se superpone con ${hit.code}. Elegí otras coordenadas.`);
    }
    const now = new Date();
    const [row] = await tx.update(depositoUbicaciones).set({ ...patch, version: loc.version + 1, updatedAt: now, updatedBy: actor.email }).where(eq(depositoUbicaciones.id, loc.id)).returning();
    await configMovement(tx, actor, row, { action: "actualizar", before: snap(loc), after: snap(row) });
    return toView(row, items, assigned);
  });
}

type ShapeInput = { id?: unknown; kind?: unknown; label?: unknown; sublabel?: unknown; x?: unknown; y?: unknown; w?: unknown; h?: unknown; points?: unknown; rotation?: unknown; sortOrder?: unknown; active?: unknown };

/** Crea o edita una forma del plano (contorno, pasillo, escalera, vacío). Las formas se desactivan, no se borran. */
export async function upsertShape(actor: UbActor, input: ShapeInput): Promise<ShapeView> {
  assertConfig(actor);
  return db().transaction(async (tx: AnyTx) => {
    await lockAll(tx, { config: true });
    const canvas = await loadConfig(tx);
    const id = typeof input.id === "string" && input.id ? input.id : "";
    const [cur] = id ? await tx.select().from(depositoMapaShapes).where(eq(depositoMapaShapes.id, id)).limit(1) : [];
    if (id && !cur) throw new OrdersNotFoundError("La forma no existe.");
    const kind = (input.kind ?? cur?.kind) as ShapeKind;
    if (!SHAPE_KINDS.includes(kind)) fail("Tipo de forma inválido.");
    let points: Array<[number, number]> | null = (cur?.points as Array<[number, number]> | null) ?? null;
    if (input.points !== undefined) {
      if (input.points === null || input.points === "") points = null;
      else {
        const p = parsePolygon(input.points, canvas);
        if (!p.ok) fail(p.message);
        points = p.value;
      }
    }
    if (kind === "CONTORNO" && !points) fail("El contorno necesita sus puntos (polígono).");
    const geoRaw = { x: input.x ?? cur?.x ?? 0, y: input.y ?? cur?.y ?? 0, w: input.w ?? cur?.w ?? 0, h: input.h ?? cur?.h ?? 0 };
    const geo = kind === "CONTORNO" ? { ok: true as const, value: { x: 0, y: 0, w: canvas.width, h: canvas.height } } : parseGeometry(geoRaw, canvas);
    if (!geo.ok) fail(geo.message);
    const values = {
      kind,
      label: input.label === undefined ? (cur?.label ?? "") : cleanLabel(input.label).slice(0, 60),
      sublabel: input.sublabel === undefined ? (cur?.sublabel ?? "") : cleanLabel(input.sublabel).slice(0, 80),
      ...geo.value,
      points: points as never,
      rotation: Number.isInteger(input.rotation) ? (input.rotation as number) : (cur?.rotation ?? 0),
      sortOrder: Number.isInteger(input.sortOrder) ? (input.sortOrder as number) : (cur?.sortOrder ?? 50),
      active: typeof input.active === "boolean" ? input.active : (cur?.active ?? true),
      updatedAt: new Date(),
      updatedBy: actor.email,
    };
    const [row] = cur
      ? await tx.update(depositoMapaShapes).set(values).where(eq(depositoMapaShapes.id, cur.id)).returning()
      : await tx.insert(depositoMapaShapes).values({ id: `forma-${randomUUID().slice(0, 8)}`, ...values }).returning();
    await configMovement(tx, actor, null, { action: cur ? "forma_actualizar" : "forma_crear", shapeId: row.id, before: cur ?? null, after: row });
    return { id: row.id, kind: row.kind as ShapeKind, label: row.label, sublabel: row.sublabel, x: row.x, y: row.y, w: row.w, h: row.h, points: (row.points as Array<[number, number]> | null) ?? null, rotation: row.rotation, sortOrder: row.sortOrder, active: row.active };
  });
}

export async function updateMapConfig(actor: UbActor, input: { title?: unknown; width?: unknown; height?: unknown }): Promise<MapConfigView> {
  assertConfig(actor);
  return db().transaction(async (tx: AnyTx) => {
    await lockAll(tx, { config: true });
    const cur = await loadConfig(tx);
    const w = input.width === undefined ? cur.width : Number(input.width);
    const h = input.height === undefined ? cur.height : Number(input.height);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w < 100 || h < 100 || w > 5000 || h > 5000) fail("El tamaño del plano tiene que estar entre 100 y 5000.");
    const maxX = await tx.select({ m: sql<number>`coalesce(max(${depositoUbicaciones.x} + ${depositoUbicaciones.w}), 0)`, n: sql<number>`coalesce(max(${depositoUbicaciones.y} + ${depositoUbicaciones.h}), 0)` }).from(depositoUbicaciones);
    if (w < Number(maxX[0]?.m ?? 0) || h < Number(maxX[0]?.n ?? 0)) fail("El plano quedaría más chico que las posiciones ya ubicadas. Muevé primero esas posiciones.");
    const title = input.title === undefined ? cur.title : cleanLabel(input.title).slice(0, 120) || cur.title;
    await tx.update(depositoMapaConfig).set({ viewWidth: w, viewHeight: h, title, updatedAt: new Date(), updatedBy: actor.email }).where(eq(depositoMapaConfig.id, "main"));
    await configMovement(tx, actor, null, { action: "plano", before: cur, after: { width: w, height: h, title } });
    return { width: w, height: h, title };
  });
}
