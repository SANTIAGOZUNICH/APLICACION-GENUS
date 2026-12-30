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
    for (const t of ["inv_me_ingresos", "inv_me_salidas", "inv_me_materials"]) await q(`delete from ${t} where payload->>'codigo' like 'IT-CERO-%' or payload->>'codigo' = '146-ME-GO-0410'`);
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
    process.env.GENUS_ME_REPARACION_HABILITADA = "1"; // en la base de PRUEBA se ejercita la recuperación; en producción queda apagada (modo diagnóstico)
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
    await q("update inv_me_ingresos set payload = payload || '{\"ubicacion\":\"A03\"}'::jsonb where id = $1::uuid", [r1!.id]);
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
    // Dos confirmaciones a la vez (doble clic, dos administradores): una sola aplica.
    const dobles = await Promise.all([rep.repararMeStock(admin, ["IT-CERO-F1", "IT-CERO-F2"]), rep.repararMeStock(admin, ["IT-CERO-F1"])]);
    expect(dobles.flatMap((d) => d.reparados)).toEqual([{ codigo: "IT-CERO-F1", antes: 0, despues: 900 }]);
    expect((await rep.repararMeStock(admin, ["IT-CERO-F1"])).reparados).toEqual([]);
    expect(await stock("IT-CERO-F1")).toBe(900);
    expect(await stock("IT-CERO-F2")).toBe(850);
    expect((await inventario("IT-CERO-F1"))[0]!.cantidadTotal).toBe(900);
    const mapa = await q("select l.code, i.quantity::float8 as quantity from deposito_ubicacion_items i join deposito_ubicaciones l on l.id = i.location_id where i.codigo = 'IT-CERO-F1'");
    expect(mapa).toEqual([{ code: "A03", quantity: 900 }]); // el mapa queda sincronizado, sin duplicar
    expect(await q("select 1 from inv_audit where payload->>'action' = 'reparacion_stock' and payload->>'entityId' = $1", [r1!.id])).toHaveLength(1);
  });

  const reinicio = async () => {
    const { ME_REINICIO_STATEMENTS } = await import("@/lib/inventory/me-reinicio");
    await q("delete from inv_me_reinicios");
    for (const stmt of ME_REINICIO_STATEMENTS) await q(stmt);
  };
  const matOf = async (cod: string) => (await mats(cod))[0]! as { id: string; payload: { updatedAt: string; cantidadPorBulto?: number | null } };
  const stockCell = async (cod: string, field: "stockTotal" | "bultosStock", value: string, visto: string) => {
    const m = await matOf(cod);
    return (await mods()).plan.patchMeSheetCells(dep, "me_inventario", [{ id: String(m.id), field, value, expectedVersion: m.payload.updatedAt, expectedValue: visto }]);
  };
  const ingreso = async (cod: string, cantidad: string) => {
    const b = await blank();
    await cell(b.id, "codigo", cod);
    await cell(b.id, "cantidad", cantidad);
    return b.id;
  };

  it("revisión 1: ingreso cargado en una fila creada ANTES de mi ajuste — escribir sobre el número viejo no lo borra", { timeout: 60_000 }, async () => {
    await ingreso("IT-CERO-G1", "50");
    const vieja = await blank(); // la fila ya existía antes del ajuste
    await stockCell("IT-CERO-G1", "stockTotal", "100", "50");
    await cell(vieja.id, "codigo", "IT-CERO-G1");
    await cell(vieja.id, "cantidad", "1000");
    await expect(stockCell("IT-CERO-G1", "stockTotal", "90", "100")).rejects.toThrow(/cambió/);
    expect(await stock("IT-CERO-G1")).toBe(1100);
  });

  it("revisión 6: mismo control al escribir BULTOS con resto", { timeout: 60_000 }, async () => {
    await ingreso("IT-CERO-G6", "105");
    await q("update inv_me_materials set payload = payload || '{\"cantidadPorBulto\":10}'::jsonb where payload->>'codigo' = 'IT-CERO-G6'");
    await ingreso("IT-CERO-G6", "200");
    await expect(stockCell("IT-CERO-G6", "bultosStock", "3", "10 completos + 5 unidades")).rejects.toThrow(/cambió/);
    await stockCell("IT-CERO-G6", "bultosStock", "3", "30 completos + 5 unidades");
    expect(await stock("IT-CERO-G6")).toBe(30);
  });

  it("revisión 2 y 5: vaciar y reescribir un histórico no lo revive; una fila a medio completar después del reinicio sí cuenta", { timeout: 90_000 }, async () => {
    const h = await ingreso("IT-CERO-H1", "1000");
    const media = await blank();
    await reinicio();
    await cell(h, "cantidad", "");
    await cell(h, "codigo", "");
    await cell(h, "codigo", "IT-CERO-H1");
    await cell(h, "cantidad", "1000");
    expect(await stock("IT-CERO-H1")).toBe(0);
    await cell(media.id, "codigo", "IT-CERO-H2");
    await q("update inv_me_ingresos set payload = payload || '{\"preReinicio\":\"me-reinicio-20261228\"}'::jsonb where id = $1::uuid", [media.id]); // código escrito antes de esta corrección
    await cell(media.id, "cantidad", "40");
    expect(await stock("IT-CERO-H2")).toBe(40);
  });

  it("revisión 4: editar el proveedor de un ingreso viejo sin total no suma stock por sí solo", { timeout: 60_000 }, async () => {
    const id = await ingreso("IT-CERO-J1", "100");
    await q("update inv_me_ingresos set payload = payload || '{\"total\":null}'::jsonb where id = $1::uuid", [id]);
    await cell(id, "proveedor", "Otro");
    expect(await stock("IT-CERO-J1")).toBe(0);
    await cell(id, "cantidad", "120");
    expect(await stock("IT-CERO-J1")).toBe(120);
  });

  it("revisión 3: la recuperación no suma dos veces lo que ya se volvió a cargar o a ajustar", { timeout: 90_000 }, async () => {
    const [a, b] = [await blank(), await blank()];
    await reinicio();
    for (const [r, cod] of [[a, "IT-CERO-K1"], [b, "IT-CERO-K2"]] as const) {
      await cell(r.id, "codigo", cod);
      await cell(r.id, "cantidad", "1680");
      await q("update inv_me_ingresos set payload = payload || '{\"preReinicio\":\"me-reinicio-20261228\"}'::jsonb where id = $1::uuid", [r.id]);
    }
    await ingreso("IT-CERO-K1", "1680"); // vuelto a cargar en otra fila
    await stockCell("IT-CERO-K2", "stockTotal", "1680", "0"); // compensado a mano…
    await stockCell("IT-CERO-K2", "stockTotal", "0", "1680"); // …y después usado: neto 0
    const d = await (await import("@/lib/inventory/me-reparacion-db")).diagnosticarMeStock();
    expect(d.reparables.map((c) => c.codigo)).not.toContain("IT-CERO-K1");
    expect(d.reparables.map((c) => c.codigo)).not.toContain("IT-CERO-K2");
    expect(d.revisar.map((c) => c.codigo)).toEqual(expect.arrayContaining(["IT-CERO-K1", "IT-CERO-K2"]));
  });

  const marcar = (id: string) => q("update inv_me_ingresos set payload = payload || '{\"preReinicio\":\"me-reinicio-20261228\"}'::jsonb where id = $1::uuid", [id]);
  const movimientos = async (cod: string) => ({
    ingresos: (await q("select id::text, payload->>'total' t from inv_me_ingresos where payload->>'codigo' = $1 order by id", [cod])).map((r) => `${r.id}:${r.t}`),
    salidas: Number((await q("select count(*)::int n from inv_me_salidas where payload->>'codigo' = $1", [cod]))[0]!.n),
    ajustes: Number((await q("select count(*)::int n from inv_ajustes a join inv_me_materials m on m.id::text = a.payload->>'entityId' where m.payload->>'codigo' = $1", [cod]))[0]!.n),
  });

  it("modo diagnóstico (recuperación apagada): diagnosticar funciona, reparar se rechaza y no cambia nada", { timeout: 90_000 }, async () => {
    await reinicio();
    const id = await ingreso("IT-CERO-M1", "777");
    await marcar(id);
    const rep = await import("@/lib/inventory/me-reparacion-db");
    const admin = { ...dep, isSuperadmin: true };
    const antes = await movimientos("IT-CERO-M1");
    process.env.GENUS_ME_REPARACION_HABILITADA = "0";
    try {
      expect((await rep.diagnosticarMeStock()).reparables.find((c) => c.codigo === "IT-CERO-M1")).toMatchObject({ antes: 0, despues: 777 });
      await expect(rep.repararMeStock(admin, ["IT-CERO-M1"])).rejects.toThrow(/modo solo diagnóstico/);
    } finally {
      process.env.GENUS_ME_REPARACION_HABILITADA = "1";
    }
    expect(await stock("IT-CERO-M1")).toBe(0);
    expect(await movimientos("IT-CERO-M1")).toEqual(antes);
    expect(await q("select 1 from inv_audit where payload->>'action' = 'reparacion_stock' and payload->>'entityId' = $1", [id])).toHaveLength(0);
  });

  it("146-ME-GO-0410 queda excluido: nunca figura como recuperable ni se toca aunque se pida", { timeout: 90_000 }, async () => {
    await reinicio();
    const id = await ingreso("146-ME-GO-0410", "3100");
    await marcar(id);
    const rep = await import("@/lib/inventory/me-reparacion-db");
    const antes = await movimientos("146-ME-GO-0410");
    const d = await rep.diagnosticarMeStock();
    expect(d.reparables.map((c) => c.codigo)).not.toContain("146-ME-GO-0410");
    expect(d.revisar.find((c) => c.codigo === "146-ME-GO-0410")?.revisar).toMatch(/Excluido/);
    expect((await rep.repararMeStock({ ...dep, isSuperadmin: true }, ["146-ME-GO-0410"])).reparados).toEqual([]);
    expect(await stock("146-ME-GO-0410")).toBe(0);
    expect(await movimientos("146-ME-GO-0410")).toEqual(antes);
    expect((await q("select payload->>'preReinicio' p from inv_me_ingresos where id = $1::uuid", [id]))[0]!.p).toBe("me-reinicio-20261228");
  });

  it("recuperar un código como el 168 conserva sus movimientos originales (mismos ids y totales; no crea ingresos, egresos ni ajustes)", { timeout: 90_000 }, async () => {
    await reinicio();
    const id = await ingreso("IT-CERO-168", "379");
    await marcar(id);
    const rep = await import("@/lib/inventory/me-reparacion-db");
    const antes = await movimientos("IT-CERO-168");
    expect((await rep.repararMeStock({ ...dep, isSuperadmin: true }, ["IT-CERO-168"])).reparados).toEqual([{ codigo: "IT-CERO-168", antes: 0, despues: 379 }]);
    expect(await movimientos("IT-CERO-168")).toEqual(antes);
    expect(await stock("IT-CERO-168")).toBe(379);
    expect((await rep.repararMeStock({ ...dep, isSuperadmin: true }, ["IT-CERO-168"])).reparados).toEqual([]);
    expect(await stock("IT-CERO-168")).toBe(379);
  });
});
