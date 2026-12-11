/**
 * Portal de Clientes: el estado visible respeta la fecha planificada del sector siguiente (Postgres real).
 * Elaboración terminada y derivada a Envasado NO muestra «En envasado» antes de la fecha de Envasado (o sin fecha); al llegar la fecha
 * sí; una reprogramación cambia el resultado sola; ELABORACIÓN sin derivar no avanza aunque llegue la fecha; el estado interno
 * (work_items / eventos) NO se modifica; la notificación push usa exactamente el mismo estado visible. Se SALTA sin base local marcada.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const prod = { email: "it-vf-prod@laboratoriogenus.com.ar", sector: "PRODUCCION", displayName: "IT Producción" };
const RUN = randomUUID().slice(0, 5).toUpperCase();

describe.skipIf(Boolean(PROBLEM))(`Portal: estado visible por fecha planificada en Postgres real${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];
  let C = { id: "", code: "" };
  const NAME = `IT VF PIELLE ${RUN}`;
  const todayBA = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires" }).format(new Date());
  const addDays = (iso: string, d: number) => new Date(Date.parse(`${iso}T12:00:00Z`) + d * 86_400_000).toISOString().slice(0, 10);
  let n = 0;

  /** Pedido con Elaboración TERMINADA y derivada a Envasado (eventos reales) y Envasado con `envDate`. */
  async function mk(label: string, envDate: string | null, opts: { derived?: boolean } = {}) {
    const op = `OP-VF-${label}-${RUN}`;
    const producto = `PROD ${label} ${RUN}`;
    const [p] = await q("insert into production_pedidos (op, producto, cliente, estado, created_by, created_by_sector) values ($1,$2,$3,'EN_PROCESO','IT','PRODUCCION') returning id::text as id", [op, producto, NAME]);
    const { assignWorkItemDurable } = await import("@/lib/planning/work-assignment-service");
    const mkWork = async (sector: string, plannedDate: string | null) => {
      const r = await assignWorkItemDurable({ sector, client: NAME, product: producto, plannedQuantity: "1000", unit: "un", ...(sector === "ELABORACION" ? { branchOwner: "Cristian" } : { line: "Línea 1" }), productionPedidoId: p!.id, plannedDate: plannedDate ?? undefined, idempotencyKey: `vf-${RUN}-${label}-${sector}-${++n}` } as never, prod as never, randomUUID());
      return r.item.id as string;
    };
    const elab = await mkWork("ELABORACION", addDays(todayBA(), -10));
    const env = await mkWork("ENVASADO_MASIVO", envDate);
    if (envDate === null) await q("update work_items set planned_date = null where id = $1::uuid", [env]);
    await q("update work_items set operational_status = 'completo', completed_at = now() - interval '1 day' where id = $1::uuid", [elab]);
    if (opts.derived !== false) {
      await q("insert into operational_events (work_item_id, type, actor_email, actor_sector) values ($1::uuid,'SENT_TO_ENVASADO','it','ELABORACION'), ($2::uuid,'RECEIVED_FROM_ELABORACION','it','ENVASADO_MASIVO')", [elab, env]);
    }
    return { op, producto, elab, env, pedido: p!.id as string };
  }
  const visible = async (producto: string) => {
    const { loadPortalOverview } = await import("@/lib/portal/data-service");
    const { overview } = await loadPortalOverview(C.id);
    const prodV = overview.products.find((x) => x.product === producto)!;
    return { stage: prodV.stage as string };
  };
  const internal = async (id: string) => (await q("select sector, operational_status, planned_date::text as pd from work_items where id = $1::uuid", [id]))[0];

  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.GENUS_E2E_DATABASE_URL!;
    process.env.VITEST = "false";
    (process.env as Record<string, string | undefined>).NODE_ENV = "development";
    delete process.env.GENUS_FEATURE_MEMORY;
    process.env.PORTAL_AUTH_SECRET = "it-vf-secret-".padEnd(40, "x");
    process.env.GENUS_PORTAL_PUSH_INLINE = "off";
    process.env.PORTAL_CUTOFF_DATE = "off";
    const { Pool, neonConfig } = await import("@neondatabase/serverless");
    neonConfig.webSocketConstructor = (await import("ws")).default as never;
    pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
    await assertMarkedDatabase(q);
    vi.resetModules();
    const a = await (await import("@/lib/portal/admin-service")).createClient(prod as never, { displayName: NAME, aliases: [NAME], emails: [] });
    C = { id: a.id, code: a.publicCode };
  }, 180_000);
  afterAll(async () => {
    await pool?.end();
  });

  it("derivado a Envasado pero con fecha FUTURA o SIN fecha: el cliente ve Elaboración; con fecha de hoy o vencida: Envasado; lo interno no cambia", async () => {
    const fut = await mk("FUT", addDays(todayBA(), 6));
    const sin = await mk("SIN", null);
    const hoy = await mk("HOY", todayBA());
    const pas = await mk("PAS", addDays(todayBA(), -2));
    const before = await internal(fut.env);
    expect((await visible(fut.producto)).stage).toBe("ELABORACION");
    expect((await visible(sin.producto)).stage).toBe("ELABORACION");
    expect((await visible(hoy.producto)).stage).toBe("ENVASADO");
    expect((await visible(pas.producto)).stage).toBe("ENVASADO");
    // El flujo operativo interno sigue igual: Envasado conserva su sector, estado y fecha; los eventos de derivación siguen registrados.
    expect(await internal(fut.env)).toEqual(before);
    expect(before).toMatchObject({ sector: "ENVASADO_MASIVO" });
    expect((await q("select count(*)::int as c from operational_events where work_item_id = $1::uuid and type = 'RECEIVED_FROM_ELABORACION'", [fut.env]))[0]!.c).toBe(1);
  }, 300_000);

  it("reprogramación: adelantar la fecha de Envasado a hoy lo muestra; postergarla lo vuelve a Elaboración", async () => {
    const m = await mk("REP", addDays(todayBA(), 9));
    expect((await visible(m.producto)).stage).toBe("ELABORACION");
    await q("update work_items set planned_date = $2::date where id = $1::uuid", [m.env, todayBA()]);
    expect((await visible(m.producto)).stage).toBe("ENVASADO");
    await q("update work_items set planned_date = $2::date where id = $1::uuid", [m.env, addDays(todayBA(), 3)]);
    expect((await visible(m.producto)).stage).toBe("ELABORACION");
  }, 300_000);

  it("fecha alcanzada pero Elaboración SIN derivar: no avanza falsamente", async () => {
    const m = await mk("NOD", todayBA(), { derived: false });
    expect((await visible(m.producto)).stage).toBe("ELABORACION");
  }, 300_000);

  it("Elaboración sigue en curso con Envasado ya con fecha de hoy: sigue en Elaboración (no pasa solo por la fecha)", async () => {
    const m = await mk("CUR", todayBA(), { derived: false });
    await q("update work_items set operational_status = 'en_curso', completed_at = null where id = $1::uuid", [m.elab]);
    expect((await visible(m.producto)).stage).toBe("ELABORACION");
  }, 300_000);

  it("estado comercial del pedido (el mismo que lee el push): no es «En envasado» antes de la fecha y lo es al llegar", async () => {
    const m = await mk("PSH", addDays(todayBA(), 4));
    const { loadPortalOverview } = await import("@/lib/portal/data-service");
    const statusId = async () => (await loadPortalOverview(C.id)).overview.orders.find((o) => o.orderRef === m.op)!.status.id;
    expect(await statusId()).toBeLessThanOrEqual(3);
    await q("update work_items set planned_date = $2::date where id = $1::uuid", [m.env, todayBA()]);
    expect(await statusId()).toBe(4);
  }, 300_000);
});
