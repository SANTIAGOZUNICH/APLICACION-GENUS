// Mide a ESCALA REAL (miles de filas de historial) lo que tarda cada operación de Stock ME vs Stock MP. Base descartable.
import { createRequire } from "node:module";
import { chromium } from "playwright";
import { assertE2eEnvironment, assertMarkedDatabase } from "./e2e-safety.mjs";
import { E2E_PASSWORD, E2E_USERS } from "./e2e-fixtures.mjs";
const require = createRequire(import.meta.url);
const { Pool, neonConfig } = require("@neondatabase/serverless");
neonConfig.webSocketConstructor = require("ws");
assertE2eEnvironment();
const BASE = process.env.GENUS_E2E_BASE_URL ?? "http://localhost:3280";
const pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
const q = async (t, p = []) => (await pool.query(t, p)).rows;
await assertMarkedDatabase(q);
const N = Number(process.env.SCALE_MAT ?? 2000);
console.log("[seed] materiales", N);
await q(`insert into inv_me_materials (id, payload) select gen_random_uuid(), jsonb_build_object('id','x','codigo','SC-'||g,'descripcion','Insumo escala '||g,'cliente','CLI '||(g%40),'ubicacion','A01','unidad','u','stockActual',0,'archived',false,'updatedAt',now()::text,'createdAt',now()::text) from generate_series(1,${N}) g`);
await q(`update inv_me_materials set payload = jsonb_set(payload,'{id}',to_jsonb(id::text)) where payload->>'codigo' like 'SC-%'`);
await q(`insert into inv_me_ingresos (id, payload) select gen_random_uuid(), jsonb_build_object('id','x','codigo','SC-'||(1+g%${N}),'cantidad',100,'bultos',1,'total',100,'fecha','2026-01-10','proveedor','P','cliente','C','remitoNro','R'||g,'anulado',false,'updatedAt',now()::text,'createdAt',now()::text,'ingresoNro','ME-I-'||g) from generate_series(1,${N * 3}) g`);
await q(`update inv_me_ingresos set payload = jsonb_set(payload,'{id}',to_jsonb(id::text)) where payload->>'remitoNro' like 'R%' and payload->>'id'='x'`);
await q(`insert into inv_me_salidas (id, payload) select gen_random_uuid(), jsonb_build_object('id','x','codigo','SC-'||(1+g%${N}),'cantidad',5,'total',5,'fecha','2026-02-10','origen','MANUAL','descuentaStock',true,'reverted',false,'updatedAt',now()::text,'createdAt',now()::text) from generate_series(1,${N}) g`);
await q(`update inv_me_salidas set payload = jsonb_set(payload,'{id}',to_jsonb(id::text)) where payload->>'id'='x'`);
await q(`insert into inv_audit (id, payload, created_at) select gen_random_uuid(), jsonb_build_object('id','x','action','cell_edit','entityId','e'||g,'createdAt',now()::text), now() from generate_series(1,${N * 5}) g`);
await q(`update inv_audit set payload = jsonb_set(payload,'{id}',to_jsonb(id::text)) where payload->>'id'='x'`);
await q(`insert into inv_ajustes (id, payload, created_at) select gen_random_uuid(), jsonb_build_object('id','x','module','ME','entityId','e'||g,'diferencia',0,'createdAt',now()::text), now() from generate_series(1,${N}) g`);
await q(`update inv_ajustes set payload = jsonb_set(payload,'{id}',to_jsonb(id::text)) where payload->>'id'='x'`);
console.log("[seed] listo");
const browser = await chromium.launch({ executablePath: process.env.GENUS_E2E_CHROMIUM_PATH || undefined });
async function login(user) {
  const ctx = await browser.newContext({ baseURL: BASE });
  const page = await ctx.newPage();
  await page.goto("/login");
  await page.locator('input[type="email"]').fill(user.email);
  await page.locator('input[type="password"]').fill(E2E_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 60_000 });
  return ctx.request;
}
const dep = await login(E2E_USERS.deposito);
const mp = await login(E2E_USERS.materiaPrima);
const t = async (label, fn) => { const s = Date.now(); let r; try { r = await fn(); } catch (e) { r = e.message; } console.log(`[t] ${label}: ${Date.now() - s} ms ${typeof r === "string" ? r : ""}`); return r; };
for (let k = 0; k < 2; k++) {
  await t(`GET me_inventario #${k}`, async () => { const r = await dep.get("/api/v1/inventory?resource=me_inventario"); return String((await r.json()).data?.length); });
  await t(`GET mp_stock #${k}`, async () => { const r = await mp.get("/api/v1/inventory?resource=mp_stock"); return String((await r.json()).data?.length); });
}
const list = (await (await dep.get("/api/v1/inventory?resource=me_inventario")).json()).data;
const m = list.find((x) => x.codigo === "SC-10");
for (let k = 0; k < 3; k++) await t(`PATCH 1 celda ME #${k}`, async () => { const r = await dep.patch("/api/v1/inventory/cells", { data: { resource: "me_inventario", changes: [{ id: m.materialId, field: "cliente", value: "Z" + k, expectedVersion: "", expectedValue: "" }] } }); return String(r.status()); });
const ch = list.slice(100, 150).flatMap((x, i) => ["cliente", "producto", "descripcion", "ubicacion"].map((f) => ({ id: x.materialId, field: f, value: f === "ubicacion" ? "A02" : `V${i}`, expectedVersion: "", expectedValue: "" })));
await t(`PATCH 200 celdas ME (pegar 50 filas)`, async () => { const r = await dep.patch("/api/v1/inventory/cells", { data: { resource: "me_inventario", changes: ch } }); return String(r.status()); });
await t(`POST ingreso ME (upsert)`, async () => { const r = await dep.post("/api/v1/inventory", { data: { resource: "me_ingresos", action: "upsert", payload: { id: crypto.randomUUID(), fecha: "2026-11-05", proveedor: "P", cliente: "C", remitoNro: "ZR1", codigo: "SC-20", descripcionInsumo: "x", bultos: 1, cantidad: 10, ubicacion: "A01" } } }); return String(r.status()); });
const mpl = (await (await mp.get("/api/v1/inventory?resource=mp_stock")).json()).data;
if (mpl.length) await t(`PATCH 1 celda MP`, async () => { const r = await mp.patch("/api/v1/inventory/cells", { data: { resource: "mp_stock", changes: [{ id: mpl[0].id, field: "cliente", value: "Z", expectedVersion: mpl[0].updatedAt, expectedValue: mpl[0].cliente ?? "" }] } }); return String(r.status()); });
await browser.close(); await pool.end();
process.exit(0);
