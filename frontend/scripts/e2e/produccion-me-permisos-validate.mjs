// E2E Chromium real: Producción tiene INGRESOS ME (consulta) y NO tiene INVENTARIO ME (menú, URL, API). MP y Depósito intactos.
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { chromium } from "playwright";
import { assertE2eEnvironment, assertMarkedDatabase } from "./e2e-safety.mjs";
import { E2E_PASSWORD, E2E_USERS } from "./e2e-fixtures.mjs";

const require = createRequire(import.meta.url);
const { Pool, neonConfig } = require("@neondatabase/serverless");
neonConfig.webSocketConstructor = require("ws");
assertE2eEnvironment();
const BASE = process.env.GENUS_E2E_BASE_URL ?? "http://localhost:3280";
const results = [];
const check = (name, ok, extra = "") => { results.push({ name, ok }); console.log(`${ok ? "OK  " : "FAIL"} ${name}${extra ? " — " + extra : ""}`); };
const pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
const q = async (t, p = []) => (await pool.query(t, p)).rows;
await assertMarkedDatabase(q);
const browser = await chromium.launch({ executablePath: process.env.GENUS_E2E_CHROMIUM_PATH || undefined });
const T = "2026-10-01T10:00:00.000Z";
const cleanup = async () => { for (const t of ["inv_me_ingresos", "inv_me_materials"]) await q(`delete from ${t} where payload->>'codigo' like 'E2E-PMP-%'`).catch(() => undefined); };
async function openAs(user) {
  const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 1400, height: 900 } });
  const page = await ctx.newPage();
  await page.goto("/login");
  await page.locator('input[type="email"]').fill(user.email);
  await page.locator('input[type="password"]').fill(E2E_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 60_000 });
  return { ctx, page };
}
const item = (page, label) => page.getByRole("button", { name: new RegExp(`^${label}$`) }).or(page.getByRole("link", { name: new RegExp(`^${label}$`) }));
try {
  await cleanup();
  const id = randomUUID();
  await q("insert into inv_me_materials (id, payload) values ($1,$2)", [id, { id, codigo: "E2E-PMP-1", descripcion: "Frasco PMP", cliente: "E2E", ubicacion: "A1", unidad: "un.", cantidadPorBulto: null, stockActual: 0, stockMinimo: null, puntoReposicion: null, responsable: "", observacion: "", updatedAt: T, archived: false }]);
  await q("insert into inv_me_ingresos (id, payload) values (gen_random_uuid(), $1)", [{ id: randomUUID(), fecha: "2026-10-01", ingresoNro: "E2E-PMP-I1", proveedor: "P", cliente: "E2E", remitoNro: "R-1", codigo: "E2E-PMP-1", descripcionInsumo: "Frasco PMP", bultos: 1, cantidad: 100, total: 100, ubicacion: "A1", materialId: id, anulado: false, createdBy: "e2e", updatedBy: "e2e", createdAt: T, updatedAt: T }]);

  const pr = await openAs(E2E_USERS.produccion);
  const p = pr.page;
  await p.goto("/mi-trabajo");
  await item(p, "Pedidos").first().waitFor({ timeout: 120_000 });
  check("el menú de Producción tiene «Ingresos ME»", (await item(p, "Ingresos ME").count()) >= 1);
  check("el menú de Producción ya NO tiene «Inventario ME» ni «Inventario de Depósito»", (await item(p, "Inventario ME").count()) === 0 && (await item(p, "Inventario de Depósito").count()) === 0);
  check("el menú conserva Materias Primas", (await item(p, "Materias Primas").count()) >= 1);
  await item(p, "Ingresos ME").first().click();
  await p.locator('[value="E2E-PMP-I1"], :text("E2E-PMP-I1")').first().waitFor({ timeout: 60_000 }).then(() => check("Producción ve los ingresos ME", true)).catch(() => check("Producción ve los ingresos ME", false));
  const api = p.request;
  check("API: leer me_ingresos → 200", (await api.get("/api/v1/inventory?resource=me_ingresos")).status() === 200);
  const inv = await api.get("/api/v1/inventory?resource=me_inventario");
  check("API: leer me_inventario → 403", inv.status() === 403, String(inv.status()));
  const mv = await api.get(`/api/v1/inventory/me-movimientos?materialId=${id}`);
  check("API: movimientos del inventario → 403", mv.status() === 403, String(mv.status()));
  check("API: MP intacto (mp_stock, mp_ingresos → 200)", (await api.get("/api/v1/inventory?resource=mp_stock")).status() === 200 && (await api.get("/api/v1/inventory?resource=mp_ingresos")).status() === 200);
  check("API: consultas internas de stock (me_stock) siguen funcionando → 200", (await api.get("/api/v1/inventory?resource=me_stock")).status() === 200);
  const wr = await api.post("/api/v1/inventory", { data: { action: "upsert", resource: "me_ingresos", payload: { codigo: "E2E-PMP-1", descripcionInsumo: "x", bultos: 1, cantidad: 5 } } });
  check("Producción NO escribe ingresos ME (403)", [401, 403].includes(wr.status()), String(wr.status()));
  // Depósito intacto
  const dp = await openAs(E2E_USERS.deposito);
  check("Depósito conserva Inventario ME e Ingresos ME", (await item(dp.page, "Inventario ME").count()) >= 1 && (await item(dp.page, "Ingresos ME").count()) >= 1);
  check("API Depósito: me_inventario → 200", (await dp.page.request.get("/api/v1/inventory?resource=me_inventario")).status() === 200);
  for (const [k, u] of Object.entries({ envasado: E2E_USERS.envasado, calidad: E2E_USERS.calidad })) {
    const o = await openAs(u);
    check(`API ${k}: me_inventario sigue igual (200)`, (await o.page.request.get("/api/v1/inventory?resource=me_inventario")).status() === 200);
    await o.ctx.close();
  }
  await dp.ctx.close(); await pr.ctx.close();
} catch (err) {
  console.error(err);
  results.push({ name: "excepción", ok: false });
} finally {
  await cleanup().catch(() => undefined);
  await browser.close();
  await pool.end();
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} OK`);
process.exit(failed.length ? 1 : 0);
