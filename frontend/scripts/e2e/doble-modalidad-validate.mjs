// E2E de UI REAL (Chromium, build de producción, base DESCARTABLE): Inventario ME se edita IGUAL que Ingresos ME.
// Todo lo que se escribe, borra, pega, mueve o elimina se hace con teclado / mouse / táctil sobre la grilla (nada de HTTP para eso);
// HTTP solo prepara datos de partida (ingresos, egreso, OA) o consulta. Cantidades, ajustes y movimientos se verifican directo en PostgreSQL.
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { chromium } from "playwright";
import { assertE2eEnvironment, assertMarkedDatabase } from "./e2e-safety.mjs";
import { E2E_PASSWORD, E2E_USERS } from "./e2e-fixtures.mjs";

const require = createRequire(import.meta.url);
const { Pool, neonConfig } = require("@neondatabase/serverless");
neonConfig.webSocketConstructor = require("ws");
assertE2eEnvironment();
const BASE = process.env.GENUS_E2E_BASE_URL ?? "http://localhost:3280";
const OUT = process.env.OUT ?? "/tmp/doble-modalidad";
mkdirSync(OUT, { recursive: true });
const results = [];
const check = (name, ok, extra = "") => { results.push({ name, ok }); console.log(`${ok ? "OK  " : "FAIL"} ${name}${extra ? " — " + extra : ""}`); };
const pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
const q = async (t, p = []) => (await pool.query(t, p)).rows;
await assertMarkedDatabase(q);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, timeout = 30_000) => { const end = Date.now() + timeout; while (Date.now() < end) { if (await fn()) return true; await sleep(300); } return false; };
const browser = await chromium.launch({ executablePath: process.env.GENUS_E2E_CHROMIUM_PATH || undefined });
const CLI = "E2E UI CLIENTE";
const PRODUCT = "CREMA UI E2E";
const GRID = '[data-testid$="-grid"]';
const bad = []; // respuestas no esperadas del guardado (409 falsos, 5xx)

async function openAs(user, kind = "desktop") {
  const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 1900, height: 900 }, permissions: ["clipboard-read", "clipboard-write"], ...(kind === "tablet" ? { hasTouch: true, deviceScaleFactor: 1.5 } : {}) });
  await ctx.addInitScript(() => { document.addEventListener("DOMContentLoaded", () => { const st = document.createElement("style"); st.textContent = '[data-testid="notif-toaster"]{display:none!important}'; document.head.appendChild(st); }); });
  const page = await ctx.newPage();
  page.__pending = 0; page.__last = Date.now();
  page.__trace = [];
  page.on("request", (rq) => { if (rq.method() === "PATCH" && rq.url().includes("/api/v1/inventory/cells")) { try { const b = JSON.parse(rq.postData() || "{}"); page.__trace.push(`${(b.changes || []).length}ch:${(b.changes || []).slice(0, 2).map((c) => `${c.field}=${String(c.value).slice(0, 14)}`).join(",")}`); if (page.__trace.length > 14) page.__trace.shift(); } catch { /* */ } } });
  page.on("request", (rq) => { if (rq.method() === "PATCH" && rq.url().includes("/api/v1/inventory/cells")) { page.__pending++; page.__last = Date.now(); } });
  page.on("requestfailed", (rq) => { if (rq.method() === "PATCH" && rq.url().includes("/api/v1/inventory/cells")) { page.__pending = Math.max(0, page.__pending - 1); page.__last = Date.now(); } });
  page.on("response", (r) => { const rq = r.request(); if (rq.method() === "PATCH" && rq.url().includes("/api/v1/inventory/cells")) { page.__pending = Math.max(0, page.__pending - 1); page.__last = Date.now(); } if (rq.method() === "PATCH" && rq.url().includes("/api/v1/inventory/cells") && r.status() !== 200) { bad.push(`${user.email} ${r.status()}`); r.text().then((t) => console.log("[no-200]", r.status(), t.slice(0, 300))).catch(() => undefined); } });
  await page.goto("/login");
  await page.locator('input[type="email"]').fill(user.email);
  await page.locator('input[type="password"]').fill(E2E_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 60_000 });
  return { ctx, page, user };
}
const nav = (page, label) => page.getByRole("button", { name: new RegExp(`^${label}$`) }).or(page.getByRole("link", { name: new RegExp(`^${label}$`) })).first().click({ timeout: 120_000 });
async function openInv(s) {
  await s.page.goto("/mi-trabajo");
  await nav(s.page, "Inventario ME");
  await s.page.locator(`${GRID} .dsg-container`).first().waitFor({ timeout: 120_000 });
  await sleep(1500);
}
const colMap = (page) => page.evaluate((G) => { const out = {}; for (const h of document.querySelectorAll(`${G} .dsg-row-header .dsg-cell`)) { const m = /genus-col-(\d+)/.exec(h.className); if (m) out[h.textContent.trim().toLowerCase()] = Number(m[1]); } return out; }, GRID);
const colIdx = async (page, start) => { const m = await colMap(page); const k = Object.keys(m).find((t) => t.startsWith(start)); if (k == null) throw new Error(`columna ${start} no está: ${Object.keys(m)}`); return m[k]; };
const val = (e) => (e.querySelector("input,textarea")?.value || e.innerText || "").trim();
/** Centro de la celda (fila cuyo valor en `keyCol` cumple `want`, columna `col`); desplaza la hoja hasta encontrarla. */
async function locate(page, keyCol, want, col, otherEmptyCol = null) {
  for (let t = 0; t < 40; t++) {
    const b = await page.evaluate(([G, keyCol, want, col, other]) => {
      const rows = [...document.querySelectorAll(`${G} .dsg-row:not(.dsg-row-header)`)];
      const row = rows.find((r) => { const k = r.querySelector(`.genus-col-${keyCol}`); if (!k) return false; const v = (k.querySelector("input,textarea")?.value || k.innerText || "").trim(); if (want === "") { const o = other == null ? "" : (r.querySelector(`.genus-col-${other}`)?.querySelector("input,textarea")?.value || r.querySelector(`.genus-col-${other}`)?.innerText || "").trim(); return v === "" && o === ""; } return v === want; });
      const el = row?.querySelector(`.genus-col-${col}`); if (!el) return null;
      el.scrollIntoView({ block: "center" });
      const r = el.getBoundingClientRect(); const px = r.x + r.width / 2, py = r.y + r.height / 2; const hit = document.elementFromPoint(px, py); if (!hit || !el.contains(hit)) return null; return { x: px, y: py };
    }, [GRID, keyCol, want, col, otherEmptyCol]);
    if (b) { await sleep(120); return b; }
    const box = await page.locator(`${GRID} .dsg-container`).first().boundingBox();
    if (box) { await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.wheel(0, t % 6 === 5 ? -60000 : (want === "" ? 450 : 700)); }
    await sleep(300);
  }
  throw new Error(`celda no encontrada: ${want || "(fila en blanco)"} / col ${col}`);
}
const tapOrClick = async (page, b, tablet) => (tablet ? page.touchscreen.tap(b.x, b.y) : page.mouse.click(b.x, b.y));
/** Valor de la columna `keyCol` en la fila de la celda activa. */
const activeKey = (page, keyCol) => page.evaluate(([G, k]) => {
  const a = document.querySelector(`${G} .dsg-active-cell`); if (!a) return null;
  const r = a.getBoundingClientRect(); const cy = r.top + r.height / 2;
  const row = [...document.querySelectorAll(`${G} .dsg-row:not(.dsg-row-header)`)].find((x) => { const b = x.getBoundingClientRect(); return cy >= b.top && cy <= b.bottom; });
  const c = row?.querySelector(`.genus-col-${k}`); return c ? (c.querySelector("input,textarea")?.value || c.innerText || "").trim() : null;
}, [GRID, keyCol]);
/** Toca la celda y comprueba que la celda activa quedó en la fila buscada (el desplazamiento puede seguir en curso: si no coincide, se vuelve a medir y a tocar). */
async function clickCell(page, keyCol, want, col, other, tablet) {
  for (let t = 0; t < 6; t++) {
    const b0 = await locate(page, keyCol, want, col, other);
    await sleep(250);
    const b = await locate(page, keyCol, want, col, other);
    await tapOrClick(page, b, tablet);
    await sleep(200);
    if (want === "" || (await activeKey(page, keyCol)) === want) return;
  }
  throw new Error(`no se pudo activar la celda de ${want} (col ${col})`);
}
/** Toca la celda y escribe una cadena de valores moviéndose con Tab (sin Enter). `null` = solo pasar por la celda; "" = vaciar (Supr). */
async function fillFrom(page, keyCol, want, col, values, { tablet = false, other = null } = {}) {
  await clickCell(page, keyCol, want, col, other, tablet);
  for (const v of values) {
    if (v === "") await page.keyboard.press("Delete");
    else if (v != null) await page.keyboard.type(v);
    await page.keyboard.press("Tab");
    await sleep(40);
  }
}
const noConflict = (page) => page.evaluate(() => !/Conflicto \(409\)|otra persona (cambió|la cambió)|Recargá los datos|Otro usuario modificó/i.test(document.body.innerText));
async function settle(page, ms = 90_000) {
  // Los guardados salen en cola (uno tras otro, como en Ingresos ME): se espera a que no haya ninguno en vuelo y la red esté quieta unos segundos.
  const end = Date.now() + ms;
  while (Date.now() < end) { if (page.__pending === 0 && Date.now() - page.__last > 3500) break; await sleep(250); }
  await sleep(500);
}
const matOf = async (code) => (await q(`select id, payload from inv_me_materials where payload->>'codigo' = $1 and coalesce((payload->>'archived')::boolean,false)=false`, [code]))[0];
async function stockDb(code) {
  const ing = Number((await q(`select coalesce(sum((payload->>'total')::numeric),0) s from inv_me_ingresos where payload->>'codigo' = $1 and coalesce((payload->>'anulado')::boolean,false)=false`, [code]))[0].s);
  const aj = Number((await q(`select coalesce(sum((a.payload->>'diferencia')::numeric),0) s from inv_ajustes a join inv_me_materials m on m.id::text = a.payload->>'entityId' where m.payload->>'codigo' = $1`, [code]))[0].s);
  const sal = Number((await q(`select coalesce(sum(coalesce((payload->>'total')::numeric,(payload->>'cantidad')::numeric)),0) s from inv_me_salidas where payload->>'codigo' = $1 and coalesce((payload->>'reverted')::boolean,false)=false and (payload->>'origen' = 'OA' or coalesce((payload->>'descuentaStock')::boolean,false))`, [code]))[0].s);
  return ing + aj - sal;
}
const ajustes = (code) => q(`select a.payload from inv_ajustes a join inv_me_materials m on m.id::text = a.payload->>'entityId' where m.payload->>'codigo' = $1 order by a.created_at`, [code]);
const field = async (code, f) => (await matOf(code))?.payload?.[f] ?? null;
async function cleanup() {
  await q("delete from deposito_ingreso_ubicacion where ingreso_id in (select id::text from inv_me_ingresos where payload->>'codigo' like 'ZZU-%')").catch(() => undefined);
  await q("delete from deposito_ubicacion_items where codigo like 'ZZU-%'").catch(() => undefined);
  for (const r of await q("select id from operational_orders where product = $1", [PRODUCT])) {
    await q("delete from inv_me_salidas where payload->>'oaId' = $1", [r.id]);
    await q("delete from order_audit_events where order_id = $1", [r.id]);
    await q("delete from order_versions where order_id = $1", [r.id]);
  }
  await q("delete from operational_orders where product = $1", [PRODUCT]);
  await q("delete from inv_ajustes where payload->>'entityId' in (select id::text from inv_me_materials where payload->>'codigo' like 'ZZU-%' or payload->>'descripcion' like 'ZZU %')");
  for (const t of ["inv_me_ingresos", "inv_me_salidas"]) await q(`delete from ${t} where payload->>'codigo' like 'ZZU-%'`);
  await q("delete from inv_me_materials where payload->>'codigo' like 'ZZU-%' or payload->>'descripcion' like 'ZZU %'");
}

import { randomUUID } from "node:crypto";
const gridDump = (page) => page.evaluate((G) => [...document.querySelectorAll(`${G} .dsg-row:not(.dsg-row-header)`)].map((r) => [...r.querySelectorAll(".dsg-cell")].map((c) => (c.querySelector("input,textarea")?.value || c.innerText || "").trim())), GRID);
const warnCells = (page) => page.evaluate((G) => { const bad = []; for (const c of document.querySelectorAll(`${G} .dsg-cell`)) { const cs = getComputedStyle(c); const bg = cs.backgroundColor.match(/[\d.]+/g)?.map(Number) ?? [0, 0, 0, 0]; const [r, g, b, a = 1] = bg; const strike = /line-through/.test(cs.textDecorationLine); const warm = a > 0.05 && r > 200 && b < 120 && (r - g > 25 || g > 150); const redish = a > 0.05 && r > 150 && g < 100 && b < 100; if (warm || redish || strike) bad.push((c.querySelector("input")?.value || c.innerText || "").slice(0, 20) + "|" + cs.backgroundColor); } return bad; }, GRID);
const mapItems = async (code) => q("select i.quantity::float8 qty, i.client_name cli, u.code loc from deposito_ubicacion_items i join deposito_ubicaciones u on u.id = i.location_id where i.codigo = $1 order by u.code", [code]);
const ledger = async (code) => Number((await q(`select (select coalesce(sum((payload->>'total')::numeric),0) from inv_me_ingresos where payload->>'codigo'=$1 and coalesce(payload->>'preReinicio','')='' and coalesce((payload->>'anulado')::boolean,false)=false) - (select coalesce(sum(coalesce((payload->>'total')::numeric,(payload->>'cantidad')::numeric)),0) from inv_me_salidas where payload->>'codigo'=$1 and coalesce(payload->>'preReinicio','')='' and coalesce((payload->>'reverted')::boolean,false)=false and (payload->>'origen'='OA' or coalesce((payload->>'descuentaStock')::boolean,false))) + (select coalesce(sum((a.payload->>'diferencia')::numeric),0) from inv_ajustes a join inv_me_materials m on m.id::text=a.payload->>'entityId' where m.payload->>'codigo'=$1 and coalesce(a.payload->>'preReinicio','')='') s`, [code]))[0].s);
const activeMats = async (code) => (await q("select id, payload from inv_me_materials where payload->>'codigo' = $1 and coalesce((payload->>'archived')::boolean,false)=false", [code]));
const stockOnScreen = async (page, code) => { const r = (await gridDump(page)).find((x) => x.includes(code)); if (!r) return null; const n = r.map((c) => Number(String(c).replace(/\./g, "").replace(",", "."))).filter((x) => Number.isFinite(x) && x > 0); return r; };
const hasQtyOnScreen = async (page, code, qty) => { const s = qty.toLocaleString("es-AR"); const r = (await gridDump(page)).find((x) => x.includes(code)); return Boolean(r && r.some((c) => c === String(qty) || c === s || c.replace(/\./g, "") === String(qty))); };
async function cleanupD() {
  await q("delete from deposito_ingreso_ubicacion where codigo like 'ZZD-%' or ingreso_id in (select id::text from inv_me_ingresos where payload->>'codigo' like 'ZZD-%')").catch(() => undefined);
  await q("delete from deposito_ubicacion_items where codigo like 'ZZD-%'").catch(() => undefined);
  for (const r of await q("select id from operational_orders where product = 'CREMA ZZD'")) { await q("delete from inv_me_salidas where payload->>'oaId' = $1", [r.id]); await q("delete from order_audit_events where order_id = $1", [r.id]); await q("delete from order_versions where order_id = $1", [r.id]); }
  await q("delete from operational_orders where product = 'CREMA ZZD'");
  await q("delete from inv_ajustes where payload->>'entityId' in (select id::text from inv_me_materials where payload->>'codigo' like 'ZZD-%')");
  for (const t of ["inv_me_ingresos", "inv_me_salidas"]) await q(`delete from ${t} where payload->>'codigo' like 'ZZD-%'`);
  await q("delete from inv_me_materials where payload->>'codigo' like 'ZZD-%'");
}
try {
  await cleanupD();
  const dep = await openAs(E2E_USERS.deposito);
  const dg = await openAs(E2E_USERS.materiaPrima, "tablet");
  const env = await openAs(E2E_USERS.envasado);
  const post = (page, resource, action, payload, extra = {}) => page.request.post("/api/v1/inventory", { data: { resource, action, payload, ...extra } });
  const ingresar = (page, code, qty, n, ubicacion = "", cliente = "CLI D") => post(page, "me_ingresos", "upsert", { id: randomUUID(), fecha: "2026-12-10", proveedor: "Prov", cliente, remitoNro: `ZD-R${n}`, codigo: code, descripcionInsumo: `ZZD envase`, bultos: 1, cantidad: qty, ubicacion });
  await openInv(dep); await openInv(dg);
  const cCode = await colIdx(dep.page, "código"); const cCli = await colIdx(dep.page, "cliente"); const cIns = await colIdx(dep.page, "insumo"); const cQty = await colIdx(dep.page, "cantidad total"); const cUb = await colIdx(dep.page, "ubicación");
  const tcCode = await colIdx(dg.page, "código"); const tcQty = await colIdx(dg.page, "cantidad total");

  // Un ingreso HISTÓRICO anterior al reinicio (marcado preReinicio) del mismo código: NO debe volver a sumar jamás.
  await q("insert into inv_me_ingresos (id, payload) values ($1::uuid, $2)", [randomUUID(), { id: randomUUID(), fecha: "2026-01-02", ingresoNro: "ME-I-HIST", proveedor: "P", cliente: "CLI D", remitoNro: "ZD-HIST", codigo: "ZZD-ENV-001", descripcionInsumo: "historico", bultos: 1, cantidad: 9999, total: 9999, ubicacion: "", materialId: null, anulado: false, preReinicio: "me-reinicio-20261228", createdBy: "x", updatedBy: "x", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }]);

  // === 1) CARGA MANUAL directa: 5.000 envases SIN ingreso previo (fila en blanco, columnas en cualquier orden) ===
  await fillFrom(dep.page, cCode, "", cCode, ["ZZD-ENV-001"], { other: cIns });
  check("Alta manual: el material se crea sin ningún ingreso previo", await waitFor(async () => (await activeMats("ZZD-ENV-001")).length === 1, 30_000));
  await fillFrom(dep.page, cCode, "ZZD-ENV-001", cCli, ["CLI D", null, "ZZD envase"]);
  await fillFrom(dep.page, cCode, "ZZD-ENV-001", cQty, ["5000", "A06"]);
  await settle(dep.page);
  check("Manual 5.000: stock 5.000 por un AJUSTE auditado (sin ingreso ni egreso ficticio)", (await ledger("ZZD-ENV-001")) === 5000 && Number((await q("select count(*)::int n from inv_ajustes where payload->>'entityId' = $1 and (payload->>'diferencia')::numeric = 5000", [(await activeMats("ZZD-ENV-001"))[0].id]))[0].n) === 1 && Number((await q("select count(*)::int n from inv_me_ingresos where payload->>'codigo'='ZZD-ENV-001' and coalesce(payload->>'preReinicio','')=''"))[0].n) === 0);
  check("El ingreso histórico previo al reinicio NO repuebla el stock", (await ledger("ZZD-ENV-001")) === 5000);
  check("Manual con ubicación A06: aparece en el mapa con cliente y 5.000", await waitFor(async () => { const it = await mapItems("ZZD-ENV-001"); return it.length === 1 && it[0].loc === "A06" && it[0].qty === 5000 && it[0].cli === "CLI D"; }, 30_000), JSON.stringify(await mapItems("ZZD-ENV-001")));
  check("Depósito General (otra sesión, sin recargar) ve 5.000", await waitFor(async () => hasQtyOnScreen(dg.page, "ZZD-ENV-001", 5000), 90_000));

  // === 2) INGRESO automático de 2.000 del mismo código → 7.000 (sin recargar) ===
  const i1 = await ingresar(dg.page, "ZZD-ENV-001", 2000, 1, "A06");
  check("Ingreso de 2.000 del mismo código registrado", i1.ok(), String(i1.status()));
  check("Inventario ME muestra 7.000 solo (Depósito y Depósito General, sin recargar)", await waitFor(async () => (await hasQtyOnScreen(dep.page, "ZZD-ENV-001", 7000)) && (await hasQtyOnScreen(dg.page, "ZZD-ENV-001", 7000)), 90_000));
  check("Un solo material (sin duplicados) y mapa A06 = 7.000", (await activeMats("ZZD-ENV-001")).length === 1 && (await waitFor(async () => { const it = await mapItems("ZZD-ENV-001"); return it.length === 1 && it[0].qty === 7000; }, 30_000)), JSON.stringify(await mapItems("ZZD-ENV-001")));

  // === 3) Edición MANUAL del stock a 6.500 (stock final deseado → ajuste −500) ===
  await fillFrom(dep.page, cCode, "ZZD-ENV-001", cQty, ["6500"]);
  await settle(dep.page);
  check("Manual a 6.500: stock 6.500 con un ajuste de −500", (await ledger("ZZD-ENV-001")) === 6500 && Number((await q("select count(*)::int n from inv_ajustes where payload->>'entityId' = $1 and (payload->>'diferencia')::numeric = -500", [(await activeMats("ZZD-ENV-001"))[0].id]))[0].n) === 1);
  check("El mapa baja a 6.500", await waitFor(async () => (await mapItems("ZZD-ENV-001"))[0]?.qty === 6500, 30_000), JSON.stringify(await mapItems("ZZD-ENV-001")));

  // === 4) Otro ingreso de 1.000 → 7.500 ===
  const i2 = await ingresar(dep.page, "ZZD-ENV-001", 1000, 2, "A06");
  check("Inventario ME muestra 7.500 (sin recargar, ambos perfiles)", i2.ok() && await waitFor(async () => (await hasQtyOnScreen(dep.page, "ZZD-ENV-001", 7500)) && (await hasQtyOnScreen(dg.page, "ZZD-ENV-001", 7500)), 90_000));
  check("Mapa = 7.500", await waitFor(async () => (await mapItems("ZZD-ENV-001"))[0]?.qty === 7500, 30_000));

  // === 5) Una OA consume 500 → 7.000 ===
  const m = (await activeMats("ZZD-ENV-001"))[0];
  const oaRes = await env.page.request.post("/api/v1/orders", { data: { type: "OA", fromScratch: true, product: "CREMA ZZD", code: "PT-ZD", client: "CLI D", lot: "L-ZD", assignedSector: "ENVASADO_MASIVO" } });
  const oa = (await oaRes.json()).order; const fd = oa.formData;
  fd.materials = [{ id: "ln1", nro: 1, codigo: "ZZD-ENV-001", nombreInsumo: "Envase", recibidos: "", desechados: "", usados: "500", fecha: "", responsable: "", materialId: m.id, cliente: "CLI D", unidad: "u" }];
  await env.page.request.patch(`/api/v1/orders/${oa.id}`, { data: { expectedVersion: oa.version, formData: fd } });
  const dv = await env.page.request.post(`/api/v1/orders/${oa.id}/deliver`, { data: { confirm: true, allowIncomplete: true } });
  check("OA consume 500 → Inventario ME muestra 7.000 (sin recargar)", dv.ok() && await waitFor(async () => (await ledger("ZZD-ENV-001")) === 7000 && (await hasQtyOnScreen(dep.page, "ZZD-ENV-001", 7000)) && (await hasQtyOnScreen(dg.page, "ZZD-ENV-001", 7000)), 90_000), String(dv.status()));
  check("Mapa = 7.000 tras la OA", await waitFor(async () => (await mapItems("ZZD-ENV-001"))[0]?.qty === 7000, 30_000), JSON.stringify(await mapItems("ZZD-ENV-001")));

  // === 6) Modificar / eliminar un INGRESO: el stock cambia por la diferencia, sin duplicar movimientos ===
  const ing2 = (await q("select id, payload from inv_me_ingresos where payload->>'remitoNro' = 'ZD-R2'"))[0];
  const ed = await dep.page.request.patch("/api/v1/inventory/cells", { data: { resource: "me_ingresos", changes: [{ id: ing2.id, field: "cantidad", value: "1400", expectedVersion: ing2.payload.updatedAt }] } });
  check("Modificar el ingreso 1.000 → 1.400: el stock sube por la diferencia (7.400), sin otro movimiento", ed.ok() && await waitFor(async () => (await ledger("ZZD-ENV-001")) === 7400, 30_000) && Number((await q("select count(*)::int n from inv_me_ingresos where payload->>'codigo'='ZZD-ENV-001' and coalesce(payload->>'preReinicio','')=''"))[0].n) === 2);
  const del = await post(dep.page, "me_ingresos", "delete", undefined, { id: ing2.id, reason: "Prueba de baja del ingreso" });
  check("Eliminar (anular) ese ingreso: el stock baja por su cantidad (6.000)", del.ok() && await waitFor(async () => (await ledger("ZZD-ENV-001")) === 6000, 30_000), String(del.status()));
  check("Inventario ME lo refleja sin recargar", await waitFor(async () => hasQtyOnScreen(dep.page, "ZZD-ENV-001", 6000), 90_000));

  // === 7) Cliente / ubicación / borrado de ubicación / borrado de material ===
  await fillFrom(dep.page, cCode, "ZZD-ENV-001", cCli, ["CLI NUEVO"]);
  await settle(dep.page);
  check("Cambiar el cliente actualiza el mapa", await waitFor(async () => (await mapItems("ZZD-ENV-001"))[0]?.cli === "CLI NUEVO", 30_000));
  await fillFrom(dep.page, cCode, "ZZD-ENV-001", cUb, ["B05"]);
  await settle(dep.page);
  check("Cambiar la ubicación mueve el material (sin duplicar)", await waitFor(async () => { const it = await mapItems("ZZD-ENV-001"); return it.length === 1 && it[0].loc === "B05" && it[0].qty === 6000; }, 30_000), JSON.stringify(await mapItems("ZZD-ENV-001")));
  await fillFrom(dep.page, cCode, "ZZD-ENV-001", cUb, [""]);
  await settle(dep.page);
  check("Borrar la ubicación libera el mapa sin tocar el stock", await waitFor(async () => (await mapItems("ZZD-ENV-001")).length === 0, 30_000) && (await ledger("ZZD-ENV-001")) === 6000);
  await fillFrom(dep.page, cCode, "ZZD-ENV-001", cUb, ["C03"]);
  await settle(dep.page);
  await waitFor(async () => (await mapItems("ZZD-ENV-001")).length === 1, 30_000);
  // Un ingreso con ubicación de un código NUEVO crea el material solo y va al mapa
  await ingresar(dg.page, "ZZD-AUTO-002", 800, 3, "D02");
  check("Ingreso de un código nuevo: crea el material (cliente, descripción, cantidad) y lo carga en el mapa", await waitFor(async () => (await activeMats("ZZD-AUTO-002")).length === 1 && (await mapItems("ZZD-AUTO-002"))[0]?.qty === 800 && (await mapItems("ZZD-AUTO-002"))[0]?.loc === "D02", 30_000));
  check("…y aparece en Inventario ME sin recargar", await waitFor(async () => (await hasQtyOnScreen(dep.page, "ZZD-AUTO-002", 800)) && (await hasQtyOnScreen(dg.page, "ZZD-AUTO-002", 800)), 90_000));
  // Eliminar el material (fila completa): sale su asignación del mapa y su stock queda en 0
  await clickCell(dep.page, cCode, "ZZD-ENV-001", cCode, null, false);
  await dep.page.locator('[data-testid$="-delete-rows"]').first().click(); await settle(dep.page);
  check("Eliminar el material: su asignación activa sale del mapa y el stock queda en 0 (historial intacto)", await waitFor(async () => (await mapItems("ZZD-ENV-001")).length === 0 && (await activeMats("ZZD-ENV-001")).length === 0 && (await ledger("ZZD-ENV-001")) === 0, 30_000), JSON.stringify(await mapItems("ZZD-ENV-001")));
  check("Los movimientos históricos del material siguen en la base", Number((await q("select count(*)::int n from inv_ajustes where payload->>'entityId' in (select id::text from inv_me_materials where payload->>'codigo'='ZZD-ENV-001')"))[0].n) >= 3);

  // === 8) CONCURRENCIA: ambos perfiles registran ingresos del mismo código a la vez + edición manual simultánea ===
  const N = 8;
  const jobs = [];
  for (let k = 0; k < N; k++) jobs.push(ingresar(k % 2 ? dep.page : dg.page, "ZZD-CON-001", 100 + k, 100 + k, "C02"));
  const rs = await Promise.all(jobs);
  const expected = Array.from({ length: N }, (_, k) => 100 + k).reduce((a, b) => a + b, 0);
  check(`${N} ingresos simultáneos desde ambos perfiles del MISMO código: todos registrados`, rs.every((r) => r.ok()), rs.map((r) => r.status()).join(","));
  check(`Stock = suma exacta (${expected}), un solo material, ningún ingreso perdido ni duplicado`, await waitFor(async () => (await ledger("ZZD-CON-001")) === expected && (await activeMats("ZZD-CON-001")).length === 1 && Number((await q("select count(*)::int n from inv_me_ingresos where payload->>'codigo'='ZZD-CON-001'"))[0].n) === N, 60_000), String(await ledger("ZZD-CON-001")));
  check("El mapa tiene el total (sin duplicar asignaciones)", await waitFor(async () => { const it = await mapItems("ZZD-CON-001"); return it.length === 1 && it[0].qty === expected; }, 60_000), JSON.stringify(await mapItems("ZZD-CON-001")));
  check("Ambas pantallas muestran el total sin recargar", await waitFor(async () => (await hasQtyOnScreen(dep.page, "ZZD-CON-001", expected)) && (await hasQtyOnScreen(dg.page, "ZZD-CON-001", expected)), 90_000));
  // edición manual a un valor final mientras entra otro ingreso: gana el orden de la base, nada se pierde
  const [, , ] = await Promise.all([fillFrom(dep.page, cCode, "ZZD-CON-001", cQty, ["1000"]), ingresar(dg.page, "ZZD-CON-001", 50, 200, "C02"), sleep(10)]);
  await settle(dep.page);
  const fin = await (async () => { await sleep(3000); return ledger("ZZD-CON-001"); })();
  // Regla del PR #329: un ajuste manual escrito sobre un número DESACTUALIZADO (entró un ingreso que la persona no vio) da CONFLICTO y no pisa el ingreso.
  // Resultados válidos: el manual gana (1.000), entra después (1.050) o el manual es rechazado con un 409 explícito y el ingreso se conserva (828 + 50 = 878).
  const manual409 = bad.filter((b) => /e2e-deposito@genus\.test 409/.test(b)).length;
  const okFin = fin === 1000 || fin === 1050 || (fin === expected + 50 && manual409 === 1);
  check("Edición manual + ingreso simultáneos: 1.000 (manual), 1.050 (ingreso después) o conflicto 409 explícito que conserva el ingreso (878); nunca otro valor ni un ingreso perdido", okFin, `stock=${fin} 409=${manual409}`);
  check("Sin colores de advertencia ni 5xx; el único 409 admitido es el del ajuste manual desactualizado", (await warnCells(dep.page)).length === 0 && (await warnCells(dg.page)).length === 0 && bad.length === manual409 && manual409 <= 1, bad.join(","));
  check("Sin stocks negativos nuevos", Number((await q("select count(*)::int n from inv_me_materials where (payload->>'stockActual')::numeric < 0 and payload->>'codigo' like 'ZZD-%'"))[0].n) === 0);
} catch (e) {
  check(`Excepción: ${String(e.message).slice(0, 300)}`, false);
  console.error(e);
} finally {
  await cleanupD().catch(() => undefined);
  await browser.close().catch(() => undefined);
  await pool.end().catch(() => undefined);
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} OK`);
process.exit(failed.length ? 1 : 0);
