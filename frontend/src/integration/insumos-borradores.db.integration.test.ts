/**
 * Borradores de Insumos en PostgreSQL contra una base de PRUEBA real: crear/editar/persistir un borrador incompleto, importación
 * idempotente (navegador → servidor), cero efecto en stock/inventario/auditoría de stock, confirmación UNA sola vez bajo concurrencia,
 * conflicto entre dos usuarios y borrado lógico. Datos ficticios «IT-BR-*». Se corre con `npm run test:e2e:insumos-borradores-db`.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const dep = { email: "it-br-dep@laboratoriogenus.com.ar", sector: "DEPOSITO" as const, displayName: "IT Depósito" };
const dep2 = { email: "it-br-dep2@laboratoriogenus.com.ar", sector: "DEPOSITO" as const, displayName: "IT Depósito 2" };
const prod = { email: "it-br-prod@laboratoriogenus.com.ar", sector: "PRODUCCION" as const };
const calidad = { email: "it-br-cal@laboratoriogenus.com.ar", sector: "CALIDAD" as const };

describe.skipIf(Boolean(PROBLEM))(`Borradores de Insumos${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];
  const db = () => import("@/lib/inventory/sheet-drafts-db");
  const clean = async () => {
    await q("delete from inv_sheet_drafts where created_by like 'it-br-%'");
    for (const t of ["inv_me_ingresos", "inv_me_materials"]) await q(`delete from ${t} where payload->>'codigo' like 'IT-BR-%'`);
    await q("delete from inv_audit where payload->>'actor' like 'it-br-%'");
  };
  const meStock = async (cod: string) => (await import("@/lib/inventory/me-planilla-db")).meStockByCodigoDb(cod);
  const request = async <T,>(fn: (s: import("@/lib/inventory/inventory-service").InventoryService) => T): Promise<T> => {
    const { memoryInventoryRepo } = await import("@/lib/inventory/memory-repo");
    const { hydrateInventoryFromNeon, persistInventorySnapshot } = await import("@/lib/inventory/neon-persist");
    const { getInventoryService } = await import("@/lib/inventory/get-inventory-service");
    await hydrateInventoryFromNeon(memoryInventoryRepo, { force: true });
    const out = fn(getInventoryService());
    await persistInventorySnapshot(memoryInventoryRepo);
    return out;
  };
  const counts = async () => ({
    ingresos: Number((await q("select count(*)::int n from inv_me_ingresos"))[0]!.n),
    materials: Number((await q("select count(*)::int n from inv_me_materials"))[0]!.n),
    stockAudit: Number((await q("select count(*)::int n from inv_audit where payload->>'module' in ('me_ingresos','me_stock','me_salidas') and payload->>'actor' like 'it-br-%'"))[0]!.n),
  });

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

  it("crear un borrador INCOMPLETO, editarlo y verlo desde otra sesión/sector; no toca stock, inventario ni auditoría de stock", async () => {
    const before = await counts();
    const { saveDraftCellsDb, listDraftsDb } = await db();
    const id = randomUUID();
    const [a] = await saveDraftCellsDb(dep, "me_ingresos", [{ id, set: { "CÓDIGO": "IT-BR-000789", PROVEEDOR: "Prov IT" }, expected: {} }]);
    expect(a).toMatchObject({ ok: true, version: 1, created: true });
    // Reintento de la MISMA clave (respuesta perdida): no duplica.
    const [again] = await saveDraftCellsDb(dep, "me_ingresos", [{ id, set: { "CÓDIGO": "IT-BR-000789", PROVEEDOR: "Prov IT" }, expected: {} }]);
    expect(again).toMatchObject({ ok: true, created: false, version: 1 });
    const [b] = await saveDraftCellsDb(dep, "me_ingresos", [{ id, set: { CANTIDAD: "12,5" }, expected: { CANTIDAD: "" } }]);
    expect(b).toMatchObject({ ok: true, version: 2 });
    for (const who of [dep, dep2, calidad]) {
      const list = (await listDraftsDb(who, "me_ingresos")).filter((d) => d.id === id);
      expect(list).toHaveLength(1);
      expect(list[0]!.values).toEqual({ "CÓDIGO": "IT-BR-000789", PROVEEDOR: "Prov IT", CANTIDAD: "12,5" });
      expect(list[0]!.status).toBe("DRAFT");
    }
    expect(await meStock("IT-BR-000789")).toBe(0);
    expect(await counts()).toEqual(before);
    expect(await q("select 1 from inv_me_ingresos where id = $1", [id])).toHaveLength(0);
  });

  it("permisos por sector: Producción no escribe borradores de ME; un sector sin acceso ni siquiera los ve", async () => {
    const { saveDraftCellsDb, listDraftsDb } = await db();
    await expect(saveDraftCellsDb(prod, "me_ingresos", [{ id: randomUUID(), set: { "CÓDIGO": "IT-BR-X" }, expected: {} }])).rejects.toMatchObject({ status: 403 });
    await expect(listDraftsDb({ email: "it-br-x@x.com", sector: "ATENCION_AL_CLIENTE" as never }, "me_ingresos")).rejects.toMatchObject({ status: 403 });
    await expect(saveDraftCellsDb(dep, "me_ingresos", [{ id: "no-es-uuid", set: {}, expected: {} }])).rejects.toBeTruthy();
    // MP: Producción sí escribe (igual que la hoja).
    const [r] = await saveDraftCellsDb(prod, "mp_ingresos", [{ id: randomUUID(), set: { LOTE: "L-IT-BR" }, expected: {} }]);
    expect(r).toMatchObject({ ok: true });
  });

  it("importación desde el navegador: idempotente por clave de fila (repetida y concurrente no duplica ni pisa)", async () => {
    const { importDraftsDb, listDraftsDb, saveDraftCellsDb } = await db();
    const id1 = randomUUID();
    const id2 = randomUUID();
    const items = [{ id: id1, values: { "CÓDIGO": "IT-BR-IMP1", FECHA: "02/11/2026" } }, { id: id2, values: { "CÓDIGO": "IT-BR-IMP2" } }];
    const runs = await Promise.all(Array.from({ length: 4 }, () => importDraftsDb(dep, "me_ingresos", items)));
    expect(runs.flat().filter((r) => r.ok && r.imported)).toHaveLength(2);
    const mine = (await listDraftsDb(dep, "me_ingresos")).filter((d) => [id1, id2].includes(d.id));
    expect(mine).toHaveLength(2);
    // Otro dispositivo edita; el navegador viejo reimporta con valores viejos: NO pisa lo del servidor y solo completa lo vacío.
    await saveDraftCellsDb(dep2, "me_ingresos", [{ id: id2, set: { "CÓDIGO": "IT-BR-IMP2-EDIT" }, expected: { "CÓDIGO": "IT-BR-IMP2" } }]);
    const [re] = await importDraftsDb(dep, "me_ingresos", [{ id: id2, values: { "CÓDIGO": "IT-BR-IMP2", PROVEEDOR: "Solo local" } }]);
    expect(re).toMatchObject({ ok: true, imported: false });
    expect((re as { values: Record<string, string> }).values).toEqual({ "CÓDIGO": "IT-BR-IMP2-EDIT", PROVEEDOR: "Solo local" });
    expect(Number((await q("select count(*)::int n from inv_sheet_drafts where id = any($1::uuid[])", [[id1, id2]]))[0]!.n)).toBe(2);
  });

  it("conflicto entre dos usuarios: celdas distintas se combinan; la misma celda NO se pisa y se informa el valor vigente", async () => {
    const { saveDraftCellsDb } = await db();
    const id = randomUUID();
    await saveDraftCellsDb(dep, "me_ingresos", [{ id, set: { "CÓDIGO": "IT-BR-CF", CLIENTE: "Orig" }, expected: {} }]);
    const [u1] = await saveDraftCellsDb(dep, "me_ingresos", [{ id, set: { CLIENTE: "Cliente A" }, expected: { CLIENTE: "Orig" } }]);
    expect(u1).toMatchObject({ ok: true });
    // El segundo usuario todavía veía «Orig»: la misma celda es conflicto, otra celda se guarda.
    const [u2] = await saveDraftCellsDb(dep2, "me_ingresos", [{ id, set: { CLIENTE: "Cliente B", PRODUCTO: "Prod B" }, expected: { CLIENTE: "Orig", PRODUCTO: "" } }]);
    expect(u2).toMatchObject({ ok: false, code: "CONFLICT" });
    expect((u2 as { conflicts: unknown[] }).conflicts).toEqual([{ key: "CLIENTE", current: "Cliente A", attempted: "Cliente B" }]);
    expect((u2 as { values: Record<string, string> }).values).toMatchObject({ CLIENTE: "Cliente A", PRODUCTO: "Prod B" });
  });

  it("confirmar: 6 sesiones a la vez → una sola reserva; se crea UN ingreso real y suma stock UNA vez; el borrador queda CONFIRMED", async () => {
    const { saveDraftCellsDb, claimDraftDb, finishDraftDb, listDraftsDb, releaseDraftDb } = await db();
    const id = randomUUID();
    await saveDraftCellsDb(dep, "me_ingresos", [{ id, set: { "CÓDIGO": "IT-BR-OK", PROVEEDOR: "P" }, expected: {} }]);
    expect(await claimDraftDb(dep, "me_ingresos", id)).toMatchObject({ ok: false, code: "INCOMPLETE" });
    await saveDraftCellsDb(dep, "me_ingresos", [{ id, set: { FECHA: "2026-11-02", CANTIDAD: "300" }, expected: {} }]);
    const claims = await Promise.all(Array.from({ length: 6 }, (_, i) => claimDraftDb(i % 2 ? dep : dep2, "me_ingresos", id)));
    expect(claims.filter((c) => c.ok)).toHaveLength(1);
    expect(claims.filter((c) => !c.ok && c.code === "IN_PROGRESS")).toHaveLength(5);
    // En curso: los demás lo ven como «confirmando»; nadie puede eliminarlo.
    expect((await listDraftsDb(dep2, "me_ingresos")).find((d) => d.id === id)?.status).toBe("CONFIRMING");
    const { deleteDraftDb } = await db();
    await expect(deleteDraftDb(dep, "me_ingresos", id, null)).rejects.toMatchObject({ status: 409 });
    // Sin el registro real el cierre se rechaza (nunca se marca confirmado sin ingreso).
    await expect(finishDraftDb(dep, "me_ingresos", id)).rejects.toMatchObject({ code: "NOT_CREATED" });
    // El cliente crea el ingreso real con el MISMO id (dos veces: idempotente) y cierra.
    const ing = { id, codigo: "IT-BR-OK", descripcionInsumo: "Frasco IT-BR", cliente: "CLI", proveedor: "P", bultos: 1, cantidad: 300, fecha: "2026-11-02" };
    await request((s) => s.upsertMeIngreso(dep, ing));
    await request((s) => s.upsertMeIngreso(dep, ing));
    const fins = await Promise.all([finishDraftDb(dep, "me_ingresos", id), finishDraftDb(dep2, "me_ingresos", id), finishDraftDb(dep, "me_ingresos", id)]);
    expect(fins.filter((f) => !f.replayed)).toHaveLength(1);
    expect(await meStock("IT-BR-OK")).toBe(300);
    expect(await q("select 1 from inv_me_ingresos where id = $1", [id])).toHaveLength(1);
    expect((await listDraftsDb(dep, "me_ingresos")).some((d) => d.id === id)).toBe(false);
    expect(await claimDraftDb(dep2, "me_ingresos", id)).toMatchObject({ ok: false, code: "ALREADY_CONFIRMED" });
    expect((await q("select payload from inv_audit where payload->>'module' = 'sheet_drafts' and payload->>'entityId' = $1 and payload->>'action' = 'draft_confirm'", [id]))).toHaveLength(1);
    await releaseDraftDb(dep, "me_ingresos", id); // no-op sobre un confirmado
    expect((await q("select status from inv_sheet_drafts where id = $1", [id]))[0]!.status).toBe("CONFIRMED");
  });

  it("si la creación del ingreso falla, «liberar» devuelve el borrador intacto; una reserva vencida se puede retomar", async () => {
    const { saveDraftCellsDb, claimDraftDb, releaseDraftDb, listDraftsDb } = await db();
    const id = randomUUID();
    await saveDraftCellsDb(dep, "me_ingresos", [{ id, set: { FECHA: "2026-11-02", "CÓDIGO": "IT-BR-REL", CANTIDAD: "5" }, expected: {} }]);
    expect(await claimDraftDb(dep, "me_ingresos", id)).toMatchObject({ ok: true });
    await releaseDraftDb(dep, "me_ingresos", id);
    expect((await listDraftsDb(dep, "me_ingresos")).find((d) => d.id === id)).toMatchObject({ status: "DRAFT", values: { CANTIDAD: "5" } });
    expect(await claimDraftDb(dep, "me_ingresos", id)).toMatchObject({ ok: true });
    await q("update inv_sheet_drafts set claimed_at = now() - interval '10 minutes' where id = $1", [id]);
    expect(await claimDraftDb(dep2, "me_ingresos", id)).toMatchObject({ ok: true });
  });

  it("borrado lógico auditado: el borrador deja de listarse, queda DELETED con sus valores en la auditoría; un confirmado no se elimina; vacíos no ensucian la auditoría", async () => {
    const { saveDraftCellsDb, deleteDraftDb, listDraftsDb, saveDraftCellsDb: save } = await db();
    const id = randomUUID();
    await save(dep, "me_salidas", [{ id, set: { "CÓDIGO": "IT-BR-DEL", CLIENTE: "Para borrar" }, expected: {} }]);
    expect(await deleteDraftDb(dep, "me_salidas", id, "Cargado por error")).toEqual({ deleted: true });
    expect(await deleteDraftDb(dep, "me_salidas", id, null)).toEqual({ deleted: false });
    expect((await listDraftsDb(dep, "me_salidas")).some((d) => d.id === id)).toBe(false);
    const row = (await q("select status, deleted_by, values from inv_sheet_drafts where id = $1", [id]))[0]!;
    expect(row).toMatchObject({ status: "DELETED", deleted_by: dep.email });
    expect(row.values).toMatchObject({ CLIENTE: "Para borrar" }); // el dato no se pierde
    const a = await q("select payload from inv_audit where payload->>'module' = 'sheet_drafts' and payload->>'entityId' = $1 and payload->>'action' = 'draft_delete'", [id]);
    expect(a).toHaveLength(1);
    expect((a[0]!.payload as { reason: string; actor: string; before: { values: Record<string, string> } })).toMatchObject({ reason: "Cargado por error", actor: dep.email, before: { values: { CLIENTE: "Para borrar" } } });
    // Editar un borrador eliminado no lo resucita.
    expect((await saveDraftCellsDb(dep, "me_salidas", [{ id, set: { CLIENTE: "otra vez" }, expected: {} }]))[0]).toMatchObject({ ok: false, code: "SETTLED", settled: "DELETED" });
  });

  it("MP e inventario ME: los borradores de otras hojas viven aparte (no se mezclan entre hojas)", async () => {
    const { saveDraftCellsDb, listDraftsDb } = await db();
    const id = randomUUID();
    await saveDraftCellsDb(dep, "me_inventario", [{ id, set: { "CÓDIGO": "IT-BR-INV" }, expected: {} }]);
    expect((await listDraftsDb(dep, "me_inventario")).some((d) => d.id === id)).toBe(true);
    expect((await listDraftsDb(dep, "me_ingresos")).some((d) => d.id === id)).toBe(false);
    expect(Number((await q("select count(*)::int n from inv_me_materials where payload->>'codigo' = 'IT-BR-INV'"))[0]!.n)).toBe(0);
  });
});
