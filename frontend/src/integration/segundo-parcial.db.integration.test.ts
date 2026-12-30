/** Caso real JACTANS-DISNEY / DP-57654: 1.500 pedidas, 1.037 producidas, 756 entregadas (con un parcial de 266 anulado) y 495 nuevas. */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const RUN = Date.now().toString().slice(-6);
const prod = { email: "it-sp-prod@laboratoriogenus.com.ar", sector: "PRODUCCION" as const, displayName: "IT Producción" };
const masivo = { email: "it-sp-masivo@laboratoriogenus.com.ar", sector: "ENVASADO_MASIVO" as const, displayName: "IT Masivo" };

describe.skipIf(Boolean(PROBLEM))(`Segunda entrega parcial con producción adicional${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];
  const svc = () => import("@/lib/planning/work-partials-service");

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

  const reg = async (id: string, quantity: number, destination: "PRODUCCION" | "CODIFICADO", over: Record<string, unknown> = {}) =>
    (await svc()).registerWorkPartial({ workItemId: id, quantity, destination, idempotencyKey: randomUUID(), ...over }, masivo);

  /** 756 entregadas vigentes + 266 anuladas, con 1.037 declaradas como producidas. */
  const scenario = async (destination: "PRODUCCION" | "CODIFICADO") => {
    const { assignWorkItemDurable } = await import("@/lib/planning/work-assignment-service");
    const id = (await assignWorkItemDurable({ sector: "ENVASADO_MASIVO", client: `JACTANS-DISNEY ${RUN}-${randomUUID().slice(0, 4)}`, product: "DP-57654", plannedQuantity: "1500", unit: "un.", plannedDate: "2031-06-10", line: "Línea 1", idempotencyKey: randomUUID() } as never, prod, randomUUID())).item.id as string;
    await q("update work_items set finished_qty = '1037' where id = $1", [id]);
    await reg(id, 266, destination);
    const v = await reg(id, 756, destination);
    const { cancelInternalDelivery } = await import("@/lib/planning/internal-deliveries-service");
    await cancelInternalDelivery(prod, { kind: destination, id: v.entries[0]!.id, reason: "carga errónea", expectedVersion: 0 });
    expect(await (await svc()).getWorkPartials(id, masivo)).toMatchObject({ requested: 1500, produced: 1037, delivered: 756, available: 281 });
    return id;
  };

  for (const destination of ["PRODUCCION", "CODIFICADO"] as const) {
    it(`${destination}: 495 con confirmación registra las 214 de más y entrega en la misma operación`, { timeout: 60_000 }, async () => {
      const id = await scenario(destination);
      await expect(reg(id, 495, destination)).rejects.toThrow(/realiz/i);
      const v = await reg(id, 495, destination, { confirmProduced: true, packingGroups: [{ cajas: 10, unidadesPorCaja: 48 }, { cajas: 1, unidadesPorCaja: 15 }] });
      expect(v).toMatchObject({ produced: 1251, delivered: 1251, available: 0, pending: 249, closed: false });
      expect(v.entries.filter((e) => !e.cancelled).map((e) => e.quantity)).toEqual([756, 495]);
      expect(v.entries.at(-1)!.packingGroups).toEqual([{ cajas: 10, unidadesPorCaja: 48 }, { cajas: 1, unidadesPorCaja: 15 }]);
    });
  }

  // Codificado PRODUCTOR (asignado directo por Producción, o con el envío total desde Envasado): sin recepción vinculada.
  it("CODIFICADO sin recepción vinculada: la confirmación de producción adicional también se respeta", { timeout: 60_000 }, async () => {
    const { assignWorkItemDurable } = await import("@/lib/planning/work-assignment-service");
    const id = (await assignWorkItemDurable({ sector: "CODIFICADO", client: `JACTANS-DISNEY ${RUN}-cod`, product: "DP-57654", plannedQuantity: "1500", unit: "un.", plannedDate: "2031-06-10", idempotencyKey: randomUUID() } as never, prod, randomUUID())).item.id as string;
    await q("update work_items set finished_qty = '1037' where id = $1", [id]);
    const cod = { email: "it-sp-cod@laboratoriogenus.com.ar", sector: "CODIFICADO" as const, displayName: "IT Codificado" };
    const go = async (quantity: number, over: Record<string, unknown> = {}) => (await svc()).registerWorkPartial({ workItemId: id, quantity, destination: "PRODUCCION", idempotencyKey: randomUUID(), ...over }, cod);
    const first = await go(266);
    await go(756);
    const { cancelInternalDelivery } = await import("@/lib/planning/internal-deliveries-service");
    await cancelInternalDelivery(prod, { kind: "PRODUCCION", id: first.entries[0]!.id, reason: "carga errónea", expectedVersion: 0 });
    await expect(go(495)).rejects.toThrow(/realiz/i);
    const v = await go(495, { confirmProduced: true, packingGroups: [{ cajas: 10, unidadesPorCaja: 48 }] });
    expect(v).toMatchObject({ produced: 1251, delivered: 1251, available: 0, pending: 249, closed: false });
    expect(v.entries.filter((e) => !e.cancelled).map((e) => e.quantity)).toEqual([756, 495]);
  });

  describe("receptor vinculado: solo lo recibido, salvo regularización auditada", () => {
    const cod = { email: "it-sp-cod2@laboratoriogenus.com.ar", sector: "CODIFICADO" as const, displayName: "IT Codificado" };
    const received = async () => {
      const id = await scenario("CODIFICADO"); // Envasado mandó 756 (266 anuladas)
      const child = String((await q("select id from work_items where parent_work_item_id = $1", [id]))[0]!.id);
      const go = async (actor: typeof cod | typeof prod, quantity: number, over: Record<string, unknown> = {}) => (await svc()).registerWorkPartial({ workItemId: child, quantity, destination: "PRODUCCION", idempotencyKey: randomUUID(), ...over }, actor);
      return { id, child, go };
    };

    it("Codificado no puede declarar recepciones que no tiene; Producción sí, con motivo, en la misma operación", { timeout: 60_000 }, async () => {
      const { id, child, go } = await received();
      await expect(go(cod, 800)).rejects.toThrow(/Solo hay 756/);
      await expect(go(cod, 800, { regularizeReason: "conteo" })).rejects.toThrow(/Producción o Dirección/);
      await expect(go(prod, 800, { regularizeReason: "  " })).rejects.toThrow(/Solo hay 756/);
      const key = randomUUID();
      const v = await go(prod, 800, { regularizeReason: "Llegaron 44 de más, contadas en Codificado", idempotencyKey: key });
      expect(v).toMatchObject({ received: 800, delivered: 800, available: 0 });
      await go(prod, 800, { regularizeReason: "Llegaron 44 de más, contadas en Codificado", idempotencyKey: key }); // reintento de red
      const t = await q("select quantity::float8 as quantity, note, status from work_item_codificado_transfers where work_item_id = $1 and status = 'ACTIVA' order by seq", [id]);
      expect(t.map((r) => r.quantity)).toEqual([756, 44]);
      expect(String(t[1]!.note)).toMatch(/Regularización.*44 de más/);
      expect((await q("select 1 from operational_events where work_item_id = $1 and type = 'RECEPTION_REGULARIZED'", [child]))).toHaveLength(1);
      expect((await (await svc()).getWorkPartials(id, masivo)).produced).toBe(1037); // 800 ≤ 1.037 ya producidas: no se inventa producción
    });
  });

  it("dos confirmaciones simultáneas con la misma clave no duplican; con claves distintas suman dos entregas reales", { timeout: 60_000 }, async () => {
    const id = await scenario("PRODUCCION");
    const key = randomUUID();
    await Promise.all([reg(id, 495, "PRODUCCION", { confirmProduced: true, idempotencyKey: key }), reg(id, 495, "PRODUCCION", { confirmProduced: true, idempotencyKey: key })]);
    expect(await (await svc()).getWorkPartials(id, masivo)).toMatchObject({ delivered: 1251, produced: 1251 });
    await reg(id, 100, "PRODUCCION", { confirmProduced: true });
    await reg(id, 200, "PRODUCCION", { confirmProduced: true });
    expect(await (await svc()).getWorkPartials(id, masivo)).toMatchObject({ delivered: 1551, produced: 1551, excess: 51, pending: 0, closed: false });
  });

  it("CODIFICADO con envío total: la casilla vale hasta lo RECIBIDO; por encima, solo regularización de Producción", { timeout: 60_000 }, async () => {
    const { assignWorkItemDurable } = await import("@/lib/planning/work-assignment-service");
    const id = (await assignWorkItemDurable({ sector: "CODIFICADO", client: `ENVIO TOTAL ${RUN}`, product: "DP-57654", plannedQuantity: "1500", unit: "un.", plannedDate: "2031-06-10", idempotencyKey: randomUUID() } as never, prod, randomUUID())).item.id as string;
    await q("update work_items set finished_qty = '1037', via_codificado = true, packaging_total_units = 1100 where id = $1", [id]);
    const cod = { email: "it-sp-cod3@laboratoriogenus.com.ar", sector: "CODIFICADO" as const, displayName: "IT Codificado" };
    const go = async (actor: typeof cod | typeof prod, quantity: number, over: Record<string, unknown> = {}) => (await svc()).registerWorkPartial({ workItemId: id, quantity, destination: "PRODUCCION", idempotencyKey: randomUUID(), ...over }, actor);
    await go(cod, 756);
    await expect(go(cod, 495, { confirmProduced: true })).rejects.toThrow(/recibió 1100/);
    expect(await go(cod, 344, { confirmProduced: true })).toMatchObject({ delivered: 1100, produced: 1100 });
    const v = await go(prod, 151, { confirmProduced: true, regularizeReason: "Conteo físico en Codificado" });
    expect(v).toMatchObject({ delivered: 1251, produced: 1251, pending: 249 });
    expect(Number((await q("select packaging_total_units from work_items where id = $1", [id]))[0]!.packaging_total_units)).toBe(1251);
    expect(await q("select 1 from operational_events where work_item_id = $1 and type = 'RECEPTION_REGULARIZED'", [id])).toHaveLength(1);
  });

  it("la observación opcional del parcial queda guardada en los dos destinos", { timeout: 60_000 }, async () => {
    const id = await scenario("PRODUCCION");
    await reg(id, 10, "PRODUCCION", { observation: "  caja golpeada  " });
    expect((await q("select observations from work_item_delivery_lines where work_item_id = $1 order by sequence desc limit 1", [id]))[0]!.observations).toBe("caja golpeada");
    await reg(id, 10, "CODIFICADO", { confirmProduced: true, observation: "va sin estuche" });
    expect((await q("select note from work_item_codificado_transfers where work_item_id = $1 order by seq desc limit 1", [id]))[0]!.note).toBe("va sin estuche");
  });

  it("después de anular un parcial, el siguiente no repite su número", { timeout: 60_000 }, async () => {
    const id = await scenario("PRODUCCION"); // quedó anulado el 1 (266) y vigente el 2 (756)
    await reg(id, 10, "PRODUCCION");
    await reg(id, 10, "PRODUCCION");
    const seqs = (await q("select sequence from work_item_delivery_lines where work_item_id = $1 order by sequence", [id])).map((r) => Number(r.sequence));
    expect(seqs).toEqual([1, 2, 3, 4]);
  });
});
