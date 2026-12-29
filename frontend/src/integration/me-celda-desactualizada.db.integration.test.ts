/**
 * Ingresos ME / Inventario ME: una celda que la persona VEÍA vacía pero que otra sesión ya completó NO se pisa en silencio (información desactualizada),
 * sin falsos conflictos en la edición normal. Postgres real, datos «IT-DESACT-*». Se SALTA sin base marcada.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const dep = { email: "it-desact-dep@laboratoriogenus.com.ar", sector: "DEPOSITO" as const, displayName: "IT Depósito" };

describe.skipIf(Boolean(PROBLEM))(`Celda desactualizada en Postgres${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];
  const clean = async () => {
    await q("delete from inv_me_ingresos where payload->>'codigo' like 'IT-DESACT-%' or payload->>'remitoNro' like 'IT-DESACT-%'");
    await q("delete from inv_me_materials where payload->>'codigo' like 'IT-DESACT-%'");
  };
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

  it("dos sesiones escriben la MISMA fila en blanco: la segunda no pisa lo de la primera; la edición normal y sin valor esperado siguen sin conflictos", async () => {
    const { patchMeSheetCells } = await import("@/lib/inventory/me-planilla-db");
    const { ensureBlankTail } = await import("@/lib/inventory/sheet-rows");
    await ensureBlankTail(dep, "me_ingresos", 12);
    const row = (await q("select id, payload from inv_me_ingresos where coalesce(payload->>'codigo','')='' and coalesce(payload->>'fecha','')='' order by load_seq desc limit 1"))[0]!;
    const id = row.id as string;
    const ver = () => q("select payload->>'updatedAt' v, payload->>'codigo' c from inv_me_ingresos where id = $1", [id]).then((r) => r[0]!);
    // Sesión A (la ve vacía) escribe el código.
    await patchMeSheetCells(dep, "me_ingresos", [{ id, field: "codigo", value: "IT-DESACT-A", expectedVersion: (row.payload as { updatedAt: string }).updatedAt, expectedValue: "" }]);
    expect((await ver()).c).toBe("IT-DESACT-A");
    // Sesión B (pantalla desactualizada: la ve vacía) intenta escribir OTRO código: se rechaza, nada se pisa.
    await expect(patchMeSheetCells(dep, "me_ingresos", [{ id, field: "codigo", value: "IT-DESACT-B", expectedVersion: (row.payload as { updatedAt: string }).updatedAt, expectedValue: "" }])).rejects.toMatchObject({ status: 409 });
    expect((await ver()).c).toBe("IT-DESACT-A");
    // Repetir el MISMO valor que ya hay no es conflicto.
    await patchMeSheetCells(dep, "me_ingresos", [{ id, field: "codigo", value: "IT-DESACT-A", expectedVersion: "x", expectedValue: "" }]);
    // Edición normal (el valor esperado coincide) y sin valor esperado (API / otros clientes): gana el último guardado, sin conflicto.
    await patchMeSheetCells(dep, "me_ingresos", [{ id, field: "codigo", value: "IT-DESACT-C", expectedVersion: "x", expectedValue: "IT-DESACT-A" }]);
    expect((await ver()).c).toBe("IT-DESACT-C");
    await patchMeSheetCells(dep, "me_ingresos", [{ id, field: "codigo", value: "IT-DESACT-D", expectedVersion: "x" }]);
    expect((await ver()).c).toBe("IT-DESACT-D");
    // Borrar y volver a escribir: la celda vacía esperada vs vacía real no es conflicto.
    await patchMeSheetCells(dep, "me_ingresos", [{ id, field: "proveedor", value: "", expectedVersion: "x", expectedValue: "" }]);
    await patchMeSheetCells(dep, "me_ingresos", [{ id, field: "proveedor", value: "PROV 1", expectedVersion: "x", expectedValue: "" }]);
    await patchMeSheetCells(dep, "me_ingresos", [{ id, field: "proveedor", value: "", expectedVersion: "x", expectedValue: "PROV 1" }]);
    await patchMeSheetCells(dep, "me_ingresos", [{ id, field: "proveedor", value: "PROV 2", expectedVersion: "x", expectedValue: "" }]);
    expect((await q("select payload->>'proveedor' p from inv_me_ingresos where id = $1", [id]))[0]!.p).toBe("PROV 2");
  });
});
