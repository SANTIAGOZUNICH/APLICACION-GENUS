/**
 * CIRCUITO COMPLETO «de punta a punta» contra un Postgres DESCARTABLE real, con los SERVICIOS REALES de GENUS OS: creación del pedido →
 * asignación → Elaboración → Envasado → entregas finales (parciales) → Listo → entrega al cliente → Entregado, más los desvíos del circuito
 * (merma, excedente, reprogramación, Rehacer, reapertura + regularización, operaciones concurrentes, transición por fecha con reloj inyectado).
 *
 * En CADA paso verifica que GENUS OS (`production_pedidos.estado` real = resolver derivado) y el Portal de Clientes (`loadPortalOverview`) digan lo
 * mismo, que el push (outbox) solo salga en la transición real (sin duplicados ni retroactivos) y que leer/reabrir/regularizar no avise ni mueva stock.
 *
 * Datos de regresión: las FORMAS de los casos reales 26492 (cerrado 2.640 de 5.000), 26422 (6.000/6.000), 26396 (2.905 de 3.000), 26295
 * (1.000 + 967 de 2.000, dos lotes) y 26589 PIELLE (Envasado Premium asignado por 260 sobre un pedido de 6.000) viven en la tabla `CASES`
 * como CANTIDADES; ningún estado ni resultado está hardcodeado a un id: los esperados salen de las cantidades. Se SALTA sin base local marcada.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const direccion = { email: "it-cc-direccion@laboratoriogenus.com.ar", sector: "DIRECCION", displayName: "IT Dirección" };
const produccion = { email: "it-cc-prod@laboratoriogenus.com.ar", sector: "PRODUCCION", displayName: "IT Producción" };
const elab = { email: "it-cc-elab@laboratoriogenus.com.ar", sector: "ELABORACION", displayName: "IT Elaboración" };
const envasado = { email: "it-cc-env@laboratoriogenus.com.ar", sector: "ENVASADO_MASIVO", displayName: "IT Envasado" };
const RUN = randomUUID().slice(0, 5).toUpperCase();
const PAST = "2025-06-06"; // fecha programada ya cumplida (Elaboración «en curso» por fecha)

/** Formas (cantidades) de los casos reales que sirven de regresión. Ningún id real se usa para decidir un resultado. */
const CASES = {
  cerradoIncompleto: { label: "26492", requested: 5000, produced: 2640 },
  completo: { label: "26422", requested: 6000, produced: 6000 },
  mermaMenor: { label: "26396", requested: 3000, produced: 2905 },
  dosLotesParciales: { label: "26295", requested: 2000, lots: [1000, 1000], partials: [1000, 967] },
  premiumSobrePedido: { label: "26589", requested: 6000, assigned: 260 },
} as const;

// Estado de GENUS OS → etapa del Portal (misma lectura, dos pantallas).
const PORTAL_STAGE_OF: Record<string, string> = { INGRESO: "ELABORACION", EN_ELABORACION: "ELABORACION", EN_ENVASADO: "ENVASADO", EN_CODIFICADO: "ENVASADO", LISTO_PARA_ENTREGAR: "LISTO", ENTREGADO: "ENTREGADO" };
const RANK: Record<string, number> = { RECIBIDO: 1, ELABORACION: 3, ENVASADO: 4, LISTO: 5, ENTREGADO: 6 };

describe.skipIf(Boolean(PROBLEM))(`Circuito completo de punta a punta en Postgres real${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];
  let A = { id: "", name: `IT CC A ${RUN}` };
  let pedidos: ReturnType<typeof import("@/lib/production-pedidos/service").getProductionPedidosService>;
  const sender = vi.fn(async () => undefined);
  const deps = () => ({ sender, vapid: { publicKey: "k", privateKey: "k", subject: "mailto:x@y.z" } });
  const push = () => import("@/lib/portal/push/push-service");
  const data = () => import("@/lib/portal/data-service");
  const cdl = () => import("@/lib/production-pedidos/client-deliveries");
  let n = 0;
  const key = (t: string) => `cc-${RUN}-${t}-${++n}-${randomUUID().slice(0, 8)}`;
  const ops: Array<{ op: string; clientId: string }> = [];

  type Chain = { op: string; pedidoId: string; elabIds: string[]; product: string; clientId: string; clientName: string };
  const settle = async (now?: Date) => {
    await (await import("@/lib/portal/push/push-trigger")).flushPortalPushTriggers();
    await (await push()).runPushWorker({ ...deps(), ...(now ? { now } : {}) });
  };
  const outbox = async (c: { op: string; clientId: string }) => (await q("select event_type from portal_push_outbox where client_id = $1::uuid and order_ref = $2 order by created_at, id", [c.clientId, c.op])).map((r) => String(r.event_type)).filter((t) => t !== "LISTO_PARCIAL"); // avisos de ESTADO; el parcial listo es aparte
  const portal = async (c: Chain) => (await (await data()).loadPortalOverview(c.clientId)).overview.products.find((p) => p.product === c.product)!;
  const genusEstado = async (c: Chain) => String((await pedidos.list(produccion as never, { op: c.op })).items.find((i) => i.id === c.pedidoId)!.estado);
  const persisted = async (c: Chain) => String((await q("select estado from production_pedidos where id = $1::uuid", [c.pedidoId]))[0]!.estado ?? "∅");
  const counts = async () => (await q("select (select count(*) from portal_push_outbox)::int as outbox, (select count(*) from portal_notifications)::int as portal_n, (select count(*) from os_notifications)::int as os_n, (select count(*) from mp_stock_movements)::int as stock"))[0]!;

  /** GENUS OS y Portal dicen LO MISMO; devuelve la etapa común y las cantidades que ve el cliente. */
  async function same(c: Chain, expectStage: string, expectQty?: Record<string, number>) {
    const g = await genusEstado(c);
    const p = await portal(c);
    expect(PORTAL_STAGE_OF[g], `GENUS OS=${g} vs Portal=${p.stage}`).toBe(p.stage);
    expect(p.stage).toBe(expectStage);
    if (expectQty) expect(p.quantities).toMatchObject(expectQty);
    return p;
  }

  async function mkChain(label: string, o: { requested: number; elaboracion?: number[]; plannedDate?: string; client?: { id: string; name: string }; product?: string }): Promise<Chain> {
    const client = o.client ?? A;
    const op = `OP-CC-${RUN}-${label}`;
    const product = o.product ?? `PROD ${label} ${RUN}`;
    const ped = await pedidos.create(produccion as never, { op, cliente: client.name, producto: product, q: o.requested, portalClientId: client.id } as never);
    await settle(); // «Pedido recibido» se avisa antes de cualquier asignación
    const { assignWorkItemDurable } = await import("@/lib/planning/work-assignment-service");
    const elabIds: string[] = [];
    for (const lot of o.elaboracion ?? [o.requested]) {
      const r = await assignWorkItemDurable({ sector: "ELABORACION", client: client.name, product, plannedQuantity: String(lot), unit: "un", branchOwner: "Cristian", productionPedidoId: ped.id, plannedDate: o.plannedDate ?? PAST, idempotencyKey: key("el") } as never, produccion as never, randomUUID());
      elabIds.push(r.item.id as string);
    }
    ops.push({ op, clientId: client.id });
    await settle();
    return { op, pedidoId: ped.id, elabIds, product, clientId: client.id, clientName: client.name };
  }
  async function assignEnv(c: Chain, qty: number, sector: "ENVASADO_MASIVO" | "ENVASADO_PREMIUM" = "ENVASADO_MASIVO") {
    const { assignWorkItemDurable } = await import("@/lib/planning/work-assignment-service");
    const r = await assignWorkItemDurable({ sector, client: c.clientName, product: c.product, plannedQuantity: String(qty), unit: "un", line: "Línea 1", productionPedidoId: c.pedidoId, plannedDate: "2025-06-07", idempotencyKey: key("ev") } as never, produccion as never, randomUUID());
    return r.item.id as string;
  }
  const sendToEnvasado = async (elabId: string, qty: number, k = key("sd")) =>
    (await import("@/lib/planning/circuit/elaboracion-handoff")).sendElaboracionToEnvasadoDurable({ workItemId: elabId, destination: "ENVASADO_MASIVO", producedQuantity: String(qty), idempotencyKey: k } as never, elab as never);
  const deliverEnv = async (id: string, qty: number | null, k = key("dl")) =>
    (await import("@/lib/planning/work-item-progress-repository")).deliverWorkDurable({ workItemId: id, codigo: null, sourceSector: "ENVASADO_MASIVO", plannedDeliveryDate: null, actualDeliveredAt: new Date().toISOString(), remito: null, receivedBy: null, observations: null, partial: qty != null, deliverQuantity: qty, idempotencyKey: k } as never, envasado as never);
  // El sector informa lo REALMENTE producido/embalado: realizadas y total embalado (si no, la entrega tomaría lo asignado como objetivo).
  const finish = (id: string, qty: number) => q("update work_items set finished_qty = $2::text, packaging_total_units = $3::numeric where id = $1::uuid", [id, String(qty), qty]);
  const withdraw = async (c: Chain, quantity: number, k = key("cd"), confirmExcess = false) => (await cdl()).registerClientDelivery(produccion as never, { pedidoId: c.pedidoId, quantity, deliveredAt: new Date().toISOString(), idempotencyKey: k, confirmExcess });
  const closeAs = async (c: Chain, requested: number, extra: Record<string, unknown> = {}) =>
    pedidos.update(produccion as never, c.pedidoId, { op: c.op, cliente: c.clientName, producto: c.product, q: requested, estado: "ENTREGADO", portalClientId: c.clientId, ...extra } as never);

  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.GENUS_E2E_DATABASE_URL!;
    process.env.VITEST = "false";
    (process.env as Record<string, string | undefined>).NODE_ENV = "development";
    delete process.env.GENUS_FEATURE_MEMORY;
    process.env.PORTAL_AUTH_SECRET = "it-cc-secret-".padEnd(40, "x");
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
    const a = await (await import("@/lib/portal/admin-service")).createClient(produccion, { displayName: A.name, aliases: [A.name], emails: [] });
    A = { id: a.id, name: A.name };
    pedidos = (await import("@/lib/production-pedidos/service")).getProductionPedidosService();
    await (await push()).setClientPilot(direccion, A.id, true);
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
  });

  // ───────────────────────── 1 · pedido normal de punta a punta (forma del 26422: 6.000 de 6.000) ─────────────────────────
  it("1 · pedido normal: Recibido → Elaboración → Envasado → Listo → retiro total → Entregado; GENUS OS = Portal en cada paso y un solo aviso por transición", async () => {
    const { requested } = CASES.completo;
    const c = await mkChain("N", { requested });
    await same(c, "ELABORACION");
    expect(await genusEstado(c)).toBe("EN_ELABORACION");
    expect(await outbox(c)).toEqual(["RECIBIDO", "ELABORACION"]);
    const env = await assignEnv(c, requested);
    await q("update work_items set planned_date = '2025-07-01' where id = $1::uuid", [env]); // reprogramar Envasado no cambia nada
    await settle();
    await same(c, "ELABORACION"); // asignar/reprogramar NO es entregar
    expect(await outbox(c)).toEqual(["RECIBIDO", "ELABORACION"]);
    await sendToEnvasado(c.elabIds[0]!, requested);
    await settle();
    await same(c, "ENVASADO");
    expect(await genusEstado(c)).toBe("EN_ENVASADO");
    await finish(env, requested);
    await deliverEnv(env, null); // entrega final completa del último sector
    await settle();
    await same(c, "LISTO", { requested, available: requested, delivered: 0, pending: 0 });
    expect(await genusEstado(c)).toBe("LISTO_PARA_ENTREGAR");
    await withdraw(c, requested);
    await settle();
    await same(c, "ENTREGADO", { requested, delivered: requested, available: 0, pending: 0 });
    expect(await persisted(c)).not.toBe("EN_ELABORACION");
    expect(await outbox(c)).toEqual(["RECIBIDO", "ELABORACION", "ENVASADO", "LISTO", "ENTREGADO"]);
  }, 120_000);

  // ───────────────────────── 2 · múltiples lotes + entregas parciales + cierre con merma (forma del 26295) ─────────────────────────
  it("2 · dos lotes de Elaboración (avanza recién con TODOS), entregas finales parciales 1.000 + 967 de 2.000 y cierre CON MERMA (exige confirmación y motivo)", async () => {
    const k = CASES.dosLotesParciales;
    const c = await mkChain("L", { requested: k.requested, elaboracion: [...k.lots] });
    const env = await assignEnv(c, k.requested);
    await sendToEnvasado(c.elabIds[0]!, k.lots[0]);
    await settle();
    await same(c, "ELABORACION"); // falta el lote 2: no avanza
    expect(await outbox(c)).toEqual(["RECIBIDO", "ELABORACION"]);
    await sendToEnvasado(c.elabIds[1]!, k.lots[1]);
    await settle();
    await same(c, "ENVASADO");
    expect(await outbox(c)).toEqual(["RECIBIDO", "ELABORACION", "ENVASADO"]);
    const produced = k.partials[0] + k.partials[1];
    await finish(env, produced);
    for (const part of k.partials) await deliverEnv(env, part);
    await settle();
    // Lo que el último sector entregó queda DISPONIBLE; faltan unidades por fabricar → NO es listo.
    await same(c, "ENVASADO", { requested: k.requested, available: produced, delivered: 0, pending: k.requested - produced });
    expect(await outbox(c)).toEqual(["RECIBIDO", "ELABORACION", "ENVASADO"]);
    const base = { op: c.op, cliente: c.clientName, producto: c.product, q: k.requested, estado: "ENTREGADO", portalClientId: c.clientId };
    await expect(pedidos.update(produccion as never, c.pedidoId, base as never)).rejects.toThrow(/faltante|merma|confirm/i); // sin confirmar: rechazado
    await expect(pedidos.update(produccion as never, c.pedidoId, { ...base, confirmClosureWithShortfall: true } as never)).rejects.toThrow(/motivo/i);
    await closeAs(c, k.requested, { confirmClosureWithShortfall: true, closureReason: "merma de proceso autorizada" });
    await settle();
    await same(c, "ENTREGADO", { requested: k.requested, delivered: produced, pending: 0 }); // el faltante es diferencia de producción, no entrega pendiente
    const audit = await q("select motivo from production_pedido_status_events where pedido_id = $1::uuid and event = 'PEDIDO_CERRADO_CON_MERMA'", [c.pedidoId]);
    expect(audit).toHaveLength(1);
    expect(String(audit[0]!.motivo)).toContain(`merma ${k.requested - produced}`);
    expect(Number((await q("select q::float8 as q from production_pedidos where id = $1::uuid", [c.pedidoId]))[0]!.q)).toBe(k.requested); // la cantidad pedida no se toca
    expect(await outbox(c)).toEqual(["RECIBIDO", "ELABORACION", "ENVASADO", "ENTREGADO"]); // «listo» nunca fue cierto: no se inventa
  }, 120_000);

  // ───────────────────────── 3 · merma menor con retiros parciales al cliente (forma del 26396) ─────────────────────────
  it("3 · 2.905 de 3.000: el cliente retira lo disponible en dos partes y el cierre con merma lo deja ENTREGADO sin tocar lo entregado (D12: Listo con faltante visible)", async () => {
    const { requested, produced } = CASES.mermaMenor;
    const c = await mkChain("M", { requested });
    const env = await assignEnv(c, requested);
    await sendToEnvasado(c.elabIds[0]!, requested);
    await settle();
    await finish(env, produced);
    await deliverEnv(env, null);
    await settle();
    // D12 (decisión humana pendiente, docs/circuito-reglas-unicas.md): el trabajo de Envasado entregó TODO lo que produjo (2.905) → hoy el producto figura
    // «Listo» con lo faltante visible como pendiente; GENUS OS y Portal coinciden. Si Dirección decide que siga «En envasado», se cambia acá.
    await same(c, "LISTO", { requested, available: produced });
    await withdraw(c, 2000);
    await withdraw(c, produced - 2000);
    await settle();
    // Retirado todo lo disponible queda el faltante por fabricar: vuelve a «En envasado» (GENUS OS = Portal); el outbox no retrocede ni reenvía.
    const p = await same(c, "ENVASADO", { requested, delivered: produced, available: 0, pending: requested - produced });
    expect(p.deliveries.map((d) => d.quantity).sort((x, y) => (x ?? 0) - (y ?? 0))).toEqual([produced - 2000, 2000]);
    await closeAs(c, requested, { confirmClosureWithShortfall: true, closureReason: "merma menor" });
    await settle();
    await same(c, "ENTREGADO", { requested, delivered: produced, pending: 0 });
    expect((await outbox(c)).filter((t) => t === "ENTREGADO")).toHaveLength(1);
  }, 120_000);

  // ───────────────────────── 4 · excedente ─────────────────────────
  it("4 · excedente: se fabricaron más unidades que las pedidas → Listo con todo disponible (nunca pendiente negativo) y el cliente retira todo", async () => {
    const requested = 1000;
    const produced = 1035;
    const c = await mkChain("X", { requested });
    const env = await assignEnv(c, requested);
    await sendToEnvasado(c.elabIds[0]!, requested);
    await settle();
    await finish(env, produced);
    await deliverEnv(env, null);
    await settle();
    await same(c, "LISTO", { requested, available: produced, pending: 0 });
    await expect(withdraw(c, produced + 1)).rejects.toThrow(/disponible/i); // no se retira más de lo disponible
    // Superar lo solicitado exige confirmar el excedente (el límite es lo terminado y disponible).
    await expect(withdraw(c, produced)).rejects.toMatchObject({ code: "EXCESS_REQUIRES_CONFIRMATION" });
    await withdraw(c, produced, key("cd"), true);
    await settle();
    await same(c, "ENTREGADO", { delivered: produced, available: 0, pending: 0 });
    expect(await outbox(c)).toEqual(["RECIBIDO", "ELABORACION", "ENVASADO", "LISTO", "ENTREGADO"]);
  }, 120_000);

  // ───────────────────────── 5 · reprogramación y transición por fecha con reloj inyectado ─────────────────────────
  it("5 · fecha programada futura = «programado» (sin aviso); al llegar la fecha (reloj inyectado, 00:00 BA) pasa a elaboración con UN aviso; reprogramar no reenvía", async () => {
    const c = await mkChain("F", { requested: 800, plannedDate: "2039-12-02" });
    const real = async (now?: Date) => {
      const { resolvePedidoEstados } = await import("@/lib/production-pedidos/estado-real");
      const { getDb } = await import("@/lib/db/client");
      return (await resolvePedidoEstados(getDb() as never, [{ id: c.pedidoId, estado: "EN_ELABORACION" }], now)).get(c.pedidoId);
    };
    expect(await real()).toBe("INGRESO");
    expect(await outbox(c)).toEqual(["RECIBIDO"]);
    expect((await portal(c)).commercial).toMatchObject({ id: 2 }); // Pedido programado
    const atDate = new Date("2039-12-02T03:00:00Z");
    expect(await real(new Date("2039-12-02T02:59:00Z"))).toBe("INGRESO"); // 23:59 BA del día anterior
    expect(await real(atDate)).toBe("EN_ELABORACION");
    await settle(new Date("2039-12-02T02:59:00Z"));
    expect(await outbox(c)).toEqual(["RECIBIDO"]);
    await settle(atDate);
    await settle(new Date("2039-12-02T03:02:00Z"));
    expect(await outbox(c)).toEqual(["RECIBIDO", "ELABORACION"]);
    await q("update work_items set planned_date = '2039-12-09' where production_pedido_id = $1::uuid", [c.pedidoId]); // reprogramar a futuro
    expect(await real(atDate)).toBe("INGRESO"); // sin avance real vuelve a «programado»…
    await settle(atDate);
    await q("update work_items set planned_date = '2039-12-02' where production_pedido_id = $1::uuid", [c.pedidoId]); // …y al volver a la fecha no se reavisa
    await settle(new Date("2039-12-03T12:00:00Z"));
    expect(await outbox(c)).toEqual(["RECIBIDO", "ELABORACION"]);
  }, 120_000);

  // ───────────────────────── 6 · reproceso / Rehacer ─────────────────────────
  it("6 · Rehacer sobre Elaboración retrocede GENUS OS y Portal sin push; al volver a entregar a Envasado no se repite el aviso", async () => {
    const c = await mkChain("R", { requested: 500 });
    await sendToEnvasado(c.elabIds[0]!, 500);
    await settle();
    await same(c, "ENVASADO");
    const sent = await outbox(c);
    await (await import("@/lib/planning/work-item-progress-repository")).reworkWorkItemDurable(c.elabIds[0]!, { requestedBy: produccion.email, requestedBySector: "PRODUCCION", reason: "rehacer" });
    await settle();
    await same(c, "ELABORACION");
    expect(await genusEstado(c)).toBe("EN_ELABORACION");
    expect(await outbox(c)).toEqual(sent);
    await sendToEnvasado(c.elabIds[0]!, 500);
    await settle();
    await same(c, "ENVASADO");
    expect(await outbox(c)).toEqual(["RECIBIDO", "ELABORACION", "ENVASADO"]);
  }, 120_000);

  // ───────────────────────── 7 · reapertura + regularización (forma del 26492) ─────────────────────────
  it("7 · cerrado por error con 2.640 de 5.000 → reabrir (concurrente/idempotente) → regularizar → retirar el resto → Entregado; reabrir/regularizar NO avisa ni toca stock/cantidades", async () => {
    const { requested, produced } = CASES.cerradoIncompleto;
    const rest = requested - produced;
    const cl = await cdl();
    const c = await mkChain("G", { requested });
    const env = await assignEnv(c, produced);
    await sendToEnvasado(c.elabIds[0]!, produced);
    await finish(env, produced);
    await deliverEnv(env, null);
    await settle();
    await closeAs(c, requested, { confirmClosureWithShortfall: true, closureReason: "cierre incorrecto reproducido" });
    await settle();
    await same(c, "ENTREGADO", { requested, delivered: produced, pending: 0 });
    const typesBefore = await outbox(c);
    const before = await counts();
    const [r1, r2] = await Promise.all([cl.reopenPedido(produccion as never, { pedidoId: c.pedidoId, reason: "Cerrado por error" }), cl.reopenPedido(direccion as never, { pedidoId: c.pedidoId, reason: "Cerrado por error" })]);
    expect([r1.reopened, r2.reopened].filter(Boolean)).toHaveLength(1); // una sola reapertura (doble clic / dos usuarios)
    await same(c, "ENVASADO", { requested, delivered: produced, available: 0, pending: rest });
    await expect(withdraw(c, 1)).rejects.toThrow(/disponible/i); // lo no fabricado no se retira
    const k = key("adj");
    await cl.registerProductionAdjustment(produccion as never, { pedidoId: c.pedidoId, quantity: rest, reason: "Fabricadas listas para retirar", idempotencyKey: k });
    expect((await cl.registerProductionAdjustment(produccion as never, { pedidoId: c.pedidoId, quantity: rest, reason: "Fabricadas listas para retirar", idempotencyKey: k })).duplicate).toBe(true);
    await same(c, "LISTO", { requested, delivered: produced, available: rest, pending: 0 });
    expect(await genusEstado(c)).toBe("LISTO_PARA_ENTREGAR");
    await settle();
    await settle();
    expect(await outbox(c)).toEqual(typesBefore); // reabrir/regularizar no avisa «listo» retroactivo ni baja el estado ya notificado
    expect(await counts()).toEqual(before);
    await withdraw(c, rest);
    await settle();
    await same(c, "ENTREGADO", { delivered: requested, available: 0, pending: 0 });
    expect(await outbox(c)).toEqual(typesBefore); // ya estaba notificado «entregado»
    expect(Number((await q("select q::float8 as q from production_pedidos where id = $1::uuid", [c.pedidoId]))[0]!.q)).toBe(requested);
    expect((await counts()).stock).toBe(before.stock);
  }, 180_000);

  // ───────────────────────── 8 · concurrencia: doble clic / misma clave ─────────────────────────
  it("8 · doble clic y misma clave: entrega final, envío a Envasado y retiro del cliente se registran UNA vez; dos retiros que no entran juntos → gana uno", async () => {
    const requested = 400;
    const c = await mkChain("C", { requested });
    const env = await assignEnv(c, requested);
    const ks = key("send");
    await Promise.all([sendToEnvasado(c.elabIds[0]!, requested, ks), sendToEnvasado(c.elabIds[0]!, requested, ks)]);
    await settle();
    expect(await outbox(c)).toEqual(["RECIBIDO", "ELABORACION", "ENVASADO"]);
    await finish(env, requested);
    const kd = key("fin");
    const dl = await Promise.allSettled([deliverEnv(env, 250, kd), deliverEnv(env, 250, kd)]);
    expect(dl.filter((x) => x.status === "fulfilled")).toHaveLength(2); // el reintento con la misma clave es idempotente (no falla ni duplica)
    const lines = await q("select quantity::float8 as quantity from work_item_delivery_lines where work_item_id = $1::uuid and status = 'ACTIVA'", [env]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ quantity: 250 });
    await deliverEnv(env, null);
    await settle();
    await same(c, "LISTO", { requested, available: requested });
    const kc = key("cd");
    const [w1, w2] = await Promise.all([withdraw(c, 300, kc), withdraw(c, 300, kc)]);
    expect([w1.duplicate, w2.duplicate].filter(Boolean)).toHaveLength(1);
    const out = await Promise.allSettled([withdraw(c, 80), withdraw(c, 80)]); // sobran 100: solo entra uno de 80
    expect(out.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect((await portal(c)).quantities).toMatchObject({ requested, delivered: 380, available: 20 });
    await settle();
    await settle();
    expect((await q("select count(*)::int as n from (select 1 from portal_push_outbox group by client_id, order_key, event_type, product_key having count(*) > 1) d"))[0]!.n).toBe(0);
  }, 180_000);

  // ───────────────────────── 9 · Envasado Premium asignado por 260 sobre un pedido de 6.000 (forma del 26589 PIELLE) ─────────────────────────
  it("9 · Premium asignado por 260 sobre un pedido de 6.000: el Portal muestra lo PEDIDO (6.000) y lo pendiente real (5.740), no lo asignado", async () => {
    const { requested, assigned } = CASES.premiumSobrePedido;
    const c = await mkChain("P", { requested, product: "SERUM AH+NIA+PDRN" });
    const premium = await assignEnv(c, assigned, "ENVASADO_PREMIUM");
    await (await import("@/lib/planning/circuit/elaboracion-handoff")).sendElaboracionToEnvasadoDurable({ workItemId: c.elabIds[0]!, destination: "ENVASADO_PREMIUM", producedQuantity: String(requested), idempotencyKey: key("pr") } as never, elab as never);
    await settle();
    await same(c, "ENVASADO", { requested, delivered: 0, available: 0, pending: requested });
    await finish(premium, assigned);
    const { deliverWorkDurable } = await import("@/lib/planning/work-item-progress-repository");
    await deliverWorkDurable({ workItemId: premium, codigo: null, sourceSector: "ENVASADO_PREMIUM", plannedDeliveryDate: null, actualDeliveredAt: new Date().toISOString(), remito: null, receivedBy: null, observations: null, partial: false, deliverQuantity: null, idempotencyKey: key("dp") } as never, { email: "it-cc-prem@laboratoriogenus.com.ar", sector: "ENVASADO_PREMIUM", displayName: "IT Premium" } as never);
    await settle();
    // D12 (decisión humana pendiente): el único trabajo de Envasado asignado (260) entregó todo su objetivo → hoy «Listo» con 5.740 pendientes visibles
    // (el Portal muestra lo PEDIDO, no lo asignado). GENUS OS = Portal. Es el caso a revisar con Dirección antes de fijar el aviso «listo».
    await same(c, "LISTO", { requested, available: assigned, pending: requested - assigned });
    expect(await outbox(c)).toEqual(["RECIBIDO", "ELABORACION", "ENVASADO", "LISTO"]);
  }, 120_000);

  // ───────────────────────── 10 · sin notificaciones retroactivas ─────────────────────────
  it("10 · sin retroactivos: leer, reiniciar workers y reabrir NO emiten nada; un cliente que entra al piloto con pedidos ya avanzados no recibe avisos viejos; el outbox nunca retrocede ni duplica", async () => {
    // (a) lecturas y workers repetidos sobre todo lo anterior: cero cambios.
    const before = await counts();
    for (let i = 0; i < 3; i++) await (await data()).loadPortalOverview(A.id);
    await pedidos.list(produccion as never, {});
    await Promise.all([settle(), settle()]);
    expect(await counts()).toEqual(before);
    // (b) baseline: un cliente NUEVO con un pedido ya en «Listo» entra al piloto después → ningún aviso retroactivo.
    const adm = await import("@/lib/portal/admin-service");
    const nameZ = `IT CC Z ${RUN}`;
    const z = await adm.createClient(produccion, { displayName: nameZ, aliases: [nameZ], emails: [] });
    const c = await mkChain("Z", { requested: 300, client: { id: z.id, name: nameZ } });
    const env = await assignEnv(c, 300);
    await sendToEnvasado(c.elabIds[0]!, 300);
    await finish(env, 300);
    await deliverEnv(env, null);
    await same(c, "LISTO");
    await (await push()).setClientPilot(direccion, z.id, true); // baseline: desde acá, avances futuros avisan; lo anterior NO
    await settle();
    await settle();
    expect(await outbox(c)).toEqual([]);
    await withdraw(c, 300);
    await settle();
    expect(await outbox(c)).toEqual(["ENTREGADO"]); // solo la transición nueva
    // (c) invariantes globales de TODOS los pedidos del suite: sin duplicados y rangos no decrecientes.
    for (const o of ops) {
      const types = await outbox(o);
      expect(new Set(types).size, `duplicados en ${o.op}: ${types}`).toBe(types.length);
      const ranks = types.map((t) => RANK[t] ?? 0);
      expect(ranks, `retroceso en ${o.op}: ${types}`).toEqual([...ranks].sort((x, y) => x - y));
    }
    expect((await q("select count(*)::int as n from (select 1 from portal_push_outbox group by client_id, order_key, event_type, product_key having count(*) > 1) d"))[0]!.n).toBe(0);
  }, 180_000);
});
