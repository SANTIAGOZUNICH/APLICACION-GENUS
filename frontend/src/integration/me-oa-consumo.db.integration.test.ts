/**
 * Consumo OA → Inventario ME contra Postgres de PRUEBA real: solo sobre el material EXISTENTE del código, sin crear filas,
 * con edición / cambio de código / reversión / reintentos / concurrencia, y el mismo stock para Depósito y Depósito General.
 * Datos ficticios «IT-OAC-*». Se SALTA sin base marcada.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";
import { createEmptyOaContent, emptyOaMaterial, normalizeOrderContent } from "@/lib/orders/content";
import type { OperationalOrderRecord } from "@/lib/orders/types";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const dep = { email: "it-oac-dep@laboratoriogenus.com.ar", sector: "DEPOSITO" as const, displayName: "IT Depósito" };
const dg = { email: "it-oac-dg@laboratoriogenus.com.ar", sector: "MATERIA_PRIMA" as const, displayName: "IT Depósito General" };
const prod = { email: "it-oac-prod@laboratoriogenus.com.ar", sector: "PRODUCCION" as const, displayName: "IT Producción" };
const envasado = { email: "it-oac-env@laboratoriogenus.com.ar", sector: "ENVASADO_MASIVO" as const, displayName: "IT Envasado" };
const CODIGO = "IT-OAC-FRASCO";
const OTRO = "IT-OAC-TAPA";
const OPTS = { allowNegativeStock: true, negativeReason: "it" };
function makeOa(id: string, number: string, usados: string, codigo = CODIGO, version = 1): OperationalOrderRecord {
  const content = createEmptyOaContent({ productName: "Crema", client: "Cliente X" });
  content.materials = [
    emptyOaMaterial(1, { id: `${id}-line`, codigo, nombreInsumo: "FRASCO X", usados }),
  ];
  const normalized = normalizeOrderContent(content);
  const now = new Date().toISOString();
  return {
    id,
    orderNumber: number,
    type: "OA",
    templateId: "t",
    templateVersion: 1,
    templateSnapshot: normalized,
    product: "Crema",
    client: "Cliente X",
    code: "C1",
    lot: "L1",
    assignedSector: "ENVASADO_MASIVO",
    formulaProductId: null,
    formulaVersionId: null,
    formulaVersionHash: null,
    status: "COMPLETA",
    formData: normalized,
    completionPercentage: 100,
    revision: 1,
    version,
    linkedWorkItemId: null,
    reviewedAt: null,
    reviewedBy: null,
    completedAt: null,
    completedBy: null,
    createdBy: envasado.email,
    updatedBy: envasado.email,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    deletedBy: null,
    deleteReason: null,
  };
}


describe.skipIf(Boolean(PROBLEM))(`Consumo OA → ME en Postgres${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];
  const clean = async () => {
    for (const t of ["inv_me_ingresos", "inv_me_salidas", "inv_me_materials"]) await q(`delete from ${t} where payload->>'codigo' like 'IT-OAC-%'`);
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
  const apply = async (oa: OperationalOrderRecord) => {
    const m = await import("@/lib/inventory/me-oa-bridge");
    return request((s) => m.applyOaDeliveryToMe(s, prod as never, oa, OPTS));
  };
  const materials = async () => Number((await q("select count(*)::int n from inv_me_materials where payload->>'codigo' like 'IT-OAC-%'"))[0]!.n);
  const stockOf = async (cod: string, who: typeof dep | typeof dg = dep) => request((s) => s.getMeMaterialByCodigo(who, cod)?.stockActual ?? null);
  let matA = "";

  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.GENUS_E2E_DATABASE_URL!;
    const { Pool, neonConfig } = await import("@neondatabase/serverless");
    neonConfig.webSocketConstructor = (await import("ws")).default as never;
    pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
    await assertMarkedDatabase(q);
    vi.resetModules();
    await clean();
    const a = await request((s) => s.createMeMaterial(dep, { codigo: CODIGO, descripcion: "Frasco IT original" }));
    matA = a.id;
    await request((s) => s.upsertMeIngreso(dep, { codigo: CODIGO, descripcionInsumo: "Frasco IT original", bultos: 1, cantidad: 1000, materialId: a.id, fecha: "2026-11-02" }));
    const b = await request((s) => s.createMeMaterial(dep, { codigo: OTRO, descripcion: "Tapa IT" }));
    await request((s) => s.upsertMeIngreso(dep, { codigo: OTRO, descripcionInsumo: "Tapa IT", bultos: 1, cantidad: 500, materialId: b.id, fecha: "2026-11-02" }));
  }, 90_000);
  afterAll(async () => {
    await clean().catch(() => undefined);
    await pool?.end();
  });

  it("descuenta del material existente: sin filas nuevas, descripción intacta, egreso vinculado a material/OA/usuario", async () => {
    const n0 = await materials();
    await apply(makeOa("it-oac-1", "OA-2026-900001", "300"));
    expect(await materials()).toBe(n0);
    expect(await stockOf(CODIGO)).toBe(700);
    const [row] = await q("select payload from inv_me_salidas where payload->>'oaId' = 'it-oac-1'");
    expect(row!.payload).toMatchObject({ materialId: matA, oaNumber: "OA-2026-900001", origen: "OA", cantidad: 300 });
    expect((await q("select payload->>'descripcion' d from inv_me_materials where id = $1::uuid", [matA]))[0]!.d).toBe("Frasco IT original");
  });

  it("código inexistente: error y ningún material nuevo", async () => {
    const n0 = await materials();
    await expect(apply(makeOa("it-oac-x", "OA-2026-900009", "5", "IT-OAC-NO-EXISTE"))).rejects.toThrow(/no existe en Inventario ME/);
    expect(await materials()).toBe(n0);
  });

  it("reintento / recarga / edición: sin doble descuento; solo la diferencia; ambas cuentas ven el mismo stock", async () => {
    await apply(makeOa("it-oac-1", "OA-2026-900001", "300"));
    await apply(makeOa("it-oac-1", "OA-2026-900001", "300"));
    expect(await stockOf(CODIGO)).toBe(700);
    await apply(makeOa("it-oac-1", "OA-2026-900001", "250", CODIGO, 2));
    expect(await stockOf(CODIGO)).toBe(750);
    expect(await stockOf(CODIGO, dg)).toBe(750);
    await apply(makeOa("it-oac-2", "OA-2026-900002", "100"));
    expect(await stockOf(CODIGO)).toBe(650);
  });

  it("concurrencia: la misma OA aplicada a la vez por dos sesiones descuenta una sola vez", async () => {
    const oa = makeOa("it-oac-3", "OA-2026-900003", "50");
    const before = await stockOf(CODIGO);
    await Promise.allSettled([apply(oa), apply(oa)]);
    expect(await stockOf(CODIGO)).toBe((before as number) - 50);
  });

  it("cambio de código: revierte el anterior y aplica el nuevo; luego reversión de la OA con trazabilidad", async () => {
    const a0 = (await stockOf(CODIGO)) as number;
    const b0 = (await stockOf(OTRO)) as number;
    await apply(makeOa("it-oac-3", "OA-2026-900003", "50", OTRO, 2));
    expect(await stockOf(CODIGO)).toBe(a0 + 50);
    expect(await stockOf(OTRO)).toBe(b0 - 50);
    const bridge = await import("@/lib/inventory/me-oa-bridge");
    await request((s) => bridge.reverseOaMeSalidas(s, prod as never, "it-oac-3", "OA anulada IT"));
    expect(await stockOf(OTRO)).toBe(b0);
    const s = await q("select payload from inv_me_salidas where payload->>'oaId' = 'it-oac-3'");
    expect(s.length).toBeGreaterThanOrEqual(1);
    expect(s.every((r) => (r.payload as { reverted?: boolean }).reverted === true)).toBe(true);
  });

  it("la base impide materiales ME activos con el mismo código normalizado (no hay ambigüedad posible en Postgres)", async () => {
    await expect(
      q("insert into inv_me_materials (id, payload) select gen_random_uuid(), payload from inv_me_materials where id = $1::uuid", [matA])
    ).rejects.toThrow(/inv_me_materials_codigo_norm_active_uidx|duplicate key/);
  });
});
