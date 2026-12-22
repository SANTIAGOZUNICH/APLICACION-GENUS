/**
 * Ingresos ME → Inventario ME contra Postgres de PRUEBA real: todo ingreso válido impacta el stock del material EXISTENTE
 * (sin duplicar por espacios/mayúsculas), una sola vez, también con filas incompletas completadas después, ediciones y cambio de código.
 * Datos ficticios «IT-ING-*». Se SALTA sin base marcada.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const dep = { email: "it-ing-dep@laboratoriogenus.com.ar", sector: "DEPOSITO" as const, displayName: "IT Depósito" };

describe.skipIf(Boolean(PROBLEM))(`Ingresos ME → Inventario ME en Postgres${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];
  const clean = async () => {
    for (const t of ["inv_me_ingresos", "inv_me_salidas", "inv_me_materials"]) await q(`delete from ${t} where payload->>'codigo' like 'IT-ING-%'`);
  };
  const mods = async () => ({ plan: await import("@/lib/inventory/me-planilla-db"), rows: await import("@/lib/inventory/sheet-rows") });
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

  it("fila en blanco completada campo por campo (código, bultos, cantidad): un material, stock = total, visible en Inventario ME", async () => {
    const b = await blank();
    await cell(b.id, "codigo", "IT-ING-A1");
    expect(await stock("IT-ING-A1")).toBe(0); // incompleto: guardado, sin impacto todavía
    await cell(b.id, "bultos", "2");
    await cell(b.id, "cantidad", "500");
    expect(await stock("IT-ING-A1")).toBe(1000);
    expect(await mats("IT-ING-A1")).toHaveLength(1);
    const inv = await inventario("IT-ING-A1");
    expect(inv).toHaveLength(1);
    expect(inv[0]!.cantidadTotal).toBe(1000);
  });

  it("cantidad cargada ANTES que el código: al completar el código impacta solo, sin Enter ni recarga", async () => {
    const b = await blank();
    await cell(b.id, "bultos", "1");
    await cell(b.id, "cantidad", "300");
    await cell(b.id, "codigo", "it-ing-b1");
    expect(await stock("IT-ING-B1")).toBe(300);
    expect(await mats("IT-ING-B1")).toHaveLength(1);
    expect((await inventario("IT-ING-B1"))[0]?.cantidadTotal).toBe(300);
  });

  it("código existente con espacios y minúsculas: suma al MISMO material (sin duplicar)", async () => {
    const b = await blank();
    await cell(b.id, "bultos", "1");
    await cell(b.id, "cantidad", "200");
    await cell(b.id, "codigo", "  it-ing-a1 ");
    expect(await mats("IT-ING-A1")).toHaveLength(1);
    expect(await stock("IT-ING-A1")).toBe(1200);
    expect((await inventario("IT-ING-A1"))).toHaveLength(1);
  });

  it("edición rápida de cantidad y código: solo la diferencia; el código viejo vuelve a su saldo y el nuevo suma", async () => {
    const b = await blank();
    await cell(b.id, "codigo", "IT-ING-C1");
    await cell(b.id, "bultos", "1");
    await cell(b.id, "cantidad", "100");
    await cell(b.id, "cantidad", "150");
    await cell(b.id, "cantidad", "120");
    expect(await stock("IT-ING-C1")).toBe(120);
    await cell(b.id, "codigo", "IT-ING-C2");
    expect(await stock("IT-ING-C1")).toBe(0);
    expect(await stock("IT-ING-C2")).toBe(120);
    expect(await mats("IT-ING-C2")).toHaveLength(1);
    // El código abandonado queda en 0 (no se borra ni se compensa nada)
    expect((await inventario("IT-ING-C1"))[0]?.cantidadTotal ?? 0).toBe(0);
  });

  it("alta por formulario / Excel (acción upsert del servicio): crea el material una sola vez y suma", async () => {
    const { memoryInventoryRepo } = await import("@/lib/inventory/memory-repo");
    const { hydrateInventoryFromNeon, persistInventorySnapshot } = await import("@/lib/inventory/neon-persist");
    const { getInventoryService } = await import("@/lib/inventory/get-inventory-service");
    for (const [cod, n] of [["IT-ING-D1", 40], ["it-ing-d1 ", 60]] as const) {
      await hydrateInventoryFromNeon(memoryInventoryRepo, { force: true });
      getInventoryService().upsertMeIngreso(dep, { codigo: cod, descripcionInsumo: "Tapa D", bultos: 1, cantidad: n, fecha: "2026-11-02", remitoNro: `R-${n}` });
      await persistInventorySnapshot(memoryInventoryRepo);
    }
    expect(await mats("IT-ING-D1")).toHaveLength(1);
    expect(await stock("IT-ING-D1")).toBe(100);
  });

  it("material archivado con el mismo código: el ingreso impacta en el material ACTIVO visible", async () => {
    const id = crypto.randomUUID();
    await q("insert into inv_me_materials (id, payload) values ($1::uuid, $2)", [id, { id, codigo: "IT-ING-E1", descripcion: "Archivado", cliente: "", ubicacion: "", unidad: "u", cantidadPorBulto: null, stockActual: 0, stockMinimo: null, puntoReposicion: null, responsable: "", observacion: "", updatedAt: new Date().toISOString(), archived: true, archivedAt: new Date().toISOString(), archivedBy: "x", archivedReason: "x" }]);
    const b = await blank();
    await cell(b.id, "bultos", "1");
    await cell(b.id, "cantidad", "70");
    await cell(b.id, "codigo", "IT-ING-E1");
    expect(await stock("IT-ING-E1")).toBe(70);
    const inv = await inventario("IT-ING-E1");
    expect(inv).toHaveLength(1);
    expect(inv[0]!.cantidadTotal).toBe(70);
  });
});
