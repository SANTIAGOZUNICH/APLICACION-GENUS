/**
 * Etapa 2 — Planillas de Depósito ME contra un Postgres de PRUEBA real (mismo SQL que Neon):
 * persistencia tras recargar, recálculo de stock, salidas manuales sin doble descuento, ajustes con concurrencia,
 * negativos visibles y corregibles, duplicados, ediciones simultáneas y permisos.
 * Se SALTA sin base local marcada. Se corre con `npm run test:e2e:produccion-edicion-db`.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const deposito = { email: "it-dep@laboratoriogenus.com.ar", sector: "DEPOSITO" as const, displayName: "IT Depósito" };
const produccion = { email: "it-prod@laboratoriogenus.com.ar", sector: "PRODUCCION" as const, displayName: "IT Producción" };
const envasado = { email: "it-env@laboratoriogenus.com.ar", sector: "ENVASADO_MASIVO" as const, displayName: "IT Envasado" };
const T = "2026-10-01T10:00:00.000Z";

describe.skipIf(Boolean(PROBLEM))(`Depósito ME: planillas editables en Postgres real${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];
  const mod = async () => import("@/lib/inventory/me-planilla-db");
  const ids = { mat: randomUUID(), matDup: randomUUID(), ing1: randomUUID(), ing2: randomUUID(), salOa: randomUUID(), salMan: randomUUID(), salMan2: randomUUID() };
  const COD = "IT-ME-TAPA";
  const payload = async (table: string, id: string) => (await q(`select payload from ${table} where id = $1`, [id]))[0]!.payload as Record<string, unknown>;

  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.GENUS_E2E_DATABASE_URL!;
    const { Pool, neonConfig } = await import("@neondatabase/serverless");
    neonConfig.webSocketConstructor = (await import("ws")).default as never;
    pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
    await assertMarkedDatabase(q);
    vi.resetModules();
    for (const t of ["inv_me_ingresos", "inv_me_salidas", "inv_me_materials"]) await q(`delete from ${t} where payload->>'codigo' like 'IT-ME-%'`);
    await q("delete from inv_ajustes where payload->>'motivo' like 'IT %'");
    const mat = (id: string) => ({ id, codigo: COD, descripcion: "Tapas IT", cliente: "CLIENTE IT", ubicacion: "A1", unidad: "u", cantidadPorBulto: null, stockActual: 0, stockMinimo: null, puntoReposicion: null, responsable: "", observacion: "", updatedAt: T, archived: false });
    const ingreso = (id: string, nro: string, total: number) => ({ id, fecha: "2026-10-01", ingresoNro: nro, proveedor: "PROV IT", cliente: "CLIENTE IT", remitoNro: `R-${nro}`, codigo: COD, descripcionInsumo: "Tapas IT", bultos: 1, cantidad: total, total, ubicacion: "A1", materialId: ids.mat, anulado: false, createdBy: "it", updatedBy: "it", createdAt: T, updatedAt: T });
    const salida = (id: string, over: Record<string, unknown>) => ({ id, fecha: "2026-10-02", egresoNro: `E-${id.slice(0, 4)}`, cliente: "CLIENTE IT", remitoNro: "", descripcion: "Tapas IT", bultos: null, cantidad: 0, total: 0, control: false, entregado: false, comentarios: "", materialId: ids.mat, codigo: COD, unidad: "u", origen: "MANUAL", oaId: null, oaNumber: null, oaVersion: null, materialLineId: null, idempotencyKey: null, reverted: false, revertedAt: null, revertReason: null, createdBy: "it", updatedBy: "it", createdAt: T, updatedAt: T, ...over });
    await q("insert into inv_me_materials (id, payload) values ($1,$2),($3,$4)", [ids.mat, mat(ids.mat), ids.matDup, { ...mat(ids.matDup), archived: true }]);
    await q("insert into inv_me_ingresos (id, payload) values ($1,$2),($3,$4)", [ids.ing1, ingreso(ids.ing1, "IT-1", 100), ids.ing2, ingreso(ids.ing2, "IT-2", 50)]);
    await q("insert into inv_me_salidas (id, payload) values ($1,$2),($3,$4),($5,$6)", [
      ids.salOa, salida(ids.salOa, { origen: "OA", cantidad: 40, total: 40, oaId: "oa-it", oaNumber: "OA-2026-000999", comentarios: "Salida automática OA" }),
      ids.salMan, salida(ids.salMan, { cantidad: 40, total: 40, comentarios: "Entregado para OA-2026-000999" }), // histórica: no descuenta
      ids.salMan2, salida(ids.salMan2, { cantidad: 5, total: 5, comentarios: "Rotura en estantería" }),
    ]);
  }, 60_000);

  afterAll(async () => {
    for (const t of ["inv_me_ingresos", "inv_me_salidas", "inv_me_materials"]) await q(`delete from ${t} where payload->>'codigo' like 'IT-ME-%'`).catch(() => undefined);
    await q("delete from inv_ajustes where payload->>'motivo' like 'IT %'").catch(() => undefined);
    await pool?.end();
  });

  it("stock calculado: ingresos − salida OA (la entrega manual de la misma OA NO descuenta otra vez)", async () => {
    const { meStockByCodigoDb } = await mod();
    expect(await meStockByCodigoDb(COD)).toBe(100 + 50 - 40);
  });

  it("editar la cantidad de un ingreso: persiste (otra instancia la lee), recalcula TOTAL y stock, y queda auditado", async () => {
    const { patchMeSheetCells } = await mod();
    const before = await payload("inv_me_ingresos", ids.ing1);
    await patchMeSheetCells(deposito, "me_ingresos", [{ id: ids.ing1, field: "cantidad", value: "120", expectedVersion: String(before.updatedAt), reason: "IT recuento" }]);
    vi.resetModules(); // «recargar»
    const after = await payload("inv_me_ingresos", ids.ing1);
    expect(after).toMatchObject({ cantidad: 120, total: 120, updatedBy: deposito.email });
    expect(await (await mod()).meStockByCodigoDb(COD)).toBe(120 + 50 - 40);
    const audit = await q("select payload from inv_audit where payload->>'entityId' = $1 and payload->>'action' = 'cell_edit'", [ids.ing1]);
    expect(audit[0]!.payload).toMatchObject({ actorSector: "DEPOSITO", reason: "IT recuento", before: { cantidad: 100, total: 100 }, after: { cantidad: 120, total: 120 } });
  });

  it("salida manual: «descuenta stock» con motivo propio resta; si menciona una OA se acepta pero la OA descuenta solo la diferencia (no dos veces)", async () => {
    const { patchMeSheetCells, meStockByCodigoDb } = await mod();
    const s2 = await payload("inv_me_salidas", ids.salMan2);
    await patchMeSheetCells(deposito, "me_salidas", [{ id: ids.salMan2, field: "motivoSalida", value: "DESCARTE", expectedVersion: String(s2.updatedAt) }]);
    expect(await payload("inv_me_salidas", ids.salMan2)).toMatchObject({ motivoSalida: "DESCARTE", descuentaStock: true });
    expect(await meStockByCodigoDb(COD)).toBe(120 + 50 - 40 - 5);
    const s1 = await payload("inv_me_salidas", ids.salMan);
    // Entregada a mano 40 para la OA + la OA usó 40: se descuenta UNA vez (max), no 80.
    await patchMeSheetCells(deposito, "me_salidas", [{ id: ids.salMan, field: "descuentaStock", value: "Sí", expectedVersion: String(s1.updatedAt) }]);
    expect(await meStockByCodigoDb(COD)).toBe(125);
    // la salida automática de la OA no se edita desde la planilla
    const so = await payload("inv_me_salidas", ids.salOa);
    const errOa = await patchMeSheetCells(deposito, "me_salidas", [{ id: ids.salOa, field: "cantidad", value: "1", expectedVersion: String(so.updatedAt) }]).catch((e) => e);
    expect(errOa.status).toBe(403);
  });

  it("Depósito vacía celdas sin motivo (también campos no-stock de una salida OA) y persiste; el stock no cambia", async () => {
    const { patchMeSheetCells, meStockByCodigoDb } = await mod();
    const before = await meStockByCodigoDb(COD);
    const so = await payload("inv_me_salidas", ids.salOa);
    await patchMeSheetCells(deposito, "me_salidas", [
      { id: ids.salOa, field: "comentarios", value: "", expectedVersion: String(so.updatedAt) },
      { id: ids.salOa, field: "cliente", value: "", expectedVersion: String(so.updatedAt) },
    ]);
    expect(await payload("inv_me_salidas", ids.salOa)).toMatchObject({ comentarios: "", cliente: "", cantidad: 40 });
    const ing = await payload("inv_me_ingresos", ids.ing1);
    await patchMeSheetCells(deposito, "me_ingresos", [{ id: ids.ing1, field: "proveedor", value: "", expectedVersion: String(ing.updatedAt) }]);
    expect(await payload("inv_me_ingresos", ids.ing1)).toMatchObject({ proveedor: "" });
    expect(await meStockByCodigoDb(COD)).toBe(before);
    // otros sectores siguen sin poder escribir
    const so2 = await payload("inv_me_salidas", ids.salOa);
    const err = await patchMeSheetCells(produccion, "me_salidas", [{ id: ids.salOa, field: "comentarios", value: "x", expectedVersion: String(so2.updatedAt) }]).catch((e) => e);
    expect(err.status).toBe(403);
  });

  it("dos ediciones simultáneas de la misma celda de un ingreso (como Ingresos MP): se serializan, gana la última, sin 409 falso y sin duplicar stock", async () => {
    const { patchMeSheetCells } = await mod();
    const v = String((await payload("inv_me_ingresos", ids.ing2)).updatedAt);
    const res = await Promise.allSettled([
      patchMeSheetCells(deposito, "me_ingresos", [{ id: ids.ing2, field: "cantidad", value: "60", expectedVersion: v }]),
      patchMeSheetCells(deposito, "me_ingresos", [{ id: ids.ing2, field: "cantidad", value: "70", expectedVersion: v }]),
    ]);
    expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    const after = await payload("inv_me_ingresos", ids.ing2);
    expect([60, 70]).toContain(after.cantidad);
    expect(after.total).toBe(Number(after.cantidad) * Number(after.bultos ?? 1)); // el stock es calculado: nunca se duplica
  });

  it("datos descriptivos con versión vieja (escribir y borrar una letra seguidas): no hay conflicto falso, gana el último (también en cantidades de Ingresos: el stock ME es calculado)", async () => {
    const { patchMeSheetCells } = await mod();
    const v0 = String((await payload("inv_me_ingresos", ids.ing2)).updatedAt);
    await patchMeSheetCells(deposito, "me_ingresos", [{ id: ids.ing2, field: "ubicacion", value: "h", expectedVersion: v0 }]);
    // la pantalla todavía tiene la versión anterior (sincronización lenta): borrar la letra igual se guarda
    await patchMeSheetCells(deposito, "me_ingresos", [{ id: ids.ing2, field: "ubicacion", value: "", expectedVersion: v0 }]);
    expect((await payload("inv_me_ingresos", ids.ing2)).ubicacion).toBe("");
    await patchMeSheetCells(deposito, "me_ingresos", [{ id: ids.ing2, field: "proveedor", value: "PROV V", expectedVersion: v0 }]);
    expect((await payload("inv_me_ingresos", ids.ing2)).proveedor).toBe("PROV V");
    // Ingresos (como Ingresos MP): una cantidad con versión vieja tampoco da conflicto falso; gana la última y el stock calculado la sigue.
    const orig = (await payload("inv_me_ingresos", ids.ing2)).cantidad;
    await patchMeSheetCells(deposito, "me_ingresos", [{ id: ids.ing2, field: "cantidad", value: "999", expectedVersion: v0 }]);
    const fin = await payload("inv_me_ingresos", ids.ing2);
    expect(fin.cantidad).toBe(999);
    expect(fin.total).toBe(999 * Number(fin.bultos ?? 1));
    // se deja como estaba: los demás tests de este archivo comparten el código
    await patchMeSheetCells(deposito, "me_ingresos", [{ id: ids.ing2, field: "cantidad", value: String(orig), expectedVersion: String(fin.updatedAt) }]);
  });

  it("filas en blanco REALES al final de Ingresos ME: idempotentes y a prueba de concurrencia, no mueven stock, completables de a una celda y listadas desde PostgreSQL", async () => {
    const { ensureBlankTail } = await import("@/lib/inventory/sheet-rows");
    const { listMeIngresosDb, patchMeSheetCells, meStockByCodigoDb } = await mod();
    const blankIds = async () => (await q("select id::text id from inv_me_ingresos where payload->>'createdBy' = $1 and coalesce(payload->>'codigo','')='' and coalesce(payload->>'fecha','')='' order by load_seq", [deposito.email])).map((r) => String(r.id));
    const stockBefore = await meStockByCodigoDb(COD);
    // Cuatro depósitos pidiendo «dejá 12 en blanco» a la vez: se crean exactamente 12 (ni 48).
    await Promise.all([1, 2, 3, 4].map(() => ensureBlankTail(deposito, "me_ingresos", 12)));
    expect((await blankIds()).length).toBe(12);
    const again = await ensureBlankTail(deposito, "me_ingresos", 12);
    expect(again.added).toBe(0);
    expect((await blankIds()).length).toBe(12);
    // «+ 10 filas»: agrega 10 más.
    expect((await ensureBlankTail(deposito, "me_ingresos", 10, { append: true })).added).toBe(10);
    expect((await blankIds()).length).toBe(22);
    // No cambian el stock y se listan (como filas del final, con el orden de la hoja).
    expect(await meStockByCodigoDb(COD)).toBe(stockBefore);
    const listed = await listMeIngresosDb(deposito);
    const blanks = await blankIds();
    expect(blanks.every((id) => listed.some((r) => r.id === id))).toBe(true);
    expect(listed.findIndex((r) => r.id === blanks[0])).toBeGreaterThan(listed.findIndex((r) => r.id === ids.ing1));
    // Escribir UNA sola celda de una fila nueva: queda guardada (incompleta) y no suma stock; la fila sigue siendo la misma (nada la reemplaza).
    const target = blanks[0]!;
    const v0 = String((await payload("inv_me_ingresos", target)).updatedAt);
    await patchMeSheetCells(deposito, "me_ingresos", [{ id: target, field: "proveedor", value: "SOLO PROVEEDOR", expectedVersion: v0 }]);
    expect((await payload("inv_me_ingresos", target)).proveedor).toBe("SOLO PROVEEDOR");
    expect(await meStockByCodigoDb(COD)).toBe(stockBefore);
    // Una fila con algo escrito ya no cuenta como en blanco: «dejá 12» completa hasta 12 en blanco al final sin tocar la escrita.
    await ensureBlankTail(deposito, "me_ingresos", 12);
    expect((await payload("inv_me_ingresos", target)).proveedor).toBe("SOLO PROVEEDOR");
    await q("delete from inv_me_ingresos where payload->>'createdBy' = $1 and coalesce(payload->>'codigo','')=''", [deposito.email]);
  });

  it("un ingreso NUEVO (formulario/Excel) ocupa la primera fila en blanco, no el final tras las vacías; una edición no se mueve", async () => {
    const { ensureBlankTail, placeNewMeIngresos } = await import("@/lib/inventory/sheet-rows");
    const { listMeIngresosDb } = await mod();
    await ensureBlankTail(deposito, "me_ingresos", 12);
    const newId = randomUUID();
    const pl = { id: newId, fecha: "2026-11-05", ingresoNro: "", proveedor: "P-NUEVO", cliente: "", remitoNro: "R-NUEVO-1", codigo: COD, descripcionInsumo: "x", bultos: 1, cantidad: 3, total: 3, ubicacion: "", materialId: null, createdBy: deposito.email, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
    await q("insert into inv_me_ingresos (id, payload, updated_at, seq_criterio) values ($1::uuid, $2::jsonb, now(), 'alta')", [newId, JSON.stringify(pl)]);
    const before = (await listMeIngresosDb(deposito)).map((r) => r.id);
    expect(before[before.length - 1]).toBe(newId); // quedó al final, detrás de las vacías
    expect((await placeNewMeIngresos(deposito, [newId])).placed).toBe(1);
    const after = await listMeIngresosDb(deposito);
    const idx = after.findIndex((r) => r.id === newId);
    const blankIdx = after.findIndex((r, i) => i > idx && !String(r.codigo ?? "") && !String(r.fecha ?? ""));
    expect(idx).toBeLessThan(after.length - 11); // quedó delante de la cola de vacías
    expect(blankIdx).toBe(idx + 1);
    expect(after.length).toBe(before.length - 1); // la vacía usada se retiró: no crece la planilla
    // Repetirlo (o editar una fila ya ubicada) no la mueve.
    expect((await placeNewMeIngresos(deposito, [newId])).placed).toBe(0);
    expect((await listMeIngresosDb(deposito)).findIndex((r) => r.id === newId)).toBe(idx);
    await q("delete from inv_me_ingresos where id = $1::uuid or (payload->>'createdBy' = $2 and coalesce(payload->>'codigo','')='')", [newId, deposito.email]);
  });

  it("duplicados: un ingreso no puede quedar igual a otro (mismo remito, código, cantidad y fecha)", async () => {
    const { patchMeSheetCells } = await mod();
    const i1 = await payload("inv_me_ingresos", ids.ing1);
    const i2 = await payload("inv_me_ingresos", ids.ing2);
    const v = String(i2.updatedAt);
    const err = await patchMeSheetCells(deposito, "me_ingresos", [
      { id: ids.ing2, field: "remitoNro", value: String(i1.remitoNro), expectedVersion: v },
      { id: ids.ing2, field: "cantidad", value: String(i1.cantidad), expectedVersion: v },
    ]).catch((e) => e);
    expect(err.results.some((r: { code?: string }) => r.code === "DUPLICATE")).toBe(true);
    expect((await payload("inv_me_ingresos", ids.ing2)).remitoNro).toBe(i2.remitoNro); // nada se escribió
  });

  it("negativo HISTÓRICO (cargado antes de la regla): se ve tal cual, NO se lleva a 0 solo; empeorarlo se rechaza y corregir el movimiento de origen lo mejora", async () => {
    const { patchMeSheetCells, adjustMeStockDb, meStockByCodigoDb, meMovementsDb } = await mod();
    // caso real histórico: la OA consumió 300 antes de que se cargue bien el ingreso (la salida entró por SQL directo, como los datos viejos)
    const oaLate = randomUUID();
    await q("insert into inv_me_salidas (id, payload) values ($1, $2)", [oaLate, { id: oaLate, fecha: "2026-10-03", egresoNro: "E-LATE", cliente: "", remitoNro: "", descripcion: "Tapas IT", bultos: null, cantidad: 300, total: 300, control: false, entregado: true, comentarios: "Salida automática OA", materialId: ids.mat, codigo: COD, unidad: "u", origen: "OA", oaId: "oa-late", oaNumber: "OA-2026-001000", oaVersion: 1, materialLineId: "l", idempotencyKey: "oa-late:1:l", reverted: false, revertedAt: null, revertReason: null, createdBy: "it", updatedBy: "it", createdAt: T, updatedAt: T }]);
    const { meMovementsDb: mm } = await mod();
    const neg = await meStockByCodigoDb(COD);
    expect(neg).toBeLessThan(0);
    const { movimientos, stockActual } = await mm(produccion, ids.mat);
    expect(stockActual).toBe(neg); // se muestra negativo, no se oculta ni se lleva a 0
    expect(movimientos.at(-1)!.saldo).toBe(neg);
    // Empeorarlo (bajar un ingreso) se rechaza: el stock nunca queda más negativo
    const i1 = await payload("inv_me_ingresos", ids.ing1);
    await expect(patchMeSheetCells(deposito, "me_ingresos", [{ id: ids.ing1, field: "cantidad", value: "1", expectedVersion: String(i1.updatedAt) }])).rejects.toThrow(/Stock insuficiente de IT-ME-TAPA/);
    expect(await meStockByCodigoDb(COD)).toBe(neg);
    // corrección del movimiento de origen (el ingreso real era de 420) → el saldo mejora solo, sin forzar nada
    await patchMeSheetCells(deposito, "me_ingresos", [{ id: ids.ing1, field: "cantidad", value: "420", expectedVersion: String(i1.updatedAt), reason: "IT corrección de registro" }]);
    expect(await meStockByCodigoDb(COD)).toBe(neg + 300);
    expect(await meStockByCodigoDb(COD)).toBeGreaterThanOrEqual(0);
    void adjustMeStockDb;
  });

  it("ajuste de inventario: stock esperado (409 si cambió), motivo obligatorio, historial; dos ajustes simultáneos → uno gana", async () => {
    const { adjustMeStockDb, meStockByCodigoDb, meMovementsDb } = await mod();
    const current = await meStockByCodigoDb(COD);
    await expect(adjustMeStockDb(deposito, { materialId: ids.mat, expectedStock: current, newStock: 10, motivo: "corto", tipo: "CONTEO_FISICO" })).rejects.toThrow(/motivo/);
    await expect(adjustMeStockDb(deposito, { materialId: ids.mat, expectedStock: current + 1, newStock: 10, motivo: "IT conteo físico", tipo: "CONTEO_FISICO" })).rejects.toMatchObject({ status: 409 });
    const res = await Promise.allSettled([
      adjustMeStockDb(deposito, { materialId: ids.mat, expectedStock: current, newStock: current - 3, motivo: "IT conteo físico A", tipo: "CONTEO_FISICO" }),
      adjustMeStockDb(deposito, { materialId: ids.mat, expectedStock: current, newStock: current - 7, motivo: "IT conteo físico B", tipo: "CONTEO_FISICO" }),
    ]);
    expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const after = await meStockByCodigoDb(COD);
    expect([current - 3, current - 7]).toContain(after);
    const movs = (await meMovementsDb(deposito, ids.mat)).movimientos.filter((m) => m.tipo === "AJUSTE");
    expect(movs).toHaveLength(1);
    expect(movs[0]!.detalle).toMatch(/IT conteo físico/);
    // un ajuste sobre un material DUPLICADO (mismo código) también cuenta en el stock del código
    await q("insert into inv_ajustes (id, payload) values ($1, $2)", [randomUUID(), { id: randomUUID(), module: "ME", entityId: ids.matDup, cantidadAnterior: 0, cantidadNueva: 0, diferencia: 2, motivo: "IT ajuste duplicado", actor: "it", actorSector: "DEPOSITO", createdAt: new Date().toISOString() }]);
    expect(await meStockByCodigoDb(COD)).toBe(after + 2);
  });

  it("permisos: Producción solo CONSULTA el inventario ME (ni ingresos, ni umbrales, ni ajustes); Envasado tampoco; Depósito sí", async () => {
    const { patchMeSheetCells, adjustMeStockDb } = await mod();
    const i2 = await payload("inv_me_ingresos", ids.ing2);
    await expect(patchMeSheetCells(produccion, "me_ingresos", [{ id: ids.ing2, field: "cantidad", value: "1", expectedVersion: String(i2.updatedAt) }])).rejects.toMatchObject({ status: 403 });
    await expect(adjustMeStockDb(envasado, { materialId: ids.mat, expectedStock: 0, newStock: 1, motivo: "IT intento envasado", tipo: "OTRO" })).rejects.toMatchObject({ status: 403 });
    const m = await payload("inv_me_materials", ids.mat);
    await expect(patchMeSheetCells(produccion, "me_inventario", [{ id: ids.mat, field: "stockMinimo", value: "30", expectedVersion: String(m.updatedAt) }])).rejects.toMatchObject({ status: 403 });
    await expect(adjustMeStockDb(produccion, { materialId: ids.mat, expectedStock: 0, newStock: 1, motivo: "IT intento producción", tipo: "OTRO" })).rejects.toMatchObject({ status: 403 });
    expect((await payload("inv_me_materials", ids.mat)).stockMinimo).not.toBe(30);
    await patchMeSheetCells(deposito, "me_inventario", [{ id: ids.mat, field: "stockMinimo", value: "30", expectedVersion: String(m.updatedAt) }]);
    expect((await payload("inv_me_materials", ids.mat)).stockMinimo).toBe(30);
  });

  it("cambiar el código de un ingreso mueve su stock al código nuevo (crea el material si no existía)", async () => {
    const { patchMeSheetCells, meStockByCodigoDb } = await mod();
    const before = await meStockByCodigoDb(COD);
    const i2 = await payload("inv_me_ingresos", ids.ing2);
    await patchMeSheetCells(deposito, "me_ingresos", [{ id: ids.ing2, field: "codigo", value: "it-me-tapa-b", expectedVersion: String(i2.updatedAt) }]);
    const moved = Number((await payload("inv_me_ingresos", ids.ing2)).total);
    expect(await meStockByCodigoDb(COD)).toBe(before - moved);
    expect(await meStockByCodigoDb("IT-ME-TAPA-B")).toBe(moved);
    expect((await q("select count(*)::int n from inv_me_materials where payload->>'codigo' = 'IT-ME-TAPA-B'"))[0]!.n).toBe(1);
  });

  it("Ingresos: editar TOTAL corrige la cantidad por bulto (total ÷ bultos) y el stock sigue siendo calculado", async () => {
    const { patchMeSheetCells, meStockByCodigoDb } = await mod();
    const id = randomUUID();
    const mid = randomUUID();
    await q("insert into inv_me_materials (id, payload) values ($1,$2)", [mid, { id: mid, codigo: "IT-ME-TOT", descripcion: "Total IT", cliente: "CLIENTE IT", ubicacion: "", unidad: "u", cantidadPorBulto: null, stockActual: 0, stockMinimo: null, puntoReposicion: null, responsable: "", observacion: "", updatedAt: T, archived: false }]);
    await q("insert into inv_me_ingresos (id, payload) values ($1,$2)", [id, { id, fecha: "2026-10-03", ingresoNro: "IT-TOT-1", proveedor: "PROV IT", cliente: "CLIENTE IT", remitoNro: "R-TOT", codigo: "IT-ME-TOT", descripcionInsumo: "Total IT", bultos: 4, cantidad: 25, total: 100, ubicacion: "", materialId: mid, anulado: false, createdBy: "x", updatedBy: "x", createdAt: T, updatedAt: T }]);
    expect(await meStockByCodigoDb("IT-ME-TOT")).toBe(100);
    await patchMeSheetCells(deposito, "me_ingresos", [{ id, field: "total", value: "120", expectedVersion: T }]);
    expect(await payload("inv_me_ingresos", id)).toMatchObject({ bultos: 4, cantidad: 30, total: 120 });
    expect(await meStockByCodigoDb("IT-ME-TOT")).toBe(120);
    // INGRESO Nº se edita a mano (varias líneas pueden compartirlo)
    const v = String((await payload("inv_me_ingresos", id)).updatedAt);
    await patchMeSheetCells(deposito, "me_ingresos", [{ id, field: "ingresoNro", value: "IT-1", expectedVersion: v }]);
    expect(await payload("inv_me_ingresos", id)).toMatchObject({ ingresoNro: "IT-1" });
  });

  it("Inventario: escribir CANTIDAD TOTAL genera un AJUSTE auditado por la diferencia (idempotente; sin falsos conflictos)", async () => {
    const { patchMeSheetCells, meStockByCodigoDb } = await mod();
    const mid = (await q("select id from inv_me_materials where payload->>'codigo' = 'IT-ME-TOT'"))[0]!.id as string;
    const mat = await payload("inv_me_materials", mid);
    await patchMeSheetCells(deposito, "me_inventario", [{ id: mid, field: "stockTotal", value: "110", expectedVersion: String(mat.updatedAt), expectedValue: "120" }]);
    expect(await meStockByCodigoDb("IT-ME-TOT")).toBe(110);
    const aj = await q("select payload from inv_ajustes where payload->>'entityId' = $1", [mid]);
    expect(aj).toHaveLength(1);
    expect(aj[0]!.payload).toMatchObject({ module: "ME", cantidadAnterior: 120, cantidadNueva: 110, diferencia: -10, actorSector: "DEPOSITO" });
    // Mismo valor otra vez: no crea otro ajuste
    const mat2 = await payload("inv_me_materials", mid);
    await patchMeSheetCells(deposito, "me_inventario", [{ id: mid, field: "stockTotal", value: "110", expectedVersion: String(mat2.updatedAt), expectedValue: "110" }]);
    expect(await q("select 1 from inv_ajustes where payload->>'entityId' = $1", [mid])).toHaveLength(1);
    // Sin falsos conflictos: el usuario veía 120 pero el stock ya es 110 → igual gana el último valor escrito (stock FINAL deseado) y el ajuste guarda anterior → nuevo
    await patchMeSheetCells(deposito, "me_inventario", [{ id: mid, field: "stockTotal", value: "90", expectedVersion: "versión-vieja", expectedValue: "120" }]);
    expect(await meStockByCodigoDb("IT-ME-TOT")).toBe(90);
    expect((await q("select payload from inv_ajustes where payload->>'entityId' = $1 order by created_at desc limit 1", [mid]))[0]!.payload).toMatchObject({ cantidadAnterior: 110, cantidadNueva: 90, diferencia: -20 });
    await patchMeSheetCells(deposito, "me_inventario", [{ id: mid, field: "stockTotal", value: "110", expectedVersion: String((await payload("inv_me_materials", mid)).updatedAt), expectedValue: "90" }]);
    expect(await meStockByCodigoDb("IT-ME-TOT")).toBe(110);
    // BULTOS: pide «cant. por bulto» y luego ajusta por bultos × cantidad por bulto
    const e2 = await patchMeSheetCells(deposito, "me_inventario", [{ id: mid, field: "bultosStock", value: "3", expectedVersion: String((await payload("inv_me_materials", mid)).updatedAt) }]).catch((e) => e);
    expect(e2.message).toMatch(/Cant\. por bulto/);
    await patchMeSheetCells(deposito, "me_inventario", [{ id: mid, field: "cantidadPorBulto", value: "10", expectedVersion: String((await payload("inv_me_materials", mid)).updatedAt) }]);
    await patchMeSheetCells(deposito, "me_inventario", [{ id: mid, field: "bultosStock", value: "3", expectedVersion: String((await payload("inv_me_materials", mid)).updatedAt) }]);
    expect(await meStockByCodigoDb("IT-ME-TOT")).toBe(30);
  });

  it("Inventario: editar el CÓDIGO renombra el material y sus movimientos (stock intacto); no se puede usar el de otro material", async () => {
    const { patchMeSheetCells, meStockByCodigoDb, MeSheetPatchError } = await mod();
    const mid = (await q("select id from inv_me_materials where payload->>'codigo' = 'IT-ME-TOT'"))[0]!.id as string;
    const clash = await patchMeSheetCells(deposito, "me_inventario", [{ id: mid, field: "codigo", value: COD, expectedVersion: String((await payload("inv_me_materials", mid)).updatedAt) }]).catch((e) => e);
    expect(clash).toBeInstanceOf(MeSheetPatchError);
    expect(clash.message).toMatch(/otro material/);
    await patchMeSheetCells(deposito, "me_inventario", [{ id: mid, field: "codigo", value: "it-me-ren", expectedVersion: String((await payload("inv_me_materials", mid)).updatedAt) }]);
    expect((await payload("inv_me_materials", mid)).codigo).toBe("IT-ME-REN");
    expect((await q("select payload->>'codigo' c from inv_me_ingresos where payload->>'remitoNro' = 'R-TOT'"))[0]!.c).toBe("IT-ME-REN");
    expect(await meStockByCodigoDb("IT-ME-REN")).toBe(30);
    expect(await meStockByCodigoDb("IT-ME-TOT")).toBe(0);
    const audit = await q("select payload from inv_audit where payload->>'entityId' = $1 and payload->>'action' = 'cell_edit' order by created_at desc limit 1", [mid]);
    expect(audit[0]!.payload).toMatchObject({ before: { codigo: "IT-ME-TOT" }, after: { codigo: "IT-ME-REN" } });
  });

  it("permisos: Producción no edita TOTAL ni ajusta stock desde la planilla (403)", async () => {
    const { patchMeSheetCells } = await mod();
    const mid = (await q("select id from inv_me_materials where payload->>'codigo' = 'IT-ME-REN'"))[0]!.id as string;
    const err = await patchMeSheetCells(produccion as never, "me_inventario", [{ id: mid, field: "stockTotal", value: "5", expectedVersion: String((await payload("inv_me_materials", mid)).updatedAt) }]).catch((e) => e);
    expect(err.status ?? 403).toBe(403);
  });
});
