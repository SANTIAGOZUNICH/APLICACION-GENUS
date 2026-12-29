/**
 * Datos del portal: lee las tablas operativas de GENUS OS (SOLO LECTURA) para UN cliente del portal y arma su vista.
 *
 * Aislamiento: el cliente se resuelve por sus alias (nombres de GENUS OS asignados explícitamente a UN solo cliente del
 * portal; un nombre solo puede pertenecer a uno). Cada trabajo se compara con igualdad exacta de nombre normalizado, nunca
 * por parecido: así dos clientes jamás ven pedidos del otro.
 *
 * La confirmación de recepción es una constancia adicional: NO modifica stock, movimientos, consumos, lotes, cantidades
 * entregadas ni estados de producción (solo escribe en las tablas del portal y avisa a Producción).
 */
import { parseQuantityByUnit } from "@/lib/circuito/rules";
import "server-only";

import { createHash, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { parseQuantity } from "@/lib/entregas/rules";
import { isClosureWithoutEvidence } from "@/lib/circuito/rules";
import { getDb } from "@/lib/db/client";
import { isMissingSchemaError } from "@/lib/db/missing-schema";
import { osNotifications } from "@/lib/db/schema";
import type { BusinessCalendarOptions } from "./business-days";
import {
  buildOverview,
  type RawClientDeliveryRow,
  type RawProductionAdjustmentRow,
  type ConfirmationInfo,
  type PortalDeliveryView,
  type PortalOverviewData,
  type RawDeliveryRow,
  type RawEventRow,
  type RawMarkRow,
  type RawPedidoRow,
  type RawWorkRow,
} from "./overview";
import type { PortalSession } from "./auth-service";
import { audit, isoOrNull, requireDb, str, PortalError, type Row, type SqlExec } from "./store";
import { hmac } from "./security";
import { buildNameIndex } from "./client-link-rules";
import { applyPortalCutoff } from "./cutoff";
import { belongsToClient, manualStageOf, type NameIndex } from "./client-link-rules";
import type { PortalWorkSector } from "./stage-rules";

const LIVE = sql`w.deleted_at is null and w.operational_cancelled_at is null and w.operational_status <> 'cancelado' and w.status::text <> 'CANCELADO'`;
const inList = (ids: string[]) => sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `);

/** Índice de nombres (nombre comercial + alias vigentes) en UNA sola consulta: mismo resultado que `client-link.loadNameIndex` (2 consultas). */
export async function loadNameIndexOnce(db: SqlExec): Promise<NameIndex> {
  const rows = (await db.execute(sql`
    select 'C' as k, id::text as id, display_name as v from portal_clients
    union all
    select 'A' as k, client_id::text as id, name_key as v from portal_client_aliases where removed_at is null`)).rows as Row[];
  return buildNameIndex(
    rows.filter((r) => r.k === "C").map((c) => ({ id: String(c.id), displayName: String(c.v) })),
    rows.filter((r) => r.k === "A").map((a) => ({ clientId: String(a.id), nameKey: String(a.v) }))
  );
}

/** Excepciones por decreto cargadas por Producción (feriado extra o quitado). */
export async function loadCalendarOptions(db: SqlExec = requireDb()): Promise<BusinessCalendarOptions> {
  const rows = (await db.execute(sql`
    select to_char(holiday_date, 'YYYY-MM-DD') as d, name, action from portal_holiday_overrides where removed_at is null`)).rows as Row[];
  return {
    adjustments: {
      add: rows.filter((r) => r.action === "AGREGAR").map((r) => ({ date: String(r.d), name: String(r.name) })),
      remove: rows.filter((r) => r.action === "QUITAR").map((r) => String(r.d)),
    },
  };
}

/**
 * Ids de trabajos vivos del cliente. Vínculo PRINCIPAL = ID del cliente (`work_items.portal_client_id`, o el de su pedido). Solo los
 * trabajos SIN ningún ID (históricos) se vinculan por nombre, y únicamente si el nombre apunta a UN solo cliente (inequívoco).
 * Un trabajo cuyo ID y el de su pedido difieren (conflicto) no se muestra a nadie.
 */
export async function findClientWorkIds(db: SqlExec, clientId: string, nameIndex?: NameIndex): Promise<string[]> {
  const index = nameIndex ?? (await loadNameIndexOnce(db));
  // Dos consultas acotadas (ambas en paralelo) en lugar de traer cada trabajo candidato con su nombre:
  //  1) vínculo por ID: solo los ids (índices por portal_client_id).
  //  2) históricos SIN ningún ID: se agrupan por nombre y se resuelve UNA vez por nombre distinto (la pertenencia depende solo del nombre).
  const [byId, byName] = await Promise.all([
    db.execute(sql`
      select w.id::text as id
        from work_items w
        left join production_pedidos p on p.id = w.production_pedido_id and p.deleted_at is null
       where ${LIVE} and (p.portal_client_id = ${clientId}::uuid or (p.portal_client_id is null and w.portal_client_id = ${clientId}::uuid))`),
    db.execute(sql`
      select w.client as client, array_agg(w.id::text) as ids
        from work_items w
        left join production_pedidos p on p.id = w.production_pedido_id and p.deleted_at is null
       where ${LIVE} and w.portal_client_id is null and p.portal_client_id is null
       group by w.client`),
  ]);
  const ids = (byId.rows as Row[]).map((r) => String(r.id));
  for (const r of byName.rows as Row[]) {
    if (!belongsToClient({ kind: "name" }, r.client, clientId, index)) continue;
    const list = Array.isArray(r.ids) ? (r.ids as unknown[]) : String(r.ids ?? "").replace(/^\{|\}$/g, "").split(",").filter(Boolean);
    for (const id of list) ids.push(String(id));
  }
  return ids;
}

/** Ids de trabajos vivos de esos pedidos (+ los trabajos de Codificado vinculados por traspaso). Para el estado real de GENUS OS. */
export async function findPedidoWorkIds(db: SqlExec, pedidoIds: string[]): Promise<string[]> {
  if (!pedidoIds.length) return [];
  const rows = (await db.execute(sql`
    select w.id::text as id from work_items w
     where ${LIVE} and (w.production_pedido_id in (${inList(pedidoIds)})
        or w.parent_work_item_id in (select w3.id from work_items w3 where w3.production_pedido_id in (${inList(pedidoIds)}) and w3.deleted_at is null))`)).rows as Row[];
  return rows.map((r) => String(r.id));
}

const isHandedOffAll = (transferred: number, planned: string | null, unit: string | null): boolean => {
  const target = parseQuantityByUnit(planned, unit);
  return target != null && target > 0 && transferred >= target - 1e-6;
};

const isClosedByLastEvent = (events: Row[], id: string): boolean =>
  events
    .filter((e) => e.work_item_id === id && (e.type === "WORK_CLOSED" || e.type === "WORK_REOPENED"))
    .sort((a, b) => new Date(a.created_at as string).getTime() - new Date(b.created_at as string).getTime())
    .at(-1)?.type === "WORK_CLOSED";

export type ClientFacts = { works: RawWorkRow[]; deliveries: RawDeliveryRow[]; events: RawEventRow[]; marks: RawMarkRow[]; pedidos: RawPedidoRow[]; clientDeliveries: RawClientDeliveryRow[]; productionAdjustments: RawProductionAdjustmentRow[] };

const CANCELLED_WORK = sql`(w2.operational_cancelled_at is not null or w2.operational_status = 'cancelado' or w2.status::text = 'CANCELADO')`;

/**
 * Renglones de pedido del cliente SIN trabajos vivos: recién recibidos o cancelados (y, si están vinculados por ID, con un estado
 * manual de Producción). Vínculo principal = `production_pedidos.portal_client_id`; solo los pedidos sin ID (históricos) se
 * vinculan por nombre inequívoco. Nunca por parecido ni por parámetro del request.
 */
export async function loadClientPedidos(db: SqlExec, clientId: string, nameIndex?: NameIndex): Promise<RawPedidoRow[]> {
  const index = nameIndex ?? (await loadNameIndexOnce(db));
  const rows = (await db.execute(sql`
    select p.id::text as id, p.op, p.producto, p.estado, p.cliente, p.portal_client_id::text as pid, to_char(p.fecha, 'YYYY-MM-DD') as fecha, p.q, coalesce((select max(e.created_at) from production_pedido_status_events e where e.pedido_id = p.id and e.to_estado = p.estado), p.updated_at) as estado_at,
           (select count(*)::int from work_items w2 where w2.production_pedido_id = p.id and w2.deleted_at is null and ${CANCELLED_WORK}) as cancelled_works
      from production_pedidos p
     where p.deleted_at is null
       and (p.portal_client_id = ${clientId}::uuid or p.portal_client_id is null)
       and not exists (select 1 from work_items w where w.production_pedido_id = p.id and ${LIVE})
       and (p.portal_client_id = ${clientId}::uuid
            or p.estado is null or p.estado = '' or p.estado = 'INGRESO'
            or exists (select 1 from work_items w2 where w2.production_pedido_id = p.id and w2.deleted_at is null and ${CANCELLED_WORK}))`)).rows as Row[];
  return rows
    .filter((r) => (r.pid ? String(r.pid) === clientId : belongsToClient({ kind: "name" }, r.cliente, clientId, index)))
    .map((r): RawPedidoRow => ({
      id: String(r.id), op: str(r.op), producto: str(r.producto), estado: str(r.estado), cancelledWorks: Number(r.cancelled_works ?? 0),
      fecha: str(r.fecha), estadoAt: isoOrNull(r.estado_at), q: r.q == null || !Number.isFinite(Number(r.q)) ? null : Number(r.q),
      // Estado manual: solo para pedidos vinculados por ID (asignación explícita); los históricos conservan la regla anterior.
      manualStage: r.pid ? manualStageOf(str(r.estado)) : null,
    }));
}

/**
 * Pedidos (de la lista) cuyo «ENTREGADO» NO tiene evidencia de entrega al cliente (`isClosureWithoutEvidence`): quedaron ENTREGADO solo por
 * el cierre automático histórico de la entrega final interna. Solo lectura; sin las tablas 0102/0103 no hay evidencia propia y se
 * considera la lista vacía de entregas.
 */
export async function loadUnconfirmedClosures(db: SqlExec, pedidoIds: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (!pedidoIds.length) return out;
  const run = async <T,>(f: () => Promise<T>, fallback: T): Promise<T> => {
    try { return await f(); } catch (err) { if (isMissingSchemaError(err)) return fallback; throw err; }
  };
  const base = (await db.execute(sql`
    select p.id::text as id, p.estado, p.updated_at,
           (select max(e.created_at) from production_pedido_status_events e where e.pedido_id = p.id and e.to_estado = 'ENTREGADO' and e.event = 'ALL_WORK_DELIVERED') as auto_at,
           (select count(*)::int from production_pedido_status_events e where e.pedido_id = p.id and e.event = 'PEDIDO_CERRADO_CON_MERMA') as authorized
      from production_pedidos p where p.id in (${inList(pedidoIds)}) and upper(coalesce(p.estado, '')) = 'ENTREGADO'`)).rows as Row[];
  if (!base.length) return out;
  const ids = base.map((r) => String(r.id));
  const cds = await run(async () => (await db.execute(sql`select production_pedido_id::text as pid, count(*)::int as n from production_pedido_client_deliveries where production_pedido_id in (${inList(ids)}) and voided_at is null group by 1`)).rows as Row[], []);
  const adj = await run(async () => (await db.execute(sql`select production_pedido_id::text as pid, count(*)::int as n from production_pedido_production_adjustments where production_pedido_id in (${inList(ids)}) and voided_at is null group by 1`)).rows as Row[], []);
  const cdN = new Map(cds.map((r) => [String(r.pid), Number(r.n)]));
  const adjN = new Map(adj.map((r) => [String(r.pid), Number(r.n)]));
  for (const r of base) {
    const id = String(r.id);
    if (isClosureWithoutEvidence({ estado: str(r.estado), updatedAt: isoOrNull(r.updated_at), autoClosedAt: isoOrNull(r.auto_at), clientDeliveries: cdN.get(id) ?? 0, adjustments: adjN.get(id) ?? 0, authorizedClosures: Number(r.authorized ?? 0) })) out.add(id);
  }
  return out;
}

/** Trae las filas operativas de esos trabajos. Lista blanca de columnas: nada confidencial se selecciona. */
export async function loadFacts(db: SqlExec, workIds: string[]): Promise<ClientFacts> {
  if (!workIds.length) return { works: [], deliveries: [], events: [], marks: [], pedidos: [], clientDeliveries: [], productionAdjustments: [] };
  const list = inList(workIds);
  const works = (await db.execute(sql`
    select w.id::text as id, w.client, w.product, w.sector::text as sector, w.operational_status, w.source, w.created_at, w.completed_at,
           w.progress_updated_at, w.sent_to_codificado_at, coalesce(w.via_codificado, false) as via_codificado, to_char(w.planned_date, 'YYYY-MM-DD') as planned_date, w.planned_quantity, w.unit,
           w.finished_qty, w.deliverable_units, w.packaging_total_units, w.production_pedido_id::text as pedido_id, w.parent_work_item_id::text as parent_work_item_id,
           (select coalesce(sum(t.quantity), 0)::float8 from work_item_codificado_transfers t where t.work_item_id = w.id and t.status = 'ACTIVA') as transferred,
           p.op as pedido_op, p.estado as pedido_estado, coalesce((select max(e.created_at) from production_pedido_status_events e where e.pedido_id = p.id and e.to_estado = p.estado), p.updated_at) as pedido_estado_at, p.producto as pedido_producto, to_char(p.fecha, 'YYYY-MM-DD') as pedido_fecha, p.q as pedido_q, w.quality_status, (w.rework_requested_at is not null) as rework_open
      from work_items w
      left join production_pedidos p on p.id = w.production_pedido_id and p.deleted_at is null
     where w.id in (${list}) and ${LIVE}`)).rows as Row[];
  const events = (await db.execute(sql`
    select work_item_id::text as work_item_id, type, created_at from operational_events
     where work_item_id in (${list}) and type in ('ITEM_ASSIGNED', 'RECEIVED_FROM_ELABORACION', 'SENT_TO_ENVASADO', 'WORK_CLOSED', 'WORK_REOPENED')`)).rows as Row[];
  // Entregas FINALES al cliente vigentes (mismo criterio que el calendario interno de Entregas).
  const lines = (await db.execute(sql`
    select l.id::text as id, l.work_item_id::text as work_item_id, l.actual_delivered_at as at, l.quantity::float8 as quantity, coalesce(l.unit, d.unit) as unit
      from work_item_delivery_lines l
      left join work_item_deliveries d on d.id = l.delivery_id
     where l.work_item_id in (${list}) and l.status = 'ACTIVA' and (d.id is null or (d.status::text = 'ENTREGADO' and d.deleted_at is null))`)).rows as Row[];
  const legacy = (await db.execute(sql`
    select d.id::text as id, d.work_item_id::text as work_item_id, d.actual_delivered_at as at, d.quantity, d.unit
      from work_item_deliveries d
     where d.work_item_id in (${list}) and d.status::text = 'ENTREGADO' and d.deleted_at is null
       and not exists (select 1 from work_item_delivery_lines l2 where l2.delivery_id = d.id and l2.status = 'ACTIVA')`)).rows as Row[];

  // Marcas de disponibilidad: informativas (ya NO determinan «Listo para entregar»: lo decide la entrega final del último sector).
  const marks = (await db.execute(sql`
    select id::text as id, work_item_id::text as work_item_id, quantity, marked_at, delivered_before, retracted_at from portal_availability_marks
     where work_item_id in (${list})`)).rows as Row[];

  // Entregas EFECTIVAS al cliente (no anuladas) de los pedidos de esos trabajos: vínculo por ID de pedido.
  const pedidoIds = Array.from(new Set(works.map((r) => (r.pedido_id ? String(r.pedido_id) : "")).filter(Boolean)));
  let cds: Row[] = [];
  if (pedidoIds.length) {
    try {
      cds = (await db.execute(sql`
        select id::text as id, production_pedido_id::text as pedido_id, quantity::float8 as quantity, delivered_at, partial_no, lot from production_pedido_client_deliveries
         where production_pedido_id in (${inList(pedidoIds)}) and voided_at is null`)).rows as Row[];
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err; // migración 0102 pendiente: sin entregas al cliente registradas
    }
  }

  let adj: Row[] = [];
  if (pedidoIds.length) {
    try {
      adj = (await db.execute(sql`
        select id::text as id, production_pedido_id::text as pedido_id, quantity::float8 as quantity from production_pedido_production_adjustments
         where production_pedido_id in (${inList(pedidoIds)}) and voided_at is null`)).rows as Row[];
    } catch (err) {
      if (!isMissingSchemaError(err)) throw err; // migración 0103 pendiente: sin regularizaciones
    }
  }

  const unconfirmed = await loadUnconfirmedClosures(db, pedidoIds);

  return {
    pedidos: [],
    productionAdjustments: adj.map((r): RawProductionAdjustmentRow => ({ id: String(r.id), pedidoId: String(r.pedido_id), quantity: Number(r.quantity) })),
    clientDeliveries: cds.map((r): RawClientDeliveryRow => ({ id: String(r.id), pedidoId: String(r.pedido_id), quantity: Number(r.quantity), at: isoOrNull(r.delivered_at)!, partialNo: r.partial_no == null ? null : Number(r.partial_no), lot: r.lot == null ? null : String(r.lot) })),
    marks: marks.map((r): RawMarkRow => ({ id: String(r.id), workItemId: String(r.work_item_id), quantity: Number(r.quantity), at: isoOrNull(r.marked_at)!, deliveredBefore: Number(r.delivered_before ?? 0), retracted: r.retracted_at != null })),
    works: works.map(
      (r): RawWorkRow => ({
        id: String(r.id),
        client: String(r.client ?? ""),
        product: String(r.product ?? ""),
        sector: String(r.sector) as PortalWorkSector,
        operationalStatus: String(r.operational_status ?? "pendiente"),
        explicitlyClosed: isClosedByLastEvent(events, String(r.id)),
        handedOffAll: isHandedOffAll(Number(r.transferred ?? 0), str(r.planned_quantity), str(r.unit)),
        source: str(r.source),
        createdAt: isoOrNull(r.created_at),
        completedAt: isoOrNull(r.completed_at),
        progressUpdatedAt: isoOrNull(r.progress_updated_at),
        sentToCodificadoAt: isoOrNull(r.sent_to_codificado_at),
        viaCodificado: Boolean(r.via_codificado),
        plannedDate: str(r.planned_date),
        parentWorkItemId: str(r.parent_work_item_id),
        plannedQuantity: str(r.planned_quantity),
        unit: str(r.unit),
        finishedQty: str(r.finished_qty),
        deliverableUnits: r.deliverable_units == null ? null : Number(r.deliverable_units),
        packagingTotalUnits: r.packaging_total_units == null ? null : Number(r.packaging_total_units),
        productionPedidoId: str(r.pedido_id),
        pedidoOp: str(r.pedido_op),
        pedidoEstado: str(r.pedido_estado),
        pedidoEstadoAt: isoOrNull(r.pedido_estado_at),
        pedidoProducto: str(r.pedido_producto),
        pedidoFecha: str(r.pedido_fecha),
        pedidoQ: r.pedido_q == null || !Number.isFinite(Number(r.pedido_q)) ? null : Number(r.pedido_q),
        qualityStatus: str(r.quality_status),
        reworkOpen: r.rework_open === true,
        closureUnconfirmed: r.pedido_id ? unconfirmed.has(String(r.pedido_id)) : false,
      })
    ),
    events: events.map((r): RawEventRow => ({ workItemId: String(r.work_item_id), type: String(r.type), at: isoOrNull(r.created_at)! })),
    deliveries: [
      ...lines.map((r): RawDeliveryRow => ({ line: true, key: `line:${r.id}`, workItemId: String(r.work_item_id), at: isoOrNull(r.at)!, quantity: r.quantity == null ? null : Number(r.quantity), unit: str(r.unit) })),
      ...legacy.map((r): RawDeliveryRow => {
        const q = parseQuantity(str(r.quantity));
        return { key: `delivery:${r.id}`, workItemId: String(r.work_item_id), at: isoOrNull(r.at)!, quantity: typeof q === "number" ? q : null, unit: str(r.unit) };
      }),
    ],
  };
}

async function loadConfirmations(db: SqlExec, clientId: string): Promise<Map<string, ConfirmationInfo>> {
  const rows = (await db.execute(sql`select delivery_key, confirmed_at, confirmed_by_email from portal_receipt_confirmations where client_id = ${clientId}::uuid`)).rows as Row[];
  return new Map(rows.map((r) => [String(r.delivery_key), { at: isoOrNull(r.confirmed_at)!, by: String(r.confirmed_by_email) }]));
}

export type LoadedOverview = { overview: PortalOverviewData; facts: ClientFacts };

export async function loadPortalOverview(clientId: string, now: Date = new Date(), db: SqlExec = requireDb()): Promise<LoadedOverview> {
  // Un ÚNICO índice de nombres por request (antes se cargaba dos veces: 2 consultas cada vez).
  const index = await loadNameIndexOnce(db);
  const ids = await findClientWorkIds(db, clientId, index);
  const [loaded, confirmations, calendar, allPedidos] = await Promise.all([loadFacts(db, ids), loadConfirmations(db, clientId), loadCalendarOptions(db), loadClientPedidos(db, clientId, index)]);
  // FECHA DE CORTE (centralizada): todo lo que ve el cliente —web, PWA, push, archivo, recepción, Excel— sale de acá; lo anterior al corte nunca entra.
  const facts = applyPortalCutoff({ ...loaded, pedidos: allPedidos });
  const pedidos = facts.pedidos;
  const overview = buildOverview({ clientId, works: facts.works, deliveries: facts.deliveries, events: facts.events, marks: facts.marks, pedidos, clientDeliveries: facts.clientDeliveries, productionAdjustments: facts.productionAdjustments, confirmations, now, calendar });
  return { overview, facts };
}

// ───────────────────────── Notificaciones del cliente ─────────────────────────

export type PortalNotificationView = { id: string; kind: string; title: string; body: string; createdAt: string; read: boolean };

/**
 * Avisos del cliente. Con `visible` (ids de productos y entregas que el cliente ve, ya con la fecha de corte aplicada) se omiten los avisos de pedidos
 * anteriores al corte: solo es una VISTA (no se borra ni se modifica ningún aviso guardado).
 */
export async function listNotifications(clientId: string, limit = 30, visible?: { productIds: ReadonlySet<string>; deliveryIds: ReadonlySet<string> }): Promise<PortalNotificationView[]> {
  const rows = (await requireDb().execute(sql`
    select id::text, kind, dedupe_key, payload->>'productId' as product_id, title, body, created_at, read_at from portal_notifications where client_id = ${clientId}::uuid order by created_at desc limit ${visible ? limit * 5 : limit}`)).rows as Row[];
  const shown = visible
    ? rows.filter((r) => {
        if (r.product_id) return visible.productIds.has(String(r.product_id));
        const key = String(r.dedupe_key ?? "");
        return key.startsWith("delivery:") ? visible.deliveryIds.has(key.slice("delivery:".length)) : true;
      })
    : rows;
  return shown.slice(0, limit).map((r) => ({ id: String(r.id), kind: String(r.kind), title: String(r.title), body: String(r.body), createdAt: isoOrNull(r.created_at)!, read: r.read_at != null }));
}

/** Ids visibles (productos y entregas) del overview ya filtrado por el corte: insumo de `listNotifications`. */
export const visibleIdsOf = (o: { products: ReadonlyArray<{ id: string }>; deliveries: ReadonlyArray<{ id: string }> }) => ({ productIds: new Set(o.products.map((p) => p.id)), deliveryIds: new Set(o.deliveries.map((d) => d.id)) });

export async function markNotificationsRead(clientId: string): Promise<void> {
  await requireDb().execute(sql`update portal_notifications set read_at = now() where client_id = ${clientId}::uuid and read_at is null`);
}

// ───────────────────────── Pedidos archivados (solo visual) ─────────────────────────

/** Ids opacos de los pedidos que ESTE cliente archivó. Sin la tabla (migración pendiente) = ninguno: el Portal sigue funcionando. */
export async function listArchivedOrderIds(clientId: string, db: SqlExec = requireDb()): Promise<string[]> {
  try {
    const rows = (await db.execute(sql`select order_id from portal_archived_orders where client_id = ${clientId}::uuid order by archived_at desc limit 5000`)).rows as Row[];
    return rows.map((r) => String(r.order_id));
  } catch (err) {
    if (isMissingSchemaError(err)) return [];
    throw err;
  }
}

export type ArchiveResult = { ok: true; archived: boolean; changed: boolean } | { ok: false; reason: "not_found" | "not_delivered" };

/**
 * Archiva / desarchiva un pedido del cliente de la sesión. Archivar exige que el pedido exista PARA ESE CLIENTE y esté ENTREGADO;
 * desarchivar siempre se permite. Idempotente (2 clics = 1 fila). No cambia estado productivo, cantidades, stock ni genera avisos.
 */
export async function setOrderArchived(session: PortalSession, orderId: string, archived: boolean, now: Date = new Date()): Promise<ArchiveResult> {
  const db = requireDb();
  if (archived) {
    const { overview } = await loadPortalOverview(session.clientId, now, db);
    const order = overview.orders.find((o) => o.id === orderId);
    if (!order) return { ok: false, reason: "not_found" };
    if (order.status.id !== 6) return { ok: false, reason: "not_delivered" };
    const r = await db.execute(sql`
      insert into portal_archived_orders (client_id, order_id, archived_by) values (${session.clientId}::uuid, ${orderId}, ${session.username ?? null})
      on conflict (client_id, order_id) do nothing returning order_id`);
    return { ok: true, archived: true, changed: (r.rows as Row[]).length > 0 };
  }
  const r = await db.execute(sql`delete from portal_archived_orders where client_id = ${session.clientId}::uuid and order_id = ${orderId} returning order_id`);
  return { ok: true, archived: false, changed: (r.rows as Row[]).length > 0 };
}

// ───────────────────────── Confirmar recepción ─────────────────────────

function uuidFromKey(key: string): string {
  const h = createHash("sha256").update(key).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export type ConfirmResult =
  | { ok: true; confirmation: { id: string; confirmedAt: string; deliveredAt: string; product: string; orderRef: string | null; quantity: number | null; unit: string | null } }
  | { ok: false; reason: "not_found" | "already_confirmed" };

/** Entrega vigente (lista blanca) de un cliente, buscada por su id opaco. */
async function findDelivery(db: SqlExec, clientId: string, opaqueId: string): Promise<{ raw: RawDeliveryRow; view: PortalDeliveryView } | null> {
  const { overview, facts } = await loadPortalOverview(clientId, new Date(), db);
  const view = overview.deliveries.find((d) => d.id === opaqueId);
  if (!view) return null;
  const asRaw = (d: { key: string; workItemId: string; at: string; quantity: number | null; unit: string | null }): RawDeliveryRow => d;
  const all: RawDeliveryRow[] = [...facts.deliveries, ...facts.clientDeliveries.map((c) => asRaw({ key: `cd:${c.id}`, workItemId: c.pedidoId, at: c.at, quantity: c.quantity, unit: null }))];
  const raw = all.find((d) => hmac("delivery", `${clientId}:${d.key}`).slice(0, 24) === opaqueId);
  return raw ? { raw, view } : null;
}

export async function getReceiptPreview(session: PortalSession, opaqueId: string): Promise<PortalDeliveryView | null> {
  const found = await findDelivery(requireDb(), session.clientId, opaqueId);
  return found?.view ?? null;
}

/**
 * Confirma la recepción de UNA entrega final. Una sola vez por entrega (índice único). Guarda fecha y hora, el correo
 * autenticado, la entrega y la cantidad; audita; avisa a Producción. NO toca stock ni estados operativos.
 */
export async function confirmReceipt(session: PortalSession, opaqueId: string, ipHash: string | null): Promise<ConfirmResult> {
  const db = requireDb();
  const found = await findDelivery(db, session.clientId, opaqueId);
  if (!found) return { ok: false, reason: "not_found" };
  const { raw, view } = found;
  const id = randomUUID();
  const rows = (await db.execute(sql`
    insert into portal_receipt_confirmations (id, client_id, delivery_key, work_item_id, product, order_ref, quantity, unit, delivered_at, confirmed_by_email, session_id, ip_hash)
    values (${id}::uuid, ${session.clientId}::uuid, ${raw.key}, ${raw.workItemId}, ${view.product}, ${view.orderRef}, ${view.quantity == null ? "—" : String(view.quantity)}, ${view.unit},
            ${raw.at}::timestamptz, ${session.actor}, ${session.id}::uuid, ${ipHash})
    on conflict (delivery_key) do nothing
    returning confirmed_at`)).rows as Row[];
  if (!rows[0]) return { ok: false, reason: "already_confirmed" };
  await audit(db, { clientId: session.clientId, type: "RECEPCION_CONFIRMADA", kind: "CLIENTE", actor: session.actor, ipHash, detail: { product: view.product, orderRef: view.orderRef, quantity: view.quantity, deliveredAt: raw.at } });
  // Aviso a Producción por el mecanismo de avisos internos de GENUS OS (best-effort: nunca revierte la constancia).
  try {
    await getDb()
      .insert(osNotifications)
      .values({
        id: uuidFromKey(`portal-recepcion:${raw.key}`),
        kind: "PORTAL_RECEPCION",
        title: `Recepción confirmada — ${session.clientName}`,
        message: [`El cliente confirmó la recepción desde el Portal de Clientes.`, `Cliente: ${session.clientName}`, `Producto: ${view.product}`, view.orderRef ? `Pedido: ${view.orderRef}` : null, `Cantidad: ${view.quantity ?? "—"}${view.unit ? ` ${view.unit}` : ""}`, `Confirmó: ${session.actor}`].filter(Boolean).join("\n"),
        sectors: ["PRODUCCION", "DIRECCION"],
        href: null,
        readBy: [],
        dismissedBy: [],
        deletedBy: [],
      })
      .onConflictDoNothing();
  } catch (err) {
    console.error("[portal] no se pudo avisar a Producción de la recepción (la constancia ya quedó guardada)", err);
  }
  return {
    ok: true,
    confirmation: { id, confirmedAt: isoOrNull(rows[0].confirmed_at)!, deliveredAt: raw.at, product: view.product, orderRef: view.orderRef, quantity: view.quantity, unit: view.unit },
  };
}

export { PortalError };

// ───────────────────────── Firma barata de versión (atajo del 304) ─────────────────────────

/** Una sola consulta que resume TODO lo que alimenta el overview (conteos + últimas marcas de tiempo). Cualquier alta/baja/edición la cambia. */
async function computeDataSignature(db: SqlExec): Promise<string | null> {
  try {
    const r = (await db.execute(sql`
      select concat_ws('|',
        (select count(*) || ':' || coalesce(max(updated_at)::text, '') || ':' || coalesce(max(progress_updated_at)::text, '') || ':' || coalesce(sum(hashtext(concat_ws('~', id, client, product, sector, operational_status, status, completed_at, finished_qty, deliverable_units, packaging_total_units, planned_quantity, planned_date, production_pedido_id, portal_client_id, parent_work_item_id, deleted_at, operational_cancelled_at, quality_status, rework_requested_at))), 0) from work_items),
        (select count(*) || ':' || coalesce(max(updated_at)::text, '') || ':' || coalesce(sum(hashtext(concat_ws('~', id, op, producto, cliente, estado, q, fecha, portal_client_id, deleted_at))), 0) from production_pedidos),
        (select count(*) || ':' || coalesce(max(coalesce(annulled_at, created_at))::text, '') || ':' || coalesce(sum(hashtext(concat_ws('~', id, status, quantity, kind, actual_delivered_at, delivery_id))), 0) from work_item_delivery_lines),
        (select count(*) || ':' || coalesce(max(updated_at)::text, '') || ':' || coalesce(sum(hashtext(concat_ws('~', id, status, quantity, actual_delivered_at, deleted_at))), 0) from work_item_deliveries),
        (select count(*) || ':' || coalesce(max(created_at)::text, '') from operational_events),
        (select count(*) || ':' || coalesce(max(coalesce(retracted_at, marked_at))::text, '') from portal_availability_marks),
        (select count(*) || ':' || count(*) filter (where voided_at is null) || ':' || coalesce(max(coalesce(voided_at, created_at))::text, '') from production_pedido_client_deliveries),
        (select count(*) || ':' || count(*) filter (where voided_at is null) || ':' || coalesce(max(coalesce(voided_at, created_at))::text, '') from production_pedido_production_adjustments),
        (select count(*) || ':' || coalesce(max(created_at)::text, '') from production_pedido_status_events),
        (select count(*) || ':' || coalesce(max(confirmed_at)::text, '') from portal_receipt_confirmations),
        (select count(*) || ':' || count(*) filter (where read_at is null) || ':' || coalesce(max(created_at)::text, '') from portal_notifications),
        (select count(*) || ':' || coalesce(max(coalesce(removed_at, created_at))::text, '') from portal_holiday_overrides),
        (select count(*) || ':' || coalesce(max(modified_at)::text, '') from portal_clients),
        (select count(*) || ':' || count(*) filter (where removed_at is null) || ':' || coalesce(max(coalesce(removed_at, created_at))::text, '') from portal_client_aliases),
        (select count(*) || ':' || coalesce(sum(hashtext(concat_ws('~', client_id, order_id, archived_at))), 0) from portal_archived_orders)
      ) as sig`)).rows as Row[];
    return r[0]?.sig == null ? null : String(r[0].sig);
  } catch (err) {
    if (!isMissingSchemaError(err)) console.error("[portal] no se pudo calcular la firma de datos (se calcula todo)", err instanceof Error ? err.message : err);
    return null; // sin firma ⇒ sin atajo: se calcula todo como siempre
  }
}

const SIGNATURE_TTL_MS = 2_000;
let sigCache: { at: number; value: Promise<string | null> } | null = null;

/** Firma compartida por instancia: N clientes consultando cada 5 s cuestan UNA consulta cada 2 s (no una por cliente). */
export function portalDataSignature(now: number = Date.now(), db: SqlExec = requireDb()): Promise<string | null> {
  if (sigCache && now - sigCache.at < SIGNATURE_TTL_MS) return sigCache.value;
  const value = computeDataSignature(db);
  sigCache = { at: now, value };
  void value.then((v) => {
    if (v === null && sigCache?.value === value) sigCache = null;
  });
  return value;
}

/** Solo para pruebas. */
export function resetPortalDataSignatureCache(): void {
  sigCache = null;
}
