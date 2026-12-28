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
const OUT = process.env.OUT ?? "/tmp/me-reinicio";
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

import { readFileSync } from "node:fs";
const RID = "me-reinicio-20261228";
const SQL = readFileSync("drizzle/0109_me_reinicio_inventario.sql", "utf8").split("--> statement-breakpoint");
const mapItems = async (code) => q("select i.quantity::float8 qty, u.code loc from deposito_ubicacion_items i join deposito_ubicaciones u on u.id = i.location_id where i.codigo = $1 order by u.code", [code]);
const activeMats = async () => Number((await q("select count(*)::int n from inv_me_materials where coalesce((payload->>'archived')::boolean,false)=false and coalesce(payload->>'codigo','') <> ''"))[0].n);

const _unusedActiveCol = (page) => page.evaluate((G) => { const a = document.querySelector(`${G} .dsg-active-cell`); if (!a) return null; const r = a.getBoundingClientRect(); const c = [...document.querySelectorAll(`${G} .dsg-cell`)].find((x) => { const b = x.getBoundingClientRect(); return Math.abs(b.left - r.left) < 3 && Math.abs(b.top - r.top) < 3; }); const m = /genus-col-(\d+)/.exec(c?.className || ""); return m ? Number(m[1]) : null; }, GRID);
/** Activa la fila por su código y se mueve con ArrowRight hasta la columna pedida (la grilla desplaza sola); escribe o borra ahí y confirma con Tab (sin Enter). */
async function typeAtCol(page, keyCol, want, targetCol, text) {
  await clickCell(page, keyCol, want, keyCol, null, false);
  for (let i = 0; i < targetCol - keyCol; i++) { await page.keyboard.press("ArrowRight"); await sleep(120); }
  await sleep(300);
  if (text === "") await page.keyboard.press("Delete"); else await page.keyboard.type(text);
  await page.keyboard.press("Tab");
}
async function cleanupR() {
  await q("delete from deposito_ingreso_ubicacion where ingreso_id in (select id::text from inv_me_ingresos where payload->>'codigo' like 'ZZR-%')").catch(() => undefined);
  await q("delete from deposito_ubicacion_items where codigo like 'ZZR-%'").catch(() => undefined);
  for (const r of await q("select id from operational_orders where product = $1", [PRODUCT])) {
    await q("delete from inv_me_salidas where payload->>'oaId' = $1", [r.id]);
    await q("delete from order_audit_events where order_id = $1", [r.id]);
    await q("delete from order_versions where order_id = $1", [r.id]);
  }
  await q("delete from operational_orders where product = $1", [PRODUCT]);
  await q("delete from inv_ajustes where payload->>'entityId' in (select id::text from inv_me_materials where payload->>'codigo' like 'ZZR-%' or payload->>'descripcion' like 'ZZR %')");
  for (const t of ["inv_me_ingresos", "inv_me_salidas"]) await q(`delete from ${t} where payload->>'codigo' like 'ZZR-%'`);
  await q("delete from inv_me_materials where payload->>'codigo' like 'ZZR-%' or payload->>'descripcion' like 'ZZR %'");
}
const gridDump = (page) => page.evaluate((G) => [...document.querySelectorAll(`${G} .dsg-row:not(.dsg-row-header)`)].map((r) => [...r.querySelectorAll(".dsg-cell")].map((c) => (c.querySelector("input,textarea")?.value || c.innerText || "").trim())), GRID);
/** Celdas de la grilla con color de advertencia (rojo/naranja/amarillo) o tachado: no debe haber ninguna por datos vacíos o incompletos. */
const warnCells = (page) => page.evaluate((G) => {
  const bad = [];
  for (const c of document.querySelectorAll(`${G} .dsg-cell`)) {
    const cs = getComputedStyle(c); const bg = cs.backgroundColor.match(/[\d.]+/g)?.map(Number) ?? [0, 0, 0, 0];
    const [r, g, b, a = 1] = bg; const strike = /line-through/.test(cs.textDecorationLine);
    const warm = a > 0.05 && r > 200 && b < 120 && (r - g > 25 || g > 150); // rojo / naranja / amarillo saturados
    const redish = a > 0.05 && r > 150 && g < 100 && b < 100;
    if (warm || redish || strike) bad.push((c.querySelector("input")?.value || c.innerText || "").slice(0, 20) + "|" + cs.backgroundColor);
  }
  return bad;
}, GRID);

try {
  await cleanupR();
  const dep = await openAs(E2E_USERS.deposito);
  const dg = await openAs(E2E_USERS.materiaPrima);
  const post = (page, resource, action, payload) => page.request.post("/api/v1/inventory", { data: { resource, action, payload } });
  const ingresar = (page, code, qty, n, ubicacion = "") => post(page, "me_ingresos", "upsert", { id: crypto.randomUUID(), fecha: "2026-11-05", proveedor: "Prov", cliente: CLI, remitoNro: `ZR-R${n}`, codigo: code, descripcionInsumo: `ZZR Insumo ${code}`, bultos: 1, cantidad: qty, ubicacion });
  const mpBefore = Number((await q("select count(*)::int n from inv_mp_stock"))[0].n);
  const locs = Number((await q("select count(*)::int n from deposito_ubicaciones"))[0].n);

  // === 0) Datos de partida con historial real ===
  check("Ingreso ENV 5.000 en B02 (Ingresos ME)", (await ingresar(dep.page, "ZZR-ENV-001", 5000, 1, "B02")).ok());
  check("Ingreso TAP 3.000 en A05", (await ingresar(dg.page, "ZZR-TAP-001", 3000, 2, "A05")).ok());
  await post(dep.page, "me_salidas", "upsert", { codigo: "ZZR-ENV-001", cantidad: 500, bultos: 1, cliente: CLI, descripcion: "x", descuentaStock: true, motivoSalida: "DESCARTE" });
  check("Antes del reinicio: ENV 4.500 y mapa B02 4.500", (await stockDb("ZZR-ENV-001")) === 4500 && (await waitFor(async () => (await mapItems("ZZR-ENV-001"))[0]?.qty === 4500)));
  await openInv(dep); await openInv(dg);
  const oldId = (await matOf("ZZR-ENV-001")).id;

  // === 1) REINICIO (el SQL real de la migración) con las dos planillas abiertas ===
  await q("delete from inv_me_reinicios where id = $1", [RID]);
  for (const stmt of SQL) await q(stmt);
  check("PostgreSQL: Inventario ME sin materiales activos con código", (await activeMats()) === 0);
  check("PostgreSQL: ningún renglón de ME en el mapa y las 36 posiciones intactas", Number((await q("select count(*)::int n from deposito_ubicacion_items where me_material_id is not null or codigo is not null"))[0].n) === 0 && Number((await q("select count(*)::int n from deposito_ubicaciones"))[0].n) === locs && locs === 36);
  check("PostgreSQL: stock ME en 0 y el historial de ingresos/egresos sigue ahí", (await q("select 1 from inv_me_ingresos where payload->>'codigo'='ZZR-ENV-001'")).length === 1 && (await q("select 1 from inv_me_salidas where payload->>'codigo'='ZZR-ENV-001'")).length === 1);
  check("Stock MP intacto", Number((await q("select count(*)::int n from inv_mp_stock"))[0].n) === mpBefore);
  const resumen = (await q("select summary from inv_me_reinicios where id = $1", [RID]))[0]?.summary;
  check("Reinicio auditado: resumen + respaldo recuperable en la base", Boolean(resumen) && resumen.materiales >= 2 && Number((await q("select jsonb_array_length(snapshot->'mapaItems') n from inv_me_reinicios where id=$1", [RID]))[0].n) >= 2, JSON.stringify(resumen));
  await dep.page.reload(); await openInv(dep);
  const cCode = await colIdx(dep.page, "código"); const cCli = await colIdx(dep.page, "cliente"); const cIns = await colIdx(dep.page, "insumo"); const cQty = await colIdx(dep.page, "cantidad total"); const cUb = await colIdx(dep.page, "ubicación");
  const rowsAfter = await gridDump(dep.page);
  check("Inventario ME vacío en pantalla: sólo filas en blanco listas para escribir", rowsAfter.length >= 5 && rowsAfter.every((r) => r.every((c) => !/ZZR|5\.?000|4\.?500|3\.?000/.test(c))), `${rowsAfter.length} filas`);
  // La planilla de Depósito General (abierta antes del reinicio) se actualiza sola.
  check("Depósito General (abierto antes) se actualiza solo a vacío", await waitFor(async () => !(await gridDump(dg.page)).some((r) => r.some((c) => /ZZR/.test(c))), 90_000));
  await dg.page.reload(); await openInv(dg);
  check("Sin colores de advertencia en la planilla recién vaciada", (await warnCells(dep.page)).length === 0, JSON.stringify(await warnCells(dep.page)));

  // === 2) Nuevo ingreso: crea/suma SOLO lo nuevo, sin recargar la página ===
  const n1 = await ingresar(dep.page, "ZZR-ENV-001", 3000, 3, "B02");
  check("Ingreso nuevo de ENV 3.000: se registra", n1.ok());
  check("Inventario ME (abierto, sin recargar) muestra ENV 3.000 — no 8.000 ni 7.500", await waitFor(async () => (await gridDump(dep.page)).some((r) => r.includes("ZZR-ENV-001") && r.some((c) => /^3\.?000/.test(c))), 90_000), JSON.stringify((await gridDump(dep.page)).filter((r) => r.includes("ZZR-ENV-001"))));
  const mAct = await q("select id from inv_me_materials where payload->>'codigo'='ZZR-ENV-001' and coalesce((payload->>'archived')::boolean,false)=false");
  check("Material reactivado con su id original y sin duplicados", mAct.length === 1 && mAct[0].id === oldId, `${mAct.length}`);
  const ledgerStock = async (code) => Number((await q(`select (select coalesce(sum((payload->>'total')::numeric),0) from inv_me_ingresos where payload->>'codigo'=$1 and coalesce(payload->>'preReinicio','')='' and coalesce((payload->>'anulado')::boolean,false)=false) - (select coalesce(sum(coalesce((payload->>'total')::numeric,(payload->>'cantidad')::numeric)),0) from inv_me_salidas where payload->>'codigo'=$1 and coalesce(payload->>'preReinicio','')='' and coalesce((payload->>'reverted')::boolean,false)=false and (payload->>'origen'='OA' or coalesce((payload->>'descuentaStock')::boolean,false))) + (select coalesce(sum((a.payload->>'diferencia')::numeric),0) from inv_ajustes a join inv_me_materials m on m.id::text=a.payload->>'entityId' where m.payload->>'codigo'=$1 and coalesce(a.payload->>'preReinicio','')='') s`, [code]))[0].s);
  check("PostgreSQL (ledger sin movimientos previos al reinicio): ENV = 3.000", (await ledgerStock("ZZR-ENV-001")) === 3000);
  check("El mapa muestra ENV 3.000 en B02 automáticamente", await waitFor(async () => { const it = await mapItems("ZZR-ENV-001"); return it.length === 1 && it[0].loc === "B02" && it[0].qty === 3000; }, 30_000), JSON.stringify(await mapItems("ZZR-ENV-001")));
  // Segundo ingreso del mismo código: se SUMA (no duplica el material ni la cantidad)
  await ingresar(dg.page, "ZZR-ENV-001", 1000, 4, "B02");
  check("Otro ingreso del mismo código suma 1.000 (4.000) sin duplicar", await waitFor(async () => (await ledgerStock("ZZR-ENV-001")) === 4000 && (await mapItems("ZZR-ENV-001"))[0]?.qty === 4000, 30_000) && (await q("select 1 from inv_me_materials where payload->>'codigo'='ZZR-ENV-001' and coalesce((payload->>'archived')::boolean,false)=false")).length === 1);
  // Ingreso incompleto (sin cantidad): se guarda y NO genera stock
  const inc = await post(dep.page, "me_ingresos", "upsert", { id: crypto.randomUUID(), fecha: "2026-11-06", proveedor: "", cliente: CLI, remitoNro: "ZR-R9", codigo: "ZZR-INC-001", descripcionInsumo: "ZZR incompleto", bultos: null, cantidad: null, ubicacion: "E02" });
  check("Ingreso incompleto (sin cantidad) se guarda sin generar stock ni ocupar el mapa", inc.ok() && (await ledgerStock("ZZR-INC-001")) === 0 && (await mapItems("ZZR-INC-001")).length === 0, String(inc.status()));
  // Descuento por egreso manual
  await post(dep.page, "me_salidas", "upsert", { codigo: "ZZR-ENV-001", cantidad: 1500, bultos: 1, cliente: CLI, descripcion: "x", descuentaStock: true, motivoSalida: "DESCARTE" });
  check("Egreso 1.500 descuenta: 2.500 y el mapa también", await waitFor(async () => (await ledgerStock("ZZR-ENV-001")) === 2500 && (await mapItems("ZZR-ENV-001"))[0]?.qty === 2500, 30_000));
  // OA
  const m = await matOf("ZZR-ENV-001");
  const oaRes = await dg.page.request.post("/api/v1/orders", { data: { type: "OA", fromScratch: true, product: PRODUCT, code: "PT-RE", client: CLI, lot: "L-RE", assignedSector: "ENVASADO_MASIVO" } });
  const env = await openAs(E2E_USERS.envasado);
  const oa2 = await env.page.request.post("/api/v1/orders", { data: { type: "OA", fromScratch: true, product: PRODUCT, code: "PT-RE2", client: CLI, lot: "L-RE2", assignedSector: "ENVASADO_MASIVO" } });
  const oa = (await oa2.json()).order; const fd = oa.formData;
  fd.materials = [{ id: "ln1", nro: 1, codigo: "ZZR-ENV-001", nombreInsumo: "Insumo", recibidos: "", desechados: "", usados: "1000", fecha: "", responsable: "", materialId: m.id, cliente: CLI, unidad: "u" }];
  await env.page.request.patch(`/api/v1/orders/${oa.id}`, { data: { expectedVersion: oa.version, formData: fd } });
  const dv = await env.page.request.post(`/api/v1/orders/${oa.id}/deliver`, { data: { confirm: true, allowIncomplete: true } });
  check("Consumo de OA 1.000 descuenta → 1.500 (sin negativos)", dv.ok() && (await waitFor(async () => (await ledgerStock("ZZR-ENV-001")) === 1500, 30_000)), String(dv.status()));
  void oaRes;

  // === 3) Alta MANUAL en Inventario ME, en cualquier orden (casos B y C) ===
  await dep.page.reload(); await openInv(dep);
  // B) código → cantidad → ubicación
  await fillFrom(dep.page, cCode, "", cCode, ["ZZR-TAP-001", null, null, null, null, null, null], { other: cIns });
  check("Código escrito en fila en blanco: fila creada", await waitFor(async () => Boolean(await matOf("ZZR-TAP-001")), 30_000));
  await fillFrom(dep.page, cCode, "ZZR-TAP-001", cQty, ["3000", "A05"]);
  await settle(dep.page);
  check("B) Manual TAP-001 3.000 en A05: stock 3.000 y mapa A05 3.000", (await ledgerStock("ZZR-TAP-001")) === 3000 && (await waitFor(async () => { const it = await mapItems("ZZR-TAP-001"); return it.length === 1 && it[0].loc === "A05" && it[0].qty === 3000; }, 30_000)), JSON.stringify(await mapItems("ZZR-TAP-001")));
  // C) primero ubicación, después cantidad, al final el código
  await fillFrom(dep.page, cUb, "", cUb, ["B03"], { other: cCode });
  await settle(dep.page);
  check("C) Fila incompleta (solo B03) queda guardada", (await q("select 1 from inv_me_materials where payload->>'ubicacion'='B03' and coalesce(payload->>'codigo','')=''")).length >= 1);
  await fillFrom(dep.page, cUb, "B03", cQty, ["700"]);
  await settle(dep.page);
  check("C) …con cantidad y sin código: nada en el mapa todavía", (await q("select 1 from deposito_ubicacion_items i join deposito_ubicaciones u on u.id=i.location_id where u.code='B03' and i.quantity=700")).length === 0);
  await fillFrom(dep.page, cUb, "B03", cCode, ["ZZR-CCC-001"]);
  await settle(dep.page);
  check("C) Al completar el código: inventario 700 y mapa B03 700", (await ledgerStock("ZZR-CCC-001")) === 700 && (await waitFor(async () => { const it = await mapItems("ZZR-CCC-001"); return it.length === 1 && it[0].loc === "B03" && it[0].qty === 700; }, 30_000)), JSON.stringify(await mapItems("ZZR-CCC-001")));
  // D) borrar ubicación: sale del mapa, el stock no cambia
  await fillFrom(dep.page, cCode, "ZZR-TAP-001", cUb, [""]);
  await settle(dep.page);
  check("D) Borrar la ubicación: sale del mapa y el stock sigue en 3.000", (await waitFor(async () => (await mapItems("ZZR-TAP-001")).length === 0, 30_000)) && (await ledgerStock("ZZR-TAP-001")) === 3000);
  // E) cambiar ubicación B02 → C03 (táctil en tablet desde Depósito General)
  const tb = await openAs(E2E_USERS.materiaPrima, "tablet");
  await openInv(tb);
  await fillFrom(tb.page, cCode, "ZZR-ENV-001", cUb, ["C03"], { tablet: true });
  await settle(tb.page);
  check("E) B02 → C03 (táctil): se libera B02, aparece en C03 y no se duplica el stock", await waitFor(async () => { const it = await mapItems("ZZR-ENV-001"); return it.length === 1 && it[0].loc === "C03" && it[0].qty === 1500; }, 30_000) && (await ledgerStock("ZZR-ENV-001")) === 1500, JSON.stringify(await mapItems("ZZR-ENV-001")));
  // Ingresos ME: ubicación escrita en la planilla de ingresos se refleja en el mapa
  const ii = await ingresar(dep.page, "ZZR-ING-001", 100, 5, "");
  check("Ingreso ZZR-ING-001 (sin ubicación) registrado", ii.ok() && (await q("select 1 from inv_me_ingresos where payload->>'codigo'='ZZR-ING-001'")).length === 1, String(ii.status()));
  const dp2 = await openAs(E2E_USERS.deposito);
  await dp2.page.goto("/mi-trabajo"); await nav(dp2.page, "Ingresos ME");
  await dp2.page.locator(`${GRID} .dsg-container`).first().waitFor({ timeout: 120_000 }); await sleep(1500);
  const iCode = await colIdx(dp2.page, "código"); const iUb = await colIdx(dp2.page, "ubicación");
  try { await typeAtCol(dp2.page, iCode, "ZZR-ING-001", iUb, "D02"); } catch (e) { const api = await (await dp2.page.request.get("/api/v1/inventory?resource=me_ingresos")).json(); console.log("[diag api]", api.data?.length, JSON.stringify((api.data ?? []).slice(0, 4).map((r) => [r.codigo, r.fecha, r.ubicacion]))); const bx = await dp2.page.locator(`${GRID} .dsg-container`).first().boundingBox(); await dp2.page.mouse.move(bx.x + bx.width / 2, bx.y + bx.height / 2); await dp2.page.mouse.wheel(0, -90000); await sleep(900); console.log("[diag top]", JSON.stringify((await gridDump(dp2.page)).slice(0, 6)));
    console.log("[diag ingresos]", JSON.stringify((await gridDump(dp2.page)).filter((r) => r.some((c) => /ZZR/.test(c))).slice(0, 6)), (await gridDump(dp2.page)).length, JSON.stringify(await colMap(dp2.page))); throw e; }
  await settle(dp2.page);
  check("Ubicación escrita en Ingresos ME → mapa D02 con 100", await waitFor(async () => { const it = await mapItems("ZZR-ING-001"); return it.length === 1 && it[0].loc === "D02" && it[0].qty === 100; }, 30_000), JSON.stringify(await mapItems("ZZR-ING-001")) + " | ingreso en DB: " + JSON.stringify((await q("select payload->>'ubicacion' u, payload->>'unidad' un, payload->>'materialId' m from inv_me_ingresos where payload->>'codigo'='ZZR-ING-001'"))[0]) + " | mat: " + JSON.stringify((await q("select payload->>'ubicacion' u, payload->>'archived' a from inv_me_materials where payload->>'codigo'='ZZR-ING-001'"))));
  void ii;
  // D) en Ingresos ME: borrar la ubicación saca el material del mapa y no cambia su stock
  try { await typeAtCol(dp2.page, iCode, "ZZR-ING-001", iUb, ""); } catch (e) { console.log("[diag borrar ubic ingresos]", e.message); }
  await settle(dp2.page);
  check("D) Borrar la ubicación en Ingresos ME: sale del mapa y el stock sigue en 100", (await waitFor(async () => (await mapItems("ZZR-ING-001")).length === 0, 30_000)) && (await ledgerStock("ZZR-ING-001")) === 100);

  // === 4) Edición simultánea desde ambos perfiles en filas distintas ===
  await dep.page.reload(); await openInv(dep); await dg.page.reload(); await openInv(dg);
  await Promise.all([
    fillFrom(dep.page, cCode, "ZZR-TAP-001", cCli, ["CLI TAP", null, "ZZR INS TAP"]),
    fillFrom(dg.page, cCode, "ZZR-CCC-001", cCli, ["CLI CCC", null, "ZZR INS CCC"]),
  ]);
  await settle(dep.page); await settle(dg.page);
  check("Edición simultánea de ambos perfiles: ambas se guardan, sin pisarse", (await field("ZZR-TAP-001", "cliente")) === "CLI TAP" && (await field("ZZR-CCC-001", "cliente")) === "CLI CCC" && (await ledgerStock("ZZR-TAP-001")) === 3000 && (await ledgerStock("ZZR-CCC-001")) === 700);
  // Ingreso automático MIENTRAS se edita el inventario: no se pierde ni se pisa
  const editing = fillFrom(dep.page, cCode, "ZZR-TAP-001", cQty, ["3500"]);
  const auto = ingresar(dg.page, "ZZR-ENV-001", 200, 6, "C03");
  await Promise.all([editing, auto]);
  await settle(dep.page);
  check("Ingreso automático concurrente con una edición: ambos se aplican (TAP 3.500, ENV 1.700)", await waitFor(async () => (await ledgerStock("ZZR-TAP-001")) === 3500 && (await ledgerStock("ZZR-ENV-001")) === 1700, 30_000), `${await ledgerStock("ZZR-TAP-001")} / ${await ledgerStock("ZZR-ENV-001")}`);
  check("Sin colores de advertencia tras editar/ubicar", (await warnCells(dep.page)).length === 0, JSON.stringify(await warnCells(dep.page)));
  check("Sin conflictos 409 ni errores 5xx", bad.length === 0, bad.join(","));
  check("Sin stocks negativos nuevos", Number((await q("select count(*)::int n from inv_me_materials where (payload->>'stockActual')::numeric < 0 and payload->>'codigo' like 'ZZR-%'"))[0].n) === 0);
} catch (e) {
  check(`Excepción: ${e.message}`, false);
  console.error(e);
} finally {
  await cleanupR().catch(() => undefined);
  await browser.close().catch(() => undefined);
  await pool.end().catch(() => undefined);
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} OK`);
process.exit(failed.length ? 1 : 0);
