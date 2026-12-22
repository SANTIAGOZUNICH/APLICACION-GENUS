/**
 * Stock ME NUNCA negativo, validado en la transacción de Postgres real: egreso exacto / insuficiente / concurrente,
 * edición y anulación de ingresos, ajuste negativo. Datos ficticios «IT-NEG-*». Se SALTA sin base marcada.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const dep = { email: "it-neg-dep@laboratoriogenus.com.ar", sector: "DEPOSITO" as const, displayName: "IT Depósito" };

describe.skipIf(Boolean(PROBLEM))(`Stock ME sin negativos en Postgres${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];
  const clean = async () => {
    for (const t of ["inv_me_ingresos", "inv_me_salidas", "inv_me_materials"]) await q(`delete from ${t} where payload->>'codigo' like 'IT-NEG-%'`);
    await q("delete from inv_ajustes where payload->>'motivo' like 'IT-NEG%'");
  };
  const stock = async (cod: string) => (await import("@/lib/inventory/me-planilla-db")).meStockByCodigoDb(cod);
  /** Un «request» nuevo: hidrata desde la base, como cada llamada a la API. */
  async function request() {
    const { MemoryInventoryRepo } = await import("@/lib/inventory/memory-repo");
    const { InventoryService } = await import("@/lib/inventory/inventory-service");
    const { hydrateInventoryFromNeon, persistInventorySnapshot } = await import("@/lib/inventory/neon-persist");
    const repo = new MemoryInventoryRepo();
    await hydrateInventoryFromNeon(repo, { force: true });
    return { repo, svc: new InventoryService(repo), save: () => persistInventorySnapshot(repo) };
  }
  async function ingresar(cod: string, n: number, extra: Record<string, unknown> = {}) {
    const r = await request();
    const row = r.svc.upsertMeIngreso(dep, { codigo: cod, descripcionInsumo: "Envase IT", bultos: 1, cantidad: n, fecha: "2026-11-03", remitoNro: `R-${cod}-${n}`, ...extra });
    await r.save();
    return row;
  }
  async function egresar(cod: string, n: number) {
    const r = await request();
    r.svc.upsertMeSalida(dep, { codigo: cod, cantidad: n, bultos: 1, cliente: "CLIENTE IT", descripcion: "Envase IT", descuentaStock: true, motivoSalida: "DESCARTE" } as never);
    await r.save();
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.GENUS_E2E_DATABASE_URL!;
    const { Pool, neonConfig } = await import("@neondatabase/serverless");
    neonConfig.webSocketConstructor = (await import("ws")).default as never;
    pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
    await assertMarkedDatabase(q);
    vi.resetModules();
    await clean();
  }, 90_000);
  afterAll(async () => {
    await clean().catch(() => undefined);
    await pool?.end();
  });

  it("5000 − 1200 = 3800; 500 − 700 se rechaza con código, disponible y faltante; el stock no cambia", async () => {
    await ingresar("IT-NEG-A", 5000);
    await egresar("IT-NEG-A", 1200);
    expect(await stock("IT-NEG-A")).toBe(3800);
    await ingresar("IT-NEG-B", 500);
    await expect(egresar("IT-NEG-B", 700)).rejects.toThrow(/IT-NEG-B.*disponible 500.*faltan 200/s);
    expect(await stock("IT-NEG-B")).toBe(500);
    // el rechazo NO deja una salida a medias en la base
    expect(await q("select 1 from inv_me_salidas where payload->>'codigo' = 'IT-NEG-B'")).toHaveLength(0);
  });

  it("consumir todo deja exactamente 0 y con 0 unidades ya no se puede egresar", async () => {
    await ingresar("IT-NEG-C", 300);
    await egresar("IT-NEG-C", 300);
    expect(await stock("IT-NEG-C")).toBe(0);
    await expect(egresar("IT-NEG-C", 1)).rejects.toThrow(/faltan 1/);
    expect(await stock("IT-NEG-C")).toBe(0);
  });

  it("dos egresos simultáneos que juntos superan el stock: se aplica UNO y el otro se rechaza (nunca negativo)", async () => {
    await ingresar("IT-NEG-D", 1000);
    const res = await Promise.allSettled([egresar("IT-NEG-D", 600), egresar("IT-NEG-D", 600)]);
    expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(res.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(await stock("IT-NEG-D")).toBe(400);
  });

  it("editar a la baja o anular un ingreso ya consumido se rechaza; sin consumo se permite", async () => {
    const ing = await ingresar("IT-NEG-E", 1000);
    await egresar("IT-NEG-E", 800);
    const { patchMeSheetCells } = await import("@/lib/inventory/me-planilla-db");
    const cur = (await q("select payload from inv_me_ingresos where id = $1::uuid", [ing.id]))[0]!.payload as { updatedAt: string };
    await expect(patchMeSheetCells(dep, "me_ingresos", [{ id: ing.id, field: "cantidad", value: "500", expectedVersion: cur.updatedAt }])).rejects.toThrow(/IT-NEG-E.*disponible 200/s);
    expect(await stock("IT-NEG-E")).toBe(200);
    const r = await request();
    expect(() => r.svc.anularMeIngreso(dep, ing.id, "IT prueba")).not.toThrow();
    await expect(r.save()).rejects.toThrow(/Stock insuficiente de IT-NEG-E/);
    expect(await stock("IT-NEG-E")).toBe(200);
    // bajar a lo consumido (800) sí se permite: queda en 0
    await patchMeSheetCells(dep, "me_ingresos", [{ id: ing.id, field: "cantidad", value: "800", expectedVersion: cur.updatedAt }]);
    expect(await stock("IT-NEG-E")).toBe(0);
  });

  it("ajuste de Inventario ME a un valor negativo se rechaza", async () => {
    await ingresar("IT-NEG-F", 100);
    const { patchMeSheetCells } = await import("@/lib/inventory/me-planilla-db");
    const m = (await q("select id, payload from inv_me_materials where payload->>'codigo' = 'IT-NEG-F'"))[0]!;
    const v = (m.payload as { updatedAt: string }).updatedAt;
    await expect(patchMeSheetCells(dep, "me_inventario", [{ id: String(m.id), field: "stockTotal", value: "-5", expectedVersion: v, expectedValue: "100" }])).rejects.toThrow(/≥ 0|negativo/);
    expect(await stock("IT-NEG-F")).toBe(100);
  });
});
