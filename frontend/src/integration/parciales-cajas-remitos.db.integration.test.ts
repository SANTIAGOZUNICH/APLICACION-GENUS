/**
 * Parciales con cajas (incompletas y sueltas) → receptor → Remitos (disponible, parcial, agrupado, anulación) → entrega al cliente.
 * Postgres de PRUEBA real; remitos sobre la base (como producción), archivos sin generar.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const RUN = Date.now().toString().slice(-6);
const prod = { email: "it-cr-prod@laboratoriogenus.com.ar", sector: "PRODUCCION" as const, displayName: "IT Producción" };
const premium = { email: "it-cr-premium@laboratoriogenus.com.ar", sector: "ENVASADO_PREMIUM" as const, displayName: "IT Premium" };
const cod = { email: "it-cr-cod@laboratoriogenus.com.ar", sector: "CODIFICADO" as const, displayName: "IT Codificado" };
const BOXES = [{ cajas: 10, unidadesPorCaja: 48 }, { cajas: 1, unidadesPorCaja: 20 }];

describe.skipIf(Boolean(PROBLEM))(`Parciales con cajas y remitos${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];
  const svc = () => import("@/lib/planning/work-partials-service");
  const rem = () => import("@/lib/remitos/delivery-remittance");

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

  const newWork = async () => {
    const { assignWorkItemDurable } = await import("@/lib/planning/work-assignment-service");
    const client = `IT CR ${RUN}-${randomUUID().slice(0, 5)}`;
    const id = (await assignWorkItemDurable({ sector: "ENVASADO_PREMIUM", client, product: "Serum CR", plannedQuantity: "5000", unit: "un.", plannedDate: "2031-06-10", line: "Línea 1", idempotencyKey: randomUUID() } as never, prod, randomUUID())).item.id as string;
    return { id, client };
  };
  const reg = async (actor: typeof premium | typeof cod, id: string, quantity: number, destination: "CODIFICADO" | "PRODUCCION", packingGroups?: unknown) =>
    (await svc()).registerWorkPartial({ workItemId: id, quantity, destination, idempotencyKey: randomUUID(), packingGroups }, actor);
  const eligible = async (workItemId: string) => (await (await import("@/lib/remitos/from-deliveries")).listEligibleDeliveries()).filter((d) => d.workItemId === workItemId);

  it("las cajas viajan a Codificado; no se aceptan cajas que sumen más que las unidades", async () => {
    const { id } = await newWork();
    await expect(reg(premium, id, 400, "CODIFICADO", BOXES)).rejects.toThrow(/cajas suman 500/);
    const v = await reg(premium, id, 503, "CODIFICADO", BOXES); // 3 sueltas
    expect(v.entries[0]).toMatchObject({ quantity: 503, packingGroups: BOXES });
    const child = String((await q("select id from work_items where parent_work_item_id = $1", [id]))[0]!.id);
    const c = await (await svc()).getWorkPartials(child, cod);
    expect(c.incoming).toEqual([expect.objectContaining({ quantity: 503, packingGroups: BOXES })]);
    expect(await eligible(child)).toEqual([]); // transferencia interna: no se ofrece en Remitos
  });

  it("Remitos ofrece los parciales terminados con sus cajas y sueltas, y conserva el saldo exacto", async () => {
    const { id } = await newWork();
    await reg(premium, id, 503, "PRODUCCION", BOXES);
    await reg(premium, id, 2000, "PRODUCCION", [{ cajas: 20, unidadesPorCaja: 100 }]);
    const list = (await eligible(id)).sort((a, b) => a.quantity - b.quantity);
    expect(list.map((d) => [d.sequence, d.quantity, d.packingGroups])).toEqual([[1, 503, BOXES], [2, 2000, [{ cajas: 20, unidadesPorCaja: 100 }]]]);
    // parte de una entrega: 4 cajas de 48
    const out = await (await rem()).prepareRemitoFromDelivery(prod, { deliveryLineId: list[0]!.deliveryLineId, quantity: 192, packingGroups: [{ cajas: 4, unidadesPorCaja: 48 }] });
    const after = (await eligible(id)).find((d) => d.deliveryLineId === list[0]!.deliveryLineId)!;
    expect(after).toMatchObject({ quantity: 311, packingGroups: [{ cajas: 6, unidadesPorCaja: 48 }, { cajas: 1, unidadesPorCaja: 20 }] });
    // agrupado: el saldo del parcial 1 y todo el parcial 2 en un solo remito, con todas sus cajas
    const { createConsolidatedRemito } = await import("@/lib/remitos/consolidated");
    const made = await createConsolidatedRemito(prod, { client: after.client, items: [{ deliveryLineId: after.deliveryLineId }, { deliveryLineId: list[1]!.deliveryLineId }] });
    expect(made.remito.lines.map((l) => [l.totalUnits, l.cajas1, l.unidades1, l.cajas2, l.unidades2]).sort()).toEqual([[2000, 20, 100, 0, 0], [311, 6, 48, 1, 20]].sort());
    expect(await eligible(id)).toEqual([]); // nada se ofrece dos veces
    // anular el remito agrupado devuelve exactamente ese saldo y sus cajas
    await q("update remitos set status = 'ANULADO' where id = $1", [made.remito.id]);
    expect((await eligible(id)).map((d) => d.quantity).sort((a, b) => a - b)).toEqual([311, 2000]);
    expect(out.remito.totalUnits).toBe(192);
  });
});
