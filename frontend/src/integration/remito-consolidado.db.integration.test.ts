/**
 * Remito CONSOLIDADO por cliente — Postgres de PRUEBA real (servicio de remitos respaldado por la base).
 * Datos ficticios «IT RC»; se SALTA sin base marcada. Bajo vitest el servicio de remitos usa memoria por defecto: acá se lo fuerza a la base.
 */
import { uniqueOaOffset } from "./unique-oa";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const RUN = Date.now().toString().slice(-6);
const CLIENT = `IT RC CLIENTE ${RUN}`;
const prod = { email: "it-rc-prod@laboratoriogenus.com.ar", sector: "PRODUCCION" as const, displayName: "IT Producción" };
const prod2 = { email: "it-rc-prod2@laboratoriogenus.com.ar", sector: "PRODUCCION" as const, displayName: "IT Producción 2" };
const masivo = { email: "it-rc-masivo@laboratoriogenus.com.ar", sector: "ENVASADO_MASIVO" as const, displayName: "IT Envasado Masivo" };
const premium = { email: "it-rc-premium@laboratoriogenus.com.ar", sector: "ENVASADO_PREMIUM" as const, displayName: "IT Envasado Premium" };
const codif = { email: "it-rc-cod@laboratoriogenus.com.ar", sector: "CODIFICADO" as const, displayName: "IT Codificado" };
const deposito = { email: "it-rc-dep@laboratoriogenus.com.ar", sector: "DEPOSITO" as const, displayName: "IT Depósito" };
type Boxes = Array<{ cajas: number; unidadesPorCaja: number }>;
const asRemitoActor = (a: { email: string; sector: string }) => ({ email: a.email, sector: a.sector }) as never;

describe.skipIf(Boolean(PROBLEM))(`Remito consolidado por cliente${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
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

  const newWork = async (sector: "ENVASADO_MASIVO" | "ENVASADO_PREMIUM", qty: string, finished: string | null = null, pedidoId: string | null = null, client: string = CLIENT, lote = "L-IT-RC") => {
    const { assignWorkItemDurable } = await import("@/lib/planning/work-assignment-service");
    const r = await assignWorkItemDurable({ sector, client, product: `Serum IT ${RUN}-${Math.random().toString(36).slice(2, 6)}`, plannedQuantity: qty, unit: "un.", plannedDate: "2031-06-10", line: "Línea 1", orderNumber: `OA-2026-${String(500000 + uniqueOaOffset()).padStart(6, "0")}`, packagingLote: lote, idempotencyKey: randomUUID() } as never, prod, randomUUID());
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
  const markEmitted = async (remitoId: string) => { await q("update remitos set status = 'GENERADO', remito_number = $2 where id = $1", [remitoId, `IT-RC-${remitoId.slice(0, 6)}`]); };
  /** Un remito emitido (GENERADO) sin generar archivos: se marca el estado como lo haría la emisión. */

  const depGeneral = { email: "it-rc-dg@laboratoriogenus.com.ar", sector: "MATERIA_PRIMA" as const, displayName: "IT Depósito General" };
  const cons = () => import("@/lib/remitos/consolidated");
  const per = () => import("@/lib/remitos/consolidated-period");
  const lineOf = async (workItemId: string) => (await (await rem()).listDeliveriesOfWork(workItemId)).deliveries[0]!;

  it("1) un remito con productos de varias OP, OC y lotes distintos: un único borrador con un renglón por entrega y trazabilidad", async () => {
    const client = `${CLIENT} A`;
    const w1 = await newWork("ENVASADO_MASIVO", "500", "500", null, client, "LOTE-1");
    const w2 = await newWork("ENVASADO_PREMIUM", "300", "300", null, client, "LOTE-2");
    const w3 = await newWork("ENVASADO_MASIVO", "200", "200", null, client, "LOTE-3");
    await deliver(masivo, w1, 500, [{ cajas: 5, unidadesPorCaja: 100 }]);
    await deliver(premium, w2, 300, [{ cajas: 3, unidadesPorCaja: 100 }]);
    await deliver(masivo, w3, 200, null);
    const [a, b, c] = [await lineOf(w1), await lineOf(w2), await lineOf(w3)];
    const before = await stockCounts();
    const out = await (await cons()).createConsolidatedRemito(asRemitoActor(prod), { client, items: [{ deliveryLineId: a.deliveryLineId }, { deliveryLineId: b.deliveryLineId }, { deliveryLineId: c.deliveryLineId }], requestId: "rc-1" });
    expect(out.replayed).toBe(false);
    expect(out.remito.status).toBe("BORRADOR");
    expect(out.remito.lines).toHaveLength(3);
    expect(out.remito.totalUnits).toBe(1000);
    expect(out.remito.lines.map((l) => l.lote).sort()).toEqual(["LOTE-1", "LOTE-2", "LOTE-3"]);
    expect(new Set(out.remito.lines.map((l) => l.trace?.deliveryLineId)).size).toBe(3);
    expect(out.remito.lines.find((l) => l.lote === "LOTE-1")).toMatchObject({ totalUnits: 500, cajas1: 5, unidades1: 100 });
    // un borrador NO registra entregas ni mueve stock; las entregas siguen intactas (el saldo queda reservado por el borrador)
    expect(await stockCounts()).toBe(before);
    const ln = await q("select count(*)::int n from work_item_delivery_lines where work_item_id = any($1::uuid[]) and status = 'ACTIVA'", [[w1, w2, w3]]);
    expect(ln[0]!.n).toBe(3);
    // doble clic / reintento con la misma clave = el mismo remito, sin duplicar renglones
    const again = await (await cons()).createConsolidatedRemito(asRemitoActor(prod), { client, items: [{ deliveryLineId: a.deliveryLineId }, { deliveryLineId: b.deliveryLineId }, { deliveryLineId: c.deliveryLineId }], requestId: "rc-1" });
    expect(again.replayed).toBe(true);
    expect(again.remito.id).toBe(out.remito.id);
    const total = await q("select count(*)::int n from remito_lines where work_item_id like any($1::text[])", [[`dl:${a.deliveryLineId}%`, `dl:${b.deliveryLineId}%`, `dl:${c.deliveryLineId}%`]]);
    expect(total[0]!.n).toBe(3);
  });

  it("2) entrega parcial: cantidades editables hasta lo disponible; el resto sigue disponible; nunca más de lo que hay", async () => {
    const client = `${CLIENT} B`;
    const w = await newWork("ENVASADO_MASIVO", "1000", "1000", null, client, "LOTE-P");
    await deliver(masivo, w, 1000, [{ cajas: 10, unidadesPorCaja: 100 }]);
    const d = await lineOf(w);
    const svc = await cons();
    await expect(svc.createConsolidatedRemito(asRemitoActor(prod), { client, items: [{ deliveryLineId: d.deliveryLineId, quantity: 1200 }], requestId: "rc-2x" })).rejects.toThrow(/solo hay 1\.000 u\./);
    const part = await svc.createConsolidatedRemito(asRemitoActor(prod), { client, items: [{ deliveryLineId: d.deliveryLineId, quantity: 600 }], requestId: "rc-2a" });
    expect(part.remito.lines[0]).toMatchObject({ totalUnits: 600, cajas1: 0 }); // una parte no inventa cajas
    expect((await (await rem()).listAvailableDeliveries({ lineIds: [d.deliveryLineId] }))[0]!.available).toBe(400);
    const rest = await svc.createConsolidatedRemito(asRemitoActor(prod), { client, items: [{ deliveryLineId: d.deliveryLineId }], requestId: "rc-2b" });
    expect(rest.remito.lines[0]!.totalUnits).toBe(400);
    expect(rest.remito.id).not.toBe(part.remito.id);
    await expect(svc.createConsolidatedRemito(asRemitoActor(prod), { client, items: [{ deliveryLineId: d.deliveryLineId }], requestId: "rc-2c" })).rejects.toThrow(/ya figura completa/);
  });

  it("3) otro cliente se rechaza; una entrega repetida y una cantidad inválida también", async () => {
    const w = await newWork("ENVASADO_MASIVO", "100", "100", null, `${CLIENT} C`);
    await deliver(masivo, w, 100, null);
    const d = await lineOf(w);
    const svc = await cons();
    await expect(svc.createConsolidatedRemito(asRemitoActor(prod), { client: `${CLIENT} OTRO`, items: [{ deliveryLineId: d.deliveryLineId }] })).rejects.toThrow(/otro cliente/);
    await expect(svc.createConsolidatedRemito(asRemitoActor(prod), { client: `${CLIENT} C`, items: [{ deliveryLineId: d.deliveryLineId }, { deliveryLineId: d.deliveryLineId }] })).rejects.toThrow(/dos veces/);
    await expect(svc.createConsolidatedRemito(asRemitoActor(prod), { client: `${CLIENT} C`, items: [{ deliveryLineId: d.deliveryLineId, quantity: 0 }] })).rejects.toThrow(/mayor que 0/);
    await expect(svc.createConsolidatedRemito(asRemitoActor(prod), { client: `${CLIENT} C`, items: [] })).rejects.toThrow(/al menos un producto/);
  });

  it("4) Producción y Depósito General a la vez sobre las mismas entregas: solo uno se lleva las unidades (sin duplicar)", async () => {
    const client = `${CLIENT} D`;
    const w = await newWork("ENVASADO_PREMIUM", "800", "800", null, client, "LOTE-S");
    await deliver(premium, w, 800, [{ cajas: 8, unidadesPorCaja: 100 }]);
    const d = await lineOf(w);
    const svc = await cons();
    const res = await Promise.allSettled([
      svc.createConsolidatedRemito(asRemitoActor(prod), { client, items: [{ deliveryLineId: d.deliveryLineId }], requestId: "rc-4a" }),
      svc.createConsolidatedRemito(asRemitoActor(depGeneral), { client, items: [{ deliveryLineId: d.deliveryLineId }], requestId: "rc-4b" }),
    ]);
    expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(res.filter((r) => r.status === "rejected")).toHaveLength(1);
    const rows = await remitoRows(d.deliveryLineId);
    expect(rows.reduce((s, r) => s + Number(r.units), 0)).toBe(800);
  });

  it("5) un remito emitido del mismo cliente y fecha no se modifica: el consolidado es adicional y avisa", async () => {
    const client = `${CLIENT} E`;
    const w1 = await newWork("ENVASADO_MASIVO", "100", "100", null, client);
    const w2 = await newWork("ENVASADO_MASIVO", "100", "100", null, client);
    await deliver(masivo, w1, 100, [{ cajas: 1, unidadesPorCaja: 100 }]);
    await deliver(masivo, w2, 100, [{ cajas: 1, unidadesPorCaja: 100 }]);
    const [a, b] = [await lineOf(w1), await lineOf(w2)];
    const svc = await cons();
    const first = await svc.createConsolidatedRemito(asRemitoActor(prod), { client, items: [{ deliveryLineId: a.deliveryLineId }], remitoDate: "2031-07-01", requestId: "rc-5a" });
    await markEmitted(first.remito.id);
    const second = await svc.createConsolidatedRemito(asRemitoActor(depGeneral), { client, items: [{ deliveryLineId: b.deliveryLineId }], remitoDate: "2031-07-01", requestId: "rc-5b" });
    expect(second.remito.id).not.toBe(first.remito.id);
    expect(second.sameDayRemitos.map((r) => r.id)).toContain(first.remito.id);
    const emitted = await q("select status, (select count(*)::int from remito_lines where remito_id = r.id) n from remitos r where id = $1", [first.remito.id]);
    expect(emitted[0]).toMatchObject({ status: "GENERADO", n: 1 });
  });

  it("6) anular el remito libera las entregas y se pueden volver a incluir", async () => {
    const client = `${CLIENT} F`;
    const w = await newWork("ENVASADO_MASIVO", "100", "100", null, client);
    await deliver(masivo, w, 100, [{ cajas: 1, unidadesPorCaja: 100 }]);
    const d = await lineOf(w);
    const svc = await cons();
    const r1 = await svc.createConsolidatedRemito(asRemitoActor(prod), { client, items: [{ deliveryLineId: d.deliveryLineId }], requestId: "rc-6a" });
    await q("update remitos set status = 'ANULADO' where id = $1", [r1.remito.id]);
    const r2 = await svc.createConsolidatedRemito(asRemitoActor(prod), { client, items: [{ deliveryLineId: d.deliveryLineId }], requestId: "rc-6b" });
    expect(r2.remito.lines[0]!.totalUnits).toBe(100);
  });

  it("7) período: 25 días desde la disponibilidad; más antiguo se avisa y «todas» lo incluye", async () => {
    const p = await per();
    const today = "2031-07-31";
    const items = [
      { client: "X", deliveryDate: "2031-07-20", quantity: 1 }, // 11 días
      { client: "X", deliveryDate: "2031-07-06", quantity: 2 }, // 25 días: entra
      { client: "X", deliveryDate: "2031-07-05", quantity: 3 }, // 26 días: más antiguo
    ];
    expect(p.ageInDays("2031-07-06", today)).toBe(25);
    const s = p.splitByPeriod(items, 25, today);
    expect(s.inPeriod).toHaveLength(2);
    expect(s.older).toHaveLength(1);
    expect(p.splitByPeriod(items, 30, today).older).toHaveLength(0);
    expect(p.splitByPeriod(items, 20, today).older).toHaveLength(2);
    expect(p.splitByPeriod(items, "all", today).inPeriod).toHaveLength(3);
    expect(p.summarizeClients(items)).toEqual([{ client: "X", lines: 3, units: 6, oldestDate: "2031-07-05" }]);
  });
});
