// E2E (build de producción, base DESCARTABLE): circuito integral de Depósito ME escribiendo en las celdas reales, verificado en pantalla y en PostgreSQL.
// Parte del estado de producción tras el reinicio (filas en blanco marcadas como historial) y termina con el aviso y la recuperación desde la pantalla.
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
const q = async (t, p = []) => (await pool.query(t, p)).rows;
await assertMarkedDatabase(q);
const browser = await chromium.launch({ executablePath: process.env.GENUS_E2E_CHROMIUM_PATH || undefined });
const CLI = "E2E EDI CLIENTE";
const PRODUCT = "CREMA EDI E2E";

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
const nav = (page, label) => page.getByRole("button", { name: new RegExp(`^${label}$`) }).or(page.getByRole("link", { name: new RegExp(`^${label}$`) })).first().click({ timeout: 120_000 });
const waitFor = async (fn, timeout = 25_000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
};
// Stock = ingresos − salidas que descuentan (OA no revertidas) + ajustes, calculado directo en PostgreSQL.
async function stockDb(code) {
  const ing = Number((await q(`select coalesce(sum((payload->>'total')::numeric),0) s from inv_me_ingresos where payload->>'codigo' = $1 and coalesce((payload->>'anulado')::boolean,false)=false`, [code]))[0].s);
  const aj = Number((await q(`select coalesce(sum((a.payload->>'diferencia')::numeric),0) s from inv_ajustes a join inv_me_materials m on m.id::text = a.payload->>'entityId' where m.payload->>'codigo' = $1`, [code]))[0].s);
  const sal = Number((await q(`select coalesce(sum(coalesce((payload->>'total')::numeric,(payload->>'cantidad')::numeric)),0) s from inv_me_salidas where payload->>'codigo' = $1 and coalesce((payload->>'reverted')::boolean,false)=false and (payload->>'origen' = 'OA' or coalesce((payload->>'descuentaStock')::boolean,false))`, [code]))[0].s);
  return ing + aj - sal;
}
const matOf = async (code) => (await q(`select id, payload from inv_me_materials where payload->>'codigo' = $1 and coalesce((payload->>'archived')::boolean,false)=false`, [code]))[0];
const ajustes = (code) => q(`select a.payload from inv_ajustes a join inv_me_materials m on m.id::text = a.payload->>'entityId' where m.payload->>'codigo' = $1 order by a.created_at`, [code]);
const CODE = "ZZED-CIR";
const G = '[data-testid$="-grid"]';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const OUT = process.env.GENUS_E2E_SCREENSHOTS ?? (await import("node:os")).tmpdir();
const open = async (p, view) => {
  await p.page.goto("/mi-trabajo");
  await nav(p.page, view);
  await p.page.locator(`${G} .dsg-container`).first().waitFor({ timeout: 120_000 });
  await sleep(1500);
};
const columns = (page) => page.evaluate((G) => Object.fromEntries([...document.querySelectorAll(`${G} .dsg-row-header .dsg-cell`)].flatMap((h) => { const m = /genus-col-(\d+)/.exec(h.className); return m ? [[h.textContent.trim().toLowerCase(), Number(m[1])]] : []; })), G);
const col = async (page, start) => { const m = await columns(page); const k = Object.keys(m).find((t) => t.startsWith(start)); if (k == null) throw new Error(`columna ${start}: ${Object.keys(m)}`); return m[k]; };
/** Escribe en la celda (fila visible n, columna por título) como una persona: clic, teclear, Enter. */
async function type(page, n, title, value) {
  const c = await col(page, title);
  const cell = page.locator(`${G} .dsg-row:not(.dsg-row-header)`).nth(n).locator(`.genus-col-${c}`);
  await cell.scrollIntoViewIfNeeded();
  await cell.click();
  await page.keyboard.type(value);
  await page.keyboard.press("Enter");
  await sleep(900);
}
/** Lo que se VE en Inventario ME para el código. */
async function seen(page, code, title = "cantidad total") {
  const [cc, vc] = [await col(page, "código"), await col(page, title)];
  return page.evaluate(([G, cc, vc, code]) => {
    const row = [...document.querySelectorAll(`${G} .dsg-row:not(.dsg-row-header)`)].find((r) => { const x = r.querySelector(`.genus-col-${cc}`); return ((x?.querySelector("input")?.value || x?.innerText || "").trim()) === code; });
    const v = row?.querySelector(`.genus-col-${vc}`);
    return v ? (v.querySelector("input")?.value || v.innerText || "").trim().replace(/\./g, "") : null;
  }, [G, cc, vc, code]);
}
const rowIndex = async (page, code) => {
  const cc = await col(page, "código");
  return page.evaluate(([G, cc, code]) => [...document.querySelectorAll(`${G} .dsg-row:not(.dsg-row-header)`)].findIndex((r) => { const x = r.querySelector(`.genus-col-${cc}`); return ((x?.querySelector("input")?.value || x?.innerText || "").trim()) === code; }), [G, cc, code]);
};
const mapQty = async (page, code) => ((await (await page.request.get("/api/v1/ubicaciones?view=map")).json()).map.locations.flatMap((l) => l.items ?? []).filter((i) => i.codigo === code)).reduce((s, i) => s + Number(i.quantity ?? 0), 0);

try {
  const dep = await openAs(E2E_USERS.deposito);
  const dg = await openAs(E2E_USERS.materiaPrima);
  const env = await openAs(E2E_USERS.envasado);
  const dir = await openAs(E2E_USERS.direccion);
  const post = (page, resource, action, payload, extra = {}) => page.request.post("/api/v1/inventory", { data: { resource, action, payload, ...extra } });

  // Estado de producción: la planilla ya tenía filas en blanco cuando corrió el reinicio, que las marcó como historial.
  await open(dep, "Ingresos ME");
  await waitFor(async () => Number((await q("select count(*)::int n from inv_me_ingresos"))[0].n) > 5);
  await q(`update inv_me_ingresos set payload = payload || '{"preReinicio":"me-reinicio-20261228"}'::jsonb`);
  await q(`insert into inv_me_reinicios (id, reason, created_at) values ('me-reinicio-20261228','e2e', now() - interval '1 minute') on conflict (id) do update set created_at = excluded.created_at`);
  await open(dep, "Ingresos ME");

  const step = async (n, name, expected) => {
    await open(dg, "Inventario ME");
    const ui = await waitFor(async () => (await seen(dg.page, CODE)) === String(expected));
    const db = await stockDb(CODE);
    check(`${n}. ${name}: Inventario ME muestra ${expected} (pantalla y PostgreSQL)`, ui && db === expected, `pantalla=${await seen(dg.page, CODE)} db=${db} mapa=${await mapQty(dg.page, CODE)}`);
    check(`${n}. el mapa nunca supera el stock`, (await mapQty(dg.page, CODE)) <= expected);
  };

  // 1-2) Ingreso nuevo de 5.000 (código y CANTIDAD, sin bultos).
  await type(dep.page, 0, "código", CODE);
  await type(dep.page, 0, "cliente", CLI);
  await type(dep.page, 0, "descripción", "Envase circuito");
  await type(dep.page, 0, "cantidad", "5000");
  await step(2, "ingreso de 5.000", 5000);
  await open(dep, "Inventario ME");
  await type(dep.page, await rowIndex(dep.page, CODE), "ubicación", "B02");
  check("Ubicación B02 declarada desde Inventario: el mapa muestra 5.000 sin cambiar el stock", (await waitFor(async () => (await mapQty(dep.page, CODE)) === 5000)) && (await stockDb(CODE)) === 5000, `mapa=${await mapQty(dep.page, CODE)}`);

  // 3-4) Segundo ingreso: CANTIDAD primero y código después.
  await open(dep, "Ingresos ME");
  await type(dep.page, 1, "cantidad", "2000");
  await type(dep.page, 1, "código", CODE);
  await step(4, "segundo ingreso de 2.000", 7000);

  // 5) Ajuste manual escrito en la celda.
  await open(dep, "Inventario ME");
  await type(dep.page, await rowIndex(dep.page, CODE), "cantidad total", "6500");
  await step(5, "ajuste manual", 6500);
  // 6-7) Nuevo ingreso de 1.000 (2 bultos × 500).
  await open(dep, "Ingresos ME");
  await type(dep.page, 2, "código", CODE);
  await type(dep.page, 2, "bultos", "2");
  await type(dep.page, 2, "cantidad", "500");
  await step(7, "ingreso de 1.000", 7500);

  // 8-9) OA consume 500.
  const mat = await matOf(CODE);
  const oa = (await (await env.page.request.post("/api/v1/orders", { data: { type: "OA", fromScratch: true, product: PRODUCT, code: "PT-CIR", client: CLI, lot: "L-CIR", assignedSector: "ENVASADO_MASIVO" } })).json()).order;
  oa.formData.materials = [{ id: "ln1", nro: 1, codigo: CODE, nombreInsumo: "Envase circuito", recibidos: "", desechados: "", usados: "500", fecha: "", responsable: "", materialId: mat.id, cliente: CLI, unidad: "u" }];
  await env.page.request.patch(`/api/v1/orders/${oa.id}`, { data: { expectedVersion: oa.version, formData: oa.formData } });
  check("OA en preparación: no descuenta", (await stockDb(CODE)) === 7500);
  const dv = await env.page.request.post(`/api/v1/orders/${oa.id}/deliver`, { data: { confirm: true, allowIncomplete: true } });
  check("OA entregada", dv.ok(), String(dv.status()));
  await step(9, "consumo de OA de 500", 7000);

  // 10-13) Egreso de 1.000 y su anulación.
  const eg = await (await post(dep.page, "me_salidas", "upsert", { codigo: CODE, cantidad: 1000, bultos: 1, cliente: CLI, descripcion: "Envase circuito", descuentaStock: true, motivoSalida: "DESCARTE" })).json();
  await step(11, "egreso de 1.000", 6000);
  const del = await post(dep.page, "me_salidas", "delete", undefined, { id: eg.data.id, reason: "egreso cargado por error" });
  check("Egreso anulado", del.ok(), String(del.status()));
  await step(13, "anulación del egreso", 7000);
  await dg.page.screenshot({ path: `${OUT}/circuito-inventario.png` });

  // Recarga, tablet y reintento: lo que se ve no cambia ni se duplica.
  const tab = await browser.newContext({ baseURL: BASE, viewport: { width: 1024, height: 768 }, hasTouch: true, storageState: await dg.ctx.storageState() });
  const tpage = await tab.newPage();
  await open({ page: tpage }, "Inventario ME");
  check("Tablet y sesión reabierta: 7.000", await waitFor(async () => (await seen(tpage, CODE)) === "7000"));
  check("Sin materiales ni ingresos duplicados", Number((await q("select count(*)::int n from inv_me_materials where payload->>'codigo' = $1", [CODE]))[0].n) === 1 && Number((await q("select count(*)::int n from inv_me_ingresos where payload->>'codigo' = $1", [CODE]))[0].n) === 3);

  // Recuperación: filas cargadas ANTES de la corrección (como las de producción) → aviso, antes/después y confirmación.
  await open(dep, "Ingresos ME");
  await type(dep.page, 3, "código", "ZZED-ROTO");
  await type(dep.page, 3, "cantidad", "1680");
  await waitFor(async () => (await stockDb("ZZED-ROTO")) === 1680);
  await q(`update inv_me_ingresos set payload = payload || '{"preReinicio":"me-reinicio-20261228"}'::jsonb where payload->>'codigo' = 'ZZED-ROTO'`);
  await open(dep, "Inventario ME");
  check("Reproducido como en producción: el material figura en 0", await waitFor(async () => (await seen(dep.page, "ZZED-ROTO")) === "0"));
  await dep.page.getByTestId("me-stock-aviso-ver").click({ timeout: 90_000 });
  const fila = dep.page.getByTestId("me-stock-aviso-fila").filter({ hasText: "ZZED-ROTO" });
  check("Depósito ve el aviso con hoy 0 → correcto 1.680, sin botón de recuperar", /0\s+1\.680/.test(await fila.innerText()) && (await dep.page.getByTestId("me-stock-aviso-reparar").count()) === 0, await fila.innerText());
  check("Depósito no puede forzar la reparación por la API", (await dep.page.request.post("/api/v1/inventory/me-integridad-auditoria", { data: { confirmar: "REPARAR", codigos: ["ZZED-ROTO"] } })).status() === 403);
  await dir.page.goto("/mi-trabajo");
  await nav(dir.page, "Ubicaciones");
  await dir.page.getByTestId("me-stock-aviso-ver").click({ timeout: 90_000 });
  check("Dirección: el botón exige marcar la autorización", await dir.page.getByTestId("me-stock-aviso-reparar").isDisabled());
  await dir.page.screenshot({ path: `${OUT}/circuito-aviso.png` });
  await dir.page.getByTestId("me-stock-aviso-confirmo").check();
  await dir.page.getByTestId("me-stock-aviso-reparar").click();
  const listo = await waitFor(async () => (await stockDb("ZZED-ROTO")) === 1680);
  await open(dep, "Inventario ME");
  check("Tras confirmar, PostgreSQL y la pantalla de Depósito muestran 1.680", listo && (await waitFor(async () => (await seen(dep.page, "ZZED-ROTO")) === "1680")), `db=${await stockDb("ZZED-ROTO")}`);

  // Cantidades con y sin bultos, completando las columnas en CUALQUIER orden (6 órdenes con bultos, 2 sin bultos), escritas en las celdas.
  const C = { c: ["código", null], b: ["bultos", "4"], q: ["cantidad", "250"] };
  const orders = ["cbq", "cqb", "bcq", "bqc", "qcb", "qbc", "cq", "qc"];
  await open(dep, "Ingresos ME");
  for (const [i, order] of orders.entries()) {
    for (const k of order) await type(dep.page, 4 + i, C[k][0], k === "c" ? `ZZED-ORD${i}` : C[k][1]);
  }
  for (const [i, order] of orders.entries()) {
    const code = `ZZED-ORD${i}`;
    const expected = order.includes("b") ? 1000 : 250;
    await open(dg, "Inventario ME");
    const ui = await waitFor(async () => (await seen(dg.page, code)) === String(expected));
    const nombres = [...order].map((k) => C[k][0]).join(" → ");
    check(`Orden ${nombres}: Inventario ME muestra ${expected}, un solo material`, ui && (await stockDb(code)) === expected && Number((await q("select count(*)::int n from inv_me_materials where payload->>'codigo' = $1", [code]))[0].n) === 1, `pantalla=${await seen(dg.page, code)} db=${await stockDb(code)}`);
  }
} catch (err) {
  check("sin errores inesperados", false, String(err?.stack ?? err).slice(0, 900));
} finally {
  await browser.close();
  await pool.end();
}
const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} OK`);
process.exit(failed ? 1 : 0);
