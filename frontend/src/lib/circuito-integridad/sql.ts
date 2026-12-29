import "server-only";

import { sql } from "drizzle-orm";
import { isMissingSchemaError } from "@/lib/db/missing-schema";
import { findPedidoWorkIds, loadFacts, loadPortalOverview, loadUnconfirmedClosures } from "@/lib/portal/data-service";
import { loadNameIndex } from "@/lib/portal/client-link";
import { codificadoChildren, opaque, toWorkFact } from "@/lib/portal/overview";
import { finalDeliveriesOf, sumAdjustments, sumDeliveries } from "@/lib/portal/quantities";
import { pedidoQuantitiesFromFacts, resolvePedidoEstadosFromFacts } from "@/lib/production-pedidos/estado-real-rules";
import { buenosAiresToday } from "@/lib/portal/stage-rules";
import { isoOrNull, str, type Row, type SqlExec } from "@/lib/portal/store";
import {
  commercialRankOfOs, portalRankNormalized, pushOrderKeyOfOp, ruleR05a, ruleR05b, ruleR05c, ruleR07a, ruleR07b, ruleR07c, ruleR07d, ruleR08, ruleR09, ruleR09c, ruleR11, ruleR12, ruleR13, ruleR14, ruleR15, ruleR16, ruleR17, ruleR18, evaluatePedido,
  type ClientDeliveryDupRow, type DuplicatePedidoRow, type FinalLineDupRow, type DuplicateMovementRow, type NegativeBalanceRow, type OrphanWorkRow, type SharedOpRow, type UnconfirmedClosureRow, type WorkCrossRow, type HeartbeatRow, type OutboxRow, type PedidoEvidence, type PedidoSinIdRow, type ResolverView, type SinDispositivosRow, type TargetRow, type TransitRow, type WorkDivergentRow,
} from "./rules";
import type { Candidate, RuleCode } from "./types";

/**
 * Cargadores SQL del detector. Todo es SOLO LECTURA, acotado (LIMIT por consulta, lotes de 150 pedidos) y usa las MISMAS funciones que el
 * Portal y GENUS OS (`loadFacts`, `resolvePedidoEstadosFromFacts`, `pedidoQuantitiesFromFacts`): el detector nunca reimplementa el estado.
 */
const LIVE = sql`w.deleted_at is null and w.operational_cancelled_at is null and w.operational_status <> 'cancelado' and w.status::text <> 'CANCELADO'`;
const inList = (ids: readonly string[]) => sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `);
const CHUNK = 150;
const ROW_LIMIT = 200;
const iso = (d: Date) => d.toISOString();

/** Resultado de un grupo de reglas: candidatos + hasta dónde llega lo que se pudo evaluar (para resolver solo lo que corresponde). */
export type RuleGroupResult = {
  group: string;
  codes: RuleCode[];
  candidates: Candidate[];
  /** `all`: se evaluó TODO lo que puede existir (consulta global sin truncar). `subjects`: solo esos sujetos. */
  scope: { all: true } | { all: false; subjects: Set<string> };
  truncated: boolean;
  extra?: Record<string, unknown>;
};

export type CollectOptions = { now: Date; mode: "light" | "full"; lookbackDays: number; maxPedidos: number; since: string; openPedidoSubjects: string[]; r08Cursor: string | null; r08Clients: number; deadline: number };

const missingOk = async <T>(fn: () => Promise<T>, fallback: T): Promise<T> => {
  try {
    return await fn();
  } catch (err) {
    if (isMissingSchemaError(err)) return fallback;
    throw err;
  }
};

// ───────────────────────── Pedidos (R01-R04, R06, R06b, R10) ─────────────────────────

type PedidoRow = { id: string; op: string | null; cliente: string | null; producto: string | null; estado: string | null; q: number | null; cid: string | null; estadoAt: string | null };

export async function loadPedidoCandidates(db: SqlExec, o: Pick<CollectOptions, "now" | "lookbackDays" | "maxPedidos" | "openPedidoSubjects">): Promise<{ rows: PedidoRow[]; truncated: boolean }> {
  const cutoff = iso(new Date(o.now.getTime() - o.lookbackDays * 86_400_000));
  const open = o.openPedidoSubjects.length ? sql`or p.id in (${inList(o.openPedidoSubjects)})` : sql``;
  const rows = (await db.execute(sql`
    select p.id::text as id, p.op, p.cliente, p.producto, p.estado, p.q, p.portal_client_id::text as cid,
           coalesce((select max(e.created_at) from production_pedido_status_events e where e.pedido_id = p.id and e.to_estado = p.estado), p.updated_at) as estado_at
      from production_pedidos p
     where p.deleted_at is null
       and (p.updated_at >= ${cutoff}::timestamptz ${open}
            or exists (select 1 from work_items w where w.production_pedido_id = p.id and ${LIVE} and w.operational_status <> 'entregado'))
     order by p.updated_at desc
     limit ${o.maxPedidos + 1}`)).rows as Row[];
  const truncated = rows.length > o.maxPedidos;
  return {
    truncated,
    rows: rows.slice(0, o.maxPedidos).map((r) => ({
      id: String(r.id), op: str(r.op), cliente: str(r.cliente), producto: str(r.producto), estado: str(r.estado),
      q: r.q == null || !Number.isFinite(Number(r.q)) ? null : Number(r.q), cid: r.cid ? String(r.cid) : null, estadoAt: isoOrNull(r.estado_at),
    })),
  };
}

async function sumsByPedido(db: SqlExec, ids: readonly string[]): Promise<{ delivered: Map<string, number>; adjustments: Map<string, number> }> {
  const delivered = new Map<string, number>();
  const adjustments = new Map<string, number>();
  if (!ids.length) return { delivered, adjustments };
  const cds = await missingOk(async () => (await db.execute(sql`
    select production_pedido_id::text as pid, sum(quantity)::float8 as q from production_pedido_client_deliveries where production_pedido_id in (${inList(ids)}) and voided_at is null group by 1`)).rows as Row[], []);
  for (const r of cds) delivered.set(String(r.pid), Number(r.q));
  const adj = await missingOk(async () => (await db.execute(sql`
    select production_pedido_id::text as pid, sum(quantity)::float8 as q from production_pedido_production_adjustments where production_pedido_id in (${inList(ids)}) and voided_at is null group by 1`)).rows as Row[], []);
  for (const r of adj) adjustments.set(String(r.pid), Number(r.q));
  return { delivered, adjustments };
}

type PushTuple = { pid: string; cid: string; okey: string };
async function loadPushInfo(db: SqlExec, tuples: readonly PushTuple[]): Promise<Map<string, { pilotEnabled: boolean; lastRank: number | null; hasElabEvent: boolean }>> {
  const out = new Map<string, { pilotEnabled: boolean; lastRank: number | null; hasElabEvent: boolean }>();
  if (!tuples.length) return out;
  const values = sql.join(tuples.map((t) => sql`(${t.pid}::uuid, ${t.cid}::uuid, ${t.okey}::text)`), sql`, `);
  const rows = await missingOk(async () => (await db.execute(sql`
    select t.pid::text as pid, coalesce(pc.enabled, false) as pilot, s.last_rank,
           exists (select 1 from portal_push_outbox o where o.client_id = t.cid and o.order_key = t.okey and o.event_type = 'ELABORACION') as has_elab
      from (values ${values}) as t(pid, cid, okey)
      left join portal_push_client_pilot pc on pc.client_id = t.cid
      left join portal_push_order_state s on s.client_id = t.cid and s.order_key = t.okey`)).rows as Row[], []);
  for (const r of rows) out.set(String(r.pid), { pilotEnabled: r.pilot === true, lastRank: r.last_rank == null ? null : Number(r.last_rank), hasElabEvent: r.has_elab === true });
  return out;
}

/** Arma la evidencia de un lote de pedidos con las funciones únicas del Portal / GENUS OS. */
export async function buildEvidence(db: SqlExec, pedidos: readonly PedidoRow[], now: Date): Promise<PedidoEvidence[]> {
  if (!pedidos.length) return [];
  const ids = pedidos.map((p) => p.id);
  const workIds = await findPedidoWorkIds(db, ids);
  const facts = await loadFacts(db, workIds);
  const sums = await sumsByPedido(db, ids);
  const derivedMap = resolvePedidoEstadosFromFacts(facts, now);
  const children = codificadoChildren(facts.works, facts.deliveries);
  const today = buenosAiresToday(now);

  const evidence: PedidoEvidence[] = pedidos.map((p) => {
    const rows = facts.works.filter((w) => w.productionPedidoId === p.id);
    const wf = rows.map((w) => toWorkFact(w, { events: facts.events.filter((e) => e.workItemId === w.id), deliveries: facts.deliveries.filter((d) => d.workItemId === w.id), hasCodificadoChild: children.has(w.id) }));
    const finals = rows.length ? finalDeliveriesOf(wf) : [];
    const adjustments = sums.adjustments.get(p.id) ?? 0;
    const elabRows = rows.filter((w) => w.sector === "ELABORACION");
    const advanced = elabRows.some((w) => w.operationalStatus !== "pendiente" || w.progressUpdatedAt != null);
    const due = elabRows.filter((w) => w.operationalStatus === "pendiente" && w.progressUpdatedAt == null && w.plannedDate).map((w) => w.plannedDate!).sort()[0] ?? null;
    return {
      id: p.id, op: p.op, cliente: p.cliente, producto: p.producto, portalClientId: p.cid, estadoGuardado: p.estado, estadoAt: p.estadoAt, q: p.q,
      derived: derivedMap.get(p.id) ?? null,
      produced: sumDeliveries(finals) + adjustments,
      adjustments,
      clientDelivered: sums.delivered.get(p.id) ?? 0,
      finalUnit: finals.find((d) => d.unit)?.unit ?? null,
      elab: elabRows.length ? { dueDate: due, advanced } : null,
      push: null,
    };
  });

  // Estado del circuito push solo para los candidatos a R06 (fecha vencida, cliente vinculado, con OP).
  const tuples: PushTuple[] = [];
  for (const ev of evidence) {
    const okey = pushOrderKeyOfOp(ev.op);
    if (ev.elab?.dueDate && ev.elab.dueDate <= today && !ev.elab.advanced && ev.portalClientId && okey) tuples.push({ pid: ev.id, cid: ev.portalClientId, okey });
  }
  const push = await loadPushInfo(db, tuples);
  for (const ev of evidence) ev.push = push.get(ev.id) ?? null;
  return evidence;
}

export async function collectPedidoRules(db: SqlExec, o: CollectOptions): Promise<RuleGroupResult> {
  const { rows, truncated } = await loadPedidoCandidates(db, o);
  const candidates: Candidate[] = [];
  for (let i = 0; i < rows.length; i += CHUNK) {
    const evidence = await buildEvidence(db, rows.slice(i, i + CHUNK), o.now);
    for (const ev of evidence) candidates.push(...evaluatePedido(ev, { now: o.now, since: o.since }));
  }
  return { group: "pedidos", codes: ["R01", "R02", "R03", "R04", "R06", "R06b", "R10"], candidates, scope: { all: false, subjects: new Set(rows.map((r) => r.id)) }, truncated, extra: { pedidosEvaluados: rows.length } };
}

// ───────────────────────── R05 / R09 / R11 (consultas globales acotadas) ─────────────────────────

export async function collectDuplicates(db: SqlExec, o: CollectOptions): Promise<RuleGroupResult[]> {
  const cutoff = iso(new Date(o.now.getTime() - o.lookbackDays * 86_400_000));
  const a = (await db.execute(sql`
    select l.work_item_id::text as wid, w.production_pedido_id::text as pid, l.actual_delivered_at as at, l.quantity::float8 as q, count(*)::int as c, to_jsonb(array_agg(l.id::text order by l.id)) as ids
      from work_item_delivery_lines l
      join work_items w on w.id = l.work_item_id and ${LIVE}
     where l.status = 'ACTIVA' and l.quantity is not null and l.actual_delivered_at >= ${cutoff}::timestamptz
     group by 1, 2, 3, 4 having count(*) > 1
     limit ${ROW_LIMIT}`)).rows as Row[];
  const rowsA: FinalLineDupRow[] = a.map((r) => ({ workItemId: String(r.wid), pedidoId: r.pid ? String(r.pid) : null, at: isoOrNull(r.at)!, quantity: Number(r.q), count: Number(r.c), lineIds: (r.ids as string[]) ?? [] }));

  const b = await missingOk(async () => (await db.execute(sql`
    select production_pedido_id::text as pid, quantity::float8 as q, to_char(date_trunc('minute', delivered_at at time zone 'UTC'), 'YYYY-MM-DD"T"HH24:MI') as minute,
           to_jsonb(array_agg(jsonb_build_object('id', id::text, 'key', idempotency_key, 'registeredBy', registered_by, 'createdAt', created_at) order by created_at, id)) as entries
      from production_pedido_client_deliveries
     where voided_at is null and origin = 'registro' and delivered_at >= ${cutoff}::timestamptz
     group by 1, 2, 3 having count(*) > 1
     limit ${ROW_LIMIT}`)).rows as Row[], []);
  const rowsB: ClientDeliveryDupRow[] = b.map((r) => ({ pedidoId: String(r.pid), quantity: Number(r.q), minute: String(r.minute), entries: (r.entries as ClientDeliveryDupRow["entries"]) ?? [] }));

  const c = (await db.execute(sql`
    select p.id::text as parent, ch.id::text as child, p.production_pedido_id::text as pid,
           (select count(*)::int from work_item_delivery_lines l where l.work_item_id = p.id and l.status = 'ACTIVA') as pl,
           (select count(*)::int from work_item_delivery_lines l where l.work_item_id = ch.id and l.status = 'ACTIVA') as cl
      from work_items p
      join work_items ch on ch.parent_work_item_id = p.id and ch.deleted_at is null and ch.operational_cancelled_at is null and ch.status::text <> 'CANCELADO'
     where p.deleted_at is null and p.operational_status = 'entregado' and p.sector::text like 'ENVASADO%' and ch.sector::text = 'CODIFICADO' and ch.created_at >= ${cutoff}::timestamptz
     limit ${ROW_LIMIT}`)).rows as Row[];
  const rowsC: TransitRow[] = c.map((r) => ({ parentWorkId: String(r.parent), childWorkId: String(r.child), pedidoId: r.pid ? String(r.pid) : null, parentLines: Number(r.pl), childLines: Number(r.cl) }));

  const trunc = (n: number) => n >= ROW_LIMIT;
  // La ventana de fechas hace que un duplicado viejo salga de la consulta: solo la corrida completa (ventana larga) resuelve; la liviana nunca.
  const scope: RuleGroupResult["scope"] = o.mode === "full" ? { all: true } : { all: false, subjects: new Set<string>() };
  return [
    { group: "R05a", codes: ["R05a"], candidates: ruleR05a(rowsA), scope, truncated: trunc(a.length) },
    { group: "R05b", codes: ["R05b"], candidates: ruleR05b(rowsB), scope, truncated: trunc(b.length) },
    { group: "R05c", codes: ["R05c"], candidates: ruleR05c(rowsC), scope, truncated: trunc(c.length) },
  ];
}

export async function collectVinculo(db: SqlExec): Promise<RuleGroupResult[]> {
  const LIMIT = 2000;
  const rows = (await db.execute(sql`
    select id::text as id, op, cliente, producto from production_pedidos
     where deleted_at is null and portal_client_id is null and coalesce(cliente, '') <> ''
     order by updated_at desc limit ${LIMIT}`)).rows as Row[];
  const sinId: PedidoSinIdRow[] = rows.map((r) => ({ id: String(r.id), op: str(r.op), cliente: str(r.cliente), producto: str(r.producto) }));
  const all = ruleR09(sinId, await loadNameIndex(db));
  const divergent = (await db.execute(sql`
    select w.id::text as id, w.production_pedido_id::text as pid, w.portal_client_id::text as wid, p.portal_client_id::text as pcid
      from work_items w join production_pedidos p on p.id = w.production_pedido_id and p.deleted_at is null
     where ${LIVE} and w.portal_client_id is not null and p.portal_client_id is not null and w.portal_client_id <> p.portal_client_id
     limit ${ROW_LIMIT}`)).rows as Row[];
  const rowsC: WorkDivergentRow[] = divergent.map((r) => ({ workId: String(r.id), pedidoId: String(r.pid), workClientId: String(r.wid), pedidoClientId: String(r.pcid) }));
  const truncated = rows.length >= LIMIT;
  return [
    // R09a se resuelve por pedido: solo si el pedido sigue en la lista de los que no tienen ID (lista completa o truncada → solo los vistos).
    { group: "R09a", codes: ["R09a"], candidates: all.filter((c) => c.ruleCode === "R09a"), scope: truncated ? { all: false, subjects: new Set(sinId.map((p) => p.id)) } : { all: true }, truncated },
    { group: "R09b", codes: ["R09b"], candidates: all.filter((c) => c.ruleCode === "R09b"), scope: { all: true }, truncated },
    { group: "R09c", codes: ["R09c"], candidates: ruleR09c(rowsC), scope: { all: true }, truncated: divergent.length >= ROW_LIMIT },
  ];
}

// ───────────────────────── R12 / R13 / R14 — veracidad de lo que ve el cliente ─────────────────────────

export async function collectTruthfulness(db: SqlExec): Promise<RuleGroupResult[]> {
  // R12: pedidos ENTREGADO cuyo único antecedente es el cierre automático histórico (misma regla que el Portal: `isClosureWithoutEvidence`).
  const cands = (await db.execute(sql`
    select p.id::text as id, p.op, p.cliente, p.producto, p.q, p.portal_client_id::text as cid,
           (select max(e.created_at) from production_pedido_status_events e where e.pedido_id = p.id and e.to_estado = 'ENTREGADO' and e.event = 'ALL_WORK_DELIVERED') as auto_at
      from production_pedidos p
     where p.deleted_at is null and upper(coalesce(p.estado, '')) = 'ENTREGADO'
       and exists (select 1 from production_pedido_status_events e where e.pedido_id = p.id and e.to_estado = 'ENTREGADO' and e.event = 'ALL_WORK_DELIVERED')
     order by p.updated_at desc limit ${ROW_LIMIT * 5}`)).rows as Row[];
  const flagged = await loadUnconfirmedClosures(db, cands.map((r) => String(r.id)));
  const r12 = ruleR12(cands.filter((r) => flagged.has(String(r.id))).map((r): UnconfirmedClosureRow => ({ pedidoId: String(r.id), op: str(r.op), cliente: str(r.cliente), producto: str(r.producto), q: r.q == null ? null : Number(r.q), autoClosedAt: isoOrNull(r.auto_at), clientId: r.cid ? String(r.cid) : null })));

  // R13: trabajos cuyo producto o cliente no se parece al de su pedido.
  const cross = (await db.execute(sql`
    select w.id::text as id, w.production_pedido_id::text as pid, p.op, w.client as wclient, p.cliente as pclient, w.product as wproduct, p.producto as pproduct
      from work_items w join production_pedidos p on p.id = w.production_pedido_id and p.deleted_at is null
     where ${LIVE} and w.sector::text <> 'ELABORACION' and coalesce(p.producto, '') <> '' and coalesce(w.product, '') <> ''
     order by w.updated_at desc limit 5000`)).rows as Row[];
  const r13 = ruleR13(cross.map((r): WorkCrossRow => ({ workId: String(r.id), pedidoId: String(r.pid), op: str(r.op), workClient: str(r.wclient), pedidoClient: str(r.pclient), workProduct: str(r.wproduct), pedidoProduct: str(r.pproduct) })).slice(0, 5000)).slice(0, ROW_LIMIT);

  // R14: pedidos vivos idénticos (mismo cliente/ID, OP, producto y cantidad).
  const dups = (await db.execute(sql`
    select array_agg(p.id::text order by p.created_at) as ids, min(p.op) as op, min(p.cliente) as cliente, min(p.producto) as producto, min(p.q) as q, array_agg(p.estado order by p.created_at) as estados, min(p.portal_client_id::text) as cid
      from production_pedidos p
     where p.deleted_at is null and coalesce(btrim(p.op), '') <> ''
     group by lower(btrim(p.op)), lower(btrim(coalesce(p.producto, ''))), p.q, coalesce(p.portal_client_id::text, lower(btrim(coalesce(p.cliente, ''))))
    having count(*) > 1 limit ${ROW_LIMIT}`)).rows as Row[];
  const toArr = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : String(v ?? "").replace(/^\{|\}$/g, "").split(",").filter(Boolean));
  const r14 = ruleR14(dups.map((r): DuplicatePedidoRow => ({ ids: toArr(r.ids), op: String(r.op), cliente: str(r.cliente), producto: str(r.producto), q: r.q == null ? null : Number(r.q), estados: toArr(r.estados), clientId: r.cid ? String(r.cid) : null })));

  // R15: trabajos vivos sin pedido o con pedido eliminado (los envasados/codificados y elaboración: todos los sectores).
  const orph = (await db.execute(sql`
    select w.id::text as id, w.sector::text as sector, w.client, w.product, w.operational_status as status, w.planned_quantity, w.production_pedido_id::text as pid, (p.id is null and w.production_pedido_id is not null) as pdel
      from work_items w left join production_pedidos p on p.id = w.production_pedido_id and p.deleted_at is null
     where ${LIVE} and p.id is null and w.operational_status <> 'entregado'
     order by (w.production_pedido_id is not null) desc, w.updated_at desc limit ${ROW_LIMIT}`)).rows as Row[];
  const r15 = ruleR15(orph.map((r): OrphanWorkRow => ({ workId: String(r.id), sector: String(r.sector), client: str(r.client), product: str(r.product), status: String(r.status), plannedQuantity: str(r.planned_quantity), pedidoId: r.pid ? String(r.pid) : null, pedidoDeleted: r.pdel === true })));

  // R16: mismo OP en clientes distintos.
  const shared = (await db.execute(sql`
    select lower(btrim(op)) as opk, min(op) as op, json_agg(json_build_object('id', id::text, 'cliente', cliente, 'pid', portal_client_id::text, 'producto', producto, 'estado', estado)) as owners
      from production_pedidos where deleted_at is null and coalesce(btrim(op), '') <> ''
     group by lower(btrim(op)) having count(distinct lower(btrim(coalesce(cliente, '')))) > 1 limit ${ROW_LIMIT}`)).rows as Row[];
  const r16 = ruleR16(shared.map((r): SharedOpRow => ({ op: String(r.op), owners: (r.owners as Array<{ id: string; cliente: string | null; pid: string | null; producto: string | null; estado: string | null }>).map((o) => ({ id: o.id, cliente: o.cliente, portalClientId: o.pid, producto: o.producto, estado: o.estado })) })));

  return [
    { group: "R16", codes: ["R16"], candidates: r16, scope: { all: true }, truncated: shared.length >= ROW_LIMIT },
    { group: "R15", codes: ["R15"], candidates: r15, scope: { all: true }, truncated: orph.length >= ROW_LIMIT },
    { group: "R12", codes: ["R12"], candidates: r12, scope: { all: true }, truncated: cands.length >= ROW_LIMIT * 5 },
    { group: "R13", codes: ["R13"], candidates: r13, scope: { all: true }, truncated: cross.length >= 5000 },
    { group: "R14", codes: ["R14"], candidates: r14, scope: { all: true }, truncated: dups.length >= ROW_LIMIT },
  ];
}

// ───────────────────────── R17 / R18 — stock de Materias Primas ─────────────────────────

export async function collectStockIntegrity(db: SqlExec): Promise<RuleGroupResult[]> {
  const neg = await missingOk(async () => (await db.execute(sql`select codigo, descripcion, stock_actual::float8 as s from mp_stock_balances where stock_actual < -0.000001 order by stock_actual limit ${ROW_LIMIT}`)).rows as Row[], []);
  const r17 = ruleR17(neg.map((r): NegativeBalanceRow => ({ codigo: String(r.codigo), descripcion: str(r.descripcion), stockActual: Number(r.s) })));
  // Movimientos iguales (mismo código, tipo, cantidad, lote y referencia), no revertidos, con claves distintas y creados con menos de 60 s de diferencia.
  // Se comparan PARES (no grupos): un movimiento legítimo horas después de otro igual no debe tapar un doble clic ocurrido segundos antes.
  const dup = await missingOk(async () => (await db.execute(sql`
    select a.codigo, a.kind, a.quantity::float8 as q, a.lote, a.ref_id,
           array[a.id::text, b.id::text] as ids, least(a.created_at, b.created_at) as first_at, greatest(a.created_at, b.created_at) as last_at
      from mp_stock_movements a
      join mp_stock_movements b
        on b.id > a.id
       and b.codigo = a.codigo and b.kind = a.kind and b.quantity = a.quantity
       and b.lote is not distinct from a.lote and b.ref_id is not distinct from a.ref_id
       and b.idempotency_key is distinct from a.idempotency_key
       and abs(extract(epoch from (b.created_at - a.created_at))) < 60
     where a.reversed = false and b.reversed = false and a.created_at > now() - interval '60 days'
     limit ${ROW_LIMIT}`)).rows as Row[], []);
  const toArr = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : String(v ?? "").replace(/^\{|\}$/g, "").split(",").filter(Boolean));
  const r18 = ruleR18(dup.map((r): DuplicateMovementRow => ({ codigo: String(r.codigo), kind: String(r.kind), quantity: Number(r.q), lote: str(r.lote), refId: str(r.ref_id), ids: toArr(r.ids), first: String(isoOrNull(r.first_at)), last: String(isoOrNull(r.last_at)) })));
  return [
    { group: "R17", codes: ["R17"], candidates: r17, scope: { all: true }, truncated: neg.length >= ROW_LIMIT },
    { group: "R18", codes: ["R18"], candidates: r18, scope: { all: true }, truncated: dup.length >= ROW_LIMIT },
  ];
}

export async function collectTargets(db: SqlExec): Promise<RuleGroupResult> {
  const rows = (await db.execute(sql`
    select w.id::text as id, w.production_pedido_id::text as pid, w.packaging_total_units, w.finished_qty, w.sector::text as sector
      from work_items w
     where ${LIVE} and w.packaging_total_units is not null
       and case when w.finished_qty ~ '^[0-9]+(\.[0-9]+)?$' then w.finished_qty::numeric end > w.packaging_total_units
     limit ${ROW_LIMIT}`)).rows as Row[];
  const mapped: TargetRow[] = rows.map((r) => ({ workId: String(r.id), pedidoId: r.pid ? String(r.pid) : null, packagingTotalUnits: r.packaging_total_units == null ? null : Number(r.packaging_total_units), finishedQty: str(r.finished_qty), sector: String(r.sector) }));
  return { group: "R11", codes: ["R11"], candidates: ruleR11(mapped), scope: { all: true }, truncated: rows.length >= ROW_LIMIT };
}

// ───────────────────────── R07 — circuito push ─────────────────────────

export async function collectPush(db: SqlExec, now: Date): Promise<RuleGroupResult[]> {
  const t = (ms: number) => iso(new Date(now.getTime() - ms));
  const rows = (await db.execute(sql`
    select o.id::text as id, o.client_id::text as cid, o.order_ref, o.event_type, o.status, o.next_attempt_at, o.claimed_at, o.processed_at, o.created_at, o.last_error, o.attempts, s.last_rank
      from portal_push_outbox o
      left join portal_push_order_state s on s.client_id = o.client_id and s.order_key = o.order_key
     where o.event_type <> 'prueba' and (
            (o.status = 'PENDIENTE' and o.next_attempt_at < ${t(15 * 60_000)}::timestamptz)
         or (o.status = 'PROCESANDO' and o.claimed_at < ${t(10 * 60_000)}::timestamptz)
         or (o.status = 'FALLIDA' and coalesce(o.processed_at, o.created_at) > ${t(48 * 3_600_000)}::timestamptz)
         or (o.status = 'EXPIRADA' and o.last_error = 'aviso vencido' and coalesce(o.processed_at, o.created_at) > ${t(7 * 86_400_000)}::timestamptz))
     order by o.created_at desc limit ${ROW_LIMIT}`)).rows as Row[];
  const outbox: OutboxRow[] = rows.map((r) => ({
    id: String(r.id), clientId: String(r.cid), orderRef: str(r.order_ref), eventType: String(r.event_type), status: String(r.status), nextAttemptAt: isoOrNull(r.next_attempt_at), claimedAt: isoOrNull(r.claimed_at),
    processedAt: isoOrNull(r.processed_at), createdAt: isoOrNull(r.created_at)!, lastError: str(r.last_error), attempts: Number(r.attempts ?? 0), stateRank: r.last_rank == null ? null : Number(r.last_rank),
  }));
  const hbRow = ((await db.execute(sql`select last_cron_at, last_cron_ok, last_cron_error from portal_push_worker_runs where id = 1`)).rows as Row[])[0];
  const hb: HeartbeatRow = { exists: Boolean(hbRow), lastCronAt: isoOrNull(hbRow?.last_cron_at), lastCronOk: hbRow?.last_cron_ok == null ? null : hbRow.last_cron_ok === true, lastCronError: str(hbRow?.last_cron_error) };
  const sd = (await db.execute(sql`
    select pc.client_id::text as cid, c.display_name,
           (select count(*)::int from portal_push_subscriptions s where s.client_id = pc.client_id and s.invalid_reason is null and s.key_mismatch = false) as valid,
           (select count(*)::int from portal_push_outbox o where o.client_id = pc.client_id and o.status = 'SIN_DISPOSITIVOS' and o.event_type <> 'prueba' and o.created_at > ${t(7 * 86_400_000)}::timestamptz) as recent
      from portal_push_client_pilot pc join portal_clients c on c.id = pc.client_id
     where pc.enabled and pc.real_send_enabled limit ${ROW_LIMIT}`)).rows as Row[];
  const sinDisp: SinDispositivosRow[] = sd.map((r) => ({ clientId: String(r.cid), clientName: str(r.display_name), validSubscriptions: Number(r.valid), recentSinDispositivos: Number(r.recent) }));
  const hit = rows.length >= ROW_LIMIT;
  const c07c = ruleR07c(hb, now);
  return [
    { group: "R07a", codes: ["R07a"], candidates: ruleR07a(outbox, now), scope: { all: true }, truncated: hit },
    { group: "R07b", codes: ["R07b"], candidates: ruleR07b(outbox, now), scope: { all: true }, truncated: hit },
    { group: "R07c", codes: ["R07c"], candidates: c07c ? [c07c] : [], scope: { all: true }, truncated: false },
    { group: "R07d", codes: ["R07d"], candidates: ruleR07d(sinDisp, now), scope: { all: true }, truncated: sd.length >= ROW_LIMIT },
  ];
}

// ───────────────────────── R08 — GENUS OS vs Portal (solo corrida completa, rotando clientes) ─────────────────────────

/** Clientes con pedidos vinculados por ID y trabajos vivos, en orden estable (para el cursor). */
export async function listR08Clients(db: SqlExec): Promise<string[]> {
  const rows = (await db.execute(sql`
    select distinct p.portal_client_id::text as id from production_pedidos p
     where p.deleted_at is null and p.portal_client_id is not null
       and exists (select 1 from work_items w where w.production_pedido_id = p.id and ${LIVE})
     order by 1`)).rows as Row[];
  return rows.map((r) => String(r.id));
}

export async function compareClient(db: SqlExec, clientId: string, now: Date): Promise<{ candidates: Candidate[]; subjects: string[] }> {
  const pedidos = (await db.execute(sql`
    select p.id::text as id, p.op from production_pedidos p
     where p.deleted_at is null and p.portal_client_id = ${clientId}::uuid and exists (select 1 from work_items w where w.production_pedido_id = p.id and ${LIVE})
     order by p.updated_at desc limit 400`)).rows as Row[];
  const ids = pedidos.map((p) => String(p.id));
  const opOf = new Map(pedidos.map((p) => [String(p.id), str(p.op)]));
  const osFacts = await loadFacts(db, await findPedidoWorkIds(db, ids));
  const osStatus = resolvePedidoEstadosFromFacts(osFacts, now);
  const { overview } = await loadPortalOverview(clientId, now, db);
  const byId = new Map(overview.products.map((p) => [p.id, p]));
  const candidates: Candidate[] = [];
  for (const id of ids) {
    const portalProduct = byId.get(opaque(clientId, "product", `p:${id}`));
    const st = osStatus.get(id);
    const q = pedidoQuantitiesFromFacts(osFacts, id, now);
    const os: ResolverView | undefined = st && q ? { statusRank: portalRankNormalized(commercialRankOfOs(st) ?? 0), quantities: { requested: q.requested, delivered: q.delivered, available: q.available, pending: q.pending } } : undefined;
    const portal: ResolverView | undefined = portalProduct && portalProduct.commercial.id > 0 ? { statusRank: portalRankNormalized(portalProduct.commercial.id), quantities: { requested: portalProduct.quantities.requested, delivered: portalProduct.quantities.delivered, available: portalProduct.quantities.available, pending: portalProduct.quantities.pending } } : undefined;
    const c = ruleR08({ pedidoId: id, op: opOf.get(id) ?? null, clientId, portal, os });
    if (c) candidates.push(c);
  }
  return { candidates, subjects: ids };
}

export async function collectR08(db: SqlExec, o: CollectOptions): Promise<RuleGroupResult> {
  const clients = await listR08Clients(db);
  const start = o.r08Cursor ? clients.findIndex((c) => c > o.r08Cursor!) : 0;
  const order = start < 0 ? clients : [...clients.slice(start), ...clients.slice(0, start)];
  const candidates: Candidate[] = [];
  const subjects = new Set<string>();
  let last: string | null = o.r08Cursor;
  let processed = 0;
  for (const clientId of order.slice(0, o.r08Clients)) {
    if (Date.now() > o.deadline) break;
    const r = await compareClient(db, clientId, o.now);
    candidates.push(...r.candidates);
    r.subjects.forEach((s) => subjects.add(s));
    last = clientId;
    processed++;
  }
  // Cursor: al terminar la vuelta completa vuelve a empezar.
  const wrapped = processed > 0 && last === clients[clients.length - 1];
  return { group: "R08", codes: ["R08"], candidates, scope: { all: false, subjects }, truncated: false, extra: { r08Clientes: processed, r08Total: clients.length, r08Cursor: wrapped ? null : last } };
}
