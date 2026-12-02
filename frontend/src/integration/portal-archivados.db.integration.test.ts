/**
 * Portal — pedidos ARCHIVADOS (0105) en Postgres real: solo entregados, persistente, idempotente, aislado entre clientes,
 * visible desde cualquier dispositivo (listArchivedOrderIds + firma de datos), reversible y SIN efectos colaterales
 * (ni avisos, ni push, ni cambio de estado/cantidades de GENUS OS). Un pedido en proceso con unidades para retirar nunca se archiva.
 * Se SALTA sin base local marcada.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const produccion = { email: "it-ar-prod@laboratoriogenus.com.ar", sector: "PRODUCCION", displayName: "IT Producción" };
const RUN = randomUUID().slice(0, 5).toUpperCase();

describe.skipIf(Boolean(PROBLEM))(`Portal: pedidos archivados en Postgres real${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];
  let A = { id: "", code: "" };
  let B = { id: "", code: "" };
  let pedidos: ReturnType<typeof import("@/lib/production-pedidos/service").getProductionPedidosService>;
  const sess = (c: { id: string; code: string }) => ({ clientId: c.id, publicCode: c.code, clientName: "x", username: "it-ar" }) as never;
  const ds = () => import("@/lib/portal/data-service");
  const orderOf = async (c: { id: string }, op: string) => (await (await ds()).loadPortalOverview(c.id)).overview.orders.find((o) => o.orderRef === op)!;
  const counts = async () => (await q("select (select count(*) from portal_push_outbox)::int as o, (select count(*) from portal_notifications)::int as p, (select count(*) from os_notifications)::int as s"))[0];

  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.GENUS_E2E_DATABASE_URL!;
    process.env.VITEST = "false";
    (process.env as Record<string, string | undefined>).NODE_ENV = "development";
    delete process.env.GENUS_FEATURE_MEMORY;
    process.env.PORTAL_AUTH_SECRET = "it-ar-secret-".padEnd(40, "x");
    process.env.GENUS_PORTAL_PUSH_INLINE = "off";
    const { Pool, neonConfig } = await import("@neondatabase/serverless");
    neonConfig.webSocketConstructor = (await import("ws")).default as never;
    pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
    await assertMarkedDatabase(q);
    vi.resetModules();
    const adm = await import("@/lib/portal/admin-service");
    const a = await adm.createClient(produccion as never, { displayName: `IT AR A ${RUN}`, aliases: [`IT AR A ${RUN}`], emails: [] });
    const b = await adm.createClient(produccion as never, { displayName: `IT AR B ${RUN}`, aliases: [`IT AR B ${RUN}`], emails: [] });
    A = { id: a.id, code: a.publicCode };
    B = { id: b.id, code: b.publicCode };
    pedidos = (await import("@/lib/production-pedidos/service")).getProductionPedidosService();
  }, 180_000);
  afterAll(async () => {
    await pool?.end();
  });

  it("archivar exige pedido ENTREGADO del propio cliente; es idempotente, reversible, aislado, sin avisos ni cambios productivos", async () => {
    const { setOrderArchived, listArchivedOrderIds, portalDataSignature, resetPortalDataSignatureCache } = await ds();
    const opDone = `OP-AR-${RUN}-D`;
    const opOpen = `OP-AR-${RUN}-O`;
    const done = await pedidos.create(produccion as never, { op: opDone, cliente: `IT AR A ${RUN}`, producto: `PROD D ${RUN}`, q: 100, portalClientId: A.id } as never);
    await pedidos.create(produccion as never, { op: opOpen, cliente: `IT AR A ${RUN}`, producto: `PROD O ${RUN}`, q: 100, portalClientId: A.id } as never);
    await pedidos.update(produccion as never, done.id, { op: opDone, cliente: `IT AR A ${RUN}`, producto: `PROD D ${RUN}`, q: 100, estado: "ENTREGADO", confirmClosureWithShortfall: true, closureReason: "Cierre de prueba (merma autorizada)" } as never);
    const oDone = await orderOf(A, opDone);
    const oOpen = await orderOf(A, opOpen);
    expect(oDone.status.id).toBe(6);
    expect(oOpen.status.id).not.toBe(6);

    // En proceso: no se puede archivar. Inexistente / de otro cliente: tampoco.
    expect(await setOrderArchived(sess(A), oOpen.id, true)).toEqual({ ok: false, reason: "not_delivered" });
    expect(await setOrderArchived(sess(A), "no-existe-0000", true)).toEqual({ ok: false, reason: "not_found" });
    expect(await setOrderArchived(sess(B), oDone.id, true)).toEqual({ ok: false, reason: "not_found" });
    expect(await listArchivedOrderIds(A.id)).toEqual([]);

    const before = await counts();
    const pedidoBefore = (await q("select estado, q, updated_at::text as u from production_pedidos where id = $1::uuid", [done.id]))[0];
    resetPortalDataSignatureCache();
    const sig0 = await portalDataSignature(Date.now() + 10_000);
    // Archivar dos veces a la vez = una sola fila.
    const [r1, r2] = await Promise.all([setOrderArchived(sess(A), oDone.id, true), setOrderArchived(sess(A), oDone.id, true)]);
    expect([r1, r2].every((r) => r.ok)).toBe(true);
    expect([r1, r2].filter((r) => r.ok && r.changed)).toHaveLength(1);
    expect(await listArchivedOrderIds(A.id)).toEqual([oDone.id]);
    expect(await listArchivedOrderIds(B.id)).toEqual([]); // aislamiento
    // La firma de datos cambia: otros dispositivos ven el archivado en su próximo poll (no reciben un 304 viejo).
    expect(await portalDataSignature(Date.now() + 20_000)).not.toBe(sig0);
    // Sin efectos colaterales.
    expect(await counts()).toEqual(before);
    expect((await q("select estado, q, updated_at::text as u from production_pedidos where id = $1::uuid", [done.id]))[0]).toEqual(pedidoBefore);
    expect((await orderOf(A, opDone)).status.id).toBe(6);

    // Desarchivar: reversible e idempotente.
    expect(await setOrderArchived(sess(A), oDone.id, false)).toEqual({ ok: true, archived: false, changed: true });
    expect(await setOrderArchived(sess(A), oDone.id, false)).toEqual({ ok: true, archived: false, changed: false });
    expect(await listArchivedOrderIds(A.id)).toEqual([]);
    expect(await counts()).toEqual(before);
  }, 240_000);
});
