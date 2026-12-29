/**
 * Circuito de entregas parciales Envasado → Codificado → Producción contra Postgres de PRUEBA (ejemplo obligatorio de 5.000 u.).
 * `GENUS_E2E_VITEST_FILES=src/integration/parciales-circuito.db.integration.test.ts npm run test:e2e:semanas-priorities-db`
 */
import { uniqueOaOffset } from "./unique-oa";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const RUN = Date.now().toString().slice(-6);
const CLIENT = `IT PC CLIENTE ${RUN}`;
const prod = { email: "it-pc-prod@laboratoriogenus.com.ar", sector: "PRODUCCION" as const, displayName: "IT Producción" };
const premium = { email: "it-pc-premium@laboratoriogenus.com.ar", sector: "ENVASADO_PREMIUM" as const, displayName: "IT Premium" };
const cod = { email: "it-pc-cod@laboratoriogenus.com.ar", sector: "CODIFICADO" as const, displayName: "IT Codificado" };

describe.skipIf(Boolean(PROBLEM))(`Circuito de parciales en Postgres real${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];

  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.GENUS_E2E_DATABASE_URL!;
    const { Pool, neonConfig } = await import("@neondatabase/serverless");
    neonConfig.webSocketConstructor = (await import("ws")).default as never;
    pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
    await assertMarkedDatabase(q);
    vi.resetModules();
  }, 60_000);
  afterAll(async () => {
    await pool?.end();
  });

  const newWork = async (qty = "5000") => {
    const { assignWorkItemDurable } = await import("@/lib/planning/work-assignment-service");
    const r = await assignWorkItemDurable(
      { sector: "ENVASADO_PREMIUM", client: CLIENT, product: `Serum ${RUN} ${randomUUID().slice(0, 6)}`, plannedQuantity: qty, unit: "un.", plannedDate: "2031-06-10", line: "Línea 1", orderNumber: `OA-2026-${String(800000 + uniqueOaOffset())}`, packagingLote: "IT-PC", notes: `IT-PC-${RUN}`, idempotencyKey: randomUUID() } as never,
      prod,
      randomUUID()
    );
    return r.item.id as string;
  };
  const transfer = async (id: string, quantity: number, over: Record<string, unknown> = {}) => {
    const { transferToCodificadoDurable } = await import("@/lib/planning/codificado-transfer-service");
    return transferToCodificadoDurable({ workItemId: id, quantity, idempotencyKey: randomUUID(), ...over } as never, premium);
  };
  const codDeliver = async (childId: string, deliverQuantity: number) => {
    const { deliverFromCodificadoDurable } = await import("@/lib/planning/codificado-handoff-service");
    return deliverFromCodificadoDurable({ workItemId: childId, deliverQuantity, partial: true, idempotencyKey: randomUUID() }, cod);
  };
  const item = async (id: string) =>
    (await q("select operational_status, planned_quantity, finished_qty, packaging_total_units, completed_at from work_items where id = $1", [id]))[0]!;

  it("5.000 pedidas: Codificado recibe 500, procesa 300, recibe más y termina en 5.500 sin usar nunca las 5.000 como recibido", async () => {
    const id = await newWork();
    const t1 = await transfer(id, 500);
    const child = t1.view.childId!;
    expect(Number((await item(child)).packaging_total_units)).toBe(500);
    expect(t1.view.summary.received).toBe(500);

    const d1 = await codDeliver(child, 300);
    expect(d1).toMatchObject({ complete: false, delivered: 300, pending: 200 });
    expect((await item(child)).operational_status).not.toBe("entregado");
    // No puede entregar más de lo recibido aunque el pedido sea de 5.000.
    await expect(codDeliver(child, 201)).rejects.toThrow(/recibidas/i);

    const t2 = await transfer(id, 2000);
    expect(t2.view.summary.received).toBe(2500);
    expect(Number((await item(child)).packaging_total_units)).toBe(2500);

    // Sobreproducción: 3.000 más exige declararla; sin confirmar no registra nada.
    await expect(transfer(id, 3000)).rejects.toThrow(/realiz|confirm/i);
    const t3 = await transfer(id, 3000, { confirmProduced: true });
    expect(t3.view.summary.received).toBe(5500);
    expect(t3.view.transfers.map((t) => t.quantity)).toEqual([500, 2000, 3000]);

    const parent = await item(id);
    expect(Number(parent.planned_quantity)).toBe(5000);
    expect(Number(parent.finished_qty)).toBe(5500);
    // Registrar parciales nunca finaliza el trabajo original.
    expect(parent.operational_status).not.toMatch(/completo|entregado/);
    expect(parent.completed_at).toBeNull();
    expect(Number((await item(child)).packaging_total_units)).toBe(5500);
  });

  it("entregar a Codificado exactamente lo asignado deja el trabajo abierto", async () => {
    const id = await newWork("1000");
    await transfer(id, 1000);
    expect((await item(id)).operational_status).not.toBe("completo");
    await transfer(id, 100, { confirmProduced: true });
    expect((await item(id)).operational_status).not.toBe("completo");
  });

  const svc = () => import("@/lib/planning/work-partials-service");
  const reg = async (actor: typeof premium | typeof cod, id: string, quantity: number, destination: "CODIFICADO" | "PRODUCCION", key: string = randomUUID(), confirmProduced = false) =>
    (await svc()).registerWorkPartial({ workItemId: id, quantity, destination, idempotencyKey: key, confirmProduced }, actor);

  it("vista única: recibido, procesado, pendiente e historial numerado; doble clic no duplica", async () => {
    const id = await newWork();
    const key = randomUUID();
    await reg(premium, id, 500, "CODIFICADO", key);
    const again = await reg(premium, id, 500, "CODIFICADO", key);
    expect(again.entries).toHaveLength(1);
    const child = String((await q("select id from work_items where parent_work_item_id = $1", [id]))[0]!.id);
    const v = await reg(cod, child, 300, "PRODUCCION");
    expect(v).toMatchObject({ requested: 5000, received: 500, produced: 300, delivered: 300, available: 200, closed: false });
    expect(v.entries.map((e) => [e.number, e.quantity, e.to])).toEqual([[1, 300, "PRODUCCION"]]);
  });

  it("anular o reducir un envío actualiza al receptor y no permite dejarlo por debajo de lo procesado", async () => {
    const id = await newWork();
    await reg(premium, id, 500, "CODIFICADO");
    const v = await reg(premium, id, 700, "CODIFICADO");
    const child = String((await q("select id from work_items where parent_work_item_id = $1", [id]))[0]!.id);
    await reg(cod, child, 600, "PRODUCCION");
    const { cancelInternalDelivery, editInternalDelivery } = await import("@/lib/planning/internal-deliveries-service");
    await expect(cancelInternalDelivery(prod, { kind: "CODIFICADO", id: v.entries[1]!.id, reason: "error", expectedVersion: 0 })).rejects.toThrow(/ya procesó/);
    await editInternalDelivery(prod, { kind: "CODIFICADO", id: v.entries[1]!.id, quantity: 200, expectedVersion: 0 });
    expect(Number((await item(child)).packaging_total_units)).toBe(700);
    expect((await (await svc()).getWorkPartials(child, cod)).available).toBe(100);
  });

  it("finalizar con faltante (sin pendiente ficticio), reabrir conservando parciales y seguir", async () => {
    const id = await newWork();
    await reg(premium, id, 4800, "PRODUCCION", randomUUID());
    const { closeWork, reopenWork } = await svc();
    const closed = await closeWork({ workItemId: id }, premium);
    expect(closed).toMatchObject({ closed: true, pending: 0, shortfall: 200, delivered: 4800 });
    expect(Number((await item(id)).planned_quantity)).toBe(5000);
    await expect(reg(premium, id, 1, "PRODUCCION")).rejects.toThrow();
    await expect(reopenWork({ workItemId: id, reason: "más" }, premium)).rejects.toThrow(/Producción o Dirección/);
    const open = await reopenWork({ workItemId: id, reason: "quedó material" }, prod);
    expect(open).toMatchObject({ closed: false, pending: 200 });
    const more = await reg(premium, id, 400, "PRODUCCION", randomUUID(), true);
    expect(more.entries.map((e) => e.quantity)).toEqual([4800, 400]);
    expect(more).toMatchObject({ delivered: 5200, excess: 200, closed: false });
  });

  it("dos operarios a la vez no entregan dos veces las mismas unidades recibidas", async () => {
    const id = await newWork();
    await reg(premium, id, 500, "CODIFICADO");
    const child = String((await q("select id from work_items where parent_work_item_id = $1", [id]))[0]!.id);
    const r = await Promise.allSettled([reg(cod, child, 400, "PRODUCCION"), reg(cod, child, 400, "PRODUCCION")]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect((await (await svc()).getWorkPartials(child, cod)).delivered).toBe(400);
  });

  it("Portal: cada tanda que queda lista encola un aviso solo por la cantidad nueva", async () => {
    const adm = await import("@/lib/portal/admin-service");
    const push = await import("@/lib/portal/push/push-service");
    const staff = { email: "it-pc-dir@laboratoriogenus.com.ar", sector: "DIRECCION", role: "ROL-SU" } as never;
    const name = `${CLIENT} PUSH`;
    const client = await adm.createClient(staff, { displayName: name, aliases: [name], emails: [] } as never);
    const [ped] = await q("insert into production_pedidos (op, producto, cliente, q, estado, created_by, created_by_sector) values ($1,'Serum push',$2,5000,'EN_PROCESO','IT','PRODUCCION') returning id::text as id", [`OP-PUSH-${RUN}`, name]);
    const { assignWorkItemDurable } = await import("@/lib/planning/work-assignment-service");
    const today = new Date().toISOString().slice(0, 10);
    const id = (await assignWorkItemDurable({ sector: "ENVASADO_PREMIUM", client: name, product: "Serum push", plannedQuantity: "5000", unit: "un.", plannedDate: today, line: "Línea 1", idempotencyKey: randomUUID() } as never, prod, randomUUID())).item.id as string;
    await q("update work_items set production_pedido_id = $2::uuid where id = $1", [id, ped!.id]);
    await push.setClientPilot(staff, client.id, true);
    const run = () => push.runPushWorker({ sender: null, onlyClientId: client.id, trigger: "inmediato" });
    const outbox = async () => (await q("select body from portal_push_outbox where client_id = $1::uuid and event_type = 'LISTO_PARCIAL' order by created_at", [client.id])).map((r) => String(r.body));
    await reg(premium, id, 2500, "PRODUCCION");
    await run();
    await run(); // reintento / recarga
    expect(await outbox()).toEqual(["Ya podés retirar 2.500 unidades de Serum push."]);
    await reg(premium, id, 1500, "PRODUCCION");
    await run();
    expect(await outbox()).toEqual(["Ya podés retirar 2.500 unidades de Serum push.", "Ya podés retirar 1.500 unidades de Serum push."]);
    // El trabajo de Codificado que nace de un traspaso hereda el vínculo con el cliente (el aviso inmediato depende de él).
    await q("update work_items set portal_client_id = $2::uuid where id = $1", [id, client.id]);
    await reg(premium, id, 10, "CODIFICADO", randomUUID(), true);
    expect((await q("select portal_client_id::text as c from work_items where parent_work_item_id = $1", [id]))[0]!.c).toBe(client.id);
  });

  const childOf = async (id: string) => String((await q("select id from work_items where parent_work_item_id = $1", [id]))[0]!.id);
  const classic = async (actor: typeof cod | typeof prod | typeof premium, id: string, over: Record<string, unknown> = {}) =>
    (await import("@/lib/planning/work-item-progress-repository")).deliverWorkDurable(
      { workItemId: id, codigo: null, sourceSector: actor.sector, plannedDeliveryDate: null, actualDeliveredAt: new Date().toISOString(), remito: null, receivedBy: null, observations: null, idempotencyKey: randomUUID(), ...over } as never,
      { email: actor.email, sector: actor.sector, displayName: actor.displayName }
    );

  it("revisión 2: la entrega completa de un receptor nunca supera lo recibido (ni con dos a la vez)", async () => {
    const id = await newWork("1000");
    await reg(premium, id, 300, "CODIFICADO");
    const child = await childOf(id);
    await classic(prod, child);
    expect((await (await svc()).getWorkPartials(child, cod)).delivered).toBe(300);
    expect((await item(child)).operational_status).not.toBe("entregado");
    await reg(premium, id, 200, "CODIFICADO");
    await Promise.allSettled([codDeliver(child, 200), codDeliver(child, 200)]);
    expect((await (await svc()).getWorkPartials(child, cod)).delivered).toBe(500);
  });

  it("revisión 3 y 4: un trabajo finalizado no acepta movimientos ni se reabre por editar una observación", async () => {
    const id = await newWork("1000");
    await reg(premium, id, 400, "CODIFICADO");
    const { closeWork } = await svc();
    await closeWork({ workItemId: id, confirmShortfall: true }, premium);
    await expect(transfer(id, 50)).rejects.toThrow(/finalizado/);
    await expect(classic(premium, id, { partial: true, deliverQuantity: 10 })).rejects.toThrow(/finalizado/);
    const [t] = await q("select id from work_item_codificado_transfers where work_item_id = $1", [id]);
    const { editInternalDelivery } = await import("@/lib/planning/internal-deliveries-service");
    await editInternalDelivery(premium, { kind: "CODIFICADO", id: String(t!.id), observations: "nota", expectedVersion: 0 });
    expect((await item(id)).operational_status).toBe("completo");

    const child = await childOf(id);
    await codDeliver(child, 300);
    await closeWork({ workItemId: child, confirmShortfall: true }, cod);
    const [l] = await q("select id from work_item_delivery_lines where work_item_id = $1", [child]);
    await editInternalDelivery(cod, { kind: "PRODUCCION", id: String(l!.id), observations: "nota", expectedVersion: 0 });
    expect((await item(child)).operational_status).toBe("entregado");
    await expect(classic(cod, child, { partial: true, deliverQuantity: 1 })).rejects.toThrow(/finalizado/);
  });

  it("revisión 6: llegan más unidades a un receptor finalizado → queda reabierto y auditado", async () => {
    const id = await newWork("1000");
    await reg(premium, id, 400, "CODIFICADO");
    const child = await childOf(id);
    await codDeliver(child, 400);
    await (await svc()).closeWork({ workItemId: child }, cod);
    await reg(premium, id, 100, "CODIFICADO");
    expect((await (await svc()).getWorkPartials(child, cod)).closed).toBe(false);
    expect((await q("select deliverable_units from work_items where id = $1", [child]))[0]!.deliverable_units).toBeNull();
    expect((await q("select 1 from operational_events where work_item_id = $1 and type = 'WORK_REOPENED'", [child])).length).toBe(1);
  });

  it("revisión 7: finalizar con kilos no redondea ni altera el total embalado", async () => {
    const { assignWorkItemDurable } = await import("@/lib/planning/work-assignment-service");
    const id = (await assignWorkItemDurable({ sector: "ENVASADO_PREMIUM", client: CLIENT, product: `Granel ${RUN}`, plannedQuantity: "20", unit: "kg", plannedDate: "2031-06-10", line: "Línea 1", idempotencyKey: randomUUID() } as never, prod, randomUUID())).item.id as string;
    await reg(premium, id, 12.5, "PRODUCCION");
    const v = await (await svc()).closeWork({ workItemId: id }, premium);
    expect(v).toMatchObject({ delivered: 12.5, shortfall: 7.5 });
    // Las columnas enteras no se escriben con un valor redondeado (antes quedaba 13 para 12,5 kg).
    const [w] = await q("select deliverable_units, packaging_total_units from work_items where id = $1", [id]);
    expect(w!.deliverable_units).toBeNull();
    expect(Number(w!.packaging_total_units ?? 0)).not.toBe(13);
  });
});
