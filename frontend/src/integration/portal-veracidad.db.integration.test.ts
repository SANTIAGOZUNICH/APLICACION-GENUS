/**
 * Veracidad del Portal en Postgres real: lo que el cliente ve como ENTREGADO / entrega debe tener EVIDENCIA de entrega al cliente.
 *  - pedido ENTREGADO solo por el cierre automático histórico (ALL_WORK_DELIVERED) y sin entregas al cliente ⇒ NO entregado (LISTO), sin fecha
 *    ni filas de historial, no archivable, y el detector abre R12;
 *  - con una entrega al cliente ⇒ ENTREGADO con la fecha de ESA entrega (nunca la de la entrega final interna) y una fila de historial;
 *  - cierre manual de Producción ⇒ ENTREGADO con la fecha del cierre y sin historial inventado;
 *  - pedidos duplicados (R14) y trabajos cruzados (R13) los marca el detector; nada cambia en stock, avisos ni estados guardados.
 * Se SALTA sin base local marcada.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const produccion = { email: "it-vr-prod@laboratoriogenus.com.ar", sector: "PRODUCCION", displayName: "IT Producción" };
const envasado = { email: "it-vr-env@laboratoriogenus.com.ar", sector: "ENVASADO_MASIVO", displayName: "IT Envasado" };
const RUN = randomUUID().slice(0, 5).toUpperCase();

describe.skipIf(Boolean(PROBLEM))(`Portal: veracidad de entregas en Postgres real${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];
  let A = { id: "", code: "" };
  let pedidos: ReturnType<typeof import("@/lib/production-pedidos/service").getProductionPedidosService>;
  const NAME = `IT VR ${RUN}`;
  let n = 0;
  const key = (t: string) => `vr-${RUN}-${t}-${++n}-${randomUUID().slice(0, 8)}`;
  const ds = () => import("@/lib/portal/data-service");
  const orderOf = async (op: string) => {
    const { overview } = await (await ds()).loadPortalOverview(A.id);
    return { overview, order: overview.orders.find((o) => o.orderRef === op), product: overview.products.find((p) => p.orderRef === op) };
  };
  const counts = async () => (await q("select (select count(*)::int from portal_push_outbox) as o, (select count(*)::int from portal_notifications) as p, (select count(*)::int from os_notifications where kind <> 'integridad_circuito') as s, (select count(*)::int from inv_mp_stock) as st"))[0];

  /** Pedido con su cadena real hasta la entrega FINAL INTERNA del último sector (el pedido queda LISTO_PARA_ENTREGAR). */
  async function mkFinished(label: string, qty = 6000) {
    const op = `OP-VR-${RUN}-${label}`;
    const product = `PROD ${label} ${RUN}`;
    const ped = await pedidos.create(produccion as never, { op, cliente: NAME, producto: product, q: qty, portalClientId: A.id } as never);
    const { assignWorkItemDurable } = await import("@/lib/planning/work-assignment-service");
    const r = await assignWorkItemDurable({ sector: "ENVASADO_MASIVO", client: NAME, product, plannedQuantity: String(qty), unit: "un", line: "Línea 1", productionPedidoId: ped.id, plannedDate: "2025-06-06", idempotencyKey: key("asig") } as never, produccion as never, randomUUID());
    const workId = r.item.id as string;
    await q("update work_items set finished_qty = $2 where id = $1::uuid", [workId, String(qty)]);
    const when = "2026-12-01T13:00:00.000Z";
    await (await import("@/lib/planning/work-item-progress-repository")).deliverWorkDurable({ workItemId: workId, codigo: null, sourceSector: "ENVASADO_MASIVO", plannedDeliveryDate: null, actualDeliveredAt: when, remito: null, receivedBy: null, observations: null, partial: false, deliverQuantity: null, idempotencyKey: key("dlv") } as never, envasado as never);
    return { op, product, pedidoId: ped.id as string, workId, internalAt: when };
  }
  /** Simula el dato HISTÓRICO: antes de separar «Listo» de «Entregado», la entrega final interna dejaba el pedido ENTREGADO con el evento automático. */
  async function legacyAutoClose(pedidoId: string) {
    await q("update production_pedido_status_events set to_estado = 'ENTREGADO' where pedido_id = $1::uuid and event = 'ALL_WORK_DELIVERED'", [pedidoId]);
    await q("update production_pedidos set estado = 'ENTREGADO', updated_at = (select max(created_at) from production_pedido_status_events where pedido_id = $1::uuid and event = 'ALL_WORK_DELIVERED') where id = $1::uuid", [pedidoId]);
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.GENUS_E2E_DATABASE_URL!;
    process.env.VITEST = "false";
    (process.env as Record<string, string | undefined>).NODE_ENV = "development";
    delete process.env.GENUS_FEATURE_MEMORY;
    process.env.PORTAL_AUTH_SECRET = "it-vr-secret-".padEnd(40, "x");
    process.env.GENUS_PORTAL_PUSH_INLINE = "off";
    const { Pool, neonConfig } = await import("@neondatabase/serverless");
    neonConfig.webSocketConstructor = (await import("ws")).default as never;
    pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
    await assertMarkedDatabase(q);
    vi.resetModules();
    const adm = await import("@/lib/portal/admin-service");
    const a = await adm.createClient(produccion as never, { displayName: NAME, aliases: [NAME], emails: [] });
    A = { id: a.id, code: a.publicCode };
    pedidos = (await import("@/lib/production-pedidos/service")).getProductionPedidosService();
  }, 180_000);
  afterAll(async () => {
    await pool?.end();
  });

  it("ENTREGADO solo por el cierre automático histórico: NO es entregado (LISTO), sin fecha ni historial, no archivable, y el detector abre R12", async () => {
    const c = await mkFinished("LEG");
    // Estado actual: la entrega final interna deja el pedido LISTO_PARA_ENTREGAR (no ENTREGADO).
    expect((await q("select estado from production_pedidos where id = $1::uuid", [c.pedidoId]))[0]!.estado).toBe("LISTO_PARA_ENTREGAR");
    await legacyAutoClose(c.pedidoId);
    const before = await counts();
    const { order, product } = await orderOf(c.op);
    expect(order!.status.id).toBe(5); // Listo para entregar, NO entregado
    expect(order!.deliveredAt).toBeNull();
    expect(product!.deliveredAt).toBeNull();
    expect(product!.deliveries).toEqual([]); // la entrega final interna NO se muestra como entrega al cliente
    expect(product!.quantities).toMatchObject({ requested: 6000, delivered: 0, available: 6000, pending: 0 });
    const s = await ds();
    expect(await s.setOrderArchived({ clientId: A.id, publicCode: A.code, clientName: NAME, username: "it" } as never, order!.id, true)).toEqual({ ok: false, reason: "not_delivered" });
    // Detector: R12 (una sola vez por pedido) con la misma regla que el Portal.
    const { getDb } = await import("@/lib/db/client");
    void getDb;
    const sql = await import("@/lib/circuito-integridad/sql");
    const { requireDb } = await import("@/lib/portal/store");
    const groups = await sql.collectTruthfulness(requireDb());
    const r12 = groups.find((g) => g.group === "R12")!.candidates.filter((x) => x.subjectId === c.pedidoId);
    expect(r12).toHaveLength(1);
    expect(r12[0]).toMatchObject({ ruleCode: "R12", dedupeKey: `R12|${c.pedidoId}` });
    // Solo lectura: sin avisos, sin stock, sin cambio del estado guardado.
    expect(await counts()).toEqual(before);
    expect((await q("select estado from production_pedidos where id = $1::uuid", [c.pedidoId]))[0]!.estado).toBe("ENTREGADO");
  }, 240_000);

  it("con una entrega al cliente registrada: ENTREGADO con la fecha de ESA entrega (nunca la interna) y una fila de historial; el detector deja de marcarlo", async () => {
    const c = await mkFinished("CLI");
    await legacyAutoClose(c.pedidoId);
    const cl = await import("@/lib/production-pedidos/client-deliveries");
    const at = "2026-12-02T15:00:00.000Z";
    await cl.registerClientDelivery(produccion as never, { pedidoId: c.pedidoId, quantity: 6000, deliveredAt: at });
    const { order, product } = await orderOf(c.op);
    expect(order!.status.id).toBe(6);
    expect(product!.deliveredAt).toBe(at);
    expect(product!.deliveries.map((d) => [d.quantity, d.deliveredAt])).toEqual([[6000, at]]);
    const { requireDb } = await import("@/lib/portal/store");
    const groups = await (await import("@/lib/circuito-integridad/sql")).collectTruthfulness(requireDb());
    expect(groups.find((g) => g.group === "R12")!.candidates.some((x) => x.subjectId === c.pedidoId)).toBe(false);
  }, 240_000);

  it("cierre manual de Producción (sin cierre automático): ENTREGADO con la fecha del cierre; la entrega final interna NO aparece como entrega", async () => {
    const c = await mkFinished("MAN");
    await pedidos.update(produccion as never, c.pedidoId, { op: c.op, cliente: NAME, producto: c.product, q: 6000, estado: "ENTREGADO" } as never);
    const { order, product } = await orderOf(c.op);
    expect(order!.status.id).toBe(6);
    expect(product!.deliveries).toEqual([]);
    expect(product!.deliveredAt).not.toBeNull();
    expect(Math.abs(Date.now() - Date.parse(product!.deliveredAt!))).toBeLessThan(10 * 60_000); // fecha del cierre (ahora), no la de la entrega interna (01/12)
  }, 240_000);

  it("pedidos duplicados (R14) y trabajo cruzado (R13): el detector los marca; el Portal no deduplica ni mezcla por su cuenta", async () => {
    const op = `OP-VR-${RUN}-DUP`;
    const a = await pedidos.create(produccion as never, { op, cliente: NAME, producto: `PROD DUP ${RUN}`, q: 6000, portalClientId: A.id } as never);
    const b = await pedidos.create(produccion as never, { op: `${op}-B`, cliente: NAME, producto: `PROD DUP ${RUN}`, q: 6000, portalClientId: A.id } as never);
    await q("update production_pedidos set op = $2 where id = $1::uuid", [b.id, op]); // mismo cliente, OP, producto y cantidad
    // Trabajo de OTRO producto colgado de un pedido (cruce).
    const x = await mkFinished("CRZ");
    await q("update work_items set product = $2 where id = $1::uuid", [x.workId, "Cosa completamente distinta"]);
    const { requireDb } = await import("@/lib/portal/store");
    const groups = await (await import("@/lib/circuito-integridad/sql")).collectTruthfulness(requireDb());
    const r14 = groups.find((g) => g.group === "R14")!.candidates.filter((c) => [a.id, b.id].includes(c.subjectId));
    expect(r14).toHaveLength(1);
    expect(groups.find((g) => g.group === "R13")!.candidates.some((c) => c.subjectId === x.workId)).toBe(true);
  }, 240_000);
});
