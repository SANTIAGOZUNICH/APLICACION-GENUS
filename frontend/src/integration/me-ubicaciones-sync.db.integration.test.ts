/**
 * Ubicaciones ↔ Ingresos ME ↔ Inventario ME ↔ Mapa en Postgres real: aplicar posiciones desde las planillas, reflejar el mapa en las planillas,
 * ingresos parciales, varios materiales por posición, un material en varias posiciones, stock 0 y posiciones inexistentes (nunca se crean).
 * Datos ficticios «IT-UBS-*». Se SALTA sin base marcada.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const RUN = Date.now().toString().slice(-6);
const dep = { email: `it-ubs-dep-${RUN}@laboratoriogenus.com.ar`, sector: "DEPOSITO" as const, displayName: "IT Depósito" };
const CLI = "CLIENTE UBS";

describe.skipIf(Boolean(PROBLEM))(`Sincronización de ubicaciones ME en Postgres${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];
  const svc = async () => import("@/lib/ubicaciones/service");
  const created: string[] = [];
  let slot = 0;
  const loc = async (code: string) => {
    const n = slot++;
    const l = await (await svc()).createLocation(dep, { code: `${code}${RUN}`, zone: "Prueba", x: 2 + (n % 16) * 24, y: 700 + Math.floor(n / 16) * 18, w: 20, h: 15 });
    created.push(l.id);
    return l;
  };
  const items = (code: string) => q("select i.*, l.code as loc_code from deposito_ubicacion_items i join deposito_ubicaciones l on l.id = i.location_id where i.codigo = $1 order by l.code", [code]);
  const matUbic = async (code: string) => String(((await q("select payload from inv_me_materials where payload->>'codigo' = $1 and coalesce(payload->>'archived','false') <> 'true'", [code]))[0]?.payload as { ubicacion?: string } | undefined)?.ubicacion ?? "");
  const ingUbic = async (id: string) => String(((await q("select payload from inv_me_ingresos where id = $1::uuid", [id]))[0]!.payload as { ubicacion?: string }).ubicacion ?? "");
  const stock = async (c: string) => (await import("@/lib/inventory/me-planilla-db")).meStockByCodigoDb(c);
  async function request() {
    const { MemoryInventoryRepo } = await import("@/lib/inventory/memory-repo");
    const { InventoryService } = await import("@/lib/inventory/inventory-service");
    const { hydrateInventoryFromNeon, persistInventorySnapshot } = await import("@/lib/inventory/neon-persist");
    const repo = new MemoryInventoryRepo();
    await hydrateInventoryFromNeon(repo, { force: true });
    return { svc: new InventoryService(repo), save: () => persistInventorySnapshot(repo) };
  }
  async function ingresar(fields: Record<string, unknown>) {
    const r = await request();
    const row = r.svc.upsertMeIngreso(dep, { descripcionInsumo: "Envase 30 ml", cliente: CLI, fecha: "2026-11-05", ...fields } as never);
    await r.save();
    return row;
  }
  async function edit(id: string, field: string, value: string) {
    const { patchMeSheetCells } = await import("@/lib/inventory/me-planilla-db");
    const cur = (await q("select payload from inv_me_ingresos where id = $1::uuid", [id]))[0]!.payload as { updatedAt: string };
    await patchMeSheetCells(dep, "me_ingresos", [{ id, field, value, expectedVersion: cur.updatedAt }]);
  }
  async function egresar(code: string, n: number) {
    const r = await request();
    r.svc.upsertMeSalida(dep, { codigo: code, cantidad: n, bultos: 1, cliente: CLI, descripcion: "Envase 30 ml", descuentaStock: true, motivoSalida: "DESCARTE" } as never);
    await r.save();
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.GENUS_E2E_DATABASE_URL!;
    const { Pool, neonConfig } = await import("@neondatabase/serverless");
    neonConfig.webSocketConstructor = (await import("ws")).default as never;
    pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
    await assertMarkedDatabase(q);
    vi.resetModules();
  }, 90_000);
  afterAll(async () => {
    const ids = created.length ? created : ["-"];
    await q("delete from deposito_ingreso_ubicacion where ingreso_id in (select id::text from inv_me_ingresos where payload->>'codigo' like 'IT-UBS-%')").catch(() => undefined);
    await q("delete from deposito_ubicacion_items where location_id = any($1)", [ids]).catch(() => undefined);
    await q("delete from deposito_ubicacion_movements where actor_email like $1", [`it-ubs-%-${RUN}@%`]).catch(() => undefined);
    await q("delete from deposito_ubicaciones where id = any($1)", [ids]).catch(() => undefined);
    for (const t of ["inv_me_ingresos", "inv_me_salidas", "inv_me_materials"]) await q(`delete from ${t} where payload->>'codigo' like 'IT-UBS-%'`).catch(() => undefined);
    await pool?.end();
  });

  it("A) ingreso con ubicación en minúsculas y espacios: se aplica al mapa (código, cliente, descripción, cantidad) y se refleja en Inventario ME", async () => {
    const b02 = await loc("UB");
    const ing = await ingresar({ codigo: "IT-UBS-1", bultos: 1, cantidad: 5000, remitoNro: "R1", ubicacion: ` ${b02.code.toLowerCase()} ` });
    const { syncIngresoToMap, reconcileMeCodes } = await svc();
    expect((await syncIngresoToMap(dep, ing.id)).status).toBe("aplicado");
    await reconcileMeCodes(dep, ["IT-UBS-1"]);
    const rows = await items("IT-UBS-1");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ loc_code: b02.code, client_name: CLI, material_name: "Envase 30 ml" });
    expect(Number(rows[0]!.quantity)).toBe(5000);
    expect(await matUbic("IT-UBS-1")).toBe(b02.code);
    expect(await ingUbic(ing.id)).toBe(b02.code);
    // repetir no duplica
    expect((await syncIngresoToMap(dep, ing.id)).status).toBe("aplicado");
    expect(await items("IT-UBS-1")).toHaveLength(1);
    expect(Number((await items("IT-UBS-1"))[0]!.quantity)).toBe(5000);
  });

  it("ubicación escrita ANTES de completar el ingreso: queda guardada y se aplica al completarse", async () => {
    const l = await loc("UC");
    const ing = await ingresar({ codigo: "IT-UBS-2", ubicacion: l.code, remitoNro: "R2" });
    const { syncIngresoToMap } = await svc();
    expect((await syncIngresoToMap(dep, ing.id)).status).toBe("pendiente");
    expect(await items("IT-UBS-2")).toHaveLength(0);
    expect(await ingUbic(ing.id)).toBe(l.code);
    await edit(ing.id, "bultos", "2");
    await edit(ing.id, "cantidad", "50");
    expect((await syncIngresoToMap(dep, ing.id)).status).toBe("aplicado");
    expect(Number((await items("IT-UBS-2"))[0]!.quantity)).toBe(100);
    // editar la cantidad ajusta solo la diferencia en el mapa
    await edit(ing.id, "cantidad", "60");
    await syncIngresoToMap(dep, ing.id);
    expect(Number((await items("IT-UBS-2"))[0]!.quantity)).toBe(120);
  });

  it("posición inexistente (tipeo): no se crea ninguna posición y la información de recepción se conserva", async () => {
    const before = Number((await q("select count(*)::int n from deposito_ubicaciones"))[0]!.n);
    const ing = await ingresar({ codigo: "IT-UBS-3", bultos: 1, cantidad: 10, remitoNro: "R3", ubicacion: "ZZ99" });
    const { syncIngresoToMap } = await svc();
    const r = await syncIngresoToMap(dep, ing.id);
    expect(r.status).toBe("sin_posicion");
    expect(Number((await q("select count(*)::int n from deposito_ubicaciones"))[0]!.n)).toBe(before);
    expect(await ingUbic(ing.id)).toBe("ZZ99");
    expect(await items("IT-UBS-3")).toHaveLength(0);
  });

  it("ingresos parciales del mismo código en otra posición: solo se mueve la cantidad de ESE ingreso; varios materiales por posición", async () => {
    const p1 = await loc("UD");
    const p2 = await loc("UE");
    const a = await ingresar({ codigo: "IT-UBS-4", bultos: 1, cantidad: 300, remitoNro: "R4A", ubicacion: p1.code });
    const b = await ingresar({ codigo: "IT-UBS-4", bultos: 1, cantidad: 200, remitoNro: "R4B", ubicacion: p1.code });
    const otro = await ingresar({ codigo: "IT-UBS-5", descripcionInsumo: "Tapa", bultos: 1, cantidad: 40, remitoNro: "R5", ubicacion: p1.code });
    const { syncIngresoToMap, getMap } = await svc();
    for (const x of [a, b, otro]) expect((await syncIngresoToMap(dep, x.id)).status).toBe("aplicado");
    // el segundo ingreso se registra en otra posición
    await edit(b.id, "ubicacion", p2.code);
    expect((await syncIngresoToMap(dep, b.id)).status).toBe("aplicado");
    const rows = await items("IT-UBS-4");
    expect(rows.map((r) => `${r.loc_code}:${Number(r.quantity)}`).sort()).toEqual([`${p1.code}:300`, `${p2.code}:200`].sort());
    // un material en varias posiciones y varios materiales en una posición
    const map = await getMap(dep);
    const v1 = map.locations.find((l) => l.id === p1.id)!;
    expect(v1.items.map((i) => i.codigo).sort()).toEqual(["IT-UBS-4", "IT-UBS-5"]);
    expect(await stock("IT-UBS-4")).toBe(500);
  });

  it("Inventario ME → mapa: declarar la posición del material traslada TODO su stock (sin duplicar) y lo suma si faltaba ubicar", async () => {
    const p1 = await loc("UF");
    const p2 = await loc("UG");
    const ing = await ingresar({ codigo: "IT-UBS-6", bultos: 1, cantidad: 700, remitoNro: "R6" });
    const mat = (await q("select id from inv_me_materials where payload->>'codigo' = 'IT-UBS-6'"))[0]!.id as string;
    const { syncMaterialToMap, reconcileMeCodes } = await svc();
    expect((await syncMaterialToMap(dep, mat, p1.code)).status).toBe("aplicado");
    expect((await items("IT-UBS-6")).map((r) => `${r.loc_code}:${Number(r.quantity)}`)).toEqual([`${p1.code}:700`]);
    expect((await syncMaterialToMap(dep, mat, p1.code)).status).toBe("sin_cambios");
    // mover desde el inventario a B03: la cantidad no se duplica
    expect((await syncMaterialToMap(dep, mat, p2.code.toLowerCase())).status).toBe("aplicado");
    expect((await items("IT-UBS-6")).map((r) => `${r.loc_code}:${Number(r.quantity)}`)).toEqual([`${p2.code}:700`]);
    await reconcileMeCodes(dep, ["IT-UBS-6"]);
    expect(await matUbic("IT-UBS-6")).toBe(p2.code);
    void ing;
  });

  it("Mapa → planillas: un traslado en el mapa actualiza la columna UBICACIÓN de Inventario ME y del ingreso ubicado", async () => {
    const p1 = await loc("UH");
    const p2 = await loc("UI");
    const ing = await ingresar({ codigo: "IT-UBS-7", bultos: 1, cantidad: 90, remitoNro: "R7", ubicacion: p1.code });
    const { syncIngresoToMap, transferContent, reconcileMeCodes } = await svc();
    await syncIngresoToMap(dep, ing.id);
    const from = (await q("select version from deposito_ubicaciones where id = $1", [p1.id]))[0]!;
    await transferContent(dep, { key: `t-${RUN}-7`, fromId: p1.id, toId: p2.id, all: true, expectedVersion: Number(from.version) });
    await reconcileMeCodes(dep, ["IT-UBS-7"]);
    expect(await matUbic("IT-UBS-7")).toBe(p2.code);
    expect(await ingUbic(ing.id)).toBe(p2.code);
    expect((await items("IT-UBS-7")).map((r) => r.loc_code)).toEqual([p2.code]);
  });

  it("egresos descuentan del mapa; con stock 0 no queda ninguna cantidad ficticia y el historial se conserva", async () => {
    const p1 = await loc("UJ");
    const ing = await ingresar({ codigo: "IT-UBS-8", bultos: 1, cantidad: 1000, remitoNro: "R8", ubicacion: p1.code });
    const { syncIngresoToMap, reconcileMeCodes } = await svc();
    await syncIngresoToMap(dep, ing.id);
    await egresar("IT-UBS-8", 400);
    await reconcileMeCodes(dep, ["IT-UBS-8"]);
    expect(Number((await items("IT-UBS-8"))[0]!.quantity)).toBe(600);
    await egresar("IT-UBS-8", 600);
    expect(await stock("IT-UBS-8")).toBe(0);
    await reconcileMeCodes(dep, ["IT-UBS-8"]);
    expect(await items("IT-UBS-8")).toHaveLength(0);
    const hist = await q("select kind from deposito_ubicacion_movements where from_location_id = $1 or to_location_id = $1", [p1.id]);
    expect(hist.length).toBeGreaterThanOrEqual(3); // ubicar + dos descuentos: nada se borra
    expect(await ingUbic(ing.id)).toBe(p1.code); // la posición histórica queda en la planilla
  });
});
