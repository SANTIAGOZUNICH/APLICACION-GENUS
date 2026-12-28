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
const OUT = process.env.OUT ?? "/tmp/libertad-edicion";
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
const T = "2026-10-09T10:00:00.000Z";
const gridDump = (page) => page.evaluate((G) => [...document.querySelectorAll(`${G} .dsg-row:not(.dsg-row-header)`)].map((r) => [...r.querySelectorAll(".dsg-cell")].map((c) => (c.querySelector("input,textarea")?.value || c.innerText || "").trim())), GRID);
const warnCells = (page) => page.evaluate((G) => {
  const bad = [];
  for (const c of document.querySelectorAll(`${G} .dsg-cell`)) {
    const cs = getComputedStyle(c); const bg = cs.backgroundColor.match(/[\d.]+/g)?.map(Number) ?? [0, 0, 0, 0];
    const [r, g, b, a = 1] = bg; const strike = /line-through/.test(cs.textDecorationLine);
    const warm = a > 0.05 && r > 200 && b < 120 && (r - g > 25 || g > 150);
    const redish = a > 0.05 && r > 150 && g < 100 && b < 100;
    if (warm || redish || strike) bad.push((c.querySelector("input")?.value || c.innerText || "").slice(0, 20) + "|" + cs.backgroundColor);
  }
  return bad;
}, GRID);
const seen = new Set();
/** Muestrea la grilla mientras se edita: ninguna celda debe pintarse de rojo/naranja/amarillo ni tacharse. */
function sampler(page) { let on = true; const out = []; (async () => { while (on) { for (const w of await warnCells(page).catch(() => [])) out.push(w); await sleep(120); } })(); return { stop: () => { on = false; return out; } }; }
async function cleanupL() {
  await q("delete from inv_ajustes where payload->>'entityId' in (select id::text from inv_me_materials where payload->>'codigo' like 'ZZL-%' or payload->>'descripcion' like 'ZZL %')");
  for (const t of ["inv_me_ingresos", "inv_me_salidas"]) await q(`delete from ${t} where payload->>'codigo' like 'ZZL-%' or payload->>'descripcionInsumo' like 'ZZL %'`);
  await q("delete from inv_me_materials where payload->>'codigo' like 'ZZL-%' or payload->>'descripcion' like 'ZZL %'");
  await q("delete from inv_mp_ingresos where payload->>'remitoNro' like 'ZZL-RM%'");
  await q("delete from inv_mp_stock where payload->>'cliente' like 'ZZL CLI%'");
}

try {
  await cleanupL();
  const mp = await openAs(E2E_USERS.materiaPrima);
  const dep = await openAs(E2E_USERS.deposito);
  for (const s of [mp, dep]) s.page.on("response", async (r) => { if (r.request().method() === "PATCH" && r.url().includes("/api/v1/inventory/cells")) { try { const j = await r.json(); const bads = (j.results ?? []).filter((x) => x && x.ok === false); if (bads.length) console.log("[celda rechazada]", JSON.stringify(bads.slice(0, 3)), (JSON.parse(r.request().postData() || "{}").changes ?? []).slice(0, 2).map((c) => `${c.field}=${c.value}`).join(",")); } catch { /* */ } } });
  const post = (page, resource, action, payload) => page.request.post("/api/v1/inventory", { data: { resource, action, payload } });
  const ingresar = (code, qty, n) => post(dep.page, "me_ingresos", "upsert", { id: randomUUID(), fecha: "2026-11-05", proveedor: "ZZL Prov", cliente: "ZZL CLIENTE", remitoNro: `ZZL-R${n}`, codigo: code, descripcionInsumo: `ZZL Insumo ${code}`, bultos: 1, cantidad: qty, ubicacion: "" });
  for (const [i, c] of ["ZZL-A1", "ZZL-A2", "ZZL-A3", "ZZL-B1", "ZZL-B2", "ZZL-C1", "ZZL-D1"].entries()) if (!(await ingresar(c, 100, i + 1)).ok()) throw new Error(`seed ME ${c}`);
  const base = { proveedor: "ZZL PROV", ubicacion: "A1", estadoStock: "", diasAlVence: null, estadoVencimiento: "", productosAsociados: "", archived: false, createdBy: "mp@laboratoriogenus.com.ar", updatedBy: "mp@laboratoriogenus.com.ar", createdAt: T, updatedAt: T, origen: "manual", codigoPendiente: false };
  const lotIds = []; const ingIds = [];
  for (let i = 1; i <= 6; i++) { const id = randomUUID(); lotIds.push(id); await q("insert into inv_mp_stock (id, payload) values ($1,$2)", [id, { ...base, id, codigo: `ZZL-MP-${i}`, descripcion: `ZZL Glicerina ${i}`, cliente: `ZZL CLI ${i}`, cantidadKg: 10 * i, lote: `ZZL-L${i}`, vencimiento: "2027-05-31" }]); }
  for (let i = 1; i <= 4; i++) { const id = randomUUID(); ingIds.push(id); await q("insert into inv_mp_ingresos (id, payload) values ($1,$2)", [id, { id, fecha: "2026-09-01", ingresoNro: `MP-I-ZZL${i}`, proveedor: "ZZL PROV", cliente: `ZZL CLI ${i}`, remitoNro: `ZZL-RM${i}`, pccMeNro: "", codigo: `ZZL-MPI-${i}`, codigoPendiente: false, producto: "CREMA ZZL", descripcion: `ZZL Vaselina ${i}`, bultos: 1, cantidad: 5 * i, total: 5 * i, ubicacion: "B1", lote: `ZZL-IL${i}`, vencimiento: "2027-01-31", status: "PENDIENTE", createdBy: "mp@laboratoriogenus.com.ar", updatedBy: "mp@laboratoriogenus.com.ar", createdAt: T, updatedAt: T }]); }

  const idsOf = async (like) => (await q("select id from inv_me_materials where payload->>'codigo' like $1", [like])).map((r) => r.id);
  const meMatIds = await idsOf("ZZL-A%");
  const meIngIds = (await q("select id from inv_me_ingresos where payload->>'codigo' like 'ZZL-B%'")).map((r) => r.id);
  const tabs = {
    "Stock ME": { who: mp, open: async (s) => { await s.page.goto("/mi-trabajo"); await nav(s.page, "Inventario ME"); }, key: "código", wants: ["ZZL-A1", "ZZL-A2", "ZZL-A3"], del: "ZZL-C1" },
    "Ingresos ME": { who: mp, open: async (s) => { await s.page.goto("/mi-trabajo"); await nav(s.page, "Ingresos ME"); }, key: "código", wants: ["ZZL-B1", "ZZL-B2"], del: "ZZL-D1" },
    "Stock MP": { who: mp, open: async (s) => { await s.page.goto("/mi-trabajo"); await nav(s.page, "Stock"); }, key: "cliente", wants: ["ZZL CLI 1", "ZZL CLI 2", "ZZL CLI 3"], gone: "ZZL Glicerina 1", del: "ZZL CLI 6" },
    "Ingresos MP": { who: mp, open: async (s) => { await s.page.goto("/mi-trabajo"); await nav(s.page, "Ingresos MP"); }, key: "cliente", wants: ["ZZL CLI 1", "ZZL CLI 2"], del: "ZZL CLI 4" },
  };
  const blank = (o, fields) => fields.filter((f) => !(o?.[f] == null || o[f] === "" || o[f] === 0));
  const dbState = {
    "Stock ME": async () => (await q("select payload from inv_me_materials where payload->>'descripcion' like 'ZZL Insumo ZZL-A%' or payload->>'codigo' like 'ZZL-A%'")),
  };
  for (const [name, t] of Object.entries(tabs)) {
    const s = t.who;
    await t.open(s);
    await s.page.locator(`${GRID} .dsg-container`).first().waitFor({ timeout: 120_000 }); await sleep(1800);
    const kc = await colIdx(s.page, t.key); const nCols = Object.keys(await colMap(s.page)).length;
    // 1) Borrar TODAS las celdas de varias filas (cada columna, sin Enter): ninguna celda se pinta de advertencia y nada es rechazado.
    const smp = sampler(s.page);
    const before = bad.length;
    for (const w of t.wants) {
      // Selección real de TODA la fila (Shift + flechas) y Supr: un solo borrado múltiple, como en Excel.
      await clickCell(s.page, kc, w, 0, null, false);
      for (let i = 0; i < nCols - 1; i++) await s.page.keyboard.press("Shift+ArrowRight");
      await s.page.keyboard.press("Delete");
      await sleep(400);
    }
    await settle(s.page);
    const warns = smp.stop();
    check(`${name}: se borraron todas las celdas de ${t.wants.length} filas sin errores de guardado`, bad.length === before, bad.slice(before).join(","));
    check(`${name}: ninguna celda en rojo/naranja/amarillo ni tachada durante y después de borrar/guardar`, warns.length === 0 && (await warnCells(s.page)).length === 0, JSON.stringify([...new Set(warns)].slice(0, 4)));
    const txt = await s.page.evaluate(() => document.body.innerText);
    check(`${name}: sin carteles de «borrador», «incompleto» ni advertencias permanentes`, !/borrador|incomplet[ao]s?\b.*(falta|complet)|falta(n)? (el |la |los |las )?(código|dato)/i.test(txt));
  }
  // Verificación en PostgreSQL de lo borrado
  const remain = (rows, fields) => rows.map((r) => fields.filter((f) => !(r.payload[f] == null || r.payload[f] === "" || r.payload[f] === 0)).join("+") || "OK");
  const meMats = await q("select payload from inv_me_materials where id = any($1::uuid[])", [meMatIds]);
  const rm = remain(meMats, ["codigo", "descripcion", "cliente", "producto", "ubicacion"]);
  check("PostgreSQL · Stock ME: las 3 filas borradas quedaron en blanco y siguen existiendo", meMats.length === 3 && rm.every((x) => x === "OK"), rm.join(" | "));
  check("PostgreSQL · Stock ME: el historial (ingresos de A1..A3) sigue intacto", Number((await q("select count(*)::int n from inv_me_ingresos where payload->>'descripcionInsumo' like 'ZZL Insumo ZZL-A%'"))[0].n) === 3);
  const mpRows = await q("select id, payload from inv_mp_stock where id = any($1::uuid[]) order by payload->>'lote'", [lotIds]);
  const rmp = remain(mpRows.slice(0, 3), ["codigo", "descripcion", "cliente", "proveedor", "ubicacion", "lote"]);
  check("PostgreSQL · Stock MP: 3 filas con todo vaciado y las 6 siguen existiendo", mpRows.length === 6 && rmp.every((x) => x === "OK"), rmp.join(" | "));
  const mpIng = await q("select id, payload from inv_mp_ingresos where id = any($1::uuid[]) order by payload->>'ingresoNro'", [ingIds]);
  const rmi = remain(mpIng.slice(0, 2), ["proveedor", "cliente", "remitoNro", "descripcion", "lote", "ubicacion"]);
  check("PostgreSQL · Ingresos MP: 2 filas con todo vaciado y las 4 siguen existiendo", mpIng.length === 4 && rmi.every((x) => x === "OK"), rmi.join(" | "));
  const ingRows = await q("select payload from inv_me_ingresos where id = any($1::uuid[])", [meIngIds]);
  const rig = remain(ingRows, ["proveedor", "cliente", "remitoNro", "codigo", "descripcionInsumo", "ubicacion", "bultos", "cantidad"]);
  check("PostgreSQL · Ingresos ME: 2 filas con todo vaciado (siguen existiendo)", ingRows.length === 2 && rig.every((x) => x === "OK"), rig.join(" | "));

  // 2) Recarga: lo vaciado persiste y no reaparece nada
  for (const [name, t] of Object.entries(tabs)) {
    await t.who.page.reload(); await t.open(t.who);
    await t.who.page.locator(`${GRID} .dsg-container`).first().waitFor({ timeout: 120_000 }); await sleep(1500);
    const rows = await gridDump(t.who.page);
    const first = t.gone ?? t.wants[0];
    check(`${name}: tras recargar, lo borrado sigue vacío`, !rows.some((r) => r.includes(first)), JSON.stringify(rows.filter((r) => r.includes(first)).slice(0, 2)));
    check(`${name}: tras recargar, sin colores de advertencia`, (await warnCells(t.who.page)).length === 0);
  }

  // 3) Borrar filas completas (selección real + botón de la planilla) y deshacer
  for (const [name, t] of Object.entries(tabs)) {
    await t.open(t.who);
    await t.who.page.locator(`${GRID} .dsg-container`).first().waitFor({ timeout: 120_000 }); await sleep(1500);
    const kc = await colIdx(t.who.page, t.key);
    await clickCell(t.who.page, kc, t.del, kc, null, false);
    const del = t.who.page.locator('[data-testid$="-delete-rows"]').first();
    if (!(await del.isVisible().catch(() => false))) { check(`${name}: botón eliminar filas disponible`, false); continue; }
    await del.click(); await settle(t.who.page);
    const gone = await waitFor(async () => !(await gridDump(t.who.page)).some((r) => r.includes(t.del)), 30_000);
    check(`${name}: eliminar una fila completa la quita de la planilla`, gone);
    check(`${name}: sin colores de advertencia tras eliminar`, (await warnCells(t.who.page)).length === 0);
  }
  check("Ninguna respuesta de guardado fuera de 200 en toda la sesión", bad.length === 0, bad.join(","));
} catch (e) {
  check(`Excepción: ${e.message}`, false);
  console.error(e);
} finally {
  await cleanupL().catch(() => undefined);
  await browser.close().catch(() => undefined);
  await pool.end().catch(() => undefined);
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} OK`);
process.exit(failed.length ? 1 : 0);
