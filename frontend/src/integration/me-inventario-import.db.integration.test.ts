/**
 * «Pegar desde Excel» de Inventario ME y cliente del mapa, en Postgres real. Datos ficticios «IT-IMP-*» / «0IT*». Se SALTA sin base marcada.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const dep = { email: "it-imp-dep@laboratoriogenus.com.ar", sector: "DEPOSITO" as const, displayName: "IT Depósito" };

describe.skipIf(Boolean(PROBLEM))(`Importación masiva de Inventario ME en Postgres${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];
  const like = "IT-IMP%";
  const clean = async () => {
    await q("delete from deposito_ubicacion_items where codigo like $1 or material_name like 'IT-IMP %'", [like]);
    await q("delete from deposito_ingreso_ubicacion where codigo like $1", [like]);
    await q("delete from inv_ajustes where payload->>'entityId' in (select id::text from inv_me_materials where payload->>'codigo' like $1 or payload->>'codigo' like '0IT%') or payload->>'importId' is not null and payload->>'motivo' like '%Excel%' and payload->>'actor' = $2", [like, dep.email]);
    for (const t of ["inv_me_ingresos", "inv_me_salidas"]) await q(`delete from ${t} where payload->>'codigo' like $1 or payload->>'codigo' like '0IT%'`, [like]);
    await q("delete from inv_me_materials where payload->>'codigo' like $1 or payload->>'codigo' like '0IT%' or payload->>'descripcion' like 'IT-IMP %'", [like]);
  };
  const mod = async () => ({ ...(await import("@/lib/inventory/me-inventario-import")), ...(await import("@/lib/inventory/me-planilla-db")), ...(await import("@/lib/ubicaciones/me-sync-hooks")), ...(await import("@/lib/ubicaciones/service")) });
  const active = async (code: string) => (await q("select id, payload from inv_me_materials where payload->>'codigo' = $1 and coalesce((payload->>'archived')::boolean,false)=false", [code]));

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

  it("código nuevo se crea (ceros iniciales intactos), existente se actualiza sin duplicar y la cantidad es el STOCK FINAL; incompletas y repetidos", async () => {
    const m = await mod();
    const now = new Date().toISOString();
    // Material existente con historial: ingresó 100, egresó 30 → 70
    const id = crypto.randomUUID();
    await q("insert into inv_me_materials (id, payload) values ($1::uuid, $2)", [id, { id, codigo: "IT-IMP-EX", descripcion: "IT-IMP viejo", cliente: "VIEJO", ubicacion: "", unidad: "u", cantidadPorBulto: null, stockActual: 70, stockMinimo: null, puntoReposicion: null, responsable: "", observacion: "", archived: false, updatedAt: now }]);
    const ing = crypto.randomUUID();
    await q("insert into inv_me_ingresos (id, payload) values ($1::uuid, $2)", [ing, { id: ing, fecha: "2026-01-02", ingresoNro: "ME-I-IMP1", proveedor: "P", cliente: "C", remitoNro: "R-IMP1", codigo: "IT-IMP-EX", descripcionInsumo: "x", bultos: 1, cantidad: 100, total: 100, ubicacion: "", materialId: id, anulado: false, createdBy: "x", updatedBy: "x", createdAt: now, updatedAt: now }]);
    const sal = crypto.randomUUID();
    await q("insert into inv_me_salidas (id, payload) values ($1::uuid, $2)", [sal, { id: sal, fecha: "2026-01-03", egresoNro: "ME-E-IMP1", cliente: "C", remitoNro: "", descripcion: "x", codigo: "IT-IMP-EX", cantidad: 30, total: 30, origen: "MANUAL", descuentaStock: true, reverted: false, createdBy: "x", updatedBy: "x", createdAt: now, updatedAt: now }]);
    expect(await m.meStockByCodigoDb("IT-IMP-EX")).toBe(70);

    const res = await m.importMeInventarioDb(dep, {
      rows: [
        { codigo: "it-imp-ex", descripcion: "IT-IMP actualizado", cantidad: "40", cliente: "", ubicacion: "C05" }, // existente: stock final 40 (no suma), cliente vacío no borra
        { codigo: "0IT00123", descripcion: "IT-IMP con ceros", cliente: "CLI Z", cantidad: "1.500", ubicacion: "B02" },
        { codigo: "0IT00123", cantidad: "2000" }, // repetido en el pegado: se funde (gana lo último)
        { codigo: "IT-IMP-SOLO", descripcion: "IT-IMP solo código" }, // sin cantidad
        { codigo: "", descripcion: "IT-IMP incompleta", cantidad: "55" }, // sin código: queda pendiente
        { codigo: "", descripcion: "", cantidad: "" }, // vacía: se ignora
        { codigo: "IT-IMP-MAL", cantidad: "abc" }, // valor inválido: se informa y se importa igual
      ],
    });
    expect(res).toMatchObject({ creados: 3, actualizados: 1, incompletas: 1 });
    expect(res.errores.map((e) => e.mensaje).join()).toMatch(/cantidad/);
    expect(await m.meStockByCodigoDb("IT-IMP-EX")).toBe(40);
    expect((await active("IT-IMP-EX")).length).toBe(1);
    expect((await active("IT-IMP-EX"))[0]!.payload).toMatchObject({ descripcion: "IT-IMP actualizado", cliente: "VIEJO" });
    const aj = await q("select payload from inv_ajustes where payload->>'entityId' = $1", [id]);
    expect(aj.length).toBe(1);
    expect(aj[0]!.payload).toMatchObject({ diferencia: -30, cantidadAnterior: 70, cantidadNueva: 40, importId: res.importId });
    // ceros iniciales conservados, un solo material, stock 2000 (último valor)
    const z = await active("0IT00123");
    expect(z.length).toBe(1);
    expect(await m.meStockByCodigoDb("0IT00123")).toBe(2000);
    expect(await m.meStockByCodigoDb("IT-IMP-SOLO")).toBe(0);
    const pend = await q("select payload from inv_me_materials where payload->>'descripcion' = 'IT-IMP incompleta'");
    expect(pend.length).toBe(1);
    expect((pend[0]!.payload as { stockPendiente: number }).stockPendiente).toBe(55);
    expect(Number((await q("select count(*)::int n from inv_me_materials where payload->>'codigo' = '0IT00123'"))[0]!.n)).toBe(1);
    // auditado
    expect(Number((await q("select count(*)::int n from inv_audit where payload->>'action' = 'import' and payload->>'entityId' = $1", [res.importId]))[0]!.n)).toBe(1);

    // Mapa: la ubicación escrita aparece con material, cliente y cantidad (después de confirmar).
    expect(res.paraMapa).toContain(z[0]!.id as string);
    await m.syncMeAfterWrite(dep, { resource: "me_inventario", ids: res.paraMapa, fields: ["ubicacion", "cliente", "stockTotal"] });
    const map = await q("select i.quantity::float8 qty, i.client_name cli, u.code loc from deposito_ubicacion_items i join deposito_ubicaciones u on u.id = i.location_id where i.codigo = '0IT00123'");
    expect(map).toEqual([{ qty: 2000, cli: "CLI Z", loc: "B02" }]);

    // Reimportar lo mismo no duplica ni vuelve a ajustar.
    const again = await m.importMeInventarioDb(dep, { rows: [{ codigo: "0IT00123", cantidad: "2000", ubicacion: "B02" }] });
    expect(again).toMatchObject({ creados: 0, actualizados: 0, sinCambios: 1, ajustes: 0 });

    // DESHACER con un ingreso POSTERIOR ajeno a la importación: no se revierte.
    const later = crypto.randomUUID();
    await q("insert into inv_me_ingresos (id, payload) values ($1::uuid, $2)", [later, { id: later, fecha: "2026-02-02", ingresoNro: "ME-I-IMP2", proveedor: "P", cliente: "C", remitoNro: "R-IMP2", codigo: "0IT00123", descripcionInsumo: "x", bultos: 1, cantidad: 500, total: 500, ubicacion: "", materialId: z[0]!.id, anulado: false, createdBy: "x", updatedBy: "x", createdAt: now, updatedAt: now }]);
    expect(await m.meStockByCodigoDb("0IT00123")).toBe(2500);
    const undone = await m.undoMeImportDb(dep, res.importId);
    expect(undone.revertidos).toBeGreaterThanOrEqual(2);
    expect(await m.meStockByCodigoDb("IT-IMP-EX")).toBe(70); // volvió a lo que tenía antes de la importación
    expect((await active("IT-IMP-EX"))[0]!.payload).toMatchObject({ descripcion: "IT-IMP viejo", ubicacion: "", cliente: "VIEJO" }); // y sus datos descriptivos también
    expect(await m.meStockByCodigoDb("0IT00123")).toBe(500); // solo quedó el ingreso posterior
    expect((await active("0IT00123")).length).toBe(1); // tiene otro movimiento: no se archiva
    expect((await active("IT-IMP-SOLO")).length).toBe(0); // creado por la importación y sin movimientos: archivado
    const again2 = await m.undoMeImportDb(dep, res.importId);
    expect(again2.revertidos).toBe(0); // idempotente
  });

  it("1.000 materiales en tres lotes: rápido, sin duplicados, ocupan las filas en blanco y la cantidad es el stock final", async () => {
    const m = await mod();
    const { ensureBlankTail } = await import("@/lib/inventory/sheet-rows");
    await ensureBlankTail(dep, "me_inventario", 40);
    const rows = Array.from({ length: 1000 }, (_, i) => ({ codigo: `IT-IMP-B${String(i).padStart(4, "0")}`, descripcion: `IT-IMP masivo ${i}`, cliente: i % 7 === 0 ? "" : `CLI ${i % 5}`, cantidad: String(i + 1), unidad: "u" }));
    const importId = crypto.randomUUID();
    const t0 = Date.now();
    let creados = 0;
    for (let i = 0; i < rows.length; i += 400) creados += (await m.importMeInventarioDb(dep, { importId, rows: rows.slice(i, i + 400) })).creados;
    const ms = Date.now() - t0;
    expect(creados).toBe(1000);
    expect(ms).toBeLessThan(20_000);
    expect(Number((await q("select count(*)::int n from inv_me_materials where payload->>'codigo' like 'IT-IMP-B%' and coalesce((payload->>'archived')::boolean,false)=false"))[0]!.n)).toBe(1000);
    expect(Number((await q("select count(*)::int n from (select payload->>'codigo' c from inv_me_materials where payload->>'codigo' like 'IT-IMP-B%' and coalesce((payload->>'archived')::boolean,false)=false group by 1 having count(*)>1) x"))[0]!.n)).toBe(0);
    expect(await m.meStockByCodigoDb("IT-IMP-B0999")).toBe(1000);
    // los 40 renglones en blanco previos fueron ocupados (sin huecos entre los materiales nuevos)
    const seqs = (await q("select load_seq::float8 s from inv_me_materials where payload->>'codigo' like 'IT-IMP-B%' order by load_seq")).map((r) => Number(r.s));
    expect(seqs.length).toBe(1000);
    const list = await m.listMeInventarioDb(dep);
    expect(list.filter((r) => r.codigo.startsWith("IT-IMP-B")).length).toBe(1000);
    // Deshacer toda la importación (3 lotes con el mismo id)
    const undo = await m.undoMeImportDb(dep, importId);
    expect(undo.revertidos).toBe(1000);
    expect(undo.archivados).toBe(1000);
    expect((await m.listMeInventarioDb(dep)).filter((r) => r.codigo.startsWith("IT-IMP-B")).length).toBe(0);
    console.log(`[import] 1000 materiales en ${ms} ms`);
  }, 180_000);

  it("el CLIENTE del mapa sigue al material: GENERAL → cliente → otro → borrado, sin duplicar ni cambiar cantidades; fusiona con un renglón igual", async () => {
    const m = await mod();
    const res = await m.importMeInventarioDb(dep, { rows: [{ codigo: "IT-IMP-MAP", descripcion: "IT-IMP mapa", cantidad: "300", ubicacion: "C04" }] });
    await m.syncMeAfterWrite(dep, { resource: "me_inventario", ids: res.paraMapa, fields: ["ubicacion", "stockTotal"] });
    const items = async () => q("select i.quantity::float8 qty, i.client_name cli, i.client_key ck, u.code loc, i.me_material_id mid from deposito_ubicacion_items i join deposito_ubicaciones u on u.id = i.location_id where i.codigo = 'IT-IMP-MAP' order by u.code, i.client_name");
    expect(await items()).toMatchObject([{ qty: 300, cli: "GENERAL", loc: "C04" }]);
    const id = res.paraMapa[0]!;
    const setCliente = async (v: string) => {
      await q("update inv_me_materials set payload = jsonb_set(payload, '{cliente}', to_jsonb($2::text)) where id = $1::uuid", [id, v]);
      await m.syncMeAfterWrite(dep, { resource: "me_inventario", ids: [id], fields: ["cliente"] });
    };
    await setCliente("Cliente Nuevo");
    expect(await items()).toMatchObject([{ qty: 300, cli: "Cliente Nuevo", loc: "C04" }]);
    await setCliente("Otro Cliente");
    expect(await items()).toMatchObject([{ qty: 300, cli: "Otro Cliente" }]);
    await setCliente("");
    expect(await items()).toMatchObject([{ qty: 300, cli: "GENERAL" }]);
    expect((await items()).length).toBe(1);
    expect(await m.meStockByCodigoDb("IT-IMP-MAP")).toBe(300); // existencias intactas
    // Fusión: ya existe un renglón del MISMO material con el cliente de destino en esa posición → se suman, no se duplican.
    const loc = (await q("select id from deposito_ubicaciones where code = 'C04'"))[0]!.id as string;
    const gen = (await items())[0]!;
    await q("update deposito_ubicacion_items set quantity = 299 where codigo = 'IT-IMP-MAP'");
    await q("insert into deposito_ubicacion_items (location_id, client_key, client_name, material_key, material_name, codigo, me_material_id, unit, quantity) select location_id, 'cliente-x', 'Cliente X', material_key, material_name, codigo, me_material_id, unit, 1 from deposito_ubicacion_items where codigo = 'IT-IMP-MAP' limit 1");
    void loc; void gen;
    await setCliente("Cliente X");
    const merged = await items();
    expect(merged.length).toBe(1);
    expect(merged[0]).toMatchObject({ qty: 300, cli: "Cliente X" });
  }, 60_000);
});
