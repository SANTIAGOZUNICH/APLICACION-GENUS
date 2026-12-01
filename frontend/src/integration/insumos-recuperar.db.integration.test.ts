/**
 * Recuperar (reactivar) ingresos ANULADOS de Depósito contra un Postgres de PRUEBA real: stock exacto una sola vez, idempotencia
 * ante doble clic / concurrencia, auditoría (quién / cuándo / motivo), rechazo de duplicados y edición normal después.
 * Datos ficticios «IT-RC-*». Se SALTA sin base local marcada. Se corre con `npm run test:e2e:insumos-recuperar-db`.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const dep = { email: "it-dep@laboratoriogenus.com.ar", sector: "DEPOSITO" as const, displayName: "IT Depósito" };
const prod = { email: "it-prod@laboratoriogenus.com.ar", sector: "PRODUCCION" as const };
const mp = { email: "it-mp@laboratoriogenus.com.ar", sector: "MATERIA_PRIMA" as const, displayName: "IT Materia Prima" };

describe.skipIf(Boolean(PROBLEM))(`Recuperar ingresos anulados${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];
  const clean = async () => {
    for (const t of ["inv_me_ingresos", "inv_me_salidas", "inv_me_materials", "inv_mp_ingresos", "inv_mp_stock"]) await q(`delete from ${t} where payload->>'codigo' like 'IT-RC-%' or payload->>'codigo' like '00%IT-RC'`);
    await q("delete from inv_audit where payload->>'reason' like '%IT-RC%'");
    await q("delete from mp_stock_movements where codigo like 'IT-RC-%'");
    await q("delete from mp_stock_balances where codigo like 'IT-RC-%'");
  };
  const request = async <T,>(fn: (s: import("@/lib/inventory/inventory-service").InventoryService) => T): Promise<T> => {
    const { memoryInventoryRepo } = await import("@/lib/inventory/memory-repo");
    const { hydrateInventoryFromNeon, persistInventorySnapshot } = await import("@/lib/inventory/neon-persist");
    const { getInventoryService } = await import("@/lib/inventory/get-inventory-service");
    await hydrateInventoryFromNeon(memoryInventoryRepo, { force: true });
    const out = fn(getInventoryService());
    await persistInventorySnapshot(memoryInventoryRepo);
    return out;
  };
  const meStock = async (cod: string) => (await import("@/lib/inventory/me-planilla-db")).meStockByCodigoDb(cod);
  const ing = (over: Record<string, unknown> = {}) => ({ codigo: "IT-RC-ME", descripcionInsumo: "Frasco IT-RC", cliente: "CLI IT", proveedor: "PROV IT", bultos: 1, cantidad: 1000, fecha: "2026-11-02", ...over });
  const audits = async (id: string, action: string) => q("select payload from inv_audit where payload->>'entityId' = $1 and payload->>'action' = $2", [id, action]);

  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.GENUS_E2E_DATABASE_URL!;
    const { Pool, neonConfig } = await import("@neondatabase/serverless");
    neonConfig.webSocketConstructor = (await import("ws")).default as never;
    pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
    await assertMarkedDatabase(q);
    vi.resetModules();
    await clean();
  }, 60_000);
  afterAll(async () => {
    await clean().catch(() => undefined);
    await pool?.end();
  });

  it("ME: anular quita el stock y recuperar lo vuelve a sumar UNA vez, con auditoría y sin quedar anulado", async () => {
    const created = await request((s) => s.upsertMeIngreso(dep, ing({ id: randomUUID() })));
    expect(await meStock("IT-RC-ME")).toBe(1000);
    await request((s) => s.anularMeIngreso(dep, created.id, "Anulado por error IT-RC"));
    expect(await meStock("IT-RC-ME")).toBe(0);
    const { recoverMeIngresoDb } = await import("@/lib/inventory/me-planilla-db");
    const r = await recoverMeIngresoDb(dep, { id: created.id, reason: "Se anuló por error IT-RC" });
    expect(r.replayed).toBe(false);
    expect(r.stock).toBe(1000);
    expect(r.row).toMatchObject({ anulado: false, anuladoAt: null, anuladoReason: null, recoveredBy: dep.email, recoveredReason: "Se anuló por error IT-RC" });
    expect(await meStock("IT-RC-ME")).toBe(1000);
    const a = await audits(created.id, "recover");
    expect(a).toHaveLength(1);
    expect(a[0]!.payload).toMatchObject({ actor: dep.email, reason: "Se anuló por error IT-RC", module: "me_ingresos" });
  });

  it("ME: doble clic / 6 pedidos simultáneos: se aplica una sola vez, el resto devuelve «ya estaba vigente» y el stock no se duplica", async () => {
    const created = await request((s) => s.upsertMeIngreso(dep, ing({ id: randomUUID(), codigo: "IT-RC-CONC", cantidad: 300 })));
    await request((s) => s.anularMeIngreso(dep, created.id, "IT-RC conc"));
    const { recoverMeIngresoDb } = await import("@/lib/inventory/me-planilla-db");
    const out = await Promise.all(Array.from({ length: 6 }, () => recoverMeIngresoDb(dep, { id: created.id, reason: "Recuperar IT-RC doble clic" })));
    expect(out.filter((o) => !o.replayed)).toHaveLength(1);
    expect(out.filter((o) => o.replayed)).toHaveLength(5);
    expect(await meStock("IT-RC-CONC")).toBe(300);
    expect(await audits(created.id, "recover")).toHaveLength(1);
  });

  it("ME: recuperar un ingreso vigente no hace nada; motivo corto y sector sin permiso se rechazan", async () => {
    const created = await request((s) => s.upsertMeIngreso(dep, ing({ id: randomUUID(), codigo: "IT-RC-VIG", cantidad: 50 })));
    const { recoverMeIngresoDb } = await import("@/lib/inventory/me-planilla-db");
    expect((await recoverMeIngresoDb(dep, { id: created.id, reason: "Ya estaba vigente IT-RC" })).replayed).toBe(true);
    expect(await meStock("IT-RC-VIG")).toBe(50);
    await request((s) => s.anularMeIngreso(dep, created.id, "IT-RC"));
    await expect(recoverMeIngresoDb(dep, { id: created.id, reason: "x" })).rejects.toThrow(/motivo/i);
    await expect(recoverMeIngresoDb(prod, { id: created.id, reason: "Intento sin permiso IT-RC" })).rejects.toThrow(/no puede modificar/i);
    expect(await meStock("IT-RC-VIG")).toBe(0);
  });

  it("ME: no se recupera si duplicaría otro ingreso vigente (mismo remito, código, cantidad y fecha)", async () => {
    const base = ing({ codigo: "IT-RC-DUP", cantidad: 20, remitoNro: "IT-RC-R1" });
    const first = await request((s) => s.upsertMeIngreso(dep, { ...base, id: randomUUID() }));
    await request((s) => s.anularMeIngreso(dep, first.id, "IT-RC dup"));
    await request((s) => s.upsertMeIngreso(dep, { ...base, id: randomUUID() }));
    const { recoverMeIngresoDb } = await import("@/lib/inventory/me-planilla-db");
    await expect(recoverMeIngresoDb(dep, { id: first.id, reason: "Intento duplicar IT-RC" })).rejects.toThrow(/duplicar/i);
    expect(await meStock("IT-RC-DUP")).toBe(20);
  });

  it("ME: anulado = celdas protegidas; recuperado = se edita cliente, producto, código y cantidad (stock por el delta)", async () => {
    const created = await request((s) => s.upsertMeIngreso(dep, ing({ id: randomUUID(), codigo: "IT-RC-EDIT", cantidad: 100 })));
    await request((s) => s.anularMeIngreso(dep, created.id, "IT-RC edit"));
    const { patchMeSheetCells, recoverMeIngresoDb, MeSheetPatchError } = await import("@/lib/inventory/me-planilla-db");
    const stale = String((await q("select payload from inv_me_ingresos where id = $1", [created.id]))[0]!.payload && ((await q("select payload from inv_me_ingresos where id = $1", [created.id]))[0]!.payload as { updatedAt: string }).updatedAt);
    await expect(patchMeSheetCells(dep, "me_ingresos", [{ id: created.id, field: "cliente", value: "OTRO", expectedVersion: stale }])).rejects.toBeInstanceOf(MeSheetPatchError);
    const { row } = await recoverMeIngresoDb(dep, { id: created.id, reason: "Recupero para corregir IT-RC" });
    await patchMeSheetCells(dep, "me_ingresos", [
      { id: created.id, field: "cliente", value: "CLIENTE NUEVO", expectedVersion: row.updatedAt },
    ]);
    const v2 = ((await q("select payload from inv_me_ingresos where id = $1", [created.id]))[0]!.payload as { updatedAt: string }).updatedAt;
    await patchMeSheetCells(dep, "me_ingresos", [
      { id: created.id, field: "producto", value: "PRODUCTO NUEVO", expectedVersion: v2 },
      { id: created.id, field: "cantidad", value: "150", expectedVersion: v2 },
      { id: created.id, field: "codigo", value: "IT-RC-EDIT2", expectedVersion: v2 },
    ]);
    const saved = (await q("select payload from inv_me_ingresos where id = $1", [created.id]))[0]!.payload as Record<string, unknown>;
    expect(saved).toMatchObject({ cliente: "CLIENTE NUEVO", producto: "PRODUCTO NUEVO", codigo: "IT-RC-EDIT2", cantidad: 150, total: 150, anulado: false });
    expect(await meStock("IT-RC-EDIT")).toBe(0);
    expect(await meStock("IT-RC-EDIT2")).toBe(150);
  });

  it("ME: un código con ceros iniciales se guarda y se lee EXACTO (sin perder los ceros)", async () => {
    const created = await request((s) => s.upsertMeIngreso(dep, ing({ id: randomUUID(), codigo: "000456-IT-RC", cantidad: 5 })));
    const { patchMeSheetCells } = await import("@/lib/inventory/me-planilla-db");
    const v = ((await q("select payload from inv_me_ingresos where id = $1", [created.id]))[0]!.payload as { updatedAt: string }).updatedAt;
    await patchMeSheetCells(dep, "me_ingresos", [{ id: created.id, field: "codigo", value: "0007", expectedVersion: v }]);
    const saved = (await q("select payload from inv_me_ingresos where id = $1", [created.id]))[0]!.payload as { codigo: string };
    expect(saved.codigo).toBe("0007");
    await q("delete from inv_me_ingresos where id = $1", [created.id]);
    await q("delete from inv_me_materials where payload->>'codigo' in ('0007','000456-IT-RC')");
  });

  const mpOp = async <T,>(fn: (ctx: { service: import("@/lib/inventory/inventory-service").InventoryService }) => Promise<T> | T) => (await import("@/lib/inventory/mp-planilla-db")).runMpInventoryOp(mp, fn as never) as Promise<T>;
  const balance = async (c: string) => Number((await q("select stock_actual from mp_stock_balances where codigo = $1", [c]))[0]?.stock_actual ?? 0);
  const lotKg = async (c: string) => (await q("select payload from inv_mp_stock where payload->>'codigo' = $1", [c])).reduce((n, r) => n + Number((r.payload as { cantidadKg: number }).cantidadKg ?? 0), 0);

  it("MP: anular revierte lote y libro mayor; recuperar los vuelve a aplicar UNA vez (doble clic incluido) y queda auditado", async () => {
    const row = await mpOp(({ service }) => service.upsertMpIngreso(mp, { fecha: "2026-10-01", remitoNro: "IT-RC-MP1", codigo: "IT-RC-MP", descripcion: "Glicerina IT-RC", lote: "L1", cantidad: 40 }));
    expect(row.status).toBe("CONFIRMADO");
    expect(await balance("IT-RC-MP")).toBe(40);
    await mpOp(({ service }) => service.anularMpIngreso(mp, row.id, "IT-RC anular"));
    expect(await balance("IT-RC-MP")).toBe(0);
    expect(await lotKg("IT-RC-MP")).toBe(0);
    const results = await Promise.all(Array.from({ length: 4 }, () => mpOp(({ service }) => service.recoverMpIngreso(mp, row.id, "Recuperar IT-RC doble"))));
    expect(results.map((r) => r.status)).toEqual(["CONFIRMADO", "CONFIRMADO", "CONFIRMADO", "CONFIRMADO"]);
    expect(await balance("IT-RC-MP")).toBe(40);
    expect(await lotKg("IT-RC-MP")).toBe(40);
    const saved = (await q("select payload from inv_mp_ingresos where id = $1", [row.id]))[0]!.payload as Record<string, unknown>;
    expect(saved).toMatchObject({ status: "CONFIRMADO", stockImpacted: true, recoveredBy: mp.email, recoveredReason: "Recuperar IT-RC doble" });
    expect((await audits(row.id, "recover")).length).toBe(1);
  });

  it("MP: un borrador anulado vuelve a borrador (no mueve stock) y luego se corrige normalmente", async () => {
    const draft = await mpOp(({ service }) => service.upsertMpIngreso(mp, { fecha: "2026-10-02", remitoNro: "IT-RC-MP2", codigo: "IT-RC-MPB", descripcion: "Borrador IT-RC", cantidad: 9, status: "BORRADOR" }));
    await mpOp(({ service }) => service.anularMpIngreso(mp, draft.id, "IT-RC b"));
    const back = await mpOp(({ service }) => service.recoverMpIngreso(mp, draft.id, "Borrador recuperado IT-RC"));
    expect(back.status).toBe("BORRADOR");
    expect(await balance("IT-RC-MPB")).toBe(0);
    const { patchMpSheetCells } = await import("@/lib/inventory/mp-planilla-db");
    await patchMpSheetCells(mp, "mp_ingresos", [{ id: draft.id, field: "cliente", value: "CLIENTE MP", expectedVersion: back.updatedAt }]);
    expect(((await q("select payload from inv_mp_ingresos where id = $1", [draft.id]))[0]!.payload as { cliente: string }).cliente).toBe("CLIENTE MP");
  });
});
