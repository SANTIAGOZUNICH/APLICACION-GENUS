/**
 * Generar un remito registra la entrega AL CLIENTE (el borrador no); anularlo la revierte. Postgres de PRUEBA real;
 * el remito y sus archivos quedan en memoria (vitest), pedidos y entregas en la base.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const RUN = Date.now().toString().slice(-6);
const CLIENT = `IT RM CLIENTE ${RUN}`;
const prod = { email: "it-rm-prod@laboratoriogenus.com.ar", sector: "PRODUCCION" as const, displayName: "IT Producción" };

describe.skipIf(Boolean(PROBLEM))(`Remito → entrega al cliente${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];
  const svc = async () => (await import("@/lib/remitos/remito-service")).getRemitoService();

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

  /** Pedido de 5.000 con 4.000 terminadas (entregadas por Envasado a Producción en dos parciales). */
  const scenario = async () => {
    // Un cliente por escenario: hay un remito por cliente y día.
    const client = `${CLIENT} ${randomUUID().slice(0, 6)}`;
    const [ped] = await q("insert into production_pedidos (op, producto, cliente, q, estado, created_by, created_by_sector) values ($1,'Serum RM',$2,5000,'EN_PROCESO','IT','PRODUCCION') returning id::text as id", [`OP-RM-${randomUUID().slice(0, 8)}`, client]);
    const { assignWorkItemDurable } = await import("@/lib/planning/work-assignment-service");
    const id = (await assignWorkItemDurable({ sector: "ENVASADO_PREMIUM", client, product: "Serum RM", plannedQuantity: "5000", unit: "un.", plannedDate: "2031-06-10", line: "Línea 1", idempotencyKey: randomUUID() } as never, prod, randomUUID())).item.id as string;
    await q("update work_items set production_pedido_id = $2::uuid where id = $1", [id, ped!.id]);
    const { registerWorkPartial } = await import("@/lib/planning/work-partials-service");
    for (const quantity of [2500, 1500]) await registerWorkPartial({ workItemId: id, quantity, destination: "PRODUCCION", idempotencyKey: randomUUID() }, prod);
    const lines = (await q("select id::text as id from work_item_delivery_lines where work_item_id = $1 order by sequence", [id])).map((r) => String(r.id));
    // La segunda entrega es de otro día: va en su propio remito.
    await q("update work_item_delivery_lines set actual_delivered_at = actual_delivered_at - interval '2 days' where id = $1::uuid", [lines[1]]);
    return { pedidoId: String(ped!.id), lines };
  };
  const delivered = async (pedidoId: string) =>
    (await q("select quantity::float8 as quantity, partial_no, note from production_pedido_client_deliveries where production_pedido_id = $1::uuid and voided_at is null order by partial_no", [pedidoId]));
  const draft = async (lineId: string) => {
    const { createRemitoDraftsFromDeliveries } = await import("@/lib/remitos/from-deliveries");
    return (await createRemitoDraftsFromDeliveries(prod, [lineId])).remitos[0]!;
  };
  const generate = async (remitoId: string) => (await svc()).generate(prod, remitoId, { displayName: "IT" });

  it("el borrador no cuenta; generar registra exactamente lo remitido; anular lo revierte", async () => {
    const s = await scenario();
    const d = await draft(s.lines[0]!);
    expect(await delivered(s.pedidoId)).toEqual([]);
    const g = await generate(d.id);
    expect(await delivered(s.pedidoId)).toEqual([{ quantity: 2500, partial_no: 1, note: `Remito Nº ${g.remitoNumber}` }]);
    await (await svc()).annul(prod, d.id, "error de carga");
    expect(await delivered(s.pedidoId)).toEqual([]);
  });

  it("dos remitos suman dos parciales; corregir la cantidad de un remito generado reemplaza el suyo sin duplicar", async () => {
    const s = await scenario();
    const a = await draft(s.lines[0]!);
    await generate(a.id);
    const b = await draft(s.lines[1]!);
    const gb = await generate(b.id);
    expect((await delivered(s.pedidoId)).map((r) => r.quantity)).toEqual([2500, 1500]);
    await (await svc()).editGenerated(prod, b.id, { motivo: "conteo", lines: [{ id: gb.lines[0]!.id, totalUnits: 1400 }] } as never);
    expect((await delivered(s.pedidoId)).map((r) => [r.quantity, r.partial_no])).toEqual([[2500, 1], [1400, 2]]);
  });

  it("si la entrega ya se cargó a mano no se cuenta dos veces y se avisa", async () => {
    const s = await scenario();
    const { registerClientDelivery } = await import("@/lib/production-pedidos/client-deliveries");
    await registerClientDelivery(prod, { pedidoId: s.pedidoId, quantity: 3000, deliveredAt: new Date().toISOString() });
    const d = await draft(s.lines[0]!);
    const g = await generate(d.id);
    expect((await delivered(s.pedidoId)).map((r) => r.quantity)).toEqual([3000, 1000]); // nunca más que lo terminado
    expect(g.deliveryNotice).toMatch(/1000/);
  });
});
