/**
 * Reinicio auditable de Inventario ME (migración 0109), en Postgres real: ejecuta el SQL REAL de la migración sobre datos ficticios «IT-RST-*» con movimientos
 * (ingresos, OA + entrega manual neteada, ajuste), asignaciones de mapa de ME y un renglón libre ajeno a ME. Verifica: inventario vacío, stock 0,
 * historial intacto, mapa sin ME (posiciones y renglón ajeno intactos), ingreso nuevo suma SOLO lo nuevo, y la REVERSIÓN restaura todo.
 */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const dep = { email: "it-rst-dep@laboratoriogenus.com.ar", sector: "DEPOSITO" as const, displayName: "IT Depósito" };
const RID = "me-reinicio-20261228";

describe.skipIf(Boolean(PROBLEM))(`Reinicio de Inventario ME en Postgres${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];
  const now = new Date().toISOString();
  const ids = { mA: crypto.randomUUID(), mB: crypto.randomUUID(), iA: crypto.randomUUID(), iB: crypto.randomUUID(), sOa: crypto.randomUUID(), sMan: crypto.randomUUID(), aj: crypto.randomUUID(), iNew: crypto.randomUUID() };
  const clean = async () => {
    await q("delete from inv_ajustes where payload->>'entityId' in ($1, $2)", [ids.mA, ids.mB]);
    for (const t of ["inv_me_ingresos", "inv_me_salidas"]) await q(`delete from ${t} where payload->>'codigo' like 'IT-RST-%'`);
    await q("delete from deposito_ubicacion_items where codigo like 'IT-RST-%' or material_name like 'IT-RST %'");
    await q("delete from inv_me_materials where payload->>'codigo' like 'IT-RST-%'");
  };
  const mat = (id: string, codigo: string, cliente: string, ubicacion: string) => ({ id, codigo, descripcion: `IT-RST ${codigo}`, cliente, producto: "", ubicacion, unidad: "u", cantidadPorBulto: null, stockActual: 0, stockMinimo: null, puntoReposicion: null, responsable: "", observacion: "", archived: false, archivedAt: null, archivedBy: null, archivedReason: null, updatedAt: now });
  const ing = (id: string, codigo: string, total: number, materialId: string) => ({ id, fecha: "2026-01-02", ingresoNro: `ME-I-${id.slice(0, 4)}`, proveedor: "P", cliente: "C", remitoNro: `R-${id.slice(0, 4)}`, codigo, descripcionInsumo: `IT-RST ${codigo}`, bultos: 1, cantidad: total, total, ubicacion: "", materialId, anulado: false, createdBy: "x", updatedBy: "x", createdAt: now, updatedAt: now });
  const sal = (id: string, codigo: string, total: number, extra: Record<string, unknown>) => ({ id, fecha: "2026-01-03", egresoNro: `ME-E-${id.slice(0, 4)}`, cliente: "C", remitoNro: "", descripcion: "x", codigo, cantidad: total, total, reverted: false, createdBy: "x", updatedBy: "x", createdAt: now, updatedAt: now, ...extra });
  const list = async () => (await import("@/lib/inventory/me-planilla-db")).listMeInventarioDb(dep);
  const stock = async (c: string) => (await import("@/lib/inventory/me-planilla-db")).meStockByCodigoDb(c);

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

  it("vacía Inventario ME y el mapa de ME sin borrar historial, y es reversible", async () => {
    const loc = (await q("select id, code from deposito_ubicaciones where active order by sort_order limit 2")) as Array<{ id: string; code: string }>;
    const totalLocs = Number((await q("select count(*)::int c from deposito_ubicaciones"))[0]!.c);
    // Datos de partida: A = 100 ingresados − 30 por OA (+ entrega manual de la MISMA OA que se netea) + 5 de ajuste; B = 50.
    await q("insert into inv_me_materials (id, payload) values ($1::uuid, $2), ($3::uuid, $4)", [ids.mA, mat(ids.mA, "IT-RST-A", "CLI A", loc[0]!.code), ids.mB, mat(ids.mB, "IT-RST-B", "CLI B", loc[1]!.code)]);
    await q("insert into inv_me_ingresos (id, payload) values ($1::uuid, $2), ($3::uuid, $4)", [ids.iA, ing(ids.iA, "IT-RST-A", 100, ids.mA), ids.iB, ing(ids.iB, "IT-RST-B", 50, ids.mB)]);
    await q("insert into inv_me_salidas (id, payload) values ($1::uuid, $2), ($3::uuid, $4)", [ids.sOa, sal(ids.sOa, "IT-RST-A", 30, { origen: "OA", oaNumber: "OA-2026-777", descuentaStock: true }), ids.sMan, sal(ids.sMan, "IT-RST-A", 10, { origen: "MANUAL", descuentaStock: true, comentarios: "OA-2026-777" })]);
    await q("insert into inv_ajustes (id, payload) values ($1::uuid, $2)", [ids.aj, { id: ids.aj, module: "ME", entityId: ids.mA, cantidadAnterior: 70, cantidadNueva: 75, diferencia: 5, motivo: "conteo", tipo: "OTRO", actor: "x", actorSector: "DEPOSITO", createdAt: now }]);
    expect(await stock("IT-RST-A")).toBe(75); // 100 − max(30,10) + 5
    expect(await stock("IT-RST-B")).toBe(50);
    for (const [i, m, c, cod] of [[0, ids.mA, 75, "IT-RST-A"], [1, ids.mB, 50, "IT-RST-B"]] as const) {
      await q("insert into deposito_ubicacion_items (location_id, client_key, client_name, material_key, material_name, codigo, me_material_id, unit, quantity) values ($1,$2,$3,$4,$5,$6,$7,'u',$8)", [loc[i]!.id, `cli-${i}`, `CLI ${i}`, `mat-${cod}`, `IT-RST ${cod}`, cod, m, c]);
    }
    await q("insert into deposito_ubicacion_items (location_id, client_key, client_name, material_key, material_name, unit, quantity, lot_key) values ($1,'ajeno','AJENO','libre','IT-RST LIBRE AJENO','u',9,'lk-rst')", [loc[0]!.id]);
    expect((await list()).filter((r) => r.codigo.startsWith("IT-RST-")).length).toBe(2);

    // === Ejecuta el SQL REAL de la migración ===
    await q("delete from inv_me_reinicios where id = $1", [RID]);
    const sql = readFileSync("drizzle/0109_me_reinicio_inventario.sql", "utf8").split("--> statement-breakpoint");
    for (const stmt of sql) await q(stmt);

    // Inventario vacío y stock 0; el mapa sin ME; posiciones y renglón ajeno intactos.
    expect((await list()).length).toBe(0);
    expect(await stock("IT-RST-A")).toBe(0);
    expect(await stock("IT-RST-B")).toBe(0);
    expect(Number((await q("select count(*)::int c from deposito_ubicacion_items where me_material_id is not null or codigo is not null"))[0]!.c)).toBe(0);
    expect(Number((await q("select count(*)::int c from deposito_ubicacion_items where material_name = 'IT-RST LIBRE AJENO'"))[0]!.c)).toBe(1);
    expect(Number((await q("select count(*)::int c from deposito_ubicaciones"))[0]!.c)).toBe(totalLocs);
    // Historial conservado (las filas siguen) y marcado.
    expect(Number((await q("select count(*)::int c from inv_me_ingresos where payload->>'preReinicio' = $1 and payload->>'codigo' like 'IT-RST-%'", [RID]))[0]!.c)).toBe(2);
    expect(Number((await q("select count(*)::int c from inv_me_salidas where payload->>'preReinicio' = $1 and payload->>'codigo' like 'IT-RST-%'", [RID]))[0]!.c)).toBe(2);
    const resumen = (await q("select summary from inv_me_reinicios where id = $1", [RID]))[0]!.summary as Record<string, number>;
    expect(resumen.materiales).toBeGreaterThanOrEqual(2);
    expect(resumen.asignacionesMapa).toBeGreaterThanOrEqual(2);
    expect(Number((await q("select count(*)::int c from inv_audit where payload->>'action' = 'reinicio_inventario'"))[0]!.c)).toBeGreaterThanOrEqual(1);
    // Idempotente: una segunda ejecución no marca ni cambia nada.
    for (const stmt of sql) await q(stmt);
    expect(Number((await q("select count(*)::int c from inv_me_reinicios where id = $1", [RID]))[0]!.c)).toBe(1);

    // Un ingreso NUEVO con un código ya usado suma SOLO lo nuevo (el historial anterior no repuebla).
    await q("insert into inv_me_ingresos (id, payload) values ($1::uuid, $2)", [ids.iNew, ing(ids.iNew, "IT-RST-A", 20, ids.mA)]);
    expect(await stock("IT-RST-A")).toBe(20);

    // REVERSIÓN: todo vuelve (lo nuevo se suma encima, como avisa el script).
    await q("delete from inv_me_ingresos where id = $1::uuid", [ids.iNew]);
    await q(readFileSync("scripts/sql/me-reinicio-revertir.sql", "utf8"));
    expect(await stock("IT-RST-A")).toBe(75);
    expect(await stock("IT-RST-B")).toBe(50);
    expect((await list()).filter((r) => r.codigo.startsWith("IT-RST-")).length).toBe(2);
    expect(Number((await q("select count(*)::int c from deposito_ubicacion_items where codigo like 'IT-RST-%'"))[0]!.c)).toBe(2);
    await q("delete from inv_me_reinicios where id = $1", [RID]);
  }, 120_000);
});
