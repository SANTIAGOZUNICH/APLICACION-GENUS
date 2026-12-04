/**
 * Depósito / Materias Primas — integridad de stock en Postgres real (detector R17/R18) y rendimiento de las ediciones por celda.
 *  - R17: saldo negativo; R18: movimientos iguales con claves distintas casi a la vez (doble descuento / doble ingreso).
 *  - Mide el tiempo REAL de guardar celdas de Stock MP contra Postgres local (no es una métrica de producción).
 * Se SALTA sin base local marcada.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const RUN = randomUUID().slice(0, 5).toUpperCase();

describe.skipIf(Boolean(PROBLEM))(`Depósito: integridad de stock y rendimiento${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];

  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.GENUS_E2E_DATABASE_URL!;
    process.env.VITEST = "false";
    (process.env as Record<string, string | undefined>).NODE_ENV = "development";
    delete process.env.GENUS_FEATURE_MEMORY;
    const { Pool, neonConfig } = await import("@neondatabase/serverless");
    neonConfig.webSocketConstructor = (await import("ws")).default as never;
    pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
    await assertMarkedDatabase(q);
    vi.resetModules();
  }, 120_000);
  afterAll(async () => {
    await pool?.end();
  });

  const mov = (codigo: string, kind: string, qty: number, key: string, ref: string, lote: string, at: string) =>
    q("insert into mp_stock_movements (codigo, kind, quantity, reason, ref_type, ref_id, lote, actor_email, actor_sector, idempotency_key, created_at) values ($1, $2, $3, 'it', 'OE', $4, $5, 'it@x', 'MATERIA_PRIMA', $6, $7::timestamptz)", [codigo, kind, qty, ref, lote, key, at]);

  it("R17 marca saldos negativos; R18 marca movimientos iguales con claves distintas casi a la vez (y no los legítimos)", async () => {
    await q("insert into mp_stock_balances (codigo, descripcion, stock_actual) values ($1, 'Negativa', -7), ($2, 'Normal', 40) on conflict (codigo) do nothing", [`NEG-${RUN}`, `OK-${RUN}`]);
    const c = `DUP-${RUN}`;
    await mov(c, "EGRESO", 25, `k1-${RUN}`, "oe-9", "L1", "2026-12-01T10:00:00Z");
    await mov(c, "EGRESO", 25, `k2-${RUN}`, "oe-9", "L1", "2026-12-01T10:00:05Z"); // duplicado: 5 s después, otra clave
    await mov(c, "EGRESO", 25, `k3-${RUN}`, "oe-10", "L1", "2026-12-01T10:00:06Z"); // otra referencia: legítimo
    await mov(c, "EGRESO", 25, `k4-${RUN}`, "oe-9", "L1", "2026-12-01T11:30:00Z"); // misma referencia pero horas después: no es doble clic
    const { requireDb } = await import("@/lib/portal/store");
    const groups = await (await import("@/lib/circuito-integridad/sql")).collectStockIntegrity(requireDb());
    const r17 = groups.find((g) => g.group === "R17")!.candidates;
    expect(r17.some((x) => x.details.codigo === `NEG-${RUN}`)).toBe(true);
    expect(r17.some((x) => x.details.codigo === `OK-${RUN}`)).toBe(false);
    const r18 = groups.find((g) => g.group === "R18")!.candidates.filter((x) => x.details.codigo === c);
    expect(r18).toHaveLength(1);
    expect((r18[0]!.details.movimientos as string[]).length).toBe(2);
  }, 120_000);

  it("rendimiento REAL (local): 30 ediciones de celda de Stock MP, una por una — se registran p50/p95 y se exige p95 < 1 s", async () => {
    const svc = await import("@/lib/inventory/mp-planilla-db");
    const actor = { userId: "it", email: "it-mp@laboratoriogenus.com.ar", sector: "MATERIA_PRIMA", displayName: "IT MP", isSuperadmin: false } as never;
    const id = randomUUID();
    await q("insert into inv_mp_stock (id, payload, updated_at) values ($1::uuid, $2::jsonb, now())", [id, JSON.stringify({ id, codigo: `PF-${RUN}`, descripcion: "Perf", lote: "L0", cantidadKg: 10, proveedor: "", cliente: "", ubicacion: "", vencimiento: "", origen: "planilla", createdBy: "it", updatedBy: "it", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() })]);
    const times: number[] = [];
    for (let i = 0; i < 30; i++) {
      const cur = (await q("select payload->>'updatedAt' as v from inv_mp_stock where id = $1::uuid", [id]))[0]!.v as string;
      const t0 = performance.now();
      await svc.patchMpStockCells(actor, [{ id, field: "ubicacion", value: `EST-${i}`, expectedVersion: cur } as never]);
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    const p = (x: number) => Math.round(times[Math.min(times.length - 1, Math.floor(times.length * x))]!);
    console.log(`[perf] patchMpStockCells ×30 local: p50=${p(0.5)} ms · p95=${p(0.95)} ms · max=${Math.round(times.at(-1)!)} ms`);
    expect(p(0.95)).toBeLessThan(1000);
    expect((await q("select payload->>'ubicacion' as u from inv_mp_stock where id = $1::uuid", [id]))[0]!.u).toBe("EST-29");
  }, 180_000);
});
