/**
 * ESTADOS PRODUCTIVOS — «asignar NO es entregar» contra un Postgres DESCARTABLE real, con los SERVICIOS REALES de GENUS OS
 * (asignación, entrega de Elaboración a Envasado, traspaso a Codificado, entregas finales, Rehacer) y el worker de push (sender mock).
 *
 * Verifica que el estado productivo salga SOLO de entregas reales entre sectores, que GENUS OS (production_pedidos.estado) y el Portal
 * digan lo mismo, que el push sea solo en la transición real (sin duplicados ni retroactivos) y que el backfill sea idempotente.
 * Pruebas 1-11 del pedido del usuario (ver frontend/docs/estados-productivos-auditoria.md). Se SALTA sin base local marcada.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const direccion = { email: "it-ep-direccion@laboratoriogenus.com.ar", sector: "DIRECCION", displayName: "IT Dirección" };
const produccion = { email: "it-ep-prod@laboratoriogenus.com.ar", sector: "PRODUCCION", displayName: "IT Producción" };
const administracion = { email: "it-ep-admin@laboratoriogenus.com.ar", sector: "ADMINISTRACION", displayName: "IT Administración" };
const elab = { email: "it-ep-elab@laboratoriogenus.com.ar", sector: "ELABORACION", displayName: "IT Elaboración" };
const envasado = { email: "it-ep-env@laboratoriogenus.com.ar", sector: "ENVASADO_MASIVO", displayName: "IT Envasado" };
const premium = { email: "it-ep-prem@laboratoriogenus.com.ar", sector: "ENVASADO_PREMIUM", displayName: "IT Envasado Premium" };
const codificado = { email: "it-ep-cod@laboratoriogenus.com.ar", sector: "CODIFICADO", displayName: "IT Codificado" };
const RUN = randomUUID().slice(0, 5).toUpperCase();
const B100 = (n: number) => [{ cajas: n, unidadesPorCaja: 100 }];

describe.skipIf(Boolean(PROBLEM))(`Estados productivos en Postgres real${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];
  let A = { id: "", code: "" };
  let Z = { id: "", code: "" }; // cliente que entra al piloto DESPUÉS de tener pedidos avanzados (baseline sin retroactivos)
  let pedidos: ReturnType<typeof import("@/lib/production-pedidos/service").getProductionPedidosService>;
  const sender = vi.fn(async () => undefined);
  const deps = () => ({ sender, vapid: { publicKey: "k", privateKey: "k", subject: "mailto:x@y.z" } });
  const push = () => import("@/lib/portal/push/push-service");
  const data = () => import("@/lib/portal/data-service");
  const NAME_A = `IT EP A ${RUN}`;
  const NAME_Z = `IT EP Z ${RUN}`;
  let n = 0;
  const key = (t: string) => `ep-${RUN}-${t}-${++n}-${randomUUID().slice(0, 8)}`;

  type Chain = { op: string; pedidoId: string; elabId: string | null; product: string };
  const flush = async () => (await import("@/lib/portal/push/push-trigger")).flushPortalPushTriggers();
  const worker = async () => (await push()).runPushWorker(deps());
  const estado = async (pedidoId: string) => String((await q("select estado from production_pedidos where id = $1::uuid", [pedidoId]))[0]!.estado ?? "∅");
  const events = async (op: string, clientId = A.id) => (await q("select event_type, title, body, status from portal_push_outbox where client_id = $1::uuid and order_ref = $2 order by created_at", [clientId, op]));
  // Avisos de ESTADO del pedido. «LISTO_PARCIAL» (cantidad que ya se puede retirar) es un aviso aparte y se verifica en parciales-circuito.
  const types = async (op: string, clientId = A.id) => (await events(op, clientId)).map((e) => String(e.event_type)).filter((t) => t !== "LISTO_PARCIAL");
  const product = async (name: string, clientId = A.id) => (await (await data()).loadPortalOverview(clientId)).overview.products.find((p) => p.product === name)!;
  const order = async (op: string, clientId = A.id) => (await (await data()).loadPortalOverview(clientId)).overview.orders.find((o) => o.orderRef === op)!;

  /** Pedido (renglón) + trabajo de Elaboración asignado por Producción (servicios reales). */
  async function mkChain(label: string, opts: { client?: { id: string; name: string }; elaboracion?: boolean; qty?: string } = {}): Promise<Chain> {
    const client = opts.client ?? { id: A.id, name: NAME_A };
    const op = `OP-EP-${RUN}-${label}`;
    const prod = `PROD ${label} ${RUN}`;
    const ped = await pedidos.create(produccion as never, { op, cliente: client.name, producto: prod, q: Number(opts.qty ?? 500), portalClientId: client.id } as never);
    let elabId: string | null = null;
    await settle(); // «Pedido recibido» se avisa antes de cualquier asignación
    if (opts.elaboracion !== false) {
      const { assignWorkItemDurable } = await import("@/lib/planning/work-assignment-service");
      const r = await assignWorkItemDurable({ sector: "ELABORACION", client: client.name, product: prod, plannedQuantity: opts.qty ?? "500", unit: "un", branchOwner: "Cristian", productionPedidoId: ped.id, plannedDate: opts.plannedDate ?? "2025-06-06", idempotencyKey: key("elab") } as never, produccion as never, randomUUID());
      elabId = r.item.id;
    }
    await settle(); // «En elaboración» se avisa antes de cualquier entrega
    return { op, pedidoId: ped.id, elabId, product: prod };
  }
  async function assign(c: Chain, sector: "ENVASADO_MASIVO" | "CODIFICADO", qty = "500") {
    const { assignWorkItemDurable } = await import("@/lib/planning/work-assignment-service");
    const r = await assignWorkItemDurable({ sector, client: NAME_A, product: c.product, plannedQuantity: qty, unit: "un", ...(sector === "CODIFICADO" ? {} : { line: "Línea 1" }), productionPedidoId: c.pedidoId, plannedDate: "2025-06-07", idempotencyKey: key("asig") } as never, produccion as never, randomUUID());
    return r.item.id as string;
  }
  const sendToEnvasado = async (c: Chain, qty = "500") => (await import("@/lib/planning/circuit/elaboracion-handoff")).sendElaboracionToEnvasadoDurable({ workItemId: c.elabId!, destination: "ENVASADO_MASIVO", producedQuantity: qty, idempotencyKey: key("env") } as never, elab as never);
  const envasadoWork = async (c: Chain) => String((await q("select id::text as id from work_items where production_pedido_id = $1::uuid and sector = 'ENVASADO_MASIVO' and deleted_at is null", [c.pedidoId]))[0]!.id);
  const deliverEnv = async (id: string, qty: number | null) =>
    (await import("@/lib/planning/work-item-progress-repository")).deliverWorkDurable({ workItemId: id, codigo: null, sourceSector: "ENVASADO_MASIVO", plannedDeliveryDate: null, actualDeliveredAt: new Date().toISOString(), remito: null, receivedBy: null, observations: null, partial: qty != null, deliverQuantity: qty, idempotencyKey: key("dlv") } as never, envasado as never);
  const settle = async () => {
    await flush();
    await worker();
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.GENUS_E2E_DATABASE_URL!;
    process.env.VITEST = "false";
    (process.env as Record<string, string | undefined>).NODE_ENV = "development";
    delete process.env.GENUS_FEATURE_MEMORY;
    process.env.PORTAL_AUTH_SECRET = "it-ep-secret-".padEnd(40, "x");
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
    const z = await adm.createClient(produccion, { displayName: NAME_Z, aliases: [NAME_Z], emails: [] });
    A = { id: a.id, code: a.publicCode };
    Z = { id: z.id, code: z.publicCode };
    pedidos = (await import("@/lib/production-pedidos/service")).getProductionPedidosService();
    await (await push()).setClientPilot(direccion, A.id, true); // baseline: desde acá, todo avance real avisa
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
  });

  // ───────────────────────── Circuito A (sin Codificado) ─────────────────────────
  describe("Circuito A: Elaboración → Envasado → Listo → Entregado", () => {
    let c!: Chain;
    let env = "";

    it("1 · asignar a Envasado SIN la entrega de Elaboración NO cambia el estado (ni al reprogramar): GENUS OS y Portal siguen en Elaboración, sin push", async () => {
      c = await mkChain("A");
      await settle();
      expect(await types(c.op)).toEqual(["RECIBIDO", "ELABORACION"]);
      env = await assign(c, "ENVASADO_MASIVO");
      await q("update work_items set planned_date = '2025-07-01' where production_pedido_id = $1::uuid and sector <> 'ELABORACION'", [c.pedidoId]); // reprogramar Envasado (no cambia nada)
      await settle();
      expect(await estado(c.pedidoId)).toBe("EN_ELABORACION"); // GENUS OS
      expect(await product(c.product)).toMatchObject({ stage: "ELABORACION", commercial: { id: 3 } }); // Portal
      expect(await types(c.op)).toEqual(["RECIBIDO", "ELABORACION"]); // sin push por asignación ni reprogramación
      expect(await envasadoWork(c)).toBe(env); // sigue apareciendo en la tabla de planificación de Envasado
    });

    it("2 · Elaboración ENTREGA a Envasado → pasa a EN ENVASADO (GENUS OS y Portal) y genera UNA notificación con el texto exacto", async () => {
      await sendToEnvasado(c);
      await settle();
      expect(await estado(c.pedidoId)).toBe("EN_ENVASADO");
      expect(await product(c.product)).toMatchObject({ stage: "ENVASADO", commercial: { id: 4 } });
      const ev = (await events(c.op)).filter((e) => e.event_type === "ENVASADO");
      expect(ev).toHaveLength(1);
      expect(ev[0]).toMatchObject({ title: "¡Tu pedido está en envasado!", body: "Estimamos que estará listo para entregar en aproximadamente 3 días hábiles." });
    });

    it("6/7 · Envasado termina y entrega PARCIAL: el pedido NO está listo; se conservan disponibles y pendientes; sin push de «listo»", async () => {
      await q("update work_items set finished_qty = '500' where id = $1::uuid", [env]);
      await deliverEnv(env, 200);
      await settle();
      expect(await estado(c.pedidoId)).toBe("EN_ENVASADO");
      const p = await product(c.product);
      expect(p).toMatchObject({ stage: "ENVASADO", partialDelivery: true, quantities: { requested: 500, available: 200, pending: 300, delivered: 0 } });
      expect((await order(c.op)).todoListo).toBe(false);
      expect(await types(c.op)).toEqual(["RECIBIDO", "ELABORACION", "ENVASADO"]);
    });

    it("6 · Envasado registra la ENTREGA FINAL (sin Codificado) → LISTO PARA ENTREGAR con el push exacto; todavía NO entregado", async () => {
      await deliverEnv(env, null);
      await settle();
      expect(await estado(c.pedidoId)).toBe("LISTO_PARA_ENTREGAR");
      expect(await product(c.product)).toMatchObject({ stage: "LISTO", commercial: { id: 5 }, quantities: { available: 500, pending: 0, delivered: 0 } });
      const ev = (await events(c.op)).filter((e) => e.event_type === "LISTO");
      expect(ev).toHaveLength(1);
      expect(ev[0]).toMatchObject({ title: "¡TU PEDIDO ESTÁ LISTO! 🎉", body: "Finalizamos la producción de tu pedido. Ya podemos coordinar su entrega." });
    });

    it("9 · la entrega EFECTIVA al cliente (Producción) → ENTREGADO + push exacto", async () => {
      await pedidos.update(produccion as never, c.pedidoId, { op: c.op, cliente: NAME_A, producto: c.product, q: 500, estado: "ENTREGADO" } as never);
      await settle();
      expect(await estado(c.pedidoId)).toBe("ENTREGADO");
      expect(await product(c.product)).toMatchObject({ stage: "ENTREGADO", commercial: { id: 6 } });
      // ENTREGADO = suma de las entregas REALES persistidas (líneas ACTIVAS), no lo solicitado; pendiente 0 al cerrarse.
      const persistedQty = Number((await q("select coalesce(sum(l.quantity), 0)::float8 as s from work_item_delivery_lines l join work_items w on w.id = l.work_item_id where w.production_pedido_id = $1::uuid and l.status = 'ACTIVA' and w.sector <> 'ELABORACION'", [c.pedidoId]))[0]!.s);
      expect(persistedQty).toBeGreaterThan(0);
      expect((await product(c.product)).quantities).toMatchObject({ requested: 500, delivered: persistedQty, pending: 0 });
      const ev = (await events(c.op)).filter((e) => e.event_type === "ENTREGADO");
      expect(ev).toHaveLength(1);
      expect(ev[0]).toMatchObject({ title: "¡Tu pedido fue entregado!", body: "Gracias por confiar en Laboratorio Genus." });
    });

    it("11 · recargar, reprocesar, reprogramar y correr el worker varias veces (también en paralelo) NO duplica ni genera notificaciones", async () => {
      const before = await types(c.op);
      expect(before).toEqual(["RECIBIDO", "ELABORACION", "ENVASADO", "LISTO", "ENTREGADO"]);
      for (let i = 0; i < 3; i++) await (await data()).loadPortalOverview(A.id);
      await q("update work_items set planned_date = '2025-08-01' where production_pedido_id = $1::uuid and sector <> 'ELABORACION'", [c.pedidoId]);
      await Promise.all([worker(), worker(), worker()]);
      expect(await types(c.op)).toEqual(before);
      expect(await q("select count(*)::int as n from (select 1 from portal_push_outbox group by client_id, order_key, event_type, product_key having count(*) > 1) d")).toEqual([{ n: 0 }]);
    });
  });

  // ───────────────────────── EN ELABORACIÓN por fecha programada ─────────────────────────
  it("fecha programada futura → «Pedido programado» (GENUS OS y Portal, sin aviso de elaboración); al llegar la fecha pasa solo a EN ELABORACIÓN con UN aviso; reprogramar/volver no duplica", async () => {
    const real = async (pedidoId: string, now?: Date) => {
      const { resolvePedidoEstados } = await import("@/lib/production-pedidos/estado-real");
      const { getDb } = await import("@/lib/db/client");
      return (await resolvePedidoEstados(getDb() as never, [{ id: pedidoId, estado: "EN_ELABORACION" }], now)).get(pedidoId);
    };
    const c = await mkChain("FECHA", { plannedDate: "2039-12-02" });
    // El aviso heredado del #278 (persistido EN_ELABORACION) ya no adelanta nada: antes de la fecha figura «programado».
    expect(await real(c.pedidoId)).toBe("INGRESO");
    expect(await product(c.product)).toMatchObject({ stage: "ELABORACION", commercial: { id: 2 } });
    expect(await types(c.op)).toEqual(["RECIBIDO"]);
    // Llega la fecha (reloj inyectado, 00:00 BA del 2/12): GENUS OS y Portal pasan a elaboración.
    const atDate = new Date("2039-12-02T03:00:00Z");
    expect(await real(c.pedidoId, new Date("2039-12-02T02:59:00Z"))).toBe("INGRESO");
    expect(await real(c.pedidoId, atDate)).toBe("EN_ELABORACION");
    const { runPushWorker } = await push();
    await runPushWorker({ ...deps(), now: new Date("2039-12-02T02:59:00Z") });
    await flush();
    expect(await types(c.op)).toEqual(["RECIBIDO"]);
    await runPushWorker({ ...deps(), now: atDate });
    await runPushWorker({ ...deps(), now: new Date("2039-12-02T03:02:00Z") });
    await flush();
    expect(await types(c.op)).toEqual(["RECIBIDO", "ELABORACION"]);
    // Reprogramar a futuro sin avance real → vuelve al estado inicial; volver a la misma fecha no reenvía.
    await q("update work_items set planned_date = '2039-12-09' where production_pedido_id = $1::uuid", [c.pedidoId]);
    expect(await real(c.pedidoId, atDate)).toBe("INGRESO");
    await runPushWorker({ ...deps(), now: atDate });
    await q("update work_items set planned_date = '2039-12-02' where production_pedido_id = $1::uuid", [c.pedidoId]);
    await runPushWorker({ ...deps(), now: new Date("2039-12-03T12:00:00Z") });
    await flush();
    expect(await types(c.op)).toEqual(["RECIBIDO", "ELABORACION"]);
  });

  // ───────────────────────── Circuito B (con Codificado) ─────────────────────────
  describe("Circuito B: Elaboración → Envasado → Codificado → Listo", () => {
    it("3/4/5 · asignar a Codificado no avanza; Envasado→Codificado NO es listo (interno EN CODIFICADO, Portal «En envasado»); solo la entrega final de Codificado deja LISTO", async () => {
      const c = await mkChain("B", { qty: "1000" });
      await sendToEnvasado(c, "1000");
      const env = await envasadoWork(c);
      await settle();
      expect(await estado(c.pedidoId)).toBe("EN_ENVASADO");
      // 3) asignar a Codificado: no avanza nada
      await assign(c, "CODIFICADO", "1000");
      await settle();
      expect(await estado(c.pedidoId)).toBe("EN_ENVASADO");
      expect(await product(c.product)).toMatchObject({ stage: "ENVASADO", commercial: { id: 4 } });
      // 4) Envasado ENTREGA a Codificado (traspaso real): interno EN_CODIFICADO; Portal «En envasado» (NO listo)
      await q("update work_items set finished_qty = '1000', packaging_total_units = 1000, packaging_lote = 'L-EP' where id = $1::uuid", [env]);
      const { transferToCodificadoDurable } = await import("@/lib/planning/codificado-transfer-service");
      await transferToCodificadoDurable({ workItemId: env, quantity: 1000, finishedQty: 1000, packingGroups: B100(10), idempotencyKey: randomUUID() } as never, envasado as never);
      await settle();
      expect(await estado(c.pedidoId)).toBe("EN_CODIFICADO"); // GENUS OS: interno
      const afterTransfer = await product(c.product);
      expect(afterTransfer).toMatchObject({ stage: "ENVASADO", substage: "FINALIZACION", commercial: { id: 4 } }); // Portal: sigue en envasado
      expect(afterTransfer.quantities.available).toBe(0);
      expect(await types(c.op)).toEqual(["RECIBIDO", "ELABORACION", "ENVASADO"]); // sin push de «listo»
      // 5) Codificado registra su ENTREGA FINAL → LISTO
      const child = String((await q("select id::text as id from work_items where parent_work_item_id = $1::uuid", [env]))[0]!.id);
      const { deliverFromCodificadoDurable } = await import("@/lib/planning/codificado-handoff-service");
      await deliverFromCodificadoDurable({ workItemId: child, deliverQuantity: null, idempotencyKey: key("cod") } as never, codificado as never);
      await settle();
      expect(await estado(c.pedidoId)).toBe("LISTO_PARA_ENTREGAR");
      expect(await product(c.product)).toMatchObject({ stage: "LISTO", commercial: { id: 5 }, quantities: { requested: 1000, available: 1000, pending: 0, delivered: 0 } });
      expect(await types(c.op)).toEqual(["RECIBIDO", "ELABORACION", "ENVASADO", "LISTO"]);
    });
  });

  // ───────────────────────── Rehacer ─────────────────────────
  it("8 · REHACER sobre Elaboración retrocede el estado (sin push); al volver a entregar no se repite el aviso", async () => {
    const c = await mkChain("R");
    await sendToEnvasado(c);
    await settle();
    expect(await product(c.product)).toMatchObject({ stage: "ENVASADO" });
    const sent = (await types(c.op)).length;
    const { reworkWorkItemDurable } = await import("@/lib/planning/work-item-progress-repository");
    await reworkWorkItemDurable(c.elabId!, { requestedBy: produccion.email, requestedBySector: "PRODUCCION", reason: "rehacer" });
    await settle();
    expect(await product(c.product)).toMatchObject({ stage: "ELABORACION", commercial: { id: 3 } });
    expect(await estado(c.pedidoId)).toBe("EN_ELABORACION"); // GENUS OS retrocede igual que el Portal
    expect((await types(c.op)).length).toBe(sent);
    await sendToEnvasado(c);
    await settle();
    expect(await product(c.product)).toMatchObject({ stage: "ENVASADO" });
    expect(await types(c.op)).toEqual(["RECIBIDO", "ELABORACION", "ENVASADO"]);
  });

  // ───────────────────────── Producto sin Elaboración ─────────────────────────
  it("producto SIN Elaboración: la asignación a Envasado no cambia el estado; ingresa a Envasado cuando el sector ejecuta (avance real)", async () => {
    const c = await mkChain("S", { elaboracion: false });
    const env = await assign(c, "ENVASADO_MASIVO");
    await settle();
    expect(await estado(c.pedidoId)).toBe("∅");
    expect(await product(c.product)).toMatchObject({ stage: "ELABORACION", commercial: { id: 2 } }); // «Pedido programado», no «En envasado»
    await q("update work_items set operational_status = 'en_curso', progress_updated_at = now() where id = $1::uuid", [env]);
    expect(await product(c.product)).toMatchObject({ stage: "ENVASADO", commercial: { id: 4 } });
  });

  // ───────────────────────── Pedido con varios productos ─────────────────────────
  it("7 · pedido con varios productos: LISTO solo cuando TODOS los productos tienen su entrega final", async () => {
    const op = `OP-EP-${RUN}-M`;
    const prods = ["MULTI UNO", "MULTI DOS"].map((p) => `${p} ${RUN}`);
    const peds = [] as string[];
    const envs = [] as string[];
    const { assignWorkItemDurable } = await import("@/lib/planning/work-assignment-service");
    const { sendElaboracionToEnvasadoDurable } = await import("@/lib/planning/circuit/elaboracion-handoff");
    for (const p of prods) {
      const ped = await pedidos.create(produccion as never, { op, cliente: NAME_A, producto: p, q: 100, portalClientId: A.id } as never);
      peds.push(ped.id);
    }
    await settle();
    for (const [i, p] of prods.entries()) {
      const ped = { id: peds[i]! };
      const e = await assignWorkItemDurable({ sector: "ELABORACION", client: NAME_A, product: p, plannedQuantity: "100", unit: "un", branchOwner: "Cristian", productionPedidoId: ped.id, plannedDate: "2025-06-06", idempotencyKey: key("m") } as never, produccion as never, randomUUID());
      await settle();
      await sendElaboracionToEnvasadoDurable({ workItemId: e.item.id, destination: "ENVASADO_MASIVO", producedQuantity: "100", idempotencyKey: key("me") } as never, elab as never);
      envs.push(String((await q("select id::text as id from work_items where production_pedido_id = $1::uuid and sector = 'ENVASADO_MASIVO'", [ped.id]))[0]!.id));
    }
    await settle();
    expect((await order(op)).status.id).toBe(4);
    await q("update work_items set finished_qty = '100' where id = any($1::uuid[])", [envs]);
    await deliverEnv(envs[0]!, null);
    await settle();
    expect(await order(op)).toMatchObject({ status: { id: 4 }, todoListo: false, progress: { listos: 1, enProceso: 1 } });
    expect(await types(op)).toEqual(["RECIBIDO", "ELABORACION", "ENVASADO"]);
    await deliverEnv(envs[1]!, null);
    await settle();
    expect(await order(op)).toMatchObject({ status: { id: 5 }, todoListo: true });
    expect(await types(op)).toEqual(["RECIBIDO", "ELABORACION", "ENVASADO", "LISTO"]);
  });

  // ───────────────────────── Anulación / corrección de entregas ─────────────────────────
  it("anular la entrega final: el pedido vuelve de LISTO PARA ENTREGAR a su estado previo y el Portal retrocede sin reenviar nada", async () => {
    const c = await mkChain("X");
    await sendToEnvasado(c);
    await settle();
    const env = await envasadoWork(c);
    await q("update work_items set finished_qty = '500' where id = $1::uuid", [env]);
    await deliverEnv(env, null);
    await settle();
    expect(await estado(c.pedidoId)).toBe("LISTO_PARA_ENTREGAR");
    expect(await types(c.op)).toEqual(["RECIBIDO", "ELABORACION", "ENVASADO", "LISTO"]);
    const lineId = String((await q("select id::text as id from work_item_delivery_lines where work_item_id = $1::uuid and status = 'ACTIVA'", [env]))[0]!.id);
    const { cancelInternalDelivery } = await import("@/lib/planning/internal-deliveries-service");
    await cancelInternalDelivery(produccion as never, { kind: "PRODUCCION", id: lineId, reason: "corrección IT" } as never);
    await settle();
    expect(await estado(c.pedidoId)).toBe("EN_ENVASADO");
    expect(await product(c.product)).toMatchObject({ stage: "ENVASADO" });
    expect(await types(c.op)).toEqual(["RECIBIDO", "ELABORACION", "ENVASADO", "LISTO"]); // el estado ya notificado no baja ni reenvía
    await deliverEnv(env, null); // se vuelve a entregar: tampoco repite el aviso de «Listo»
    await settle();
    expect(await types(c.op)).toEqual(["RECIBIDO", "ELABORACION", "ENVASADO", "LISTO"]);
  });

  // ───────────────────────── Datos existentes: backfill y sin retroactivos ─────────────────────────
  it("backfill idempotente: corrige SOLO el estado escrito por una asignación, sin tocar entregas ni avisar; el SQL de auditoría lo identifica", async () => {
    const c = await mkChain("L");
    await assign(c, "ENVASADO_MASIVO");
    await settle();
    const base = await types(c.op);
    // Estado heredado del comportamiento anterior: la asignación a Envasado dejó el pedido EN_ENVASADO.
    await q("update production_pedidos set estado = 'EN_ENVASADO' where id = $1::uuid", [c.pedidoId]);
    await q("insert into production_pedido_status_events (pedido_id, from_estado, to_estado, actor_email, actor_sector, event) values ($1::uuid, 'EN_ELABORACION', 'EN_ENVASADO', 'legacy', 'PRODUCCION', 'WORK_ITEM_ASSIGNED')", [c.pedidoId]);
    // El Portal NO depende del estado guardado: ya dice Elaboración.
    expect(await product(c.product)).toMatchObject({ stage: "ELABORACION" });
    // Una entrega real intacta de OTRO pedido: el backfill no debe tocarla.
    const linesBefore = JSON.stringify(await q("select id, status, quantity from work_item_delivery_lines order by id"));
    const sqlDir = path.resolve(process.cwd(), "scripts/sql");
    const audit = readFileSync(path.join(sqlDir, "estados-productivos-auditoria.sql"), "utf8");
    const blockA = audit.split("-- ───────────── B)")[0]!.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
    const found = await q(blockA);
    expect(found.some((r) => r.op === c.op && r.escrito_por_asignacion === true)).toBe(true);
    for (const block of audit.split(/^-- ─+ [B-D]\)/m).slice(1)) await q(block.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n").replace(/^[^\n]*\n/, "")); // B, C, D corren (solo lectura)
    const backfill = readFileSync(path.join(sqlDir, "estados-productivos-backfill.sql"), "utf8");
    await pool.query(backfill);
    expect(await estado(c.pedidoId)).toBe("EN_ELABORACION");
    expect((await q("select event from production_pedido_status_events where pedido_id = $1::uuid and event = 'BACKFILL_ESTADOS_PRODUCTIVOS'", [c.pedidoId])).length).toBe(1);
    await pool.query(backfill); // idempotente
    expect((await q("select event from production_pedido_status_events where pedido_id = $1::uuid and event = 'BACKFILL_ESTADOS_PRODUCTIVOS'", [c.pedidoId])).length).toBe(1);
    expect(JSON.stringify(await q("select id, status, quantity from work_item_delivery_lines order by id"))).toBe(linesBefore);
    await settle();
    expect(await types(c.op)).toEqual(base); // sin avisos retroactivos
    // El resto de los pedidos con entrega real NO se corrigió (conservan su estado)
    expect(await estado((await q("select id::text as id from production_pedidos where op = $1", [`OP-EP-${RUN}-X`]))[0]!.id as string)).toBe("LISTO_PARA_ENTREGAR");
  });

  it("piloto nuevo sobre pedidos ya avanzados: baseline en silencio (ningún aviso retroactivo, ni de «Listo»/«Entregado»)", async () => {
    const { assignWorkItemDurable } = await import("@/lib/planning/work-assignment-service");
    const { sendElaboracionToEnvasadoDurable } = await import("@/lib/planning/circuit/elaboracion-handoff");
    const op = `OP-EP-${RUN}-Z`;
    const prod = `PROD Z ${RUN}`;
    const ped = await pedidos.create(produccion as never, { op, cliente: NAME_Z, producto: prod, q: 50, portalClientId: Z.id } as never);
    const e = await assignWorkItemDurable({ sector: "ELABORACION", client: NAME_Z, product: prod, plannedQuantity: "50", unit: "un", branchOwner: "Cristian", productionPedidoId: ped.id, plannedDate: "2025-06-06", idempotencyKey: key("z") } as never, produccion as never, randomUUID());
    await sendElaboracionToEnvasadoDurable({ workItemId: e.item.id, destination: "ENVASADO_MASIVO", producedQuantity: "50", idempotencyKey: key("ze") } as never, elab as never);
    const env = String((await q("select id::text as id from work_items where production_pedido_id = $1::uuid and sector = 'ENVASADO_MASIVO'", [ped.id]))[0]!.id);
    await q("update work_items set finished_qty = '50' where id = $1::uuid", [env]);
    await deliverEnv(env, null);
    expect(await product(prod, Z.id)).toMatchObject({ stage: "LISTO" });
    await (await push()).setClientPilot(direccion, Z.id, true);
    await settle();
    expect(await types(op, Z.id)).toEqual([]); // nada retroactivo
    await pedidos.update(produccion as never, ped.id, { op, cliente: NAME_Z, producto: prod, q: 50, estado: "ENTREGADO" } as never);
    await settle();
    expect(await types(op, Z.id)).toEqual(["ENTREGADO"]); // y desde el baseline sí avisa la transición real
  });

  // ───────────────────────── Caso real PIELLE (estado persistido ADELANTADO por la asignación) ─────────────────────────
  it("PIELLE · SERUM AH+NIA+PDRN · 6.000 u · Envasado Premium: GENUS OS (lectura derivada) y Portal dicen lo mismo en los 5 pasos, sin avisos retroactivos ni escrituras", async () => {
    const adm = await import("@/lib/portal/admin-service");
    const NAME_P = `PIELLE ${RUN}`;
    const cl = await adm.createClient(produccion, { displayName: NAME_P, aliases: [NAME_P], emails: [] });
    await (await push()).setClientPilot(direccion, cl.id, true);
    const op = `OP-EP-${RUN}-PIELLE`;
    const prod = "SERUM AH+NIA+PDRN";
    const ped = await pedidos.create(produccion as never, { op, cliente: NAME_P, producto: prod, q: 6000, portalClientId: cl.id } as never);
    await settle();
    const { assignWorkItemDurable } = await import("@/lib/planning/work-assignment-service");
    const e = await assignWorkItemDurable({ sector: "ELABORACION", client: NAME_P, product: prod, plannedQuantity: "6000", unit: "un", branchOwner: "Cristian", productionPedidoId: ped.id, plannedDate: "2025-06-06", idempotencyKey: key("pe") } as never, produccion as never, randomUUID());
    await settle();
    const v = await assignWorkItemDurable({ sector: "ENVASADO_PREMIUM", client: NAME_P, product: prod, plannedQuantity: "6000", unit: "un", line: "Línea 1", productionPedidoId: ped.id, plannedDate: "2025-06-07", idempotencyKey: key("pv") } as never, produccion as never, randomUUID());
    const envId = v.item.id as string;
    // Dato heredado: la asignación (código anterior) dejó el pedido en EN_ENVASADO sin que Elaboración entregara.
    await q("update production_pedidos set estado = 'EN_ENVASADO' where id = $1::uuid", [ped.id]);
    const genus = async () => String((await pedidos.list(produccion as never, { op })).items.find((i) => i.id === ped.id)!.estado);
    const persisted = async () => estado(ped.id);
    const portal = async () => (await product(prod, cl.id));
    const counts = async () => (await q("select (select count(*) from portal_push_outbox)::int as outbox, (select count(*) from portal_notifications)::int as portal_n, (select count(*) from os_notifications)::int as os_n, (select count(*) from portal_push_deliveries)::int as deliveries"))[0]!;
    const outboxTypes = async () => types(op, cl.id);

    // (1) Antes de que Elaboración entregue: EN ELABORACIÓN en GENUS OS y en el Portal; el valor guardado NO se reescribe.
    const before = await counts();
    const typesBefore = await outboxTypes();
    expect(await persisted()).toBe("EN_ENVASADO");
    expect(await genus()).toBe("EN_ELABORACION");
    expect(await portal()).toMatchObject({ stage: "ELABORACION", commercial: { id: 3 } });
    const listed = (await pedidos.list(produccion as never, { op, estado: "EN ELABORACION" })).items.find((i) => i.id === ped.id)!; // filtro por estado REAL
    expect(listed).toMatchObject({ estado: "EN_ELABORACION", estadoPersistido: "EN_ENVASADO" });
    expect((await pedidos.list(produccion as never, { op, estado: "EN_ENVASADO" })).items.find((i) => i.id === ped.id)).toBeUndefined();
    // Recargar / guardar el formulario con el estado mostrado / worker: ni escribe lo guardado ni avisa.
    for (let i = 0; i < 3; i++) await (await data()).loadPortalOverview(cl.id);
    await pedidos.update(produccion as never, ped.id, { op, cliente: NAME_P, producto: prod, q: 6000, estado: "EN_ELABORACION", portalClientId: cl.id } as never);
    await Promise.all([worker(), worker()]);
    expect(await persisted()).toBe("EN_ENVASADO");
    // Indicadores (Dashboard) leen el estado REAL, no el guardado.
    expect((await (await import("@/lib/dashboard/data-source")).loadDashboardData()).rows.pedidos.find((p) => p.id === ped.id)?.estado).toBe("EN_ELABORACION");
    expect(await counts()).toEqual(before);
    expect(await outboxTypes()).toEqual(typesBefore);

    // (2) Elaboración entrega a Envasado Premium: EN ENVASADO (único aviso «envasado»).
    await (await import("@/lib/planning/circuit/elaboracion-handoff")).sendElaboracionToEnvasadoDurable({ workItemId: e.item.id, destination: "ENVASADO_PREMIUM", producedQuantity: "6000", idempotencyKey: key("pe2") } as never, elab as never);
    await settle();
    expect(await genus()).toBe("EN_ENVASADO");
    expect(await portal()).toMatchObject({ stage: "ENVASADO", commercial: { id: 4 } });
    expect(await outboxTypes()).toEqual(["RECIBIDO", "ELABORACION", "ENVASADO"]);

    // (3) Envasado entrega a Codificado (traspaso real): EN CODIFICADO internamente; el Portal sigue «En envasado».
    await q("update work_items set finished_qty = '6000', packaging_total_units = 6000, packaging_lote = 'L-PIELLE' where id = $1::uuid", [envId]);
    const { transferToCodificadoDurable } = await import("@/lib/planning/codificado-transfer-service");
    await transferToCodificadoDurable({ workItemId: envId, quantity: 6000, finishedQty: 6000, packingGroups: B100(60), idempotencyKey: randomUUID() } as never, premium as never);
    await settle();
    expect(await genus()).toBe("EN_CODIFICADO");
    expect(await portal()).toMatchObject({ stage: "ENVASADO", substage: "FINALIZACION", commercial: { id: 4, label: "En envasado" } });
    expect(await outboxTypes()).toEqual(["RECIBIDO", "ELABORACION", "ENVASADO"]);
    // Simula también el dato heredado «LISTO PARA ENTREGAR» sin entrega final: la lectura sigue mostrando EN CODIFICADO.
    await q("update production_pedidos set estado = 'LISTO_PARA_ENTREGAR' where id = $1::uuid", [ped.id]);
    expect(await genus()).toBe("EN_CODIFICADO");
    await q("update production_pedidos set estado = 'EN_CODIFICADO' where id = $1::uuid", [ped.id]);

    // (4) El último sector (Codificado) entrega TODO: LISTO PARA ENTREGAR.
    const child = String((await q("select id::text as id from work_items where parent_work_item_id = $1::uuid", [envId]))[0]!.id);
    const { deliverFromCodificadoDurable } = await import("@/lib/planning/codificado-handoff-service");
    await deliverFromCodificadoDurable({ workItemId: child, deliverQuantity: null, idempotencyKey: key("pcod") } as never, codificado as never);
    await settle();
    expect(await genus()).toBe("LISTO_PARA_ENTREGAR");
    expect(await portal()).toMatchObject({ stage: "LISTO", commercial: { id: 5 }, quantities: { requested: 6000, available: 6000, pending: 0, delivered: 0 } });
    expect(await outboxTypes()).toEqual(["RECIBIDO", "ELABORACION", "ENVASADO", "LISTO"]);

    // (5) Entrega efectiva al cliente (Producción): ENTREGADO.
    await pedidos.update(produccion as never, ped.id, { op, cliente: NAME_P, producto: prod, q: 6000, estado: "ENTREGADO", portalClientId: cl.id } as never);
    await settle();
    expect(await genus()).toBe("ENTREGADO");
    expect(await persisted()).toBe("ENTREGADO");
    expect(await portal()).toMatchObject({ stage: "ENTREGADO", commercial: { id: 6 } });
    // Entregado = entrega real persistida del último sector (Codificado), sin contar el traspaso interno Envasado→Codificado.
    const finalQty = Number((await q("select coalesce(sum(l.quantity), 0)::float8 as s from work_item_delivery_lines l where l.work_item_id = $1::uuid and l.status = 'ACTIVA'", [child]))[0]!.s);
    expect(await portal()).toMatchObject({ quantities: { requested: 6000, delivered: finalQty, pending: 0 } });
    expect(await outboxTypes()).toEqual(["RECIBIDO", "ELABORACION", "ENVASADO", "LISTO", "ENTREGADO"]);
  });

  it("el estado mostrado en Producción coincide con el del Portal para TODOS los pedidos del cliente de prueba, aun con estados guardados adelantados (sin SQL manual)", async () => {
    const ov = (await (await data()).loadPortalOverview(A.id)).overview;
    const ids = (await q("select id::text as id from production_pedidos where cliente = $1 and deleted_at is null", [NAME_A])).map((r) => String(r.id));
    // Adelanta a propósito el estado guardado de pedidos que siguen en Elaboración/Envasado (dato heredado).
    await q("update production_pedidos set estado = 'LISTO_PARA_ENTREGAR' where id = any($1::uuid[]) and estado in ('EN_ELABORACION','EN_ENVASADO')", [ids]);
    const portalId: Record<string, number> = { INGRESO: 2, EN_ELABORACION: 3, EN_ENVASADO: 4, EN_CODIFICADO: 4, LISTO_PARA_ENTREGAR: 5, ENTREGADO: 6 };
    const before = (await q("select count(*)::int as n from portal_push_outbox"))[0]!.n;
    const items = (await pedidos.list(produccion as never, { cliente: NAME_A })).items.filter((i) => ids.includes(i.id));
    let compared = 0;
    for (const i of items) {
      const p = ov.products.find((x) => x.orderRef === i.op && x.product === i.producto);
      if (!p || p.commercial.id < 3) continue;
      compared++;
      expect(portalId[String(i.estado)], `${i.op}: GENUS OS ${i.estado} vs Portal ${p.commercial.label}`).toBe(p.commercial.id);
    }
    expect(compared).toBeGreaterThan(5);
    await settle();
    expect((await q("select count(*)::int as n from portal_push_outbox"))[0]!.n).toBe(before); // corregir lo mostrado NO avisa
  });

  // ───────────── Entregas PARCIALES al cliente (0102): disponible para retirar, LISTO → ENTREGADO, sin push duplicado ─────────────
  describe("Entregas parciales al cliente (caso 26492 sintético)", () => {
    let c!: Chain;
    const reg = async (quantity: number, k = key("cd"), at = "2026-11-30T15:00:00Z") => (await import("@/lib/production-pedidos/client-deliveries")).registerClientDelivery(produccion as never, { pedidoId: c.pedidoId, quantity, deliveredAt: at, idempotencyKey: k });
    const outboxCount = async () => Number((await q("select count(*)::int as n from portal_push_outbox"))[0]!.n);

    it("pedido de 500 terminado (listo): se avisa «LISTO» una sola vez; recargar/desplegar no emite nada", async () => {
      c = await mkChain("CD");
      const env = await assign(c, "ENVASADO_MASIVO");
      await sendToEnvasado(c);
      await settle();
      await q("update work_items set finished_qty = '500' where id = $1::uuid", [env]);
      await deliverEnv(env, null);
      await settle();
      expect(await types(c.op)).toEqual(["RECIBIDO", "ELABORACION", "ENVASADO", "LISTO"]);
      const before = await outboxCount();
      await (await data()).loadPortalOverview(A.id);
      await settle();
      await settle();
      expect(await outboxCount()).toBe(before);
      expect(await product(c.product)).toMatchObject({ stage: "LISTO", quantities: { requested: 500, delivered: 0, available: 500, pending: 0 } });
    });

    it("entrega parcial al cliente (300): sigue LISTO con disponible 200, NO reenvía «listo» ni marca ENTREGADO; el historial conserva fecha y cantidad", async () => {
      const k = key("cd-idem");
      const r = await reg(300, k);
      expect(r.duplicate).toBe(false);
      expect((await reg(300, k)).duplicate).toBe(true); // idempotente: no duplica
      await settle();
      expect(await types(c.op)).toEqual(["RECIBIDO", "ELABORACION", "ENVASADO", "LISTO"]);
      expect(await estado(c.pedidoId)).not.toBe("ENTREGADO");
      const p = await product(c.product);
      expect(p).toMatchObject({ stage: "LISTO", commercial: { id: 5 }, quantities: { requested: 500, delivered: 300, available: 200, pending: 0 } });
      expect(p.deliveries.map((d) => [d.quantity, d.deliveredAt.slice(0, 10)])).toEqual([[300, "2026-11-30"]]);
      expect((await pedidos.list(produccion as never, { op: c.op })).items[0]!.estado).toBe("LISTO_PARA_ENTREGAR");
    });

    it("rechaza una entrega que supera lo disponible y cantidades/fechas inválidas", async () => {
      await expect(reg(201)).rejects.toThrow(/supera lo disponible/);
      await expect(reg(0)).rejects.toThrow();
      await expect(reg(5, key("x"), "no-es-fecha")).rejects.toThrow();
      const { registerClientDelivery } = await import("@/lib/production-pedidos/client-deliveries");
      await expect(registerClientDelivery({ email: "x@y.z", sector: "ELABORACION" } as never, { pedidoId: c.pedidoId, quantity: 1, deliveredAt: "2026-11-30T15:00:00Z" })).rejects.toThrow();
    });

    it("concurrencia: dos retiros simultáneos de 150 sobre 200 disponibles => solo uno entra", async () => {
      const out = await Promise.allSettled([reg(150), reg(150)]);
      expect(out.filter((o) => o.status === "fulfilled")).toHaveLength(1);
      expect((await product(c.product)).quantities).toMatchObject({ delivered: 450, available: 50 });
    });

    it("anular una entrega devuelve lo disponible; sin avisos", async () => {
      const { listClientDeliveries, voidClientDelivery } = await import("@/lib/production-pedidos/client-deliveries");
      const list = (await listClientDeliveries(produccion as never, c.pedidoId)).items;
      const big = list.find((i) => i.quantity === 150)!;
      await voidClientDelivery(produccion as never, big.id, "error de carga");
      await settle();
      expect((await product(c.product)).quantities).toMatchObject({ delivered: 300, available: 200 });
      expect(await types(c.op)).toEqual(["RECIBIDO", "ELABORACION", "ENVASADO", "LISTO"]);
    });

    it("el cliente retira lo restante (200) => ENTREGADO con UN solo push; ya no hay disponible", async () => {
      await reg(200, key("cd-last"), "2026-12-02T15:00:00Z");
      await settle();
      await settle();
      expect(await types(c.op)).toEqual(["RECIBIDO", "ELABORACION", "ENVASADO", "LISTO", "ENTREGADO"]);
      expect(await product(c.product)).toMatchObject({ stage: "ENTREGADO", commercial: { id: 6 }, quantities: { delivered: 500, available: 0, pending: 0 } });
      expect((await pedidos.list(produccion as never, { op: c.op })).items[0]!.estado).toBe("ENTREGADO");
      expect((await product(c.product)).deliveries).toHaveLength(2);
      await expect(reg(1)).rejects.toThrow(/supera lo disponible/);
    });
  });

  it("10 · GENUS OS y Portal coherentes; Administración y Producción acceden al detalle del piloto (validaciones administrativas)", async () => {
    const s = await push();
    for (const staff of [produccion, administracion]) expect((await s.pushAdminOverview(staff)).settings.globalSendEnabled).toBe(false);
    const ov = (await (await data()).loadPortalOverview(A.id)).overview;
    const rows = (await pedidos.list(produccion as never, { cliente: NAME_A })).items.map((i) => ({ op: i.op, producto: i.producto, estado: i.estado })); // estado REAL mostrado en GENUS OS
    const expected: Record<string, number[]> = { ENTREGADO: [6], LISTO_PARA_ENTREGAR: [5], EN_ENVASADO: [4], EN_CODIFICADO: [4], EN_ELABORACION: [3] };
    let compared = 0;
    for (const r of rows) {
      const p = ov.products.find((x) => x.orderRef === r.op && x.product === r.producto);
      const ok = expected[String(r.estado)];
      if (!p || !ok) continue;
      compared++;
      expect(ok, `${r.op} ${r.producto}: estado GENUS OS ${r.estado} vs Portal ${p.commercial.label}`).toContain(p.commercial.id);
    }
    expect(compared).toBeGreaterThan(5);
  });

  // ───────────────────────── Reabrir pedido cerrado por error + regularizar unidades (26492) ─────────────────────────
  it("26492 · cerrado ENTREGADO con finalizado 2.640 de 5.000 → reabrir (idempotente/concurrente) → regularizar +2.360 → LISTO 5.000/2.640/2.360/0 → retirar 2.360 → ENTREGADO; sin avisos retroactivos", async () => {
    const cl = await import("@/lib/production-pedidos/client-deliveries");
    const c = await mkChain("REG", { qty: "5000" });
    const env = await assign(c, "ENVASADO_MASIVO", "2640");
    await sendToEnvasado(c, "2640");
    await q("update work_items set finished_qty = '2640' where id = $1::uuid", [env]);
    await deliverEnv(env, null); // finalizado productivo 2.640 (todo lo que registró el sistema)
    await settle();
    // Cierre incorrecto como ENTREGADO por Producción.
    await pedidos.update(produccion as never, c.pedidoId, { op: c.op, cliente: NAME_A, producto: c.product, q: 5000, estado: "ENTREGADO", confirmClosureWithShortfall: true, closureReason: "test: cierre incorrecto reproducido" } as never);
    await settle();
    expect((await product(c.product)).quantities).toMatchObject({ requested: 5000, delivered: 2640, available: 0, pending: 0 });
    const finalQty = Number((await q("select coalesce(sum(quantity),0)::float8 as s from work_item_delivery_lines where work_item_id = $1::uuid and status = 'ACTIVA'", [env]))[0]!.s);
    expect(finalQty).toBe(2640);
    const typesBefore = await types(c.op);
    const counts = async () => (await q("select (select count(*) from portal_push_outbox)::int as outbox, (select count(*) from portal_notifications)::int as portal_n, (select count(*) from os_notifications)::int as os_n")) [0]!;
    const before = await counts();
    const stock = async () => (await q("select count(*)::int as n, coalesce(sum(stock_qty),0)::float8 as s from inv_mp_stock").catch(() => [{ n: 0, s: 0 }]))[0];
    const stockBefore = await stock();
    // El historial YA muestra lo que reconoce (sin «no hay entregas»): derivado, solo lectura.
    const pre = await cl.listClientDeliveries(produccion as never, c.pedidoId);
    expect(pre.closed).toBe(true);
    expect(pre.items.map((i) => [i.quantity, i.derived])).toEqual([[2640, true]]);
    // Permisos y motivo obligatorio.
    await expect(cl.reopenPedido(elab as never, { pedidoId: c.pedidoId, reason: "x" })).rejects.toThrow();
    await expect(cl.reopenPedido(produccion as never, { pedidoId: c.pedidoId, reason: " " })).rejects.toThrow(/motivo/i);
    // Reabrir dos veces en paralelo: una sola reapertura, una sola entrega histórica.
    const [r1, r2] = await Promise.all([cl.reopenPedido(produccion as never, { pedidoId: c.pedidoId, reason: "Cerrado por error" }), cl.reopenPedido(direccion as never, { pedidoId: c.pedidoId, reason: "Cerrado por error" })]);
    expect([r1.reopened, r2.reopened].filter(Boolean)).toHaveLength(1);
    expect((await cl.reopenPedido(produccion as never, { pedidoId: c.pedidoId, reason: "otra vez" })).reopened).toBe(false);
    const hist = await q("select quantity::float8 as quantity, origin, source_key, delivered_at from production_pedido_client_deliveries where production_pedido_id = $1::uuid and voided_at is null", [c.pedidoId]);
    expect(hist).toHaveLength(1);
    expect(hist[0]).toMatchObject({ quantity: 2640, origin: "historico" });
    expect(await estado(c.pedidoId)).not.toBe("ENTREGADO");
    expect((await product(c.product)).quantities).toMatchObject({ requested: 5000, delivered: 2640, available: 0, pending: 2360 });
    // La validación de disponible sigue: no se puede entregar lo no fabricado.
    await expect(cl.registerClientDelivery(produccion as never, { pedidoId: c.pedidoId, quantity: 100, deliveredAt: new Date().toISOString() })).rejects.toThrow(/disponible/i);
    // Regularización: tope, motivo, idempotencia y anulación.
    await expect(cl.registerProductionAdjustment(produccion as never, { pedidoId: c.pedidoId, quantity: 2361, reason: "x" })).rejects.toThrow(/supera/i);
    await expect(cl.registerProductionAdjustment(produccion as never, { pedidoId: c.pedidoId, quantity: 10, reason: "" })).rejects.toThrow(/motivo/i);
    const k = `adj-${RUN}`;
    const a1 = await cl.registerProductionAdjustment(produccion as never, { pedidoId: c.pedidoId, quantity: 2360, reason: "Fabricadas listas para retirar", idempotencyKey: k });
    expect((await cl.registerProductionAdjustment(produccion as never, { pedidoId: c.pedidoId, quantity: 2360, reason: "Fabricadas listas para retirar", idempotencyKey: k })).duplicate).toBe(true);
    expect(await estado(c.pedidoId)).not.toBe("ENTREGADO");
    let p = await product(c.product);
    expect(p).toMatchObject({ stage: "LISTO", commercial: { id: 5 }, quantities: { requested: 5000, delivered: 2640, available: 2360, pending: 0 } });
    expect(p.deliveries.map((d) => d.quantity)).toEqual([2640]); // historial unificado (histórica), sin las 2.360 como entregadas
    expect((await cl.listClientDeliveries(produccion as never, c.pedidoId)).items.map((i) => [i.quantity, i.origin])).toEqual([[2640, "historico"]]);
    expect(String((await pedidos.list(produccion as never, { op: c.op })).items.find((i) => i.id === c.pedidoId)!.estado)).toBe("LISTO_PARA_ENTREGAR"); // GENUS OS = Portal
    // Anular la regularización vuelve a 0 disponible / 2.360 pendientes; re-regularizar.
    await cl.voidProductionAdjustment(produccion as never, a1.record.id, "Error de carga");
    expect((await product(c.product)).quantities).toMatchObject({ available: 0, pending: 2360 });
    await cl.registerProductionAdjustment(produccion as never, { pedidoId: c.pedidoId, quantity: 2360, reason: "Fabricadas listas para retirar" });
    // El cliente retira 2.360 (más de lo disponible se rechaza) → ENTREGADO.
    await expect(cl.registerClientDelivery(produccion as never, { pedidoId: c.pedidoId, quantity: 2361, deliveredAt: new Date().toISOString() })).rejects.toThrow(/disponible/i);
    await cl.registerClientDelivery(produccion as never, { pedidoId: c.pedidoId, quantity: 2360, deliveredAt: new Date().toISOString() });
    p = await product(c.product);
    expect(p).toMatchObject({ stage: "ENTREGADO", commercial: { id: 6 }, quantities: { delivered: 5000, available: 0, pending: 0 } });
    expect(p.deliveries.map((d) => d.quantity).sort((x, y) => (x ?? 0) - (y ?? 0))).toEqual([2360, 2640]);
    // Auditoría, sin tocar stock/cantidades/fechas, sin avisos retroactivos por reabrir/regularizar.
    const ev = (await q("select event from production_pedido_status_events where pedido_id = $1::uuid and event in ('PEDIDO_REABIERTO','PRODUCCION_REGULARIZADA','REGULARIZACION_ANULADA') order by created_at", [c.pedidoId])).map((r) => r.event);
    expect(ev).toEqual(["PEDIDO_REABIERTO", "PRODUCCION_REGULARIZADA", "REGULARIZACION_ANULADA", "PRODUCCION_REGULARIZADA"]);
    expect(Number((await q("select q::float8 as q from production_pedidos where id = $1::uuid", [c.pedidoId]))[0]!.q)).toBe(5000);
    expect(await stock()).toEqual(stockBefore);
    expect(Number((await q("select coalesce(sum(quantity),0)::float8 as s from work_item_delivery_lines where work_item_id = $1::uuid and status = 'ACTIVA'", [env]))[0]!.s)).toBe(finalQty);
    await settle();
    const newTypes = (await types(c.op)).filter((t) => !typesBefore.includes(t));
    expect(newTypes).toEqual([]); // ya estaba notificado «entregado»: no baja ni se reenvía; «listo» no es retroactivo
    void before; void counts;
  }, 180_000);

  it("reabrir/regularizar con estado ya notificado BAJO: cero avisos (outbox/notificaciones sin cambios); la entrega del resto emite un solo ENTREGADO", async () => {
    const cl = await import("@/lib/production-pedidos/client-deliveries");
    const c = await mkChain("REG2", { qty: "5000" });
    const env = await assign(c, "ENVASADO_MASIVO", "2640");
    await sendToEnvasado(c, "2640");
    await q("update work_items set finished_qty = '2640' where id = $1::uuid", [env]);
    await deliverEnv(env, null);
    await settle();
    // Cierre incorrecto SIN que el worker lo procese todavía, y estado ya notificado bajo (envasado).
    await pedidos.update(produccion as never, c.pedidoId, { op: c.op, cliente: NAME_A, producto: c.product, q: 5000, estado: "ENTREGADO", confirmClosureWithShortfall: true, closureReason: "test: cierre incorrecto reproducido" } as never);
    await q("update portal_push_order_state set last_rank = 4 where client_id = $1::uuid and order_ref = $2", [A.id, c.op]);
    await q("delete from portal_push_outbox where client_id = $1::uuid and order_ref = $2 and event_type in ('LISTO','ENTREGADO')", [A.id, c.op]);
    const snap = async () => ({ types: await types(c.op), n: (await q("select (select count(*) from portal_push_outbox)::int as o, (select count(*) from portal_notifications)::int as p, (select count(*) from os_notifications)::int as s"))[0] });
    const before = await snap();
    await cl.reopenPedido(produccion as never, { pedidoId: c.pedidoId, reason: "Cerrado por error" });
    await cl.registerProductionAdjustment(produccion as never, { pedidoId: c.pedidoId, quantity: 2360, reason: "Fabricadas listas" });
    await Promise.all([settle(), settle()]);
    expect(await snap()).toEqual(before);
    expect(Number((await q("select last_rank from portal_push_order_state where client_id = $1::uuid and order_ref = $2", [A.id, c.op]))[0]!.last_rank)).toBe(5);
    await cl.registerClientDelivery(produccion as never, { pedidoId: c.pedidoId, quantity: 2360, deliveredAt: new Date().toISOString() });
    await settle();
    await settle();
    expect((await types(c.op)).filter((t) => t === "ENTREGADO")).toHaveLength(1);
    expect((await types(c.op)).filter((t) => t === "LISTO")).toHaveLength(0);
  }, 180_000);
});
