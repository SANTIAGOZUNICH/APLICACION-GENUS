/**
 * Inventario ME como Ingresos ME, en Postgres real: filas en blanco REALES, código y cantidad escritos en cualquier orden, sin falsos conflictos,
 * sin renombrar movimientos de otras filas vacías, y el stock sigue siendo ingresos − egresos ± ajustes. Datos ficticios «IT-LIB-*». Se SALTA sin base marcada.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const dep = { email: "it-lib-dep@laboratoriogenus.com.ar", sector: "DEPOSITO" as const, displayName: "IT Depósito" };

describe.skipIf(Boolean(PROBLEM))(`Inventario ME fila libre en Postgres${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];
  const clean = async () => {
    await q("delete from inv_ajustes where payload->>'entityId' in (select id::text from inv_me_materials where payload->>'codigo' like 'IT-LIB-%' or payload->>'descripcion' like 'IT-LIB %')");
    for (const t of ["inv_me_ingresos", "inv_me_salidas"]) await q(`delete from ${t} where payload->>'codigo' like 'IT-LIB-%'`);
    await q("delete from inv_me_materials where payload->>'codigo' like 'IT-LIB-%' or payload->>'descripcion' like 'IT-LIB %'");
  };
  const mat = async (id: string) => ((await q("select payload from inv_me_materials where id = $1", [id]))[0]?.payload ?? null) as Record<string, unknown> | null;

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

  it("filas en blanco reales: idempotente, y se puede escribir el código sin tocar movimientos de otras filas vacías", async () => {
    const { ensureBlankTail } = await import("@/lib/inventory/sheet-rows");
    const { patchMeSheetCells } = await import("@/lib/inventory/me-planilla-db");
    const a = await ensureBlankTail(dep, "me_inventario", 12);
    const b = await ensureBlankTail(dep, "me_inventario", 12);
    expect(a.added).toBeGreaterThanOrEqual(0);
    expect(b.added).toBe(0);
    const [blank] = await q("select id::text id from inv_me_materials where coalesce(payload->>'codigo','')='' and coalesce(payload->>'descripcion','')='' and coalesce((payload->>'archived')::boolean,false)=false order by load_seq desc limit 1");
    // un ingreso en blanco de OTRA planilla (sin código) no debe ser «renombrado» al asignar el código
    const [ing] = await q("select count(*)::int n from inv_me_ingresos where coalesce(payload->>'codigo','')=''");
    const m = await mat(String(blank!.id));
    await patchMeSheetCells(dep, "me_inventario", [{ id: String(blank!.id), field: "codigo", value: "IT-LIB-1", expectedVersion: String(m!.updatedAt), expectedValue: "" }]);
    expect((await mat(String(blank!.id)))!.codigo).toBe("IT-LIB-1");
    const [ing2] = await q("select count(*)::int n from inv_me_ingresos where coalesce(payload->>'codigo','')=''");
    expect(ing2!.n).toBe(ing!.n);
  });

  it("cantidad escrita ANTES del código: queda pendiente y al asignar el código se carga como ajuste auditado (sin ingreso ficticio)", async () => {
    const { patchMeSheetCells } = await import("@/lib/inventory/me-planilla-db");
    const { meStockByCodigoDb } = await import("@/lib/inventory/me-planilla-db");
    const [blank] = await q("select id::text id from inv_me_materials where coalesce(payload->>'codigo','')='' and coalesce(payload->>'descripcion','')='' and coalesce((payload->>'archived')::boolean,false)=false order by load_seq desc limit 1");
    const id = String(blank!.id);
    await patchMeSheetCells(dep, "me_inventario", [{ id, field: "descripcion", value: "IT-LIB pendiente", expectedVersion: "x" }]);
    await patchMeSheetCells(dep, "me_inventario", [{ id, field: "stockTotal", value: "777", expectedVersion: "x", expectedValue: "0" }]);
    expect((await mat(id))!.stockPendiente).toBe(777);
    expect(await q("select 1 from inv_ajustes where payload->>'entityId' = $1", [id])).toHaveLength(0);
    await patchMeSheetCells(dep, "me_inventario", [{ id, field: "codigo", value: "IT-LIB-2", expectedVersion: "x", expectedValue: "" }]);
    expect(await meStockByCodigoDb("IT-LIB-2")).toBe(777);
    const aj = await q("select payload from inv_ajustes where payload->>'entityId' = $1", [id]);
    expect(aj).toHaveLength(1);
    expect((aj[0]!.payload as { diferencia: number }).diferencia).toBe(777);
    expect((await mat(id))!.stockPendiente ?? null).toBeNull();
    expect(await q("select 1 from inv_me_ingresos where payload->>'codigo' = 'IT-LIB-2'")).toHaveLength(0);
  });

  it("escribir stock seguido con datos viejos no da conflicto: gana el último y el ajuste registra anterior → nuevo", async () => {
    const { patchMeSheetCells, meStockByCodigoDb } = await import("@/lib/inventory/me-planilla-db");
    const id = String((await q("select id::text id from inv_me_materials where payload->>'codigo'='IT-LIB-2'"))[0]!.id);
    await patchMeSheetCells(dep, "me_inventario", [{ id, field: "stockTotal", value: "1000", expectedVersion: "versión-vieja", expectedValue: "5" }]);
    expect(await meStockByCodigoDb("IT-LIB-2")).toBe(1000);
    const aj = await q("select payload from inv_ajustes where payload->>'entityId' = $1 order by created_at", [id]);
    const last = aj[aj.length - 1]!.payload as { cantidadAnterior: number; cantidadNueva: number; diferencia: number };
    expect([last.cantidadAnterior, last.cantidadNueva, last.diferencia]).toEqual([777, 1000, 223]);
  });

  it("quitar el código NUNCA se bloquea: con movimientos se desvinculan con el material y se re-vinculan al escribir un código (stock intacto)", async () => {
    const { patchMeSheetCells, meStockByCodigoDb, listMeInventarioDb } = await import("@/lib/inventory/me-planilla-db");
    const id = crypto.randomUUID();
    const ing = crypto.randomUUID();
    const sal = crypto.randomUUID();
    const now = new Date().toISOString();
    await q("insert into inv_me_materials (id, payload) values ($1::uuid, $2)", [id, { id, codigo: "IT-LIB-D", descripcion: "IT-LIB desvinculado", cliente: "CLI", ubicacion: "", unidad: "u", cantidadPorBulto: null, stockActual: 70, stockMinimo: null, puntoReposicion: null, archived: false, createdAt: now, updatedAt: now }]);
    await q("insert into inv_me_ingresos (id, payload) values ($1::uuid, $2)", [ing, { id: ing, codigo: "IT-LIB-D", cantidad: 100, bultos: 1, total: 100, anulado: false, materialId: id, remitoNro: "R-D", ingresoNro: "ME-I-D1", fecha: "2026-01-01", createdAt: now, updatedAt: now }]);
    await q("insert into inv_me_salidas (id, payload) values ($1::uuid, $2)", [sal, { id: sal, codigo: "IT-LIB-D", cantidad: 30, total: 30, origen: "MANUAL", descuentaStock: true, reverted: false, createdAt: now, updatedAt: now }]);
    expect(await meStockByCodigoDb("IT-LIB-D")).toBe(70);
    await patchMeSheetCells(dep, "me_inventario", [{ id, field: "codigo", value: "", expectedVersion: "x" }]);
    expect((await mat(id))!.codigo).toBe("");
    expect((await q("select payload->>'codigo' c, payload->>'codigoDesvinculado' d from inv_me_ingresos where id = $1::uuid", [ing]))[0]).toMatchObject({ c: "", d: "IT-LIB-D" });
    // la fila sigue mostrando su stock (70) aunque no tenga código
    const row = (await listMeInventarioDb(dep)).find((r) => r.materialId === id);
    expect(row?.cantidadTotal).toBe(70);
    // otro registro sin código de otra planilla NO se toca al escribir un código
    await patchMeSheetCells(dep, "me_inventario", [{ id, field: "codigo", value: "it-lib-d2", expectedVersion: "x" }]);
    expect((await mat(id))!.codigo).toBe("IT-LIB-D2");
    expect((await q("select payload->>'codigo' c, payload->>'codigoDesvinculado' d from inv_me_ingresos where id = $1::uuid", [ing]))[0]).toMatchObject({ c: "IT-LIB-D2", d: null });
    expect(await meStockByCodigoDb("IT-LIB-D2")).toBe(70);
    await q("delete from inv_me_salidas where id = $1::uuid", [sal]);
  });
});
