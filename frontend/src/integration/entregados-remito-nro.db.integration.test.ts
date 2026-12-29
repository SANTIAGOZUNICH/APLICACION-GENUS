/**
 * Entregados › «Remito Nº»: el número REAL del remito vinculado a CADA entrega (sin remito = vacío; varios = todos), Postgres de PRUEBA real.
 * Datos ficticios «IT RN». Se SALTA sin base marcada.
 */
import { uniqueOaOffset } from "./unique-oa";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const RUN = Date.now().toString().slice(-6);
const CLIENT = `IT RN CLIENTE ${RUN}`;
const prod = { email: "it-rn-prod@laboratoriogenus.com.ar", sector: "PRODUCCION" as const, displayName: "IT Producción" };
const masivo = { email: "it-rn-masivo@laboratoriogenus.com.ar", sector: "ENVASADO_MASIVO" as const, displayName: "IT Envasado Masivo" };
const asRemitoActor = (a: { email: string; sector: string }) => ({ email: a.email, sector: a.sector }) as never;

describe.skipIf(Boolean(PROBLEM))(`Entregados › Remito Nº${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];
  beforeAll(async () => {
    process.env.VITEST = "false";
    process.env.NODE_ENV = "development";
    delete process.env.GENUS_FEATURE_MEMORY;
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

  it("sin remito → vacío; un remito → su número; varios → todos; cambiar el número se refleja; borrador y anulado no cuentan; cada entrega ve SOLO el suyo", async () => {
    const { assignWorkItemDurable } = await import("@/lib/planning/work-assignment-service");
    const { deliverWorkDurable } = await import("@/lib/planning/work-item-progress-repository");
    const r = await assignWorkItemDurable({ sector: "ENVASADO_MASIVO", client: CLIENT, product: `Serum RN ${RUN}`, plannedQuantity: "2000", unit: "un.", plannedDate: "2031-06-10", line: "Línea 1", orderNumber: `OA-2026-${String(600000 + uniqueOaOffset()).padStart(6, "0")}`, packagingLote: "L-IT-RN", idempotencyKey: randomUUID() } as never, prod as never, randomUUID());
    const workId = (r as { item: { id: string } }).item.id;
    await q("update work_items set finished_qty = '1500' where id = $1", [workId]);
    const deliver = (qty: number) => deliverWorkDurable({ workItemId: workId, deliverQuantity: qty, partial: true, observations: null, deliveryPackingGroups: [{ cajas: qty / 100, unidadesPorCaja: 100 }], idempotencyKey: randomUUID(), codigo: null, sourceSector: masivo.sector, plannedDeliveryDate: null, actualDeliveredAt: new Date().toISOString() } as never, { email: masivo.email, sector: masivo.sector, displayName: masivo.displayName } as never);
    await deliver(500); await deliver(500); await deliver(500);
    const rem = await import("@/lib/remitos/delivery-remittance");
    const { deliveries } = await rem.listDeliveriesOfWork(workId);
    const [d1, d2, d3] = deliveries.map((d) => d.deliveryLineId);
    const ids = [d1!, d2!, d3!];
    const nums = async () => Object.fromEntries([...(await rem.remitoNumbersByLine(ids))].map(([k, v]) => [ids.indexOf(k) + 1, v]));
    expect(await nums()).toEqual({ 1: [], 2: [], 3: [] }); // sin remito: celda vacía

    const a = await rem.prepareRemitoFromDelivery(asRemitoActor(prod), { deliveryLineId: d1! });
    expect(await nums()).toEqual({ 1: [], 2: [], 3: [] }); // borrador sin número: vacío
    await q("update remitos set status = 'GENERADO', remito_number = $2 where id = $1", [a.remito.id, `0001-${RUN}`]);
    expect(await nums()).toEqual({ 1: [`0001-${RUN}`], 2: [], 3: [] }); // un remito: SOLO la entrega 1

    // la entrega 2 en DOS remitos (por partes) → ambos números separados; la 3 sigue vacía
    const b1 = await rem.prepareRemitoFromDelivery(asRemitoActor(prod), { deliveryLineId: d2!, quantity: 200, packingGroups: [{ cajas: 2, unidadesPorCaja: 100 }] });
    const b2 = await rem.prepareRemitoFromDelivery(asRemitoActor(prod), { deliveryLineId: d2!, quantity: 300, packingGroups: [{ cajas: 3, unidadesPorCaja: 100 }] });
    await q("update remitos set status = 'GENERADO', remito_number = $2 where id = $1", [b1.remito.id, `0002-${RUN}`]);
    await q("update remitos set status = 'GENERADO', remito_number = $2 where id = $1", [b2.remito.id, `0003-${RUN}`]);
    expect(await nums()).toEqual({ 1: [`0001-${RUN}`], 2: [`0002-${RUN}`, `0003-${RUN}`], 3: [] });

    // si se modifica el número del remito, se actualiza solo (no hay copia guardada)
    await q("update remitos set remito_number = $2 where id = $1", [a.remito.id, `9999-${RUN}`]);
    expect((await nums())[1]).toEqual([`9999-${RUN}`]);
    // un remito ANULADO deja de figurar
    await q("update remitos set status = 'ANULADO' where id = $1", [b2.remito.id]);
    expect((await nums())[2]).toEqual([`0002-${RUN}`]);
  }, 120_000);
});
