/**
 * Depósito General usa el MISMO módulo de remitos: borrador/anulación no tocan stock ni entregas; Depósito original sin acceso a remitos.
 * (base de PRUEBA marcada; antes: Remitos por ENTREGA PARCIAL — Postgres de PRUEBA real (servicio de remitos respaldado por la base).
 * Datos ficticios «IT RP»; se SALTA sin base marcada. Bajo vitest el servicio de remitos usa memoria por defecto: acá se lo fuerza a la base.
 */
import { uniqueOaOffset } from "./unique-oa";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const RUN = Date.now().toString().slice(-6);
const CLIENT = `IT RP CLIENTE ${RUN}`;
const prod = { email: "it-rp-prod@laboratoriogenus.com.ar", sector: "PRODUCCION" as const, displayName: "IT Producción" };
const prod2 = { email: "it-rp-prod2@laboratoriogenus.com.ar", sector: "PRODUCCION" as const, displayName: "IT Producción 2" };
const masivo = { email: "it-rp-masivo@laboratoriogenus.com.ar", sector: "ENVASADO_MASIVO" as const, displayName: "IT Envasado Masivo" };
const premium = { email: "it-rp-premium@laboratoriogenus.com.ar", sector: "ENVASADO_PREMIUM" as const, displayName: "IT Envasado Premium" };
const codif = { email: "it-rp-cod@laboratoriogenus.com.ar", sector: "CODIFICADO" as const, displayName: "IT Codificado" };
const mp = { email: "it-dg-mp@laboratoriogenus.com.ar", sector: "MATERIA_PRIMA" as const, displayName: "IT Depósito General" };
const deposito = { email: "it-rp-dep@laboratoriogenus.com.ar", sector: "DEPOSITO" as const, displayName: "IT Depósito" };
type Boxes = Array<{ cajas: number; unidadesPorCaja: number }>;
const asRemitoActor = (a: { email: string; sector: string }) => ({ email: a.email, sector: a.sector }) as never;

describe.skipIf(Boolean(PROBLEM))(`Depósito General (MATERIA_PRIMA) — remitos sin movimientos de stock, acceso de Depósito original${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];
  const rem = () => import("@/lib/remitos/delivery-remittance");
  const ids = () => import("@/lib/planning/internal-deliveries-service");
  const trans = () => import("@/lib/planning/codificado-transfer-service");
  const remitoSvc = async () => (await import("@/lib/remitos/remito-service")).getRemitoService();

  beforeAll(async () => {
    // El servicio de remitos usa memoria bajo vitest: se fuerza a la base para probar el comportamiento real de producción.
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

  const newWork = async (sector: "ENVASADO_MASIVO" | "ENVASADO_PREMIUM", qty: string, finished: string | null = null, pedidoId: string | null = null) => {
    const { assignWorkItemDurable } = await import("@/lib/planning/work-assignment-service");
    const r = await assignWorkItemDurable({ sector, client: CLIENT, product: `Serum IT ${RUN}-${Math.random().toString(36).slice(2, 6)}`, plannedQuantity: qty, unit: "un.", plannedDate: "2031-06-10", line: "Línea 1", orderNumber: `OA-2026-${String(500000 + uniqueOaOffset()).padStart(6, "0")}`, packagingLote: "L-IT-RP", idempotencyKey: randomUUID() } as never, prod, randomUUID());
    const id = r.item.id as string;
    if (finished) await q("update work_items set finished_qty = $1 where id = $2", [finished, id]);
    if (pedidoId) await q("update work_items set production_pedido_id = $1 where id = $2", [pedidoId, id]);
    return id;
  };
  const deliver = async (actor: typeof masivo | typeof premium | typeof codif, workItemId: string, qty: number, boxes: Boxes | null = null, observations: string | null = null) => {
    const { deliverWorkDurable } = await import("@/lib/planning/work-item-progress-repository");
    return deliverWorkDurable(
      { workItemId, deliverQuantity: qty, partial: true, observations, deliveryPackingGroups: boxes, idempotencyKey: randomUUID(), codigo: null, sourceSector: actor.sector, plannedDeliveryDate: null, actualDeliveredAt: new Date().toISOString(), remito: null, receivedBy: null } as never,
      { email: actor.email, sector: actor.sector, displayName: actor.displayName }
    );
  };
  const lines = (workItemId: string) => q("select id, sequence, quantity, status, packing_groups from work_item_delivery_lines where work_item_id = $1 order by sequence", [workItemId]);
  const stockCounts = async () => JSON.stringify([(await q("select count(*)::int n from inv_me_ingresos"))[0], (await q("select count(*)::int n from inv_me_salidas"))[0], (await q("select count(*)::int n from inv_ajustes"))[0]]);
  const remitoRows = (lineId: string) => q("select r.id::text, r.status, rl.total_units::float8 as units, rl.cajas1, rl.unidades1, rl.cajas2, rl.unidades2 from remito_lines rl join remitos r on r.id = rl.remito_id where rl.work_item_id like $1 order by rl.work_item_id", [`dl:${lineId}%`]);
  /** Un remito emitido (GENERADO) sin generar archivos: se marca el estado como lo haría la emisión. */
  const markEmitted = async (remitoId: string) => { await q("update remitos set status = 'GENERADO', remito_number = $2 where id = $1", [remitoId, `IT-RP-${remitoId.slice(0, 6)}`]); };

  it("Depósito General arma borrador, anula con trazabilidad y no mueve stock ni entregas; dos cuentas a la vez = un solo remito", async () => {
    const id = await newWork("ENVASADO_MASIVO", "1000", "800");
    await deliver(masivo, id, 800, [{ cajas: 8, unidadesPorCaja: 100 }]);
    const r = await rem();
    const [d] = (await r.listDeliveriesOfWork(id)).deliveries;
    const stock0 = await stockCounts();
    const linesBefore = JSON.stringify(await lines(id));
    const made = await r.prepareRemitoFromDelivery(asRemitoActor(mp), { deliveryLineId: d!.deliveryLineId });
    expect(made.remito.status).toBe("BORRADOR");
    expect(await stockCounts()).toBe(stock0); // borrador: sin movimientos de inventario
    expect(JSON.stringify(await lines(id))).toBe(linesBefore); // ni entrega comercial
    const svc = await remitoSvc();
    expect((await svc.list(asRemitoActor(mp))).some((x) => x.id === made.remito.id)).toBe(true);
    await markEmitted(made.remito.id);
    const annulled = await svc.annul(asRemitoActor(mp), made.remito.id, "corrección IT");
    expect(annulled.status).toBe("ANULADO");
    expect(await stockCounts()).toBe(stock0);
    expect(JSON.stringify(await lines(id))).toBe(linesBefore);
    // concurrencia entre Depósito General y Producción por las mismas unidades: solo uno
    const [x, y] = await Promise.allSettled([
      r.prepareRemitoFromDelivery(asRemitoActor(mp), { deliveryLineId: d!.deliveryLineId, requestId: "dg1" }),
      r.prepareRemitoFromDelivery(asRemitoActor(prod), { deliveryLineId: d!.deliveryLineId, requestId: "dg2" }),
    ]);
    expect([x, y].filter((p) => p.status === "fulfilled")).toHaveLength(1);
    expect((await remitoRows(d!.deliveryLineId)).filter((rr) => rr.status !== "ANULADO").reduce((s, rr) => s + Number(rr.units), 0)).toBe(800);
  });

  it("la cuenta Depósito original sigue SIN acceso a remitos (permisos sin cambios)", async () => {
    const svc = await remitoSvc();
    await expect(svc.list(asRemitoActor(deposito))).rejects.toThrow(/PRODUCCI/i);
  });
});
