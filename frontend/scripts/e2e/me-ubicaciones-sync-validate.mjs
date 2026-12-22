// E2E (build de producción, base DESCARTABLE): sincronización automática Ingresos ME ↔ Inventario ME ↔ Mapa de Ubicaciones + stock sin negativos.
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
const check = (name, ok, extra = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${extra ? " — " + extra : ""}`);
};
const pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
const q = async (text, params = []) => (await pool.query(text, params)).rows;
await assertMarkedDatabase(q);
const browser = await chromium.launch({ executablePath: process.env.GENUS_E2E_CHROMIUM_PATH || undefined });
const CLI = "E2E UBS CLIENTE";

async function openAs(user) {
  const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  await page.goto("/login");
  await page.locator('input[type="email"]').fill(user.email);
  await page.locator('input[type="password"]').fill(E2E_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 60_000 });
  return { ctx, page };
}
const waitFor = async (fn, timeout = 20_000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
};
async function cleanup() {
  await q("delete from deposito_ingreso_ubicacion where ingreso_id in (select id::text from inv_me_ingresos where payload->>'codigo' like 'ZZUB-%')");
  await q("delete from deposito_ubicacion_items where codigo like 'ZZUB-%'");
  await q("delete from inv_me_salidas where payload->>'codigo' like 'ZZUB-%'");
  await q("delete from inv_me_ingresos where payload->>'codigo' like 'ZZUB-%'");
  await q("delete from inv_me_materials where payload->>'codigo' like 'ZZUB-%'");
}

try {
  await cleanup();
  const dep = await openAs(E2E_USERS.deposito);
  const dg = await openAs(E2E_USERS.materiaPrima);
  const nLocs0 = Number((await q("select count(*)::int n from deposito_ubicaciones"))[0].n);
  check("El mapa tiene las 36 posiciones", nLocs0 === 36, String(nLocs0));
  const mapOf = async (page) => (await (await page.request.get("/api/v1/ubicaciones?view=map")).json()).map.locations;
  const at = async (code) => (await mapOf(dep.page)).find((l) => l.code === code);
  const post = (page, resource, action, payload) => page.request.post("/api/v1/inventory", { data: { resource, action, payload } });
  const ingresar = async (extra) => {
    const id = crypto.randomUUID();
    const r = await post(dep.page, "me_ingresos", "upsert", { id, fecha: "2026-11-05", proveedor: "Prov", cliente: CLI, descripcionInsumo: "Envase 30 ml", ...extra });
    if (!r.ok()) throw new Error(`ingreso: ${r.status()} ${await r.text()}`);
    return (await r.json()).data.id ?? id;
  };
  const patch = async (id, field, value) => {
    const cur = (await q("select payload from inv_me_ingresos where id = $1::uuid", [id]))[0].payload;
    return dep.page.request.patch("/api/v1/inventory/cells", { data: { resource: "me_ingresos", changes: [{ id, field, value, expectedVersion: cur.updatedAt }] } });
  };
  const invRows = async (page, code) => (await (await page.request.get("/api/v1/inventory?resource=me_inventario")).json()).data.filter((r) => r.codigo === code);

  // A) ENV-001 · CLIENTE A · Envase 30 ml · 5000 · B02 (con minúsculas y espacios)
  const a = await ingresar({ codigo: "ZZUB-ENV-001", bultos: 1, cantidad: 5000, remitoNro: "ZUB-1", ubicacion: " b02 " });
  const okA = await waitFor(async () => (await at("B02"))?.items?.some((i) => i.codigo === "ZZUB-ENV-001" && Number(i.quantity) === 5000));
  const b02 = await at("B02");
  const itA = b02?.items?.find((i) => i.codigo === "ZZUB-ENV-001");
  check("A) B02 en Ingresos ME: el mapa muestra código, cliente, descripción y cantidad", okA && itA.clientName === CLI && itA.material === "Envase 30 ml", JSON.stringify(itA));
  const invDep = await invRows(dep.page, "ZZUB-ENV-001");
  const invDg = await invRows(dg.page, "ZZUB-ENV-001");
  check("Inventario ME (Depósito y Depósito General) refleja 5000 en B02, una sola fila", invDep.length === 1 && invDg.length === 1 && invDep[0].cantidadTotal === 5000 && invDg[0].cantidadTotal === 5000 && invDep[0].ubicacion === "B02", JSON.stringify(invDep));
  // Mover a B03 desde la planilla de Ingresos
  const rm = await patch(a, "ubicacion", "b03");
  check("Cambiar a B03 en Ingresos ME: se guarda", rm.ok(), String(rm.status()));
  const okM = await waitFor(async () => (await at("B03"))?.items?.some((i) => i.codigo === "ZZUB-ENV-001" && Number(i.quantity) === 5000) && !(await at("B02"))?.items?.some((i) => i.codigo === "ZZUB-ENV-001"));
  check("Se mueve a B03 sin duplicar el material (B02 queda sin él)", okM);
  check("Inventario ME pasa a B03", await waitFor(async () => (await invRows(dep.page, "ZZUB-ENV-001"))[0]?.ubicacion === "B03"));

  // B) Inventario ME → mapa
  await ingresar({ codigo: "ZZUB-TAPA-1", descripcionInsumo: "Tapa", bultos: 1, cantidad: 800, remitoNro: "ZUB-2" });
  const mid = (await q("select id from inv_me_materials where payload->>'codigo' = 'ZZUB-TAPA-1'"))[0].id;
  const m = (await q("select payload from inv_me_materials where id = $1", [mid]))[0].payload;
  const rb = await dep.page.request.patch("/api/v1/inventory/cells", { data: { resource: "me_inventario", changes: [{ id: mid, field: "ubicacion", value: "B04", expectedVersion: m.updatedAt }] } });
  check("B) B04 en Inventario ME: se guarda", rb.ok(), String(rb.status()));
  check("…y aparece en el mapa con su cantidad", await waitFor(async () => (await at("B04"))?.items?.some((i) => i.codigo === "ZZUB-TAPA-1" && Number(i.quantity) === 800)));

  // Posición inexistente
  const c = await ingresar({ codigo: "ZZUB-ENV-002", bultos: 1, cantidad: 10, remitoNro: "ZUB-3", ubicacion: "ZZ99" });
  const nLocs1 = Number((await q("select count(*)::int n from deposito_ubicaciones"))[0].n);
  check("Posición inexistente (ZZ99): no se crea ninguna posición ni se ubica", nLocs1 === 36 && (await q("select 1 from deposito_ubicacion_items where codigo = 'ZZUB-ENV-002'")).length === 0 && ((await q("select payload from inv_me_ingresos where id = $1::uuid", [c]))[0].payload.ubicacion === "ZZ99"));

  // Ubicación antes de completar el ingreso
  const d = await ingresar({ codigo: "ZZUB-ENV-003", remitoNro: "ZUB-4", ubicacion: "B05" });
  check("Ubicación sin cantidad: se guarda y no ocupa el mapa", (await q("select 1 from deposito_ubicacion_items where codigo = 'ZZUB-ENV-003'")).length === 0);
  await patch(d, "bultos", "1");
  await patch(d, "cantidad", "250");
  check("Al completar el ingreso se aplica solo (sin Enter ni recarga)", await waitFor(async () => (await at("B05"))?.items?.some((i) => i.codigo === "ZZUB-ENV-003" && Number(i.quantity) === 250)));

  // Egresos: stock y mapa
  const eg = (n) => post(dep.page, "me_salidas", "upsert", { codigo: "ZZUB-ENV-003", cantidad: n, bultos: 1, cliente: CLI, descripcion: "Envase 30 ml", descuentaStock: true, motivoSalida: "DESCARTE" });
  const e1 = await eg(100);
  check("Egreso 250 − 100 = 150: el mapa también baja a 150", e1.ok() && (await waitFor(async () => (await at("B05"))?.items?.some((i) => i.codigo === "ZZUB-ENV-003" && Number(i.quantity) === 150))), String(e1.status()));
  const e2 = await eg(200);
  check("Egreso de 200 con 150: rechazado (nunca negativo)", e2.status() === 422 && /Stock insuficiente de ZZUB-ENV-003.*disponible 150.*faltan 50/.test(await e2.text()), String(e2.status()));
  const e3 = await eg(150);
  check("Consumir todo deja 0 y el mapa sin cantidades ficticias", e3.ok() && (await waitFor(async () => !(await at("B05"))?.items?.some((i) => i.codigo === "ZZUB-ENV-003"))));
  check("Con 0 unidades no hay nuevo egreso", (await eg(1)).status() === 422);
  check("El historial del mapa conserva los movimientos", Number((await q("select count(*)::int n from deposito_ubicacion_movements where lines::text like '%ZZUB-ENV-003%'"))[0].n) >= 2);
} catch (e) {
  console.error(e);
  check("Ejecución sin errores inesperados", false, String(e).slice(0, 300));
} finally {
  await cleanup().catch(() => undefined);
  await browser.close();
  await pool.end();
  const bad = results.filter((r) => !r.ok);
  console.log(`\n${results.length - bad.length}/${results.length} OK`);
  process.exit(bad.length ? 1 : 0);
}
