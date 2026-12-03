/**
 * Fecha de corte del Portal (01/11/2026 inclusive) en Postgres real: PIELLE OP 26422 (15/10/2026, 6.000) NO visible aunque tenga entregas de
 * diciembre; PIELLE OP 26589 (01/12/2026) visible; pedidos del 31/10 (no) y 01/11 (sí). Alcanza a pestañas/estadísticas/Excel (overview), archivado,
 * historial de avisos y notificaciones; las vistas internas de PEDIDOS siguen viendo todo; no se modifica ningún registro ni se emiten avisos.
 * Se SALTA sin base local marcada.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const produccion = { email: "it-ct-prod@laboratoriogenus.com.ar", sector: "PRODUCCION", displayName: "IT Producción" };
const envasado = { email: "it-ct-env@laboratoriogenus.com.ar", sector: "ENVASADO_MASIVO", displayName: "IT Envasado" };
const RUN = randomUUID().slice(0, 5).toUpperCase();

describe.skipIf(Boolean(PROBLEM))(`Portal: fecha de corte en Postgres real${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];
  let P = { id: "", code: "" };
  let pedidos: ReturnType<typeof import("@/lib/production-pedidos/service").getProductionPedidosService>;
  const NAME = `IT CT PIELLE ${RUN}`;
  let n = 0;
  const key = (t: string) => `ct-${RUN}-${t}-${++n}-${randomUUID().slice(0, 8)}`;
  const ds = () => import("@/lib/portal/data-service");
  const view = async () => (await ds()).loadPortalOverview(P.id);

  /** Pedido con fecha original `fecha`, producción terminada (6.000) y entregas de DICIEMBRE (al cliente e interna). */
  async function mk(op: string, fecha: string) {
    const product = `PROD ${op} ${RUN}`;
    const ped = await pedidos.create(produccion as never, { op, fecha, cliente: NAME, producto: product, q: 6000, portalClientId: P.id } as never);
    const { assignWorkItemDurable } = await import("@/lib/planning/work-assignment-service");
    const r = await assignWorkItemDurable({ sector: "ENVASADO_MASIVO", client: NAME, product, plannedQuantity: "6000", unit: "un", line: "Línea 1", productionPedidoId: ped.id, plannedDate: "2025-06-06", idempotencyKey: key("asig") } as never, produccion as never, randomUUID());
    await q("update work_items set finished_qty = '6000' where id = $1::uuid", [r.item.id]);
    const { deliverWorkDurable } = await import("@/lib/planning/work-item-progress-repository");
    await deliverWorkDurable({ workItemId: r.item.id, codigo: null, sourceSector: "ENVASADO_MASIVO", plannedDeliveryDate: null, actualDeliveredAt: "2026-12-02T13:00:00.000Z", remito: null, receivedBy: null, observations: null, partial: false, deliverQuantity: null, idempotencyKey: key("dlv") } as never, envasado as never);
    await (await import("@/lib/production-pedidos/client-deliveries")).registerClientDelivery(produccion as never, { pedidoId: ped.id, quantity: 6000, deliveredAt: "2026-12-03T15:00:00.000Z", idempotencyKey: key("cd") });
    return { op, id: ped.id as string, product };
  }
  const counts = async () => (await q("select (select count(*)::int from production_pedidos) as p, (select count(*)::int from work_items) as w, (select count(*)::int from work_item_delivery_lines) as l, (select count(*)::int from production_pedido_client_deliveries) as c, (select count(*)::int from portal_push_outbox) as o, (select count(*)::int from os_notifications where kind <> 'integridad_circuito') as s"))[0];

  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.GENUS_E2E_DATABASE_URL!;
    process.env.VITEST = "false";
    (process.env as Record<string, string | undefined>).NODE_ENV = "development";
    delete process.env.GENUS_FEATURE_MEMORY;
    process.env.PORTAL_AUTH_SECRET = "it-ct-secret-".padEnd(40, "x");
    process.env.GENUS_PORTAL_PUSH_INLINE = "off";
    delete process.env.PORTAL_CUTOFF_DATE; // SIN variable de entorno: rige el valor por defecto REAL (01/11/2026), no el «off» del entorno de pruebas
    const { Pool, neonConfig } = await import("@neondatabase/serverless");
    neonConfig.webSocketConstructor = (await import("ws")).default as never;
    pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
    await assertMarkedDatabase(q);
    vi.resetModules();
    const adm = await import("@/lib/portal/admin-service");
    const a = await adm.createClient(produccion as never, { displayName: NAME, aliases: [NAME], emails: [] });
    P = { id: a.id, code: a.publicCode };
    pedidos = (await import("@/lib/production-pedidos/service")).getProductionPedidosService();
  }, 180_000);
  afterAll(async () => {
    await pool?.end();
  });

  it("26422 (15/10) y 31/10 NO visibles aunque tengan entregas de diciembre; 26589 (01/12) y 01/11 SÍ; nada se modifica ni se avisa", async () => {
    const oct = await mk(`26422-${RUN}`, "2026-10-15");
    const nov4 = await mk(`OCT31-${RUN}`, "2026-10-31");
    const nov5 = await mk(`NOV1-${RUN}`, "2026-11-01");
    const dic = await mk(`26589-${RUN}`, "2026-12-01");
    const before = await counts();
    const { overview } = await view();
    const refs = overview.orders.map((o) => o.orderRef).sort();
    expect(refs).toEqual([nov5.op, dic.op].sort());
    expect(overview.products.map((p) => p.orderRef).sort()).toEqual([nov5.op, dic.op].sort());
    // Historial de entregas, resumen y exportación solo ven lo visible (las entregas de diciembre del 26422 no lo traen de vuelta).
    expect(overview.deliveries.every((d) => d.orderRef === nov5.op || d.orderRef === dic.op)).toBe(true);
    expect(overview.deliveries).toHaveLength(2);
    const { buildRows, summarize } = await import("@/features/portal/orders-view");
    const rows = buildRows(overview.orders, overview.products);
    expect(summarize(rows).delivered).toBe(2);
    // Un pedido oculto no se puede archivar ni confirmar (no existe para el cliente).
    const hiddenOrderId = (await import("@/lib/portal/overview")).opaque(P.id, "order", `op:${oct.op.toLowerCase().replace(/[^a-z0-9]/g, "")}`);
    expect(await (await ds()).setOrderArchived({ clientId: P.id, publicCode: P.code, clientName: NAME, username: "it" } as never, hiddenOrderId, true)).toMatchObject({ ok: false });
    // Vistas internas: PEDIDOS (todos los sectores) siguen viendo TODO.
    const ro = (await pedidos.listReadOnly(envasado as never)).items.map((r) => r.op);
    for (const o of [oct.op, nov4.op, nov5.op, dic.op]) expect(ro).toContain(o);
    // No se modificó ni creó nada, y el cálculo del Portal no emitió avisos.
    expect(await counts()).toEqual(before);
    expect((await q("select count(*)::int as n from production_pedidos where deleted_at is not null"))[0]!.n).toBe(0);
  }, 300_000);

  it("notificaciones e historial de avisos: no muestran pedidos anteriores al corte (solo vista, sin tocar lo guardado)", async () => {
    const s = await ds();
    const { overview } = await view();
    const hiddenProduct = "h".repeat(24);
    const visibleProduct = overview.products[0]!.id;
    await q("insert into portal_notifications (client_id, kind, dedupe_key, title, body, payload) values ($1::uuid, 'LISTO_PARA_ENTREGAR', $2, 'oculto', 'x', $3::jsonb), ($1::uuid, 'LISTO_PARA_ENTREGAR', $4, 'visible', 'x', $5::jsonb)", [P.id, key("n1"), JSON.stringify({ productId: hiddenProduct }), key("n2"), JSON.stringify({ productId: visibleProduct })]);
    const list = await s.listNotifications(P.id, 30, s.visibleIdsOf(overview));
    expect(list.map((x) => x.title)).toContain("visible");
    expect(list.map((x) => x.title)).not.toContain("oculto");
    expect((await q("select count(*)::int as n from portal_notifications where client_id = $1::uuid", [P.id]))[0]!.n).toBe(2);
    // Historial push: avisos de un OP anterior al corte no se listan; los del OP posterior sí.
    const dic = (await q("select op from production_pedidos where op like '26589-%' limit 1"))[0]!.op as string;
    const oct = (await q("select op from production_pedidos where op like '26422-%' limit 1"))[0]!.op as string;
    for (const [op, title] of [[oct, "aviso octubre"], [dic, "aviso diciembre"]] as const) {
      await q("insert into portal_push_outbox (client_id, order_key, order_ref, product_key, event_type, title, body, url, mode, status, processed_at) values ($1::uuid, $2, $3, 'k', 'LISTO', $4, 'b', '/entregas', 'REAL', 'ENVIADA', now())", [P.id, `op:${op}`, op, title]);
    }
    const { listPushHistory } = await import("@/lib/portal/push/push-service");
    const hist = (await listPushHistory({ clientId: P.id, publicCode: P.code, id: randomUUID(), actor: "it", username: "it" } as never)).items.map((i) => i.title);
    expect(hist).toContain("aviso diciembre");
    expect(hist).not.toContain("aviso octubre");
    expect((await q("select count(*)::int as n from portal_push_outbox where client_id = $1::uuid", [P.id]))[0]!.n).toBe(2);
  }, 300_000);
});
