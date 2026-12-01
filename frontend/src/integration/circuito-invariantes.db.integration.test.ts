/**
 * CIRCUITO · BLOQUE C — invariantes de escritura de cantidades contra un Postgres DESCARTABLE real (servicios reales de GENUS OS).
 *
 *  I1 entregado al cliente ≤ producido: anular/editar una entrega FINAL con entregas al cliente posteriores se rechaza.
 *  I2 `q` no baja por debajo de lo fabricado/entregado sin motivo (auditado).
 *  I3 cierre manual ENTREGADO con faltante: advertencia + confirmación + motivo (merma trazada, `q`/entregas intactas).
 *  + anular entrega al cliente transaccional/idempotente/serializada; `update` con control optimista (409); 0 avisos retroactivos.
 * Se SALTA sin base local marcada. Ver docs/estados-productivos-auditoria.md §13.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const direccion = { email: "it-ci-direccion@laboratoriogenus.com.ar", sector: "DIRECCION", displayName: "IT Dirección" };
const produccion = { email: "it-ci-prod@laboratoriogenus.com.ar", sector: "PRODUCCION", displayName: "IT Producción" };
const elab = { email: "it-ci-elab@laboratoriogenus.com.ar", sector: "ELABORACION", displayName: "IT Elaboración" };
const envasado = { email: "it-ci-env@laboratoriogenus.com.ar", sector: "ENVASADO_MASIVO", displayName: "IT Envasado" };
const RUN = randomUUID().slice(0, 5).toUpperCase();

describe.skipIf(Boolean(PROBLEM))(`Circuito C · invariantes de cantidades en Postgres real${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];
  let A = { id: "", name: `IT CI A ${RUN}` };
  let pedidos: ReturnType<typeof import("@/lib/production-pedidos/service").getProductionPedidosService>;
  let n = 0;
  const key = (t: string) => `ci-${RUN}-${t}-${++n}-${randomUUID().slice(0, 8)}`;
  const cd = () => import("@/lib/production-pedidos/client-deliveries");

  type Chain = { op: string; pedidoId: string; product: string; env: string };
  /** Pedido q=qty con Elaboración→Envasado y una entrega FINAL de `deliver` unidades del último sector (producido = deliver). */
  async function mkChain(label: string, qty: number, deliver: number): Promise<Chain> {
    const op = `OP-CI-${RUN}-${label}`;
    const product = `PROD ${label} ${RUN}`;
    const ped = await pedidos.create(produccion as never, { op, cliente: A.name, producto: product, q: qty, portalClientId: A.id } as never);
    const { assignWorkItemDurable } = await import("@/lib/planning/work-assignment-service");
    const el = await assignWorkItemDurable({ sector: "ELABORACION", client: A.name, product, plannedQuantity: String(qty), unit: "un", branchOwner: "Cristian", productionPedidoId: ped.id, plannedDate: "2025-06-06", idempotencyKey: key("elab") } as never, produccion as never, randomUUID());
    const ev = await assignWorkItemDurable({ sector: "ENVASADO_MASIVO", client: A.name, product, plannedQuantity: String(qty), unit: "un", line: "Línea 1", productionPedidoId: ped.id, plannedDate: "2039-06-07", idempotencyKey: key("asig") } as never, produccion as never, randomUUID());
    await (await import("@/lib/planning/circuit/elaboracion-handoff")).sendElaboracionToEnvasadoDurable({ workItemId: el.item.id, destination: "ENVASADO_MASIVO", producedQuantity: String(qty), idempotencyKey: key("env") } as never, elab as never);
    const env = String((await q("select id::text as id from work_items where production_pedido_id = $1::uuid and sector = 'ENVASADO_MASIVO' and deleted_at is null", [ped.id]))[0]!.id);
    void ev;
    await q("update work_items set finished_qty = $2 where id = $1::uuid", [env, String(qty)]);
    await (await import("@/lib/planning/work-item-progress-repository")).deliverWorkDurable({ workItemId: env, codigo: null, sourceSector: "ENVASADO_MASIVO", plannedDeliveryDate: null, actualDeliveredAt: new Date().toISOString(), remito: null, receivedBy: null, observations: null, partial: deliver < qty, deliverQuantity: deliver < qty ? deliver : null, idempotencyKey: key("dlv") } as never, envasado as never);
    return { op, pedidoId: ped.id, product, env };
  }
  const reg = (c: Chain, quantity: number, k = key("cd")) => cd().then((m) => m.registerClientDelivery(produccion as never, { pedidoId: c.pedidoId, quantity, deliveredAt: "2026-11-30T15:00:00Z", idempotencyKey: k }));
  const finalLine = async (c: Chain) => String((await q("select id::text as id from work_item_delivery_lines where work_item_id = $1::uuid and status = 'ACTIVA' order by created_at desc limit 1", [c.env]))[0]!.id);
  const activeFinal = async (c: Chain) => Number((await q("select coalesce(sum(quantity),0)::float8 as s from work_item_delivery_lines where work_item_id = $1::uuid and status = 'ACTIVA'", [c.env]))[0]!.s);
  const clientTotal = async (c: Chain) => Number((await q("select coalesce(sum(quantity),0)::float8 as s from production_pedido_client_deliveries where production_pedido_id = $1::uuid and voided_at is null", [c.pedidoId]))[0]!.s);
  const events = async (c: Chain, event: string) => await q("select motivo from production_pedido_status_events where pedido_id = $1::uuid and event = $2", [c.pedidoId, event]);
  const pedidoRow = async (c: Chain) => (await q("select q::float8 as q, estado, updated_at from production_pedidos where id = $1::uuid", [c.pedidoId]))[0]!;
  const notices = async () => (await q("select (select count(*) from portal_push_outbox)::int as outbox, (select count(*) from portal_notifications)::int as portal_n, (select count(*) from os_notifications)::int as os_n"))[0]!;
  const version = async (c: Chain) => (await pedidos.list(produccion as never, { op: c.op })).items[0]!.updatedAt;

  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.GENUS_E2E_DATABASE_URL!;
    process.env.VITEST = "false";
    (process.env as Record<string, string | undefined>).NODE_ENV = "development";
    delete process.env.GENUS_FEATURE_MEMORY;
    process.env.PORTAL_AUTH_SECRET = "it-ci-secret-".padEnd(40, "x");
    process.env.GENUS_PORTAL_PUSH_INLINE = "off";
    const { Pool, neonConfig } = await import("@neondatabase/serverless");
    neonConfig.webSocketConstructor = (await import("ws")).default as never;
    pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
    await assertMarkedDatabase(q);
    vi.resetModules();
    const adm = await import("@/lib/portal/admin-service");
    const a = await adm.createClient(produccion, { displayName: A.name, aliases: [A.name], emails: [] });
    A = { id: a.id, name: A.name };
    pedidos = (await import("@/lib/production-pedidos/service")).getProductionPedidosService();
    await (await import("@/lib/portal/push/push-service")).setClientPilot(direccion, A.id, true);
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
  });

  describe("I1 · anular/editar una entrega FINAL con entregas al cliente posteriores", () => {
    let c!: Chain;
    it("anular la entrega final (por línea) con 300 entregados al cliente se rechaza y no cambia nada", async () => {
      c = await mkChain("I1", 500, 500);
      await reg(c, 300);
      const before = await notices();
      const { cancelInternalDelivery } = await import("@/lib/planning/internal-deliveries-service");
      await expect(cancelInternalDelivery(produccion as never, { kind: "PRODUCCION", id: await finalLine(c), reason: "IT" } as never)).rejects.toThrow(/Anulá primero la entrega al cliente/);
      expect(await activeFinal(c)).toBe(500);
      expect(await clientTotal(c)).toBe(300);
      expect(await notices()).toEqual(before);
    });
    it("anular la entrega agregada (annulDeliveryDurable) también se rechaza", async () => {
      const dl = String((await q("select delivery_id::text as id from work_item_delivery_lines where work_item_id = $1::uuid and status = 'ACTIVA' limit 1", [c.env]))[0]!.id);
      const { annulDeliveryDurable } = await import("@/lib/planning/work-item-progress-repository");
      await expect(annulDeliveryDurable(dl, "IT", "IT Producción")).rejects.toThrow(/Anulá primero la entrega al cliente/);
      expect(await activeFinal(c)).toBe(500);
    });
    it("editar la entrega final a una cantidad menor que lo entregado al cliente se rechaza; una que lo cubre sí se acepta", async () => {
      const { editInternalDelivery } = await import("@/lib/planning/internal-deliveries-service");
      await expect(editInternalDelivery(produccion as never, { kind: "PRODUCCION", id: await finalLine(c), quantity: 200 } as never)).rejects.toThrow(/Anulá primero la entrega al cliente/);
      expect(await activeFinal(c)).toBe(500);
      await editInternalDelivery(produccion as never, { kind: "PRODUCCION", id: await finalLine(c), quantity: 400 } as never);
      expect(await activeFinal(c)).toBe(400);
    });
    it("tras anular la entrega al cliente, la final sí se puede anular", async () => {
      const m = await cd();
      const list = (await m.listClientDeliveries(produccion as never, c.pedidoId)).items.filter((i) => !i.voidedAt);
      for (const d of list) await m.voidClientDelivery(produccion as never, d.id, "IT", key("v"));
      const { cancelInternalDelivery } = await import("@/lib/planning/internal-deliveries-service");
      await cancelInternalDelivery(produccion as never, { kind: "PRODUCCION", id: await finalLine(c), reason: "IT" } as never);
      expect(await activeFinal(c)).toBe(0);
    });
  });

  describe("Anular entrega al cliente: transaccional, idempotente, serializada", () => {
    let c!: Chain;
    it("anulaciones concurrentes de la MISMA entrega (claves distintas) ⇒ una sola, 1 auditoría, 0 avisos", async () => {
      c = await mkChain("VOID", 500, 500);
      const d = (await reg(c, 100)).record;
      const before = await notices();
      const m = await cd();
      const out = await Promise.allSettled(Array.from({ length: 5 }, (_, i) => m.voidClientDelivery(produccion as never, d.id, `IT ${i}`, key("v"))));
      expect(out.filter((o) => o.status === "fulfilled")).toHaveLength(1);
      expect(await clientTotal(c)).toBe(0);
      expect(await events(c, "ENTREGA_CLIENTE_ANULADA")).toHaveLength(1);
      expect(await notices()).toEqual(before);
    });
    it("reintento con la MISMA clave ⇒ mismo resultado y 1 solo efecto", async () => {
      const d = (await reg(c, 50)).record;
      const m = await cd();
      const k = key("v-same");
      const [r1, r2] = await Promise.all([m.voidClientDelivery(produccion as never, d.id, "IT", k), m.voidClientDelivery(produccion as never, d.id, "IT", k)]);
      expect(r1.id).toBe(r2.id);
      expect((await events(c, "ENTREGA_CLIENTE_ANULADA")).filter((e) => String(e.motivo).includes(k))).toHaveLength(1);
    });
    it("doble POST (misma clave) de una entrega al cliente ⇒ 1 efecto", async () => {
      const k = key("dup");
      const out = await Promise.all([reg(c, 70, k), reg(c, 70, k)]);
      expect(out.filter((o) => !o.duplicate)).toHaveLength(1);
      expect(Number((await q("select count(*)::int as n from production_pedido_client_deliveries where idempotency_key = $1", [k]))[0]!.n)).toBe(1);
    });
    it("anular concurrente a registrar: nunca queda entregado > producido", async () => {
      const m = await cd();
      const open = (await m.listClientDeliveries(produccion as never, c.pedidoId)).items.filter((i) => !i.voidedAt);
      const rest = 500 - (await clientTotal(c));
      await reg(c, rest); // disponible 0
      const victim = open[0]!;
      await Promise.allSettled([m.voidClientDelivery(produccion as never, victim.id, "IT", key("v")), reg(c, victim.quantity + 100), reg(c, victim.quantity)]);
      expect(await clientTotal(c)).toBeLessThanOrEqual(500 + 1e-9);
    });
  });

  describe("I2/I3 · formulario de pedido: versión, q y cierre manual", () => {
    it("update con versión vieja ⇒ 409 (PedidoConflictError) y no pisa", async () => {
      const c = await mkChain("CAS", 500, 500);
      const v0 = await version(c);
      await pedidos.update(produccion as never, c.pedidoId, { op: c.op, cliente: A.name, producto: c.product, q: 500, s: "uno", expectedVersion: v0 } as never);
      const { PedidoConflictError } = await import("@/lib/production-pedidos/service");
      const p = pedidos.update(produccion as never, c.pedidoId, { op: c.op, cliente: A.name, producto: c.product, q: 500, s: "dos", expectedVersion: v0 } as never);
      await expect(p).rejects.toBeInstanceOf(PedidoConflictError);
      await expect(p).rejects.toMatchObject({ status: 409 });
      expect((await q("select s from production_pedidos where id = $1::uuid", [c.pedidoId]))[0]!.s).toBe("uno");
    });
    it("bajar q por debajo de lo fabricado se rechaza (form y celda); con motivo explícito pasa y queda auditado", async () => {
      const c = await mkChain("Q", 500, 500);
      await expect(pedidos.update(produccion as never, c.pedidoId, { op: c.op, cliente: A.name, producto: c.product, q: 300, expectedVersion: await version(c) } as never)).rejects.toThrow(/por debajo de lo ya producido/);
      expect((await pedidoRow(c)).q).toBe(500);
      const { PedidoCellPatchError } = await import("@/lib/production-pedidos/service");
      await expect(pedidos.patchCells(produccion as never, [{ id: c.pedidoId, field: "q", value: "300", expectedVersion: await version(c) }])).rejects.toBeInstanceOf(PedidoCellPatchError);
      expect((await pedidoRow(c)).q).toBe(500);
      await pedidos.update(produccion as never, c.pedidoId, { op: c.op, cliente: A.name, producto: c.product, q: 300, qOverrideReason: "cliente redujo el pedido", expectedVersion: await version(c) } as never);
      expect((await pedidoRow(c)).q).toBe(300);
      expect(await events(c, "PEDIDO_Q_REDUCIDA")).toHaveLength(1);
      await pedidos.patchCells(produccion as never, [{ id: c.pedidoId, field: "q", value: "250", expectedVersion: await version(c), overrideReason: "ajuste" }]);
      expect((await pedidoRow(c)).q).toBe(250);
      expect(await events(c, "PEDIDO_Q_REDUCIDA")).toHaveLength(2);
      // subir q siempre se permite
      await pedidos.patchCells(produccion as never, [{ id: c.pedidoId, field: "q", value: "900", expectedVersion: await version(c) }]);
      expect((await pedidoRow(c)).q).toBe(900);
    });
    it("cierre ENTREGADO con faltante: sin confirmación ⇒ rechazo; sin motivo ⇒ rechazo; con ambos ⇒ ok, trazado, q/entregas/avisos intactos", async () => {
      const c = await mkChain("CIERRE", 500, 200);
      const before = await notices();
      const base = { op: c.op, cliente: A.name, producto: c.product, q: 500, estado: "ENTREGADO" };
      await expect(pedidos.update(produccion as never, c.pedidoId, { ...base, expectedVersion: await version(c) } as never)).rejects.toMatchObject({ code: "PEDIDO_CLOSURE_SHORTFALL" });
      await expect(pedidos.update(produccion as never, c.pedidoId, { ...base, confirmClosureWithShortfall: true, expectedVersion: await version(c) } as never)).rejects.toThrow(/motivo/);
      expect((await pedidoRow(c)).estado).not.toBe("ENTREGADO");
      await pedidos.update(produccion as never, c.pedidoId, { ...base, confirmClosureWithShortfall: true, closureReason: "merma autorizada por Dirección", expectedVersion: await version(c) } as never);
      const row = await pedidoRow(c);
      expect(row.estado).toBe("ENTREGADO");
      expect(row.q).toBe(500);
      expect(await activeFinal(c)).toBe(200);
      expect(await clientTotal(c)).toBe(0);
      const ev = await events(c, "PEDIDO_CERRADO_CON_MERMA");
      expect(ev).toHaveLength(1);
      expect(String(ev[0]!.motivo)).toContain("merma autorizada por Dirección");
      expect(String(ev[0]!.motivo)).toContain("merma 300");
      expect((await notices()).os_n).toBe(before.os_n);
    });
    it("cierre ENTREGADO con producción completa no pide confirmación", async () => {
      const c = await mkChain("FULL", 500, 500);
      await pedidos.update(produccion as never, c.pedidoId, { op: c.op, cliente: A.name, producto: c.product, q: 500, estado: "ENTREGADO", expectedVersion: await version(c) } as never);
      expect((await pedidoRow(c)).estado).toBe("ENTREGADO");
      expect(await events(c, "PEDIDO_CERRADO_CON_MERMA")).toHaveLength(0);
    });
  });
});
