/**
 * Bloque D (#285): pedidos HISTÓRICOS con `portal_client_id` NULO (vinculados solo por nombre) al reabrir/regularizar/anular.
 *  - nombre ÚNICO ⇒ se silencia igual que con ID (0 avisos nuevos, estado notificado sube) y se auto-vincula NULL→id (idempotente, auditado);
 *  - nombre AMBIGUO ⇒ no se vincula, no se silencia, 0 avisos y queda el hallazgo PEDIDO_SIN_VINCULO (una sola vez) / listUnlinkedPedidos;
 *  - editar el `op` no duplica el aviso (D11).
 * Servicios reales + worker de push con sender mock. Se SALTA sin base local marcada.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const direccion = { email: "it-vs-direccion@laboratoriogenus.com.ar", sector: "DIRECCION", displayName: "IT Dirección" };
const produccion = { email: "it-vs-prod@laboratoriogenus.com.ar", sector: "PRODUCCION", displayName: "IT Producción" };
const elab = { email: "it-vs-elab@laboratoriogenus.com.ar", sector: "ELABORACION", displayName: "IT Elaboración" };
const envasado = { email: "it-vs-env@laboratoriogenus.com.ar", sector: "ENVASADO_MASIVO", displayName: "IT Envasado" };
const RUN = randomUUID().slice(0, 5).toUpperCase();

describe.skipIf(Boolean(PROBLEM))(`Vínculo por nombre y silencio push en Postgres real${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];
  let A = { id: "", code: "" };
  let pedidos: ReturnType<typeof import("@/lib/production-pedidos/service").getProductionPedidosService>;
  const sender = vi.fn(async () => undefined);
  const deps = () => ({ sender, vapid: { publicKey: "k", privateKey: "k", subject: "mailto:x@y.z" } });
  const push = () => import("@/lib/portal/push/push-service");
  const link = () => import("@/lib/portal/client-link");
  const NAME_A = `IT VS A ${RUN}`;
  const NAME_AMB = `IT VS AMB ${RUN}`;
  let n = 0;
  const key = (t: string) => `vs-${RUN}-${t}-${++n}-${randomUUID().slice(0, 8)}`;
  type Chain = { op: string; pedidoId: string; elabId: string; product: string };
  const settle = async () => {
    await (await import("@/lib/portal/push/push-trigger")).flushPortalPushTriggers();
    await (await push()).runPushWorker(deps());
  };
  const types = async (op: string) => (await q("select event_type from portal_push_outbox where client_id = $1::uuid and order_ref = $2 order by created_at", [A.id, op])).map((e) => String(e.event_type));
  const counts = async () => (await q("select (select count(*) from portal_push_outbox)::int as o, (select count(*) from portal_notifications)::int as p, (select count(*) from os_notifications)::int as s"))[0];
  const rankOf = async (op: string) => Number((await q("select last_rank from portal_push_order_state where client_id = $1::uuid and order_ref = $2", [A.id, op]))[0]?.last_rank ?? -1);
  const pedidoClient = async (id: string) => ((await q("select portal_client_id::text as c from production_pedidos where id = $1::uuid", [id]))[0]!.c as string | null) ?? null;
  const audits = async (type: string, pedidoId: string) => (await q("select 1 from portal_audit_events where event_type = $1 and detail->>'pedidoId' = $2", [type, pedidoId])).length;

  async function mkChain(label: string, qty = "5000"): Promise<Chain> {
    const op = `OP-VS-${RUN}-${label}`;
    const prod = `PROD ${label} ${RUN}`;
    const ped = await pedidos.create(produccion as never, { op, cliente: NAME_A, producto: prod, q: Number(qty), portalClientId: A.id } as never);
    await settle();
    const { assignWorkItemDurable } = await import("@/lib/planning/work-assignment-service");
    const r = await assignWorkItemDurable({ sector: "ELABORACION", client: NAME_A, product: prod, plannedQuantity: qty, unit: "un", branchOwner: "Cristian", productionPedidoId: ped.id, plannedDate: "2025-06-06", idempotencyKey: key("elab") } as never, produccion as never, randomUUID());
    await settle();
    return { op, pedidoId: ped.id, elabId: r.item.id, product: prod };
  }
  const deliverEnv = async (id: string, qty: number | null) =>
    (await import("@/lib/planning/work-item-progress-repository")).deliverWorkDurable({ workItemId: id, codigo: null, sourceSector: "ENVASADO_MASIVO", plannedDeliveryDate: null, actualDeliveredAt: new Date().toISOString(), remito: null, receivedBy: null, observations: null, partial: qty != null, deliverQuantity: qty, idempotencyKey: key("dlv") } as never, envasado as never);

  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.GENUS_E2E_DATABASE_URL!;
    process.env.VITEST = "false";
    (process.env as Record<string, string | undefined>).NODE_ENV = "development";
    delete process.env.GENUS_FEATURE_MEMORY;
    process.env.PORTAL_AUTH_SECRET = "it-vs-secret-".padEnd(40, "x");
    process.env.GENUS_PORTAL_PUSH_INLINE = "off";
    const webpush = (await import("web-push")).default;
    const keys = webpush.generateVAPIDKeys();
    process.env.VAPID_PUBLIC_KEY = keys.publicKey;
    process.env.VAPID_PRIVATE_KEY = keys.privateKey;
    process.env.VAPID_SUBJECT = "mailto:it@laboratoriogenus.com.ar";
    const { Pool, neonConfig } = await import("@neondatabase/serverless");
    neonConfig.webSocketConstructor = (await import("ws")).default as never;
    pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
    await assertMarkedDatabase(q);
    vi.resetModules();
    const adm = await import("@/lib/portal/admin-service");
    const a = await adm.createClient(produccion, { displayName: NAME_A, aliases: [NAME_A], emails: [] });
    A = { id: a.id, code: a.publicCode };
    // Nombre AMBIGUO: el nombre comercial de un cliente coincide con un alias vigente de OTRO.
    const c1 = await adm.createClient(produccion, { displayName: NAME_AMB, aliases: [], emails: [] });
    await q("update portal_client_aliases set removed_at = now(), removed_by = 'IT' where client_id = $1::uuid and removed_at is null", [c1.id]);
    await adm.createClient(produccion, { displayName: `IT VS C2 ${RUN}`, aliases: [NAME_AMB], emails: [] });
    pedidos = (await import("@/lib/production-pedidos/service")).getProductionPedidosService();
    await (await push()).setClientPilot(direccion, A.id, true);
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
  });

  it("histórico con ID nulo y nombre ÚNICO: reabrir/regularizar ⇒ 0 avisos nuevos, estado notificado sube, se auto-vincula una sola vez (idempotente)", async () => {
    const cl = await import("@/lib/production-pedidos/client-deliveries");
    const c = await mkChain("UNI");
    const env = String((await q("select id::text as id from work_items where id = $1::uuid", [c.elabId]))[0]!.id);
    const { assignWorkItemDurable } = await import("@/lib/planning/work-assignment-service");
    const r = await assignWorkItemDurable({ sector: "ENVASADO_MASIVO", client: NAME_A, product: c.product, plannedQuantity: "2640", unit: "un", line: "Línea 1", productionPedidoId: c.pedidoId, plannedDate: "2039-06-07", idempotencyKey: key("asig") } as never, produccion as never, randomUUID());
    await (await import("@/lib/planning/circuit/elaboracion-handoff")).sendElaboracionToEnvasadoDurable({ workItemId: env, destination: "ENVASADO_MASIVO", producedQuantity: "2640", idempotencyKey: key("env") } as never, elab as never);
    const envId = r.item.id as string;
    await q("update work_items set finished_qty = '2640' where id = $1::uuid", [envId]);
    await deliverEnv(envId, null);
    await settle();
    await pedidos.update(produccion as never, c.pedidoId, { op: c.op, cliente: NAME_A, producto: c.product, q: 5000, estado: "ENTREGADO", confirmClosureWithShortfall: true, closureReason: "Cierre histórico de prueba (merma autorizada)" } as never);
    await q("update portal_push_order_state set last_rank = 4 where client_id = $1::uuid and order_ref = $2", [A.id, c.op]);
    await q("delete from portal_push_outbox where client_id = $1::uuid and order_ref = $2 and event_type in ('LISTO','ENTREGADO')", [A.id, c.op]);
    // Histórico: sin ID en pedido ni trabajos (solo vinculado por nombre).
    await q("update production_pedidos set portal_client_id = null where id = $1::uuid", [c.pedidoId]);
    await q("update work_items set portal_client_id = null where production_pedido_id = $1::uuid", [c.pedidoId]);
    const before = await counts();
    const vincBefore = await audits("PEDIDO_VINCULADO", c.pedidoId); // el alta explícita ya dejó el suyo

    await cl.reopenPedido(produccion as never, { pedidoId: c.pedidoId, reason: "Cerrado por error" });
    await cl.registerProductionAdjustment(produccion as never, { pedidoId: c.pedidoId, quantity: 2360, reason: "Fabricadas listas" });
    await Promise.all([settle(), settle()]);
    expect(await counts()).toEqual(before); // 0 filas nuevas en outbox / portal_notifications / os_notifications
    expect(await rankOf(c.op)).toBe(5);
    expect(await pedidoClient(c.pedidoId)).toBe(A.id);
    expect(await audits("PEDIDO_VINCULADO", c.pedidoId)).toBe(vincBefore + 1);
    // Idempotencia: otro silencio no cambia nada ni vuelve a auditar.
    const { getDb } = await import("@/lib/db/client");
    await (await push()).silencePushStateForPedido(getDb() as never, c.pedidoId);
    await settle();
    expect(await counts()).toEqual(before);
    expect(await audits("PEDIDO_VINCULADO", c.pedidoId)).toBe(vincBefore + 1);
    // El aviso legítimo (entrega del resto) sigue saliendo UNA vez.
    await cl.registerClientDelivery(produccion as never, { pedidoId: c.pedidoId, quantity: 2360, deliveredAt: new Date().toISOString() });
    await settle();
    await settle();
    expect((await types(c.op)).filter((t) => t === "ENTREGADO")).toHaveLength(1);
    expect((await types(c.op)).filter((t) => t === "LISTO")).toHaveLength(0);
  }, 240_000);

  it("nombre AMBIGUO: no vincula, no silencia, 0 avisos y deja UN hallazgo auditable (listUnlinkedPedidos lo informa)", async () => {
    const { getDb } = await import("@/lib/db/client");
    const ped = await pedidos.create(produccion as never, { op: `OP-VS-${RUN}-AMB`, cliente: NAME_AMB, producto: `PROD AMB ${RUN}`, q: 100 } as never);
    expect(await pedidoClient(ped.id)).toBeNull();
    const before = await counts();
    const { portalClientOfPedido, silencePushStateForPedido } = await push();
    expect(await portalClientOfPedido(getDb() as never, ped.id)).toBeNull();
    await silencePushStateForPedido(getDb() as never, ped.id);
    await silencePushStateForPedido(getDb() as never, ped.id);
    await settle();
    expect(await pedidoClient(ped.id)).toBeNull();
    expect(await counts()).toEqual(before);
    expect(await audits("PEDIDO_SIN_VINCULO", ped.id)).toBe(1);
    const listed = (await (await link()).listUnlinkedPedidos(getDb() as never)).find((u) => u.pedidoId === ped.id);
    expect(listed).toMatchObject({ via: "ambiguous", clientId: null });
    expect(listed!.clientIds).toHaveLength(2);
    const res = await (await link()).resolvePedidoClient(getDb() as never, ped.id);
    expect(res).toMatchObject({ via: "ambiguous", clientId: null });
  }, 120_000);

  it("D11: editar el `op` no duplica el aviso (el estado ya notificado migra a la clave nueva)", async () => {
    const c = await mkChain("OPED", "500");
    const before = await types(c.op);
    expect(before.length).toBeGreaterThan(0);
    const rank = await rankOf(c.op);
    const newOp = `${c.op}-B`;
    await pedidos.update(produccion as never, c.pedidoId, { op: newOp, cliente: NAME_A, producto: c.product, q: 500 } as never);
    await q("update work_items set op = $2 where production_pedido_id = $1::uuid and exists (select 1 from information_schema.columns where table_name = 'work_items' and column_name = 'op')", [c.pedidoId, newOp]).catch(() => undefined);
    const total = async () => Number((await q("select count(*)::int as n from portal_push_outbox where client_id = $1::uuid", [A.id]))[0]!.n);
    const t0 = await total();
    await settle();
    await settle();
    expect(await total()).toBe(t0); // sin aviso duplicado para el op nuevo
    expect(await types(newOp)).toEqual([]);
    expect(await rankOf(newOp)).toBe(rank);
    expect(await rankOf(c.op)).toBe(-1); // la clave vieja se migró
  }, 180_000);
});
