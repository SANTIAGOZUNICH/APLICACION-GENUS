/**
 * Ingresos ME → Inventario ME contra Postgres de PRUEBA real: todo ingreso válido impacta el stock del material EXISTENTE
 * (sin duplicar por espacios/mayúsculas), una sola vez, también con filas incompletas completadas después, ediciones y cambio de código.
 * Datos ficticios «IT-CERO-*». Se SALTA sin base marcada.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const dep = { email: "it-cero-dep@laboratoriogenus.com.ar", sector: "DEPOSITO" as const, displayName: "IT Depósito" };

describe.skipIf(Boolean(PROBLEM))(`Ingresos ME: el material no puede quedar en 0 con la cantidad cargada${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];
  const clean = async () => {
    for (const t of ["inv_me_ingresos", "inv_me_salidas", "inv_me_materials"]) await q(`delete from ${t} where payload->>'codigo' like 'IT-CERO-%'`);
  };
  const mods = async () => ({ plan: await import("@/lib/inventory/me-planilla-db"), rows: await import("@/lib/inventory/sheet-rows") });
  /** El mismo camino que la API: hidratar, ejecutar el comando del servicio y persistir. */
  async function conServicio(fn: (s: ReturnType<typeof import("@/lib/inventory/get-inventory-service").getInventoryService>) => unknown) {
    const { memoryInventoryRepo } = await import("@/lib/inventory/memory-repo");
    const { hydrateInventoryFromNeon, persistInventorySnapshot } = await import("@/lib/inventory/neon-persist");
    const { getInventoryService } = await import("@/lib/inventory/get-inventory-service");
    await hydrateInventoryFromNeon(memoryInventoryRepo, { force: true });
    fn(getInventoryService());
    await persistInventorySnapshot(memoryInventoryRepo);
  }
  /** Una fila en blanco nueva de la planilla (como la ve el usuario). */
  async function blank(): Promise<{ id: string; v: string }> {
    const { rows } = await mods();
    await rows.ensureBlankTail(dep, "me_ingresos", 5, { append: true });
    const r = (await q("select id, payload from inv_me_ingresos where (payload->>'codigo' is null or payload->>'codigo' = '') order by load_seq desc limit 1"))[0]!;
    return { id: String(r.id), v: String((r.payload as { updatedAt: string }).updatedAt) };
  }
  async function cell(id: string, field: string, value: string) {
    const { plan } = await mods();
    const cur = (await q("select payload from inv_me_ingresos where id = $1::uuid", [id]))[0]!.payload as { updatedAt: string };
    return plan.patchMeSheetCells(dep, "me_ingresos", [{ id, field, value, expectedVersion: cur.updatedAt }]);
  }
  const mats = (cod: string) => q("select id, payload from inv_me_materials where upper(btrim(payload->>'codigo')) = upper($1)", [cod]);
  const stock = async (cod: string) => (await mods()).plan.meStockByCodigoDb(cod);
  /** Lo que muestra Inventario ME (servicio hidratado desde la base). */
  async function inventario(cod: string) {
    const { memoryInventoryRepo } = await import("@/lib/inventory/memory-repo");
    const { hydrateInventoryFromNeon } = await import("@/lib/inventory/neon-persist");
    const { getInventoryService } = await import("@/lib/inventory/get-inventory-service");
    await hydrateInventoryFromNeon(memoryInventoryRepo, { force: true });
    return getInventoryService().listMeInventario(dep).filter((r) => r.codigo === cod.toUpperCase());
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

  it("código + cantidad SIN bultos (la columna CANTIDAD cargada): Inventario muestra la cantidad", { timeout: 60_000 }, async () => {
    const b = await blank();
    await cell(b.id, "codigo", "IT-CERO-A1");
    await cell(b.id, "cantidad", "5000");
    expect(await stock("IT-CERO-A1")).toBe(5000);
    expect((await inventario("IT-CERO-A1"))[0]!.cantidadTotal).toBe(5000);
  });

  it("fila en blanco que ya existía al hacerse el reinicio y se completa DESPUÉS: el ingreso es nuevo e impacta", { timeout: 90_000 }, async () => {
    const b = await blank();
    const { ME_REINICIO_STATEMENTS } = await import("@/lib/inventory/me-reinicio");
    await q("delete from inv_me_reinicios");
    for (const stmt of ME_REINICIO_STATEMENTS) await q(stmt);
    await cell(b.id, "codigo", "IT-CERO-B1");
    await cell(b.id, "bultos", "2");
    await cell(b.id, "cantidad", "500");
    expect(await stock("IT-CERO-B1")).toBe(1000);
    expect((await inventario("IT-CERO-B1"))[0]!.cantidadTotal).toBe(1000);
  });

  it("alta por formulario / Excel (servicio) sin bultos: suma la cantidad y deja el total guardado", { timeout: 60_000 }, async () => {
        await conServicio((s) => s.upsertMeIngreso(dep, { codigo: "IT-CERO-C1", cantidad: 700, fecha: "2031-01-02" }));
    expect(await stock("IT-CERO-C1")).toBe(700);
    expect((await q("select payload->>'total' as t from inv_me_ingresos where payload->>'codigo' = 'IT-CERO-C1'"))[0]!.t).toBe("700");
  });

  it("un ingreso HISTÓRICO (anterior al reinicio) con datos sigue sin contar aunque se lo edite", { timeout: 90_000 }, async () => {
    const b = await blank();
    await cell(b.id, "codigo", "IT-CERO-D1");
    await cell(b.id, "cantidad", "400");
    const { ME_REINICIO_STATEMENTS } = await import("@/lib/inventory/me-reinicio");
    await q("delete from inv_me_reinicios");
    for (const stmt of ME_REINICIO_STATEMENTS) await q(stmt);
    expect(await stock("IT-CERO-D1")).toBe(0);
    await cell(b.id, "proveedor", "Edición posterior");
    await cell(b.id, "cantidad", "450");
    expect(await stock("IT-CERO-D1")).toBe(0);
        await conServicio((s) => s.upsertMeIngreso(dep, { id: b.id, codigo: "IT-CERO-D1", cantidad: 450, remitoNro: "R-9" }));
    expect(await stock("IT-CERO-D1")).toBe(0);
  });

  it("ajuste manual escrito sobre un número VIEJO no borra el ingreso que entró mientras tanto", { timeout: 60_000 }, async () => {
    const { plan } = await mods();
    const b = await blank();
    await cell(b.id, "codigo", "IT-CERO-E1");
    await cell(b.id, "cantidad", "5000");
    const id = String((await mats("IT-CERO-E1"))[0]!.id);
    const ajustar = async (value: string, visto: string) => {
      const v = (await q("select payload->>'updatedAt' as v from inv_me_materials where id = $1::uuid", [id]))[0]!.v as string;
      return plan.patchMeSheetCells(dep, "me_inventario", [{ id, field: "stockTotal", value, expectedVersion: v, expectedValue: visto }]);
    };
    const b2 = await blank();
    await cell(b2.id, "codigo", "IT-CERO-E1");
    await cell(b2.id, "cantidad", "2000"); // otra sesión; la pantalla del ajuste todavía muestra 5000
    await expect(ajustar("6500", "5000")).rejects.toThrow(/cambió/);
    expect(await stock("IT-CERO-E1")).toBe(7000);
    await ajustar("6500", "7.000");
    expect(await stock("IT-CERO-E1")).toBe(6500);
    await ajustar("6400", "6500");
    await ajustar("6300", "6500"); // escribir dos veces seguidas (el número visto aún no se refrescó): sin falso conflicto
    expect(await stock("IT-CERO-E1")).toBe(6300);
    await ajustar("0", "6300");
    expect(await stock("IT-CERO-E1")).toBe(0);
  });

  it("diagnóstico y reparación: solo lo demostrable, con antes/después, idempotente; lo compensado a mano queda para revisar", { timeout: 90_000 }, async () => {
    const { ME_REINICIO_STATEMENTS } = await import("@/lib/inventory/me-reinicio");
    const filas = [await blank(), await blank()];
    await q("delete from inv_me_reinicios");
    for (const stmt of ME_REINICIO_STATEMENTS) await q(stmt);
    const [r1, r2] = filas;
    for (const [r, cod] of [[r1!, "IT-CERO-F1"], [r2!, "IT-CERO-F2"]] as const) {
      await cell(r.id, "codigo", cod);
      await cell(r.id, "cantidad", "900");
      await q("update inv_me_ingresos set payload = payload || jsonb_build_object('preReinicio','me-reinicio-20261228') where id = $1::uuid", [r.id]); // como quedó en producción
    }
    const { plan } = await mods();
    const m2 = (await mats("IT-CERO-F2"))[0]!;
    await plan.patchMeSheetCells(dep, "me_inventario", [{ id: String(m2.id), field: "stockTotal", value: "850", expectedVersion: (m2.payload as { updatedAt: string }).updatedAt }]); // alguien compensó a mano
    const rep = await import("@/lib/inventory/me-reparacion-db");
    const d = await rep.diagnosticarMeStock();
    expect(d.reparables.find((c) => c.codigo === "IT-CERO-F1")).toMatchObject({ antes: 0, despues: 900 });
    expect(d.reparables.some((c) => c.codigo === "IT-CERO-F2")).toBe(false);
    expect(d.revisar.find((c) => c.codigo === "IT-CERO-F2")?.revisar).toMatch(/ajustes manuales/);
    expect(await stock("IT-CERO-F1")).toBe(0); // diagnosticar no modifica
    const admin = { ...dep, isSuperadmin: true };
    expect((await rep.repararMeStock(admin, ["IT-CERO-F1", "IT-CERO-F2"])).reparados).toEqual([{ codigo: "IT-CERO-F1", antes: 0, despues: 900 }]);
    expect((await rep.repararMeStock(admin, ["IT-CERO-F1"])).reparados).toEqual([]);
    expect(await stock("IT-CERO-F1")).toBe(900);
    expect(await stock("IT-CERO-F2")).toBe(850);
    expect((await inventario("IT-CERO-F1"))[0]!.cantidadTotal).toBe(900);
    expect(await q("select 1 from inv_audit where payload->>'action' = 'reparacion_stock' and payload->>'entityId' = $1", [r1!.id])).toHaveLength(1);
  });
});
