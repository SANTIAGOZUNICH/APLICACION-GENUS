/**
 * Portal — RENDIMIENTO del seguimiento (Bloque F) contra un Postgres de PRUEBA real.
 *  - Cuenta las consultas de `loadPortalOverview` (objetivo: un solo índice de nombres, `findClientWorkIds` acotado).
 *  - `findClientWorkIds` devuelve EXACTAMENTE lo mismo que el algoritmo anterior (vínculo por ID, históricos por nombre, conflictos).
 *  - La firma barata de versión cambia ante cualquier alta/edición/anulación que ve el overview y es estable si nada cambió.
 * Se SALTA sin base local marcada.
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const prod = { email: "it-portal-perf@laboratoriogenus.com.ar", sector: "PRODUCCION", displayName: "IT Producción" };
const RUN = randomUUID().slice(0, 6).toUpperCase();
const NAME_A = `IT PERF A ${RUN}`;
const NAME_B = `IT PERF B ${RUN}`;
const NAME_HIST = `IT PERF HIST ${RUN}`;

describe.skipIf(Boolean(PROBLEM))(`Portal: rendimiento del seguimiento${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];
  let planning: import("@/lib/planning/planning-service").PlanningService;
  let weekId = "";
  let A = { id: "" };
  let B = { id: "" };
  const ids: Record<string, string> = {};
  const data = () => import("@/lib/portal/data-service");

  async function mkWork(client: string, product: string, sector: string, pedido: string | null = null) {
    const it = await planning.createItem(weekId, { plannedDate: "2039-03-08", client, product, plannedQuantity: "1000", unit: "un", sector, ...(sector === "ELABORACION" ? { branchOwner: "Cristian" } : { line: "Línea 1" }) } as never, prod as never);
    await q("update work_items set production_pedido_id = $2::uuid where id = $1", [it.id, pedido]);
    return it.id;
  }
  async function mkPedido(op: string, producto: string, cliente: string) {
    const [r] = await q("insert into production_pedidos (op, producto, cliente, estado, created_by, created_by_sector) values ($1, $2, $3, 'EN_PROCESO', 'IT', 'PRODUCCION') returning id::text as id", [op, producto, cliente]);
    return String(r!.id);
  }
  /** Ejecutor que cuenta cada consulta. */
  async function counting() {
    const { requireDb } = await import("@/lib/portal/store");
    const real = requireDb();
    let n = 0;
    return { db: { execute: (query: ReturnType<typeof sql>) => { n++; return real.execute(query); } } as never, count: () => n };
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.GENUS_E2E_DATABASE_URL!;
    process.env.PORTAL_AUTH_SECRET = "it-portal-secret-".padEnd(40, "x");
    const { Pool, neonConfig } = await import("@neondatabase/serverless");
    neonConfig.webSocketConstructor = (await import("ws")).default as never;
    pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
    await assertMarkedDatabase(q);
    vi.resetModules();
    const { PlanningService } = await import("@/lib/planning/planning-service");
    const { DrizzlePlanningRepository } = await import("@/lib/planning/drizzle-repository");
    planning = new PlanningService(new DrizzlePlanningRepository());
    const weekStart = "2039-03-07";
    const week = (await planning.listWeeks(weekStart))[0] ?? (await planning.createWeek({ weekStart, label: "IT perf" }, prod as never));
    weekId = week.id;
    const adm = await import("@/lib/portal/admin-service");
    const a = await adm.createClient(prod, { displayName: `Perf A ${RUN}`, aliases: [NAME_A, NAME_HIST] });
    const b = await adm.createClient(prod, { displayName: `Perf B ${RUN}`, aliases: [NAME_B] });
    A = { id: a.id };
    B = { id: b.id };
    // Vinculados por ID (pedido con ID de A y de B) + históricos sin ningún ID (por nombre) + conflicto (ID del trabajo ≠ ID del pedido).
    const pedA = await mkPedido(`OP-PA-${RUN}`, "PERF A1", NAME_A);
    const pedB = await mkPedido(`OP-PB-${RUN}`, "PERF B1", NAME_B);
    await q("update production_pedidos set portal_client_id = $2::uuid where id = $1::uuid", [pedA, A.id]);
    await q("update production_pedidos set portal_client_id = $2::uuid where id = $1::uuid", [pedB, B.id]);
    ids.byIdA = await mkWork(NAME_A, "PERF A1", "ELABORACION", pedA);
    ids.byIdB = await mkWork(NAME_B, "PERF B1", "ENVASADO_MASIVO", pedB);
    ids.histA = await mkWork(NAME_HIST, "PERF HIST", "ENVASADO_MASIVO");
    ids.histOwnerless = await mkWork(`NOMBRE SIN CLIENTE ${RUN}`, "PERF SIN DUEÑO", "ENVASADO_MASIVO");
    ids.conflict = await mkWork(NAME_A, "PERF CONFLICTO", "ENVASADO_MASIVO", pedB);
    await q("update work_items set portal_client_id = $2::uuid where id = $1::uuid", [ids.conflict, A.id]); // trabajo → A, pedido → B: gana el del pedido (B)
    await q("update work_items set portal_client_id = null where id in ($1::uuid, $2::uuid)", [ids.histA, ids.histOwnerless]);
    // Ruido: muchos históricos sin ID de otros nombres (lo que antes se traía y evaluaba fila por fila en cada poll).
    for (let i = 0; i < 12; i++) {
      const w = await mkWork(`RUIDO ${RUN} ${i % 3}`, `PERF RUIDO ${i}`, "ENVASADO_MASIVO");
      await q("update work_items set portal_client_id = null where id = $1::uuid", [w]);
    }
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
  });

  /** El algoritmo ANTERIOR (referencia): trae todo candidato con su nombre y filtra en memoria. */
  async function legacyIds(clientId: string): Promise<string[]> {
    const { requireDb } = await import("@/lib/portal/store");
    const { loadNameIndex } = await import("@/lib/portal/client-link");
    const { belongsToClient, workOwner } = await import("@/lib/portal/client-link-rules");
    const db = requireDb();
    const index = await loadNameIndex(db);
    const rows = (await db.execute(sql`
      select w.id::text as id, w.client, w.portal_client_id::text as wid, p.portal_client_id::text as pid
        from work_items w
        left join production_pedidos p on p.id = w.production_pedido_id and p.deleted_at is null
       where w.deleted_at is null and w.operational_cancelled_at is null and w.operational_status <> 'cancelado' and w.status::text <> 'CANCELADO'
         and (w.portal_client_id = ${clientId}::uuid or p.portal_client_id = ${clientId}::uuid or (w.portal_client_id is null and p.portal_client_id is null))`)).rows as Record<string, unknown>[];
    return rows.filter((r) => belongsToClient(workOwner(r.wid ? String(r.wid) : null, r.pid ? String(r.pid) : null), r.client, clientId, index)).map((r) => String(r.id));
  }

  it("findClientWorkIds devuelve exactamente lo mismo que el algoritmo anterior (ID, histórico por nombre, conflicto, ruido)", async () => {
    const { findClientWorkIds } = await data();
    const { requireDb } = await import("@/lib/portal/store");
    // El índice de una consulta equivale al de client-link (2 consultas).
    const { loadNameIndex } = await import("@/lib/portal/client-link");
    const once = await (await data()).loadNameIndexOnce(requireDb());
    const two = await loadNameIndex(requireDb());
    expect([...once.entries()].map(([k, v]) => [k, [...v].sort()]).sort()).toEqual([...two.entries()].map(([k, v]) => [k, [...v].sort()]).sort());
    for (const c of [A.id, B.id]) {
      const now = (await findClientWorkIds(requireDb(), c)).sort();
      expect(now).toEqual((await legacyIds(c)).sort());
    }
    const a = await findClientWorkIds(requireDb(), A.id);
    expect(a).toContain(ids.byIdA);
    expect(a).toContain(ids.histA); // histórico por nombre inequívoco
    expect(a).not.toContain(ids.conflict); // pedido de B manda
    expect(a).not.toContain(ids.histOwnerless);
    expect(await findClientWorkIds(requireDb(), B.id)).toContain(ids.conflict);
  });

  it("loadPortalOverview: cantidad de consultas acotada (índice de nombres UNA vez)", async () => {
    const { loadPortalOverview } = await data();
    const c = await counting();
    await loadPortalOverview(A.id, new Date(), c.db);
    // Antes: 16 (índice ×2 = 4 consultas + 1 ids + 7 facts + confirmaciones + calendario + pedidos). Ahora: índice ×1 (1 consulta) + 2 ids (paralelas, acotadas) + 7 facts + 3.
    console.log(`[perf] consultas por loadPortalOverview = ${c.count()}`);
    expect(c.count()).toBeLessThanOrEqual(13);
  });

  it("la firma de versión es estable si nada cambió y cambia con cualquier alta/edición/anulación visible", async () => {
    const { portalDataSignature, resetPortalDataSignatureCache } = await data();
    const { requireDb } = await import("@/lib/portal/store");
    const db = requireDb();
    let t = 1_000_000;
    const sig = async () => {
      resetPortalDataSignatureCache();
      t += 10_000;
      return portalDataSignature(t, db);
    };
    const s0 = await sig();
    expect(s0).toBeTruthy();
    expect(await sig()).toBe(s0);
    // edición de un trabajo
    await q("update work_items set progress_updated_at = now() + interval '1 second', updated_at = now() + interval '1 second' where id = $1::uuid", [ids.byIdA]);
    const s1 = await sig();
    expect(s1).not.toBe(s0);
    // evento operativo nuevo
    await q("insert into operational_events (work_item_id, type, actor_email, actor_sector) values ($1, 'ITEM_ASSIGNED', 'it', 'PRODUCCION')", [ids.byIdA]);
    const s2 = await sig();
    expect(s2).not.toBe(s1);
    // aviso al cliente (alta) y lectura
    const [n] = await q("insert into portal_notifications (client_id, kind, dedupe_key, title, body) values ($1::uuid, 'RECIBIDO', $2, 't', 'b') returning id::text as id", [A.id, `perf-${RUN}`]);
    const s3 = await sig();
    expect(s3).not.toBe(s2);
    await q("update portal_notifications set read_at = now() where id = $1::uuid", [n!.id]);
    expect(await sig()).not.toBe(s3);
    // estable otra vez
    const s4 = await sig();
    expect(await sig()).toBe(s4);
  });

  it("la firma se comparte dentro de la ventana (UNA consulta para N clientes) y se recalcula al vencer", async () => {
    const { portalDataSignature, resetPortalDataSignatureCache } = await data();
    const c = await counting();
    resetPortalDataSignatureCache();
    const t0 = 5_000_000;
    await Promise.all([portalDataSignature(t0, c.db), portalDataSignature(t0 + 100, c.db), portalDataSignature(t0 + 1500, c.db)]);
    expect(c.count()).toBe(1);
    await portalDataSignature(t0 + 2500, c.db);
    expect(c.count()).toBe(2);
  });
});
