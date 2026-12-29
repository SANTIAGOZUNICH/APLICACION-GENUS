/**
 * Pegar desde Excel en Inventario ME, en Postgres real: filas CONSECUTIVAS, orden EXACTO del Excel, vacías al final y reparación de huecos ya importados.
 * Datos ficticios «IT-ORD-*». Se SALTA sin base marcada.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const dep = { email: "it-ord-dep@laboratoriogenus.com.ar", sector: "DEPOSITO" as const, displayName: "IT Depósito" };

describe.skipIf(Boolean(PROBLEM))(`Orden y filas consecutivas del pegado en Postgres${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];
  const clean = async () => {
    await q("delete from inv_ajustes where payload->>'entityId' in (select id::text from inv_me_materials where payload->>'codigo' like 'IT-ORD%')");
    await q("delete from inv_me_materials where payload->>'codigo' like 'IT-ORD%' or payload->>'descripcion' like 'IT-ORD%'");
  };
  /** Secuencia en pantalla (orden de la planilla): código o «·» por cada fila vacía, hasta la última fila IT-ORD. */
  const layout = async () => {
    const rows = await q("select payload->>'codigo' c, payload->>'descripcion' d, coalesce(payload->>'archived','false') a from inv_me_materials order by load_seq");
    return rows.filter((r) => r.a !== "true").map((r) => (String(r.c ?? "") || String(r.d ?? "")).trim() || "·");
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
  afterAll(async () => { await clean().catch(() => undefined); await pool?.end(); });

  it("50 filas vacías existentes: los materiales importados quedan consecutivos, en el orden del Excel, y siguen quedando vacías al final", async () => {
    const { importMeInventarioDb } = await import("@/lib/inventory/me-inventario-import");
    const { ensureBlankTail } = await import("@/lib/inventory/sheet-rows");
    await ensureBlankTail(dep, "me_inventario", 60);
    const excel = [
      { codigo: "IT-ORD-Z9", descripcion: "IT-ORD zeta", cantidad: "5" },
      { codigo: "IT-ORD-A1", descripcion: "IT-ORD alfa", cantidad: "7" },
      { codigo: "", descripcion: "IT-ORD sin codigo", cantidad: "" },
      { codigo: "", descripcion: "", cantidad: "" }, // totalmente vacía del Excel: se ignora
      { codigo: "IT-ORD-M5", descripcion: "IT-ORD medio", cantidad: "9" },
    ];
    await importMeInventarioDb(dep, { rows: excel });
    let seq = await layout();
    const first = seq.indexOf("IT-ORD-Z9");
    expect(seq.slice(first, first + 4)).toEqual(["IT-ORD-Z9", "IT-ORD-A1", "IT-ORD sin codigo", "IT-ORD-M5"]);
    expect(seq.slice(first + 4).filter((x) => x !== "·")).toEqual([]);
    expect(seq.slice(first + 4).length).toBeGreaterThanOrEqual(10);
    // Segundo pegado (con materiales existentes): continúa a continuación, sin huecos.
    await importMeInventarioDb(dep, { rows: [{ codigo: "IT-ORD-B2", descripcion: "IT-ORD beta", cantidad: "1" }, { codigo: "IT-ORD-A1", cantidad: "8" }, { codigo: "IT-ORD-C3", descripcion: "IT-ORD gama", cantidad: "2" }] });
    seq = await layout();
    const z = seq.indexOf("IT-ORD-Z9");
    expect(seq.slice(z, z + 6)).toEqual(["IT-ORD-Z9", "IT-ORD-A1", "IT-ORD sin codigo", "IT-ORD-M5", "IT-ORD-B2", "IT-ORD-C3"]);
    expect((await q("select (payload->>'stockActual')::float s from inv_me_materials where payload->>'codigo'='IT-ORD-A1'"))[0]!.s).toBe(8);
  });

  it("repara los huecos de un inventario ya importado sin borrar ni reordenar los materiales", async () => {
    const { compactMeInventarioGaps } = await import("@/lib/inventory/sheet-rows");
    // Simula la importación vieja: 50 vacías entre dos materiales.
    const now = new Date().toISOString();
    const mk = async (codigo: string, desc: string) => { const id = crypto.randomUUID(); await q("insert into inv_me_materials (id, payload) values ($1::uuid, $2)", [id, { id, codigo, descripcion: desc, cliente: "", ubicacion: "", unidad: "u", cantidadPorBulto: null, stockActual: 0, stockMinimo: null, puntoReposicion: null, responsable: "", observacion: "", archived: false, updatedAt: now }]); };
    await mk("IT-ORD-G1", "IT-ORD gap1");
    for (let i = 0; i < 50; i++) await mk("", "");
    await mk("IT-ORD-G2", "IT-ORD gap2");
    const r = await compactMeInventarioGaps(dep);
    expect(r.moved).toBeGreaterThanOrEqual(50);
    const seq = await layout();
    const g1 = seq.indexOf("IT-ORD-G1");
    expect(seq[g1 + 1]).toBe("IT-ORD-G2");
    expect((await compactMeInventarioGaps(dep)).moved).toBe(0);
  });
});
