/**
 * Integridad de pedidos y cantidades en Postgres real (GENUS OS = Portal = Excel):
 *  - parciales correlativos por pedido, con excedente legítimo (6.000 solicitadas · 2.500 + 2.000 + 1.700 = 6.200 · excedente 200 · pendiente 0), límite = lo realmente terminado;
 *  - entregas simultáneas y reintentos (sin duplicar ni pasarse de lo disponible), corrección autorizada de un parcial;
 *  - numeración: altas simultáneas con OP automático (sin repetir), duplicado exacto rechazado, mismo producto con OP distinto / otro cliente permitido;
 *  - varios lotes, trabajo abierto tras alcanzar lo solicitado, merma, pedido archivado;
 *  - PEDIDOS de solo lectura para todos los sectores (y sin escritura), detector (excedente ≠ error).
 * Se SALTA sin base local marcada.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const produccion = { email: "it-pi-prod@laboratoriogenus.com.ar", sector: "PRODUCCION", displayName: "IT Producción" };
const envasado = { email: "it-pi-env@laboratoriogenus.com.ar", sector: "ENVASADO_MASIVO", displayName: "IT Envasado" };
const deposito = { email: "it-pi-dep@laboratoriogenus.com.ar", sector: "DEPOSITO", displayName: "IT Depósito" };
const elaboracion = { email: "it-pi-ela@laboratoriogenus.com.ar", sector: "ELABORACION", displayName: "IT Elaboración" };
const RUN = randomUUID().slice(0, 5).toUpperCase();

describe.skipIf(Boolean(PROBLEM))(`Pedidos: integridad de numeración y cantidades en Postgres real${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];
  let A = { id: "", code: "" };
  let B = { id: "", code: "" };
  let pedidos: ReturnType<typeof import("@/lib/production-pedidos/service").getProductionPedidosService>;
  const NAME_A = `IT PI A ${RUN}`;
  const NAME_B = `IT PI B ${RUN}`;
  let n = 0;
  const key = (t: string) => `pi-${RUN}-${t}-${++n}-${randomUUID().slice(0, 8)}`;
  const cd = () => import("@/lib/production-pedidos/client-deliveries");
  const ds = () => import("@/lib/portal/data-service");
  const overviewOf = async (client: { id: string }, op: string) => {
    const { overview } = await (await ds()).loadPortalOverview(client.id);
    return { overview, order: overview.orders.find((o) => o.orderRef === op), product: overview.products.find((p) => p.orderRef === op) };
  };
  const partialsOf = async (pedidoId: string) => (await q("select partial_no, quantity::float8 as quantity, voided_at, replaces_id from production_pedido_client_deliveries where production_pedido_id = $1::uuid order by partial_no, created_at", [pedidoId]));

  /** Pedido + un trabajo de Envasado con entregas FINALES parciales internas (lo «terminado»). */
  async function mkPedido(label: string, opts: { qty?: number; finals?: number[]; client?: { id: string; name: string }; product?: string } = {}) {
    const qty = opts.qty ?? 6000;
    const client = opts.client ?? { id: A.id, name: NAME_A };
    const op = `OP-PI-${RUN}-${label}`;
    const product = opts.product ?? `PROD ${label} ${RUN}`;
    const ped = await pedidos.create(produccion as never, { op, cliente: client.name, producto: product, q: qty, portalClientId: client.id } as never);
    const { assignWorkItemDurable } = await import("@/lib/planning/work-assignment-service");
    const r = await assignWorkItemDurable({ sector: "ENVASADO_MASIVO", client: client.name, product, plannedQuantity: String(qty), unit: "un", line: "Línea 1", productionPedidoId: ped.id, plannedDate: "2025-06-06", idempotencyKey: key("asig") } as never, produccion as never, randomUUID());
    const workId = r.item.id as string;
    const finals = opts.finals ?? [qty];
    const total = finals.reduce((a, b) => a + b, 0);
    await q("update work_items set finished_qty = $2 where id = $1::uuid", [workId, String(total)]);
    const { deliverWorkDurable } = await import("@/lib/planning/work-item-progress-repository");
    for (let i = 0; i < finals.length; i++) {
      const last = i === finals.length - 1;
      await deliverWorkDurable({ workItemId: workId, codigo: null, sourceSector: "ENVASADO_MASIVO", plannedDeliveryDate: null, actualDeliveredAt: new Date(Date.UTC(2026, 10, 20 + i, 13)).toISOString(), remito: null, receivedBy: null, observations: null, partial: !last, deliverQuantity: finals.length === 1 ? null : finals[i]!, idempotencyKey: key("dlv") } as never, envasado as never);
    }
    return { op, product, pedidoId: ped.id as string, workId };
  }
  const deliver = (pedidoId: string, quantity: number, extra: Record<string, unknown> = {}, actor: unknown = produccion) =>
    cd().then((m) => m.registerClientDelivery(actor as never, { pedidoId, quantity, deliveredAt: "2026-12-02T15:00:00.000Z", idempotencyKey: key("cd"), ...extra } as never));

  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.GENUS_E2E_DATABASE_URL!;
    process.env.VITEST = "false";
    (process.env as Record<string, string | undefined>).NODE_ENV = "development";
    delete process.env.GENUS_FEATURE_MEMORY;
    process.env.PORTAL_AUTH_SECRET = "it-pi-secret-".padEnd(40, "x");
    process.env.GENUS_PORTAL_PUSH_INLINE = "off";
    const { Pool, neonConfig } = await import("@neondatabase/serverless");
    neonConfig.webSocketConstructor = (await import("ws")).default as never;
    pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
    await assertMarkedDatabase(q);
    vi.resetModules();
    const adm = await import("@/lib/portal/admin-service");
    const a = await adm.createClient(produccion as never, { displayName: NAME_A, aliases: [NAME_A], emails: [] });
    const b = await adm.createClient(produccion as never, { displayName: NAME_B, aliases: [NAME_B], emails: [] });
    A = { id: a.id, code: a.publicCode };
    B = { id: b.id, code: b.publicCode };
    pedidos = (await import("@/lib/production-pedidos/service")).getProductionPedidosService();
  }, 180_000);
  afterAll(async () => {
    await pool?.end();
  });

  it("26589: 6.000 solicitadas · 6.200 terminadas · parciales 2.500 + 2.000 + 1.700 = 6.200 (excedente 200, pendiente 0): correlativos, con confirmación del excedente, y GENUS OS = Portal = Excel", async () => {
    const c = await mkPedido("EXC", { qty: 6000, finals: [2500, 2000, 1700] });
    expect((await deliver(c.pedidoId, 2500, { lot: "L-01" })).record).toMatchObject({ partialNo: 1, lot: "L-01", pedidoOp: c.op });
    expect((await deliver(c.pedidoId, 2000)).record.partialNo).toBe(2);
    // El tercero lleva el total a 6.200 (> 6.000): exige confirmar el excedente; sin confirmar no registra nada.
    await expect(deliver(c.pedidoId, 1700)).rejects.toMatchObject({ code: "EXCESS_REQUIRES_CONFIRMATION" });
    expect((await partialsOf(c.pedidoId)).length).toBe(2);
    const third = await deliver(c.pedidoId, 1700, { confirmExcess: true });
    expect(third.record.partialNo).toBe(3);
    expect(third.excess).toBe(200);
    // No se pueden entregar unidades inexistentes: ya se entregaron las 6.200 terminadas.
    await expect(deliver(c.pedidoId, 1, { confirmExcess: true })).rejects.toThrow(/supera lo disponible/);
    const { order, product } = await overviewOf(A, c.op);
    expect(product!.quantities).toMatchObject({ requested: 6000, delivered: 6200, available: 0, pending: 0, excess: 200 });
    expect(order!.status.id).toBe(6);
    // Historial: 3 parciales en el pedido (no un pedido por parcial), cronológicos y numerados.
    expect(product!.deliveries.map((d) => [d.partialNo, d.quantity])).toEqual([[1, 2500], [2, 2000], [3, 1700]]);
    expect(product!.deliveries.find((d) => d.partialNo === 1)!.lot).toBe("L-01");
    expect((await ds().then((m) => m.loadPortalOverview(A.id))).overview.orders.filter((o) => o.orderRef === c.op)).toHaveLength(1);
    // GENUS OS (PEDIDOS de solo lectura) = Portal = Excel.
    const ro = (await pedidos.listReadOnly(elaboracion as never)).items.find((r) => r.id === c.pedidoId)!;
    expect(ro.quantities).toMatchObject({ requested: 6000, delivered: 6200, available: 0, pending: 0, excess: 200, produced: 6200 });
    expect(ro.partials.filter((p) => !p.voided).map((p) => p.quantity)).toEqual([2500, 2000, 1700]);
    const { buildRows, view, exportRows, EMPTY_FILTERS } = await import("@/features/portal/orders-view");
    const rows = buildRows((await overviewOf(A, c.op)).overview.orders, (await overviewOf(A, c.op)).overview.products);
    const xl = exportRows(view(rows, { ...EMPTY_FILTERS, q: c.op }, "fecha_desc").byTab).filter((r) => r[0] === c.op);
    expect(xl).toHaveLength(1);
    expect(xl[0]!.slice(6, 11)).toEqual([6000, 6200, 0, 0, 200]); // solicitado, entregado, disponible, pendiente, excedente
    // El excedente legítimo NO es un error del detector (R02 solo si se entrega más de lo producido).
    const ev = await import("@/lib/circuito-integridad/rules");
    expect(ev.ruleR02({ id: c.pedidoId, op: c.op, cliente: NAME_A, producto: c.product, portalClientId: A.id, estadoGuardado: "ENTREGADO", estadoAt: null, q: 6000, derived: "ENTREGADO", produced: 6200, adjustments: 0, clientDelivered: 6200, finalUnit: "un", elab: null, push: null })).toBeNull();
  }, 300_000);

  it("entregas simultáneas y reintentos: misma clave = un solo parcial; dos entregas que juntas superan lo disponible = solo una; correlativos sin saltos ni repetidos", async () => {
    const c = await mkPedido("CON", { qty: 1000, finals: [1000] });
    const k = key("same");
    const same = await Promise.allSettled([deliver(c.pedidoId, 100, { idempotencyKey: k }), deliver(c.pedidoId, 100, { idempotencyKey: k }), deliver(c.pedidoId, 100, { idempotencyKey: k })]);
    expect(same.every((r) => r.status === "fulfilled")).toBe(true);
    expect((await partialsOf(c.pedidoId)).filter((r) => r.voided_at == null)).toHaveLength(1);
    // 3 entregas de 300 (total 900 + 100 previos = 1.000) a la vez: todas caben; una más de 300 nunca.
    const batch = await Promise.allSettled([deliver(c.pedidoId, 300), deliver(c.pedidoId, 300), deliver(c.pedidoId, 300), deliver(c.pedidoId, 300)]);
    expect(batch.filter((r) => r.status === "fulfilled")).toHaveLength(3);
    const live = (await partialsOf(c.pedidoId)).filter((r) => r.voided_at == null);
    expect(live.map((r) => Number(r.partial_no)).sort((a, b) => a - b)).toEqual([1, 2, 3, 4]); // correlativos, sin repetir
    expect(live.reduce((s, r) => s + Number(r.quantity), 0)).toBe(1000); // nunca más de lo disponible
    // La misma clave en OTRO pedido nunca devuelve la entrega ajena.
    const other = await mkPedido("CON2", { qty: 500, finals: [500] });
    await expect(deliver(other.pedidoId, 50, { idempotencyKey: k })).rejects.toThrow(/otro pedido/);
  }, 300_000);

  it("corrección autorizada de un parcial: anula y reemplaza con el MISMO número, idempotente, solo Producción/Administración/Dirección; el total queda exacto", async () => {
    const c = await mkPedido("COR", { qty: 3000, finals: [3000] });
    const p1 = (await deliver(c.pedidoId, 1000)).record;
    const p2 = (await deliver(c.pedidoId, 800)).record;
    const m = await cd();
    const kk = key("cor");
    await expect(m.correctClientDelivery(deposito as never, { deliveryId: p2.id, quantity: 900, deliveredAt: p2.deliveredAt, reason: "x", idempotencyKey: kk })).rejects.toThrow(/Solo Producción/);
    const fixed = await m.correctClientDelivery(produccion as never, { deliveryId: p2.id, quantity: 900, deliveredAt: p2.deliveredAt, reason: "Se contó mal el remito", idempotencyKey: kk });
    expect(fixed.record).toMatchObject({ partialNo: p2.partialNo, quantity: 900, replacesId: p2.id });
    const again = await m.correctClientDelivery(produccion as never, { deliveryId: p2.id, quantity: 900, deliveredAt: p2.deliveredAt, reason: "Se contó mal el remito", idempotencyKey: kk });
    expect(again.duplicate).toBe(true);
    const rows = await partialsOf(c.pedidoId);
    expect(rows.filter((r) => r.voided_at == null).map((r) => [Number(r.partial_no), Number(r.quantity)])).toEqual([[p1.partialNo, 1000], [p2.partialNo, 900]]);
    expect(rows.filter((r) => r.voided_at != null)).toHaveLength(1);
    expect((await overviewOf(A, c.op)).product!.quantities).toMatchObject({ delivered: 1900, available: 1100 });
    // Corrección que superaría lo disponible: rechazada y el parcial original sigue vigente (transacción atómica).
    await expect(m.correctClientDelivery(produccion as never, { deliveryId: fixed.record.id, quantity: 5000, deliveredAt: p2.deliveredAt, reason: "x", idempotencyKey: key("cor"), confirmExcess: true })).rejects.toThrow(/supera lo disponible/);
    expect((await partialsOf(c.pedidoId)).filter((r) => r.voided_at == null)).toHaveLength(2);
  }, 300_000);

  it("múltiples lotes y trabajo abierto: alcanzar lo solicitado NO cierra el pedido mientras haya un trabajo abierto; con merma autorizada sí", async () => {
    const op = `OP-PI-${RUN}-LOT`;
    const product = `PROD LOT ${RUN}`;
    const ped = await pedidos.create(produccion as never, { op, cliente: NAME_A, producto: product, q: 4000, portalClientId: A.id } as never);
    const { assignWorkItemDurable } = await import("@/lib/planning/work-assignment-service");
    const mk = async (qty: number, line: string) => (await assignWorkItemDurable({ sector: "ENVASADO_MASIVO", client: NAME_A, product, plannedQuantity: String(qty), unit: "un", line, productionPedidoId: ped.id, plannedDate: "2025-06-06", idempotencyKey: key("asig") } as never, produccion as never, randomUUID())).item.id as string;
    const w1 = await mk(2000, "Línea 1");
    const w2 = await mk(2000, "Línea 2");
    const { deliverWorkDurable } = await import("@/lib/planning/work-item-progress-repository");
    await q("update work_items set finished_qty = '2000' where id = $1::uuid", [w1]);
    await deliverWorkDurable({ workItemId: w1, codigo: null, sourceSector: "ENVASADO_MASIVO", plannedDeliveryDate: null, actualDeliveredAt: new Date().toISOString(), remito: null, receivedBy: null, observations: null, partial: false, deliverQuantity: null, idempotencyKey: key("dlv") } as never, envasado as never);
    await deliver(ped.id, 2000);
    let o = await overviewOf(A, op);
    expect(o.order!.status.id).not.toBe(6); // un lote sigue abierto
    expect(o.product!.quantities).toMatchObject({ requested: 4000, delivered: 2000, pending: 2000 });
    // Segundo lote termina y se entrega todo: ahora sí queda entregado (2 lotes, 2 parciales, mismo pedido).
    await q("update work_items set finished_qty = '2000' where id = $1::uuid", [w2]);
    await deliverWorkDurable({ workItemId: w2, codigo: null, sourceSector: "ENVASADO_MASIVO", plannedDeliveryDate: null, actualDeliveredAt: new Date().toISOString(), remito: null, receivedBy: null, observations: null, partial: false, deliverQuantity: null, idempotencyKey: key("dlv") } as never, envasado as never);
    await deliver(ped.id, 2000, { lot: "L-02" });
    o = await overviewOf(A, op);
    expect(o.order!.status.id).toBe(6);
    expect(o.product!.quantities).toMatchObject({ requested: 4000, delivered: 4000, available: 0, pending: 0, excess: 0 });
    expect(o.product!.deliveries.map((d) => d.partialNo)).toEqual([1, 2]);
  }, 300_000);

  it("pedido con merma autorizada: cierre legítimo, entregado = lo real, sin excedente ni pendiente inventados", async () => {
    const c = await mkPedido("MER", { qty: 3000, finals: [1000, 1905] });
    await deliver(c.pedidoId, 2905);
    await pedidos.update(produccion as never, c.pedidoId, { op: c.op, cliente: NAME_A, producto: c.product, q: 3000, estado: "ENTREGADO", confirmClosureWithShortfall: true, closureReason: "Merma de proceso autorizada" } as never);
    const { order, product } = await overviewOf(A, c.op);
    expect(order!.status.id).toBe(6);
    expect(product!.quantities, JSON.stringify(product!.quantities)).toMatchObject({ requested: 3000, delivered: 2905, available: 0, pending: 0 });
    expect(product!.quantities.excess ?? 0).toBe(0);
  }, 300_000);

  it("numeración: altas simultáneas con OP automático no repiten; duplicado exacto rechazado; mismo producto con otro OP o con otro cliente permitido; no se cruzan entre clientes", async () => {
    const product = `PROD NUM ${RUN}`;
    await pedidos.create(produccion as never, { op: "26000", cliente: NAME_B, producto: `SEMILLA ${RUN}`, q: 1 } as never); // base numérica (como producción)
    const made = await Promise.all(Array.from({ length: 6 }, (_, i) => pedidos.createWithMeta(produccion as never, { op: "", cliente: i % 2 ? NAME_A : NAME_B, producto: `${product} ${i}`, q: 100, opAuto: true } as never)));
    const ops = made.map((m) => m.record.op);
    expect(new Set(ops).size).toBe(6);
    const nums = ops.map((o) => Number(o)).sort((a, b) => a - b);
    expect(nums[5]! - nums[0]!).toBe(5); // correlativos, sin huecos
    // Duplicado exacto (OP + cliente + producto) rechazado, también si llegan a la vez.
    const op = `OP-PI-${RUN}-DUP`;
    const first = await pedidos.create(produccion as never, { op, cliente: NAME_A, producto: product, q: 6000, portalClientId: A.id } as never);
    await expect(pedidos.create(produccion as never, { op, cliente: NAME_A.toLowerCase(), producto: `  ${product}`, q: 6000 } as never)).rejects.toMatchObject({ code: "PEDIDO_DUPLICADO" });
    const race = await Promise.allSettled(Array.from({ length: 3 }, () => pedidos.create(produccion as never, { op: `${op}-R`, cliente: NAME_B, producto: product, q: 10 } as never)));
    expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    // Mismo producto: OP distinto (mismo cliente) y otro cliente (mismo OP) son pedidos válidos y distintos.
    const sameProdOtherOp = await pedidos.create(produccion as never, { op: `${op}-2`, cliente: NAME_A, producto: product, q: 6000, portalClientId: A.id } as never);
    // Un OP pertenece a UN solo cliente: el mismo OP en otro cliente se rechaza (OP_OTRO_CLIENTE); el mismo producto de otro cliente con OTRO OP es válido.
    await expect(pedidos.create(produccion as never, { op, cliente: NAME_B, producto: product, q: 6000, portalClientId: B.id } as never)).rejects.toMatchObject({ code: "OP_OTRO_CLIENTE" });
    const otherClient = await pedidos.create(produccion as never, { op: `${op}-3`, cliente: NAME_B, producto: product, q: 6000, portalClientId: B.id } as never);
    expect(new Set([first.id, sameProdOtherOp.id, otherClient.id]).size).toBe(3);
    // Dato histórico (cargado antes de la regla): el detector lo marca (R16) por UUID, sin renumerar ni anular nada.
    const legacy = randomUUID();
    await q("insert into production_pedidos (id, op, producto, cliente, q, estado, created_by, created_by_sector, portal_client_id) values ($1::uuid, $2, $3, $4, 6000, 'INGRESO', 'it', 'PRODUCCION', $5::uuid)", [legacy, op, `${product} LEG`, NAME_B, B.id]);
    const { requireDb } = await import("@/lib/portal/store");
    const g16 = (await (await import("@/lib/circuito-integridad/sql")).collectTruthfulness(requireDb())).find((g) => g.group === "R16")!;
    expect(g16.candidates.some((c) => (c.details.pedidos as Array<{ id: string }>).some((p) => p.id === legacy))).toBe(true);
    // Cada cliente ve solo lo suyo.
    const a = (await ds().then((m) => m.loadPortalOverview(A.id))).overview.products.filter((p) => p.product === product);
    const b = (await ds().then((m) => m.loadPortalOverview(B.id))).overview.products.filter((p) => p.product === product);
    expect(a.map((p) => p.orderRef).sort()).toEqual([op, `${op}-2`].sort());
    expect(b.map((p) => p.orderRef)).toContain(`${op}-3`);
    expect(b.some((p) => p.orderRef === `${op}-2`)).toBe(false);
    // El OP es inmutable en la práctica: los movimientos se vinculan por ID (el snapshot del parcial conserva el OP de su momento).
    expect((await q("select count(*)::int as n from production_pedidos where id = $1::uuid", [first.id]))[0]!.n).toBe(1);
  }, 300_000);

  it("PEDIDOS de solo lectura para TODOS los sectores: lectura sí, ninguna escritura (crear/editar/eliminar/entregas) fuera de lo ya permitido", async () => {
    const c = await mkPedido("RO", { qty: 500, finals: [500] });
    await deliver(c.pedidoId, 200);
    for (const actor of [elaboracion, envasado, deposito, { email: "it-pi-cal@laboratoriogenus.com.ar", sector: "CALIDAD" }, { email: "it-pi-com@laboratoriogenus.com.ar", sector: "COMERCIAL" }, { email: "it-pi-mp@laboratoriogenus.com.ar", sector: "MATERIA_PRIMA" }, { email: "it-pi-ad@laboratoriogenus.com.ar", sector: "ADMINISTRACION" }]) {
      const r = (await pedidos.listReadOnly(actor as never)).items.find((x) => x.id === c.pedidoId);
      expect(r, `lectura ${actor.sector}`).toBeDefined();
      expect(r!.quantities).toMatchObject({ requested: 500, delivered: 200, available: 300 });
      expect(r!.partials.map((p) => p.partialNo)).toEqual([1]);
    }
    // Sin sesión válida no hay lectura.
    await expect(pedidos.listReadOnly({ email: "", sector: "" } as never)).rejects.toThrow(/Iniciá sesión/);
    // Escrituras: solo Producción crea/edita/elimina; entregas al cliente: solo los roles ya definidos (Producción/Administración/Depósito/Dirección).
    for (const actor of [elaboracion, envasado]) {
      await expect(pedidos.create(actor as never, { op: `OP-PI-${RUN}-X`, cliente: NAME_A, producto: "X", q: 1 } as never)).rejects.toThrow(/Solo PRODUCCIÓN/);
      await expect(pedidos.update(actor as never, c.pedidoId, { op: c.op, cliente: NAME_A, producto: c.product, q: 1 } as never)).rejects.toThrow(/Solo PRODUCCIÓN/);
      await expect(pedidos.remove(actor as never, c.pedidoId, "x" as never)).rejects.toThrow();
      await expect(deliver(c.pedidoId, 1, {}, actor)).rejects.toThrow(/Solo Producción, Administración, Depósito o Dirección/);
    }
    expect((await q("select count(*)::int as n from production_pedido_client_deliveries where production_pedido_id = $1::uuid", [c.pedidoId]))[0]!.n).toBe(1);
  }, 300_000);

  it("pedido archivado conserva su comportamiento: solo entregados se archivan y el parcial/excedente no cambia", async () => {
    const c = await mkPedido("ARC", { qty: 100, finals: [120] });
    await deliver(c.pedidoId, 120, { confirmExcess: true });
    const s = await ds();
    const { order } = await overviewOf(A, c.op);
    expect(order!.status.id).toBe(6);
    expect(await s.setOrderArchived({ clientId: A.id, publicCode: A.code, clientName: NAME_A, username: "it" } as never, order!.id, true)).toMatchObject({ ok: true, archived: true });
    expect((await overviewOf(A, c.op)).product!.quantities).toMatchObject({ requested: 100, delivered: 120, excess: 20 });
  }, 300_000);
});
