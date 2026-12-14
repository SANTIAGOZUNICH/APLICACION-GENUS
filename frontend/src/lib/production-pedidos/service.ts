import "server-only";

import { clientExists, linkPedidoSafe, listPortalClientOptions, type PortalClientOption } from "@/lib/portal/client-link";
import { isClientUuid } from "@/lib/portal/client-link-rules";
import { clientKey } from "@/lib/entregas/rules";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { resolvePedidoEstados } from "./estado-real";
import { getDb, isDatabaseConfigured } from "@/lib/db/client";
import { isFeatureMemoryAllowed } from "@/lib/db/feature-schema";
import { isSuperadminEmail } from "@/lib/auth/superadmin";
import { recordLifecycleEvent } from "@/lib/lifecycle/audit";
import { normalizeOptionalReason } from "@/lib/lifecycle/reason";
import {
  OrdersForbiddenError,
  OrdersNotFoundError,
  OrdersValidationError,
} from "@/lib/orders/types";
import type { SectorId } from "@/types/operational/sector";
import { OrdersConflictError } from "@/lib/orders/types";
import { loadPedidoProducedAndDelivered } from "./client-deliveries";
import { CLOSURE_SHORTFALL_CODE, Q_BELOW_PRODUCED_CODE, VERSION_CONFLICT_MESSAGE, checkManualClosure, checkQuantityChange } from "./invariants";
import { duplicateKeyFromRecord } from "./excel-paste";
import { computeNextOp, NUMERIC_OP_RE } from "./next-op";
import { findOpClientConflict } from "./op-rules";
import {
  MAX_PEDIDO_CELL_CHANGES,
  isPedidoCellField,
  pedidoCellProtection,
  type PedidoCellChange,
  type PedidoCellFailure,
} from "./cell-edit";
import {
  canAccessProductionPedidos,
  coercePedidoFields,
  normalizeStatus,
  toPublicRecord,
  type ProductionPedidoCreateInput,
  type ProductionPedidoInput,
  type ProductionPedidoUpdateInput,
  type ProductionPedidoListFilters,
  type ProductionPedidoRecord,
  type ProductionPedidoStatus,
  type ProductionPedidosActor,
} from "./types";
import { hasDepositoRights } from "@/lib/sectors/deposito-general";

type Mem = {
  rows: ProductionPedidoRecord[];
  imports: Map<string, ImportManyResult>;
};
const g = globalThis as unknown as { __genusProductionPedidosMem?: Mem };

function mem(): Mem {
  if (!g.__genusProductionPedidosMem) {
    g.__genusProductionPedidosMem = { rows: [], imports: new Map() };
  }
  if (!g.__genusProductionPedidosMem.imports) {
    g.__genusProductionPedidosMem.imports = new Map();
  }
  return g.__genusProductionPedidosMem;
}

export function resetProductionPedidosMemoryForTests(): void {
  g.__genusProductionPedidosMem = { rows: [], imports: new Map() };
}

/** Rechazo atómico de un PATCH por celdas de Pedidos: NADA se aplicó. */
export class PedidoCellPatchError extends Error {
  readonly status: number;
  constructor(readonly failures: PedidoCellFailure[]) {
    super(failures.length === 1 ? failures[0]!.message : `${failures.length} celdas rechazadas — no se guardó ningún cambio.`);
    this.name = "PedidoCellPatchError";
    this.status = failures.some((f) => f.code === "CONFLICT") ? 409 : failures.some((f) => f.code === "PROTECTED" || f.code === "FORBIDDEN") ? 403 : 400;
  }
}

/** 409: otro usuario modificó el pedido (control optimista). Reusa el manejo de `OrdersConflictError` de la API. */
export class PedidoConflictError extends OrdersConflictError {
  constructor(message: string) {
    super(message, undefined as never);
    this.name = "PedidoConflictError";
  }
}

const sameMs = (a: string, b: string) => {
  const x = new Date(a).getTime();
  return Number.isFinite(x) && x === new Date(b).getTime();
};

export type ImportManyResult = {
  created: ProductionPedidoRecord[];
  inserted: number;
  rejected: number;
  duplicateWarnings: number;
  idempotentReplay: boolean;
};

let schemaCache: boolean | null = null;
let schemaCacheAt = 0;

export function resetProductionPedidosSchemaCache(): void {
  schemaCache = null;
  schemaCacheAt = 0;
}

export async function isProductionPedidosSchemaReady(): Promise<boolean> {
  if (isFeatureMemoryAllowed()) return true;
  if (!isDatabaseConfigured()) return false;
  const now = Date.now();
  if (schemaCache != null && now - schemaCacheAt < 30_000) return schemaCache;
  try {
    const db = getDb();
    await db.execute(sql`select 1 from production_pedidos limit 1`);
    schemaCache = true;
  } catch {
    schemaCache = false;
  }
  schemaCacheAt = now;
  return schemaCache;
}

function enrichActor(actor: ProductionPedidosActor): ProductionPedidosActor {
  return {
    ...actor,
    isSuperadmin: actor.isSuperadmin || isSuperadminEmail(actor.email),
  };
}

/** Fila de la consulta de Depósito: nada más que producto, cliente y cantidad pedida. */
export type PedidoDepositoRow = { id: string; producto: string; cliente: string; cantidadTotal: number | null };

/** Lectura de Pedidos: Producción/Superadmin (como siempre) y Depósito (solo consulta, vía `listForDeposito`). */
function canReadPedidosDeposito(actor: ProductionPedidosActor): boolean {
  return canAccessProductionPedidos(actor) || hasDepositoRights(actor.sector);
}

function assertAccess(actor: ProductionPedidosActor): ProductionPedidosActor {
  const a = enrichActor(actor);
  if (!canAccessProductionPedidos(a)) {
    throw new OrdersForbiddenError("Solo PRODUCCIÓN puede acceder a Pedidos.");
  }
  return a;
}

/** Cliente del portal elegido en el formulario: debe existir (el vínculo por ID nunca apunta a la nada). Solo en modo base de datos. */
async function assertExplicitPortalClient(id: unknown): Promise<string | null> {
  if (id == null || id === "") return null;
  if (!isClientUuid(id)) throw new OrdersValidationError("El cliente elegido no es válido.");
  if (!isDatabaseConfigured() || !(await clientExists(getDb() as never, id))) {
    throw new OrdersValidationError("El cliente elegido ya no existe en el Portal de Clientes. Elegilo de nuevo.");
  }
  return id;
}

function nowIso(): string {
  return new Date().toISOString();
}

function mapRow(row: Record<string, unknown>): ProductionPedidoRecord {
  const fechaVal = row.fecha;
  const fecha =
    fechaVal == null
      ? null
      : typeof fechaVal === "string"
        ? fechaVal.slice(0, 10)
        : new Date(String(fechaVal)).toISOString().slice(0, 10);
  const q = row.q == null ? null : Number(row.q);
  const ml = row.ml == null ? null : Number(row.ml);
  const estado = row.estado == null ? null : (String(row.estado) as ProductionPedidoStatus);
  return toPublicRecord({
    id: String(row.id),
    op: row.op == null ? null : String(row.op),
    fecha,
    nroOc: row.nro_oc == null ? null : String(row.nro_oc),
    cliente: row.cliente == null ? null : String(row.cliente),
    producto: row.producto == null ? null : String(row.producto),
    s: row.s == null ? null : String(row.s),
    q: q != null && Number.isFinite(q) ? q : null,
    ml: ml != null && Number.isFinite(ml) ? ml : null,
    kg: null,
    estado,
    createdBy: row.created_by == null ? null : String(row.created_by),
    createdBySector: row.created_by_sector == null ? null : String(row.created_by_sector),
    updatedBy: row.updated_by == null ? null : String(row.updated_by),
    deletedAt: row.deleted_at ? new Date(String(row.deleted_at)).toISOString() : null,
    deletedBy: row.deleted_by == null ? null : String(row.deleted_by),
    deleteReason: row.delete_reason == null ? null : String(row.delete_reason),
    createdAt: new Date(String(row.created_at)).toISOString(),
    updatedAt: new Date(String(row.updated_at)).toISOString(),
    portalClientId: row.portal_client_id == null ? null : String(row.portal_client_id),
  });
}

function matchesFilters(r: ProductionPedidoRecord, f: ProductionPedidoListFilters): boolean {
  if (!f.includeDeleted && r.deletedAt) return false;
  if (f.op && !(r.op ?? "").toLowerCase().includes(f.op.trim().toLowerCase())) return false;
  if (f.nroOc && !(r.nroOc ?? "").toLowerCase().includes(f.nroOc.trim().toLowerCase())) return false;
  if (f.cliente && !(r.cliente ?? "").toLowerCase().includes(f.cliente.trim().toLowerCase()))
    return false;
  if (f.producto && !(r.producto ?? "").toLowerCase().includes(f.producto.trim().toLowerCase()))
    return false;
  if (f.estado) {
    const st = f.estado.trim().toUpperCase().replace(/\s+/g, "_");
    if ((r.estado ?? "") !== st) return false;
  }
  if (f.fechaFrom && (r.fecha ?? "") < f.fechaFrom) return false;
  if (f.fechaTo && (r.fecha ?? "") > f.fechaTo) return false;
  if (f.search) {
    const needle = f.search.trim().toLowerCase();
    const haystack = [r.op, r.cliente, r.producto].map((v) => (v ?? "").toLowerCase());
    if (!haystack.some((v) => v.includes(needle))) return false;
  }
  return true;
}

async function assertWrites(): Promise<"memory" | "db"> {
  if (isFeatureMemoryAllowed() && !(await isProductionPedidosSchemaReady())) return "memory";
  if (!(await isProductionPedidosSchemaReady())) {
    throw new OrdersValidationError(
      "Base de datos pendiente de actualización. Los cambios están deshabilitados."
    );
  }
  if (isFeatureMemoryAllowed() && !isDatabaseConfigured()) return "memory";
  if (!isDatabaseConfigured()) {
    throw new OrdersValidationError("Base de datos no configurada.");
  }
  return isFeatureMemoryAllowed() && process.env.GENUS_FEATURE_MEMORY === "1"
    ? "memory"
    : "db";
}

/** MAX(OP numérico)+1 sobre TODAS las filas (también eliminadas: un N° ya emitido no se reutiliza). Acepta `db` o `tx`. */
/**
 * Un OP + cliente + producto identifica UN pedido: no se aceptan dos pedidos vivos iguales (alta repetida / doble clic / carga duplicada). Un mismo OP con
 * productos distintos SÍ es válido (un pedido con varias líneas) y dos pedidos del mismo cliente y producto con OP distintos también. Se evalúa dentro de la
 * transacción, con el mismo bloqueo de numeración (altas concurrentes no se pisan). Los duplicados históricos no se tocan (los marca el detector, R14).
 */
async function assertNoDuplicatePedido(client: { execute: (q: ReturnType<typeof sql>) => Promise<{ rows: unknown[] }> }, f: { op: string | null; producto: string | null; cliente: string | null; portalClientId?: string | null }, excludeId?: string): Promise<void> {
  const norm = (v: string | null) => (v ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  const op = norm(f.op);
  if (!op) return;
  const rows = (await client.execute(sql`
    select id::text as id from production_pedidos
     where deleted_at is null and lower(btrim(regexp_replace(coalesce(op, ''), '[[:space:]]+', ' ', 'g'))) = ${op}
       and lower(btrim(regexp_replace(coalesce(producto, ''), '[[:space:]]+', ' ', 'g'))) = ${norm(f.producto)}
       and lower(btrim(regexp_replace(coalesce(cliente, ''), '[[:space:]]+', ' ', 'g'))) = ${norm(f.cliente)}
       ${excludeId ? sql`and id <> ${excludeId}::uuid` : sql``}
     limit 1`)).rows;
  // Un OP pertenece a UN solo cliente: el mismo OP en otro cliente distinto es un error de carga (no una línea más del pedido).
  const owners = (await client.execute(sql`
    select id::text as id, cliente, portal_client_id::text as pid from production_pedidos
     where deleted_at is null and lower(btrim(regexp_replace(coalesce(op, ''), '[[:space:]]+', ' ', 'g'))) = ${op} ${excludeId ? sql`and id <> ${excludeId}::uuid` : sql``} limit 50`)).rows as Array<{ id: string; cliente: string | null; pid: string | null }>;
  const clash = findOpClientConflict({ cliente: f.cliente, portalClientId: f.portalClientId ?? null }, owners.map((o) => ({ id: o.id, cliente: o.cliente, portalClientId: o.pid })));
  if (clash) throw new OrdersValidationError(`El OP ${f.op} ya pertenece a otro cliente (${clash.cliente ?? "—"}). Un OP corresponde a un solo cliente: revisá el número o el cliente.`, "OP_OTRO_CLIENTE");
  if (rows.length) throw new OrdersValidationError(`Ya existe un pedido con el OP ${f.op}, el mismo cliente y el mismo producto. Si es otra línea del pedido, cambiá el producto; si es otro pedido, usá otro OP.`, "PEDIDO_DUPLICADO");
}

async function queryNextOp(client: { execute: (q: ReturnType<typeof sql>) => Promise<{ rows: unknown[] }> }): Promise<string | null> {
  const res = await client.execute(sql`
    select op from production_pedidos
    where op ~ ${NUMERIC_OP_RE.source}
    order by op::numeric desc, length(op) desc
    limit 1
  `);
  const top = (res.rows as { op?: string | null }[])[0]?.op;
  return top ? computeNextOp([top]) : null;
}

function useMemory(): boolean {
  return isFeatureMemoryAllowed() && (!isDatabaseConfigured() || process.env.VITEST === "true");
}

/**
 * Sobrepone el estado REAL (derivado) al guardado, sin escribir nada ni avisar. Si la derivación falla se conserva lo guardado
 * (la lista nunca se rompe por esto) y queda el error en el log.
 */
async function withRealEstado(items: ProductionPedidoRecord[]): Promise<ProductionPedidoRecord[]> {
  if (!items.length || !isDatabaseConfigured() || useMemory()) return items;
  try {
    const real = await resolvePedidoEstados(getDb() as never, items.filter((r) => !r.deletedAt));
    return items.map((r) => {
      const st = real.get(r.id);
      return st && st !== r.estado ? { ...r, estado: st, estadoPersistido: r.estado } : r;
    });
  } catch (err) {
    console.error("[pedidos] no se pudo derivar el estado real; se muestra el guardado", err);
    return items;
  }
}

export class ProductionPedidosService {
  async list(
    actor: ProductionPedidosActor,
    filters: ProductionPedidoListFilters = {}
  ): Promise<{ items: ProductionPedidoRecord[]; schemaPending: boolean }> {
    assertAccess(actor);
    return this.listUnchecked(filters);
  }

  /**
   * PEDIDOS de SOLO LECTURA para TODOS los sectores internos (cualquier actor autenticado con sector válido). Las escrituras (crear, editar, eliminar,
   * asignar, entregas, regularizar) siguen exigiendo Producción/los roles ya definidos: esta función no expone ninguna.
   */
  async listReadOnly(actor: ProductionPedidosActor): Promise<{ items: import("./readonly-overview").PedidoReadonlyRow[]; schemaPending: boolean }> {
    if (!String(actor.email ?? "").trim() || !String(actor.sector ?? "").trim()) throw new OrdersForbiddenError("Iniciá sesión para consultar Pedidos.");
    const { items, schemaPending } = await this.listUnchecked({});
    if (schemaPending || useMemory() || !isDatabaseConfigured()) {
      return { schemaPending, items: items.map((p) => ({ id: p.id, op: p.op, fecha: p.fecha, cliente: p.cliente, producto: p.producto, estado: p.estado, quantities: p.q != null ? { requested: p.q, produced: 0, delivered: 0, available: 0, pending: p.q, excess: 0, unit: null } : null, adjustments: 0, works: [], partials: [] })) };
    }
    const { buildPedidosReadonly } = await import("./readonly-overview");
    return { schemaPending: false, items: await buildPedidosReadonly(getDb() as never, items) };
  }

  /**
   * Consulta de SOLO LECTURA para Depósito: los mismos pedidos de Producción (misma tabla, sin duplicar), reducidos a lo mínimo
   * —producto, cliente y la cantidad solicitada (Q)—, un renglón por producto. No expone fechas, estados, responsables ni
   * sectores, y no existe ninguna escritura asociada: crear/editar/eliminar/asignar siguen exigiendo Producción (assertAccess).
   */
  async listForDeposito(actor: ProductionPedidosActor): Promise<{ items: PedidoDepositoRow[]; schemaPending: boolean }> {
    if (!canReadPedidosDeposito(enrichActor(actor))) {
      throw new OrdersForbiddenError("Solo Depósito y Producción pueden consultar Pedidos.");
    }
    const { items, schemaPending } = await this.listUnchecked({});
    return {
      schemaPending,
      items: items.map((r) => ({ id: r.id, producto: r.producto ?? "", cliente: r.cliente ?? "", cantidadTotal: r.q })),
    };
  }

  private async listUnchecked(
    filters: ProductionPedidoListFilters
  ): Promise<{ items: ProductionPedidoRecord[]; schemaPending: boolean }> {
    const ready = await isProductionPedidosSchemaReady();
    if (!ready) {
      if (useMemory()) {
        return {
          items: mem().rows.filter((r) => matchesFilters(r, filters)),
          schemaPending: false,
        };
      }
      return { items: [], schemaPending: true };
    }
    if (useMemory()) {
      return {
        items: mem()
          .rows.filter((r) => matchesFilters(r, filters))
          .sort((a, b) => (b.fecha ?? "").localeCompare(a.fecha ?? "") || b.createdAt.localeCompare(a.createdAt)),
        schemaPending: false,
      };
    }

    const db = getDb();
    const op = filters.op?.trim() || null;
    const nroOc = filters.nroOc?.trim() || null;
    const cliente = filters.cliente?.trim() || null;
    const producto = filters.producto?.trim() || null;
    const estado = filters.estado?.trim()
      ? filters.estado.trim().toUpperCase().replace(/\s+/g, "_")
      : null;
    const fechaFrom = filters.fechaFrom || null;
    const fechaTo = filters.fechaTo || null;
    const includeDeleted = Boolean(filters.includeDeleted);
    const search = filters.search?.trim() || null;

    const result = await db.execute(sql`
      select * from production_pedidos
      where (${includeDeleted} or deleted_at is null)
        and (${op}::text is null or op ilike '%' || ${op} || '%')
        and (${nroOc}::text is null or nro_oc ilike '%' || ${nroOc} || '%')
        and (${cliente}::text is null or cliente ilike '%' || ${cliente} || '%')
        and (${producto}::text is null or producto ilike '%' || ${producto} || '%')
        and (${fechaFrom}::text is null or fecha >= ${fechaFrom}::date)
        and (${fechaTo}::text is null or fecha <= ${fechaTo}::date)
        and (
          ${search}::text is null
          or op ilike '%' || ${search} || '%'
          or cliente ilike '%' || ${search} || '%'
          or producto ilike '%' || ${search} || '%'
        )
      order by fecha desc nulls last, created_at desc
      limit 2000
    `);
    // Estado REAL (derivado de entregas reales, igual que el Portal): el filtro por estado se aplica sobre el estado mostrado.
    let rows = await withRealEstado((result.rows as Record<string, unknown>[]).map(mapRow));
    if (estado) rows = rows.filter((r) => (r.estado ?? "") === estado);
    return { items: rows, schemaPending: false };
  }

  /**
   * Siguiente N° de OP correlativo (MAX numérico + 1 sobre todas las filas, eliminadas incluidas) o null si no hay ninguno.
   * Es una VISTA PREVIA para autocompletar el formulario: la reserva real ocurre en `create` con `opAuto`, bajo lock.
   */
  async nextOp(actor: ProductionPedidosActor): Promise<string | null> {
    assertAccess(actor);
    const ready = await isProductionPedidosSchemaReady();
    if (!ready || useMemory()) return computeNextOp(mem().rows.map((r) => r.op));
    return queryNextOp(getDb());
  }

  /** Clientes del Portal de Clientes (con sus alias) para el selector del formulario de pedidos. Sin base: lista vacía. */
  async listPortalClients(actor: ProductionPedidosActor): Promise<PortalClientOption[]> {
    assertAccess(actor);
    if (!isDatabaseConfigured()) return [];
    try {
      return await listPortalClientOptions();
    } catch (err) {
      console.error("[pedidos] no se pudieron listar los clientes del portal", err instanceof Error ? err.message : err);
      return [];
    }
  }

  async create(actor: ProductionPedidosActor, input: ProductionPedidoCreateInput): Promise<ProductionPedidoRecord> {
    return (await this.createWithMeta(actor, input)).record;
  }

  /** Alta de un pedido. Con `opAuto` el OP se asigna acá (MAX+1 transaccional con advisory lock); si difiere del pedido por el cliente, `opReassigned`. */
  async createWithMeta(
    actor: ProductionPedidosActor,
    input: ProductionPedidoCreateInput
  ): Promise<{ record: ProductionPedidoRecord; opReassigned: boolean }> {
    const a = assertAccess(actor);
    const mode = await assertWrites();
    const fields = coercePedidoFields(input);
    if (fields.errors.length) {
      throw new OrdersValidationError(fields.errors.join("; "));
    }
    const requestedOp = fields.op;
    const auto = input.opAuto === true;
    const now = nowIso();
    const record = toPublicRecord({
      id: randomUUID(),
      ...fields,
      createdBy: a.email,
      createdBySector: String(a.sector),
      updatedBy: a.email,
      deletedAt: null,
      deletedBy: null,
      deleteReason: null,
      createdAt: now,
      updatedAt: now,
    });

    if (mode === "memory" || useMemory()) {
      // Memoria (demo/tests): sin awaits entre calcular y guardar, así que es atómico en el event loop.
      if (auto) {
        const next = computeNextOp(mem().rows.map((r) => r.op));
        if (next != null) record.op = next;
      }
      mem().rows.unshift(record);
      recordLifecycleEvent({
        entityKind: "pedido",
        entityId: record.id,
        action: "crear",
        actor: { email: a.email, sector: a.sector as SectorId },
      });
      return { record, opReassigned: auto && record.op !== requestedOp };
    }

    const explicitClientId = await assertExplicitPortalClient(input.portalClientId);
    const db = getDb();
    await db.transaction(async (tx) => {
      if (auto) {
        // Serializa las altas con OP automático: la segunda espera el COMMIT de la primera y recién ahí lee el MAX.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext('genus-production-pedidos-op'))`);
        const next = await queryNextOp(tx);
        if (next != null) record.op = next;
      } else if (record.op) {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext('genus-production-pedidos-op'))`);
      }
      await assertNoDuplicatePedido(tx as never, { ...record, portalClientId: explicitClientId });
      await tx.execute(sql`
      insert into production_pedidos (
        id, op, fecha, nro_oc, cliente, producto, s, q, ml, kg, estado,
        created_by, created_by_sector, updated_by, created_at, updated_at
      ) values (
        ${record.id}::uuid,
        ${record.op},
        ${record.fecha}::date,
        ${record.nroOc},
        ${record.cliente},
        ${record.producto},
        ${record.s},
        ${record.q},
        ${record.ml},
        ${record.kg},
        ${record.estado},
        ${record.createdBy},
        ${record.createdBySector},
        ${record.updatedBy},
        ${now}::timestamptz,
        ${now}::timestamptz
      )
    `);
    });
    // Vínculo por ID: el cliente elegido en el formulario o, si se tipeó, el nombre resuelto SIN ambigüedad (cliente nuevo si no existe).
    const linked = await linkPedidoSafe(record.id, { cliente: record.cliente, portalClientId: explicitClientId, source: "pedido", actor: a.email });
    record.portalClientId = linked?.clientId ?? null;
    recordLifecycleEvent({
      entityKind: "pedido",
      entityId: record.id,
      action: "crear",
      actor: { email: a.email, sector: a.sector as SectorId },
      impact: { op: record.op, nroOc: record.nroOc },
    });
    return { record, opReassigned: auto && record.op !== requestedOp };
  }

  async update(
    actor: ProductionPedidosActor,
    id: string,
    input: ProductionPedidoUpdateInput
  ): Promise<ProductionPedidoRecord> {
    const a = assertAccess(actor);
    const mode = await assertWrites();
    const fields = coercePedidoFields(input);
    if (fields.errors.length) {
      throw new OrdersValidationError(fields.errors.join("; "));
    }
    const now = nowIso();

    if (mode === "memory" || useMemory()) {
      const idx = mem().rows.findIndex((r) => r.id === id && !r.deletedAt);
      if (idx < 0) throw new OrdersNotFoundError("Pedido no encontrado.");
      const prev = mem().rows[idx]!;
      const next = toPublicRecord({
        ...prev,
        ...fields,
        updatedBy: a.email,
        updatedAt: now,
      });
      mem().rows[idx] = next;
      recordLifecycleEvent({
        entityKind: "pedido",
        entityId: id,
        action: "editar",
        actor: { email: a.email, sector: a.sector as SectorId },
      });
      return next;
    }

    const db = getDb();
    const explicitClientId = await assertExplicitPortalClient(input.portalClientId);
    // Transacción única y serializada por pedido (`for update`): control optimista + invariantes de cantidades + escritura + auditoría.
    const prevRow = await db.transaction(async (tx) => {
      const locked = await tx.execute(sql`
        select * from production_pedidos where id = ${id}::uuid and deleted_at is null for update
      `);
      const prev = (locked.rows as Record<string, unknown>[])[0];
      if (!prev) throw new OrdersNotFoundError("Pedido no encontrado.");
      const prevRecord = mapRow(prev);
      const identityChanged = (fields.op ?? null) !== (prevRecord.op ?? null) || (fields.producto ?? null) !== (prevRecord.producto ?? null) || (fields.cliente ?? null) !== (prevRecord.cliente ?? null);
      if (identityChanged && fields.op) {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext('genus-production-pedidos-op'))`);
        await assertNoDuplicatePedido(tx as never, { op: fields.op, producto: fields.producto, cliente: fields.cliente, portalClientId: explicitClientId ?? prevRecord.portalClientId ?? null }, id);
      }
      // CAS por versión (updated_at): dos usuarios no se pisan. Sin versión (llamada interna) no se compara; la API la exige.
      const expected = String(input.expectedVersion ?? "").trim();
      if (expected && !sameMs(prevRecord.updatedAt, expected)) throw new PedidoConflictError(VERSION_CONFLICT_MESSAGE);
      // El formulario muestra el estado REAL (derivado): guardarlo tal cual NO debe reescribir lo persistido. Solo un cambio explícito
      // (p. ej. ENTREGADO por Producción) se guarda.
      const persisted = normalizeStatus(prev.estado == null ? null : String(prev.estado));
      const realNow = (await resolvePedidoEstados(tx as never, [{ id, estado: prev.estado == null ? null : String(prev.estado) }])).get(id);
      if (realNow && fields.estado === realNow) fields.estado = persisted;
      const audits: Array<{ event: string; motivo: string }> = [];
      const prevQ = prev.q == null ? null : Number(prev.q);
      const qChanged = fields.q != null && fields.q !== prevQ;
      const closing = fields.estado === "ENTREGADO" && persisted !== "ENTREGADO";
      if (qChanged || closing) {
        const qty = await loadPedidoProducedAndDelivered(tx as never, id);
        if (qChanged) {
          const chk = checkQuantityChange({ oldQ: prevQ, newQ: fields.q, produced: qty.produced, clientDelivered: qty.clientDelivered });
          if (!chk.ok) {
            const why = String(input.qOverrideReason ?? "").trim();
            if (!why) throw new OrdersValidationError(chk.message, Q_BELOW_PRODUCED_CODE);
            audits.push({ event: "PEDIDO_Q_REDUCIDA", motivo: `q ${prevQ ?? "∅"} → ${fields.q} (producido ${qty.produced}, entregado al cliente ${qty.clientDelivered}): ${why}` });
          }
        }
        // Cierre manual: con evidencia de producción y producido < q hay faltante (merma): advertencia + confirmación + motivo.
        if (closing && qty.hasProduction) {
          const cl = checkManualClosure({ requested: fields.q ?? prevQ, produced: qty.produced });
          if (cl.shortfall) {
            if (input.confirmClosureWithShortfall !== true) throw new OrdersValidationError(cl.message, CLOSURE_SHORTFALL_CODE);
            const why = String(input.closureReason ?? "").trim();
            if (!why) throw new OrdersValidationError("Indicá el motivo del cierre con faltante (merma autorizada).", CLOSURE_SHORTFALL_CODE);
            audits.push({ event: "PEDIDO_CERRADO_CON_MERMA", motivo: `producido ${cl.produced} de ${cl.requested} (merma ${cl.missing}): ${why}` });
          }
        }
      }
      // La versión tiene que cambiar SIEMPRE (aunque caiga en el mismo ms).
      const stamp = new Date(Math.max(Date.now(), new Date(prevRecord.updatedAt).getTime() + 1)).toISOString();
      await tx.execute(sql`
        update production_pedidos set
          op = ${fields.op},
          fecha = ${fields.fecha}::date,
          nro_oc = ${fields.nroOc},
          cliente = ${fields.cliente},
          producto = ${fields.producto},
          s = ${fields.s},
          q = ${fields.q},
          ml = ${fields.ml},
          kg = ${fields.kg},
          estado = ${fields.estado},
          updated_by = ${a.email},
          updated_at = ${stamp}::timestamptz
        where id = ${id}::uuid
      `);
      for (const au of audits) {
        await tx.execute(sql`
          insert into production_pedido_status_events (id, pedido_id, from_estado, to_estado, actor_email, actor_sector, event, motivo)
          values (${randomUUID()}::uuid, ${id}::uuid, ${persisted}, ${fields.estado ?? persisted}, ${a.email}, ${a.sector}, ${au.event}, ${au.motivo})`);
      }
      return prev;
    });
    recordLifecycleEvent({
      entityKind: "pedido",
      entityId: id,
      action: "editar",
      actor: { email: a.email, sector: a.sector as SectorId },
    });
    // Con el mismo nombre y un vínculo ya existente (y sin elegir otro cliente) el ID se conserva: editar otro campo nunca lo pierde.
    const sameName = clientKey(String(prevRow.cliente ?? "")) === clientKey(fields.cliente ?? "");
    if (explicitClientId || !(sameName && prevRow.portal_client_id)) {
      await linkPedidoSafe(id, { cliente: fields.cliente, portalClientId: explicitClientId, source: "pedido", actor: a.email });
    }
    const refreshed = await db.execute(sql`
      select * from production_pedidos where id = ${id}::uuid limit 1
    `);
    return (await withRealEstado([mapRow((refreshed.rows as Record<string, unknown>[])[0]!)]))[0]!;
  }

  /**
   * Edición por celda (grilla Excel): PATCH parcial y atómico. Solo se escriben las columnas editadas
   * (+ KG derivado si cambia Q/ML), con validación server-side, protección de estado/pedidos cerrados,
   * control de concurrencia por `updatedAt` y auditoría por celda. Nunca reemplaza el registro completo.
   */
  async patchCells(
    actor: ProductionPedidosActor,
    changes: PedidoCellChange[]
  ): Promise<{ items: ProductionPedidoRecord[]; changedCells: number }> {
    const a = assertAccess(actor);
    const mode = await assertWrites();
    if (!Array.isArray(changes) || changes.length === 0) throw new OrdersValidationError("No hay cambios para guardar.");
    if (changes.length > MAX_PEDIDO_CELL_CHANGES) throw new OrdersValidationError(`Máximo ${MAX_PEDIDO_CELL_CHANGES} celdas por operación.`);

    const ids = [...new Set(changes.map((c) => String(c?.id ?? "")))];
    const current = new Map<string, ProductionPedidoRecord>();
    const useMem = mode === "memory" || useMemory();
    if (useMem) {
      for (const r of mem().rows) if (ids.includes(r.id) && !r.deletedAt) current.set(r.id, r);
    } else {
      const db = getDb();
      for (const id of ids) {
        const res = await db.execute(sql`select * from production_pedidos where id = ${id}::uuid and deleted_at is null limit 1`);
        const row = (res.rows as Record<string, unknown>[])[0];
        if (row) current.set(id, mapRow(row));
      }
    }

    const failures: PedidoCellFailure[] = [];
    const merged = new Map<string, ProductionPedidoRecord>(current);
    const touched = new Map<string, Array<{ field: string; oldValue: string; newValue: string }>>();
    changes.forEach((c, index) => {
      const fail = (code: PedidoCellFailure["code"], message: string) => failures.push({ index, id: String(c?.id ?? ""), field: String(c?.field ?? ""), code, message });
      const rec = current.get(c?.id);
      if (!rec) return fail("NOT_FOUND", "El pedido ya no existe.");
      if (!isPedidoCellField(c.field)) return fail("PROTECTED", "Columna no editable.");
      const reason = pedidoCellProtection(rec, c.field);
      if (reason) return fail("PROTECTED", reason);
      if (!c.expectedVersion || !sameMs(rec.updatedAt, c.expectedVersion)) return fail("CONFLICT", "Otro usuario modificó este pedido. Recargá antes de editar.");
      const base = merged.get(rec.id)!;
      const input = {
        op: base.op, fecha: base.fecha, nroOc: base.nroOc, cliente: base.cliente, producto: base.producto, s: base.s, q: base.q, ml: base.ml, estado: base.estado,
        [c.field]: String(c.value ?? "").trim() === "" ? null : c.value,
      };
      const fields = coercePedidoFields(input as ProductionPedidoInput);
      if (fields.errors.length) return fail("INVALID", fields.errors.join("; "));
      const next = toPublicRecord({ ...base, ...fields });
      const before = String((base as unknown as Record<string, unknown>)[c.field] ?? "");
      const after = String((next as unknown as Record<string, unknown>)[c.field] ?? "");
      if (before !== after) {
        merged.set(rec.id, next);
        const list = touched.get(rec.id) ?? [];
        list.push({ field: c.field, oldValue: before, newValue: after });
        touched.set(rec.id, list);
      }
    });
    // INVARIANTE I2: `q` no baja por debajo de lo producido/entregado sin motivo explícito (auditado). Se evalúa con el pedido bloqueado en la transacción.
    const qAudits = new Map<string, string[]>();
    if (!useMem) {
      for (const [id, edits] of touched) {
        const e = edits.find((x) => x.field === "q");
        if (!e) continue;
        const idx = changes.findIndex((c) => c.id === id && c.field === "q");
        const oldQ = e.oldValue === "" ? null : Number(e.oldValue);
        const newQ = e.newValue === "" ? null : Number(e.newValue);
        const qty = await loadPedidoProducedAndDelivered(getDb() as never, id);
        const chk = checkQuantityChange({ oldQ, newQ, produced: qty.produced, clientDelivered: qty.clientDelivered });
        if (chk.ok) continue;
        const why = String(changes[idx]?.overrideReason ?? "").trim();
        if (!why) failures.push({ index: idx, id, field: "q", code: "INVALID", message: chk.message });
        else qAudits.set(id, [`q ${e.oldValue || "∅"} → ${e.newValue} (producido ${qty.produced}, entregado al cliente ${qty.clientDelivered}): ${why}`]);
      }
    }
    if (failures.length) throw new PedidoCellPatchError(failures);

    // updatedAt es la versión de concurrencia: tiene que cambiar SIEMPRE (aunque caiga en el mismo ms).
    const nowFor = (id: string) => new Date(Math.max(Date.now(), new Date(current.get(id)!.updatedAt).getTime() + 1)).toISOString();
    const stamp = new Map([...touched.keys()].map((id) => [id, nowFor(id)] as const));
    const updated: ProductionPedidoRecord[] = [];
    for (const id of touched.keys()) {
      updated.push(toPublicRecord({ ...merged.get(id)!, updatedBy: a.email, updatedAt: stamp.get(id)! }));
    }
    if (updated.length === 0) return { items: await withRealEstado([...current.values()]), changedCells: 0 };

    if (useMem) {
      // Re-chequeo síncrono de versión justo antes de escribir (sin await en medio): equivale al CAS de Neon.
      for (const [id] of touched) {
        const cur = mem().rows.find((r) => r.id === id);
        if (!cur || cur.updatedAt !== current.get(id)!.updatedAt) {
          throw new PedidoCellPatchError([{ index: changes.findIndex((c) => c.id === id), id, field: changes.find((c) => c.id === id)?.field ?? "", code: "CONFLICT", message: "Otro usuario modificó este pedido. Recargá antes de editar." }]);
        }
      }
      for (const u of updated) {
        const i = mem().rows.findIndex((r) => r.id === u.id);
        if (i >= 0) mem().rows[i] = u;
      }
    } else {
      const db = getDb();
      await db.transaction(async (tx) => {
        for (const [id, edits] of touched) {
          const m = merged.get(id)!;
          const colOf: Record<string, string> = { op: "op", fecha: "fecha", nroOc: "nro_oc", cliente: "cliente", producto: "producto", s: "s", q: "q", ml: "ml" };
          const sets = edits.map((e) => sql`${sql.raw(`"${colOf[e.field]}"`)} = ${(m as unknown as Record<string, unknown>)[e.field] ?? null}`);
          if (edits.some((e) => e.field === "q" || e.field === "ml")) sets.push(sql`"kg" = ${m.kg}`);
          const res = await tx.execute(sql`
            update production_pedidos set ${sql.join(sets, sql`, `)}, updated_by = ${a.email}, updated_at = ${stamp.get(id)!}::timestamptz
            where id = ${id}::uuid and deleted_at is null
              and date_trunc('milliseconds', updated_at) = date_trunc('milliseconds', ${current.get(id)!.updatedAt}::timestamptz)
            returning id
          `);
          if ((res.rows as unknown[]).length) {
            for (const motivo of qAudits.get(id) ?? []) {
              await tx.execute(sql`
                insert into production_pedido_status_events (id, pedido_id, from_estado, to_estado, actor_email, actor_sector, event, motivo)
                values (${randomUUID()}::uuid, ${id}::uuid, ${current.get(id)!.estado}, ${current.get(id)!.estado ?? ""}, ${a.email}, ${a.sector}, 'PEDIDO_Q_REDUCIDA', ${motivo})`);
            }
          }
          if (!(res.rows as unknown[]).length) {
            throw new PedidoCellPatchError([{ index: changes.findIndex((c) => c.id === id), id, field: edits[0]!.field, code: "CONFLICT", message: "Otro usuario modificó este pedido. Recargá antes de editar." }]);
          }
        }
      });
    }
    for (const [id, edits] of touched) {
      for (const e of edits) {
        if (e.field === "cliente") await linkPedidoSafe(id, { cliente: e.newValue, source: "pedido", actor: a.email });
      }
    }
    for (const [id, edits] of touched) {
      for (const e of edits) {
        recordLifecycleEvent({
          entityKind: "pedido",
          entityId: id,
          action: "editar_celda",
          actor: { email: a.email, sector: a.sector as SectorId },
          impact: { field: e.field, oldValue: e.oldValue, newValue: e.newValue },
        });
      }
    }
    return { items: await withRealEstado(updated), changedCells: [...touched.values()].reduce((n, l) => n + l.length, 0) };
  }

  async remove(
    actor: ProductionPedidosActor,
    id: string,
    reason: string
  ): Promise<ProductionPedidoRecord> {
    const a = assertAccess(actor);
    const mode = await assertWrites();
    const trimmed = normalizeOptionalReason(reason);
    const now = nowIso();

    if (mode === "memory" || useMemory()) {
      const idx = mem().rows.findIndex((r) => r.id === id && !r.deletedAt);
      if (idx < 0) throw new OrdersNotFoundError("Pedido no encontrado.");
      const prev = mem().rows[idx]!;
      const next: ProductionPedidoRecord = {
        ...prev,
        deletedAt: now,
        deletedBy: a.email,
        deleteReason: trimmed,
        updatedBy: a.email,
        updatedAt: now,
      };
      mem().rows[idx] = next;
      recordLifecycleEvent({
        entityKind: "pedido",
        entityId: id,
        action: "eliminar",
        actor: { email: a.email, sector: a.sector as SectorId },
        reason: trimmed,
        impact: { preservesAudit: true, stockReversals: [] },
      });
      return next;
    }

    const db = getDb();
    const existing = await db.execute(sql`
      select * from production_pedidos where id = ${id}::uuid and deleted_at is null limit 1
    `);
    if (!(existing.rows as unknown[]).length) {
      throw new OrdersNotFoundError("Pedido no encontrado.");
    }
    await db.execute(sql`
      update production_pedidos set
        deleted_at = ${now}::timestamptz,
        deleted_by = ${a.email},
        delete_reason = ${trimmed},
        updated_by = ${a.email},
        updated_at = ${now}::timestamptz
      where id = ${id}::uuid
    `);
    recordLifecycleEvent({
      entityKind: "pedido",
      entityId: id,
      action: "eliminar",
      actor: { email: a.email, sector: a.sector as SectorId },
      reason: trimmed,
      impact: { preservesAudit: true, stockReversals: [] },
    });
    const refreshed = await db.execute(sql`
      select * from production_pedidos where id = ${id}::uuid limit 1
    `);
    return mapRow((refreshed.rows as Record<string, unknown>[])[0]!);
  }

  async importMany(
    actor: ProductionPedidosActor,
    inputs: ProductionPedidoInput[],
    options?: { idempotencyKey?: string | null }
  ): Promise<ImportManyResult> {
    const a = assertAccess(actor);
    const key = options?.idempotencyKey?.trim() || "";
    if (key) {
      if (key.length < 8 || key.length > 128) {
        throw new OrdersValidationError("Clave de importación inválida.");
      }
      const cached = mem().imports.get(key);
      if (cached) return { ...cached, idempotentReplay: true };
      if (!useMemory() && isDatabaseConfigured()) {
        try {
          const db = getDb();
          const prior = await db.execute(sql`
            select payload from feature_audit_events
            where domain = 'production_pedidos'
              and action = 'import'
              and idempotency_key = ${key}
            order by created_at desc
            limit 1
          `);
          const row = (prior.rows as Record<string, unknown>[])[0];
          if (row?.payload && typeof row.payload === "object") {
            const payload = row.payload as ImportManyResult;
            if (Array.isArray(payload.created)) {
              const replay = { ...payload, idempotentReplay: true };
              mem().imports.set(key, replay);
              return replay;
            }
          }
        } catch {
          /* feature_audit may be absent — continue */
        }
      }
    }

    const mode = await assertWrites();
    const created: ProductionPedidoRecord[] = [];
    let rejected = 0;
    let duplicateWarnings = 0;
    const existingKeys = new Set((await this.duplicateKeys(a)).map((k) => k.toLowerCase()));

    const accepted: ProductionPedidoInput[] = [];
    for (const input of inputs) {
      const fields = coercePedidoFields({ ...input, kg: undefined });
      if (fields.errors.length) {
        rejected += 1;
        continue;
      }
      const dk = duplicateKeyFromRecord(fields);
      if (existingKeys.has(dk) && dk !== "||||") duplicateWarnings += 1;
      accepted.push({
        op: fields.op,
        fecha: fields.fecha,
        nroOc: fields.nroOc,
        cliente: fields.cliente,
        producto: fields.producto,
        s: fields.s,
        q: fields.q,
        ml: fields.ml,
        estado: fields.estado,
      });
    }

    if (mode === "memory" || useMemory()) {
      for (const input of accepted) {
        created.push(await this.create(a, input));
      }
    } else if (accepted.length) {
      const db = getDb();
      const now = nowIso();
      await db.transaction(async (tx) => {
        for (const input of accepted) {
          const fields = coercePedidoFields({ ...input, kg: undefined });
          const id = randomUUID();
          await tx.execute(sql`
            insert into production_pedidos (
              id, op, fecha, nro_oc, cliente, producto, s, q, ml, kg, estado,
              created_by, created_by_sector, updated_by, created_at, updated_at
            ) values (
              ${id}::uuid,
              ${fields.op},
              ${fields.fecha},
              ${fields.nroOc},
              ${fields.cliente},
              ${fields.producto},
              ${fields.s},
              ${fields.q},
              ${fields.ml},
              ${fields.kg},
              ${fields.estado},
              ${a.email},
              ${String(a.sector)},
              ${a.email},
              ${now}::timestamptz,
              ${now}::timestamptz
            )
          `);
          created.push(
            toPublicRecord({
              id,
              ...fields,
              createdBy: a.email,
              createdBySector: String(a.sector),
              updatedBy: a.email,
              deletedAt: null,
              deletedBy: null,
              deleteReason: null,
              createdAt: now,
              updatedAt: now,
            })
          );
          recordLifecycleEvent({
            entityKind: "pedido",
            entityId: id,
            action: "crear",
            actor: { email: a.email, sector: a.sector as SectorId },
            impact: { via: "import" },
          });
        }
        if (key) {
          await tx
            .execute(sql`
            insert into feature_audit_events (
              id, domain, action, actor_email, actor_sector, entity_id, idempotency_key, payload, created_at
            ) values (
              ${randomUUID()}::uuid,
              'production_pedidos',
              'import',
              ${a.email},
              ${String(a.sector)},
              null,
              ${key},
              ${JSON.stringify({
                inserted: created.length,
                rejected,
                duplicateWarnings,
                createdIds: created.map((c) => c.id),
              })}::jsonb,
              ${now}::timestamptz
            )
          `)
            .catch(() => undefined);
        }
      });
      // Ya confirmada la importación: cada cliente distinto recibe su código (una sola vez por nombre).
      for (const c of created) {
        await linkPedidoSafe(c.id, { cliente: c.cliente, source: "importacion_pedidos", actor: a.email });
      }
    }

    const result: ImportManyResult = {
      created,
      inserted: created.length,
      rejected,
      duplicateWarnings,
      idempotentReplay: false,
    };
    if (key) mem().imports.set(key, result);
    return result;
  }

  async duplicateKeys(actor: ProductionPedidosActor): Promise<string[]> {
    const { items } = await this.list(actor, {});
    return items.map(duplicateKeyFromRecord);
  }
}

let singleton: ProductionPedidosService | null = null;
export function getProductionPedidosService(): ProductionPedidosService {
  if (!singleton) singleton = new ProductionPedidosService();
  return singleton;
}
