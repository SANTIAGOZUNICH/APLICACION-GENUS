// E2E de CIRCUITO INTEGRADO (Chromium, build de producción, base DESCARTABLE): ingreso automático → Inventario ME → ajuste manual → pegar desde Excel → mapa → consumo por OA → cantidades,
// con control de pérdida/duplicación, stock involuntario, orden, filas vacías intercaladas y alternancia Lista/Planilla. Nunca usa datos reales: todo con prefijo ZZC-.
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
const OUT = process.env.OUT ?? "/tmp/circuito-integrado";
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
async function cleanupC() {
  await q("delete from deposito_ingreso_ubicacion where codigo like 'ZZC-%' or ingreso_id in (select id::text from inv_me_ingresos where payload->>'codigo' like 'ZZC-%')").catch(() => undefined);
  await q("delete from deposito_ubicacion_items where codigo like 'ZZC-%'").catch(() => undefined);
  for (const r of await q("select id from operational_orders where product = 'CREMA ZZC'")) { await q("delete from inv_me_salidas where payload->>'oaId' = $1", [r.id]); await q("delete from order_audit_events where order_id = $1", [r.id]); await q("delete from order_versions where order_id = $1", [r.id]); }
  await q("delete from operational_orders where product = 'CREMA ZZC'");
  await q("delete from inv_ajustes where payload->>'entityId' in (select id::text from inv_me_materials where payload->>'codigo' like 'ZZC-%' or payload->>'descripcion' like 'ZZC %')");
  for (const t of ["inv_me_ingresos", "inv_me_salidas"]) await q(`delete from ${t} where payload->>'codigo' like 'ZZC-%'`);
  await q("delete from inv_me_materials where payload->>'codigo' like 'ZZC-%' or payload->>'descripcion' like 'ZZC %'");
}
const stockCol = async (code) => Number((await q("select (payload->>'stockActual')::float s from inv_me_materials where payload->>'codigo'=$1 and coalesce((payload->>'archived')::boolean,false)=false", [code]))[0]?.s ?? NaN);
async function pasteImport(s, tsv) {
  await s.page.getByTestId("me-inventario-paste-open").click();
  const dlg = s.page.getByRole("dialog");
  await dlg.waitFor({ timeout: 30_000 });
  await dlg.locator("textarea").first().fill(tsv);
  const btn = dlg.getByRole("button", { name: /^Importar \d+/ });
  await btn.waitFor({ timeout: 120_000 });
  await btn.click();
  await dlg.waitFor({ state: "hidden", timeout: 300_000 });
}
/** Orden real EN PANTALLA (por número de fila de la grilla, ventana alta): código||descripción, "·" = fila en blanco. */
async function screenOrder(page, cCode, cDesc) {
  const vp = page.viewportSize();
  await page.setViewportSize({ width: vp.width, height: 6000 });
  try {
    let last = ""; let out = [];
    for (let i = 0; i < 40; i++) {
      await sleep(300);
      out = await page.evaluate(([G, cCode, cDesc]) => { const m = new Map(); const txt = (r, c) => { const e = r.querySelector(`.genus-col-${c}`); return (e?.querySelector("input,textarea")?.value || e?.innerText || "").trim(); };
        for (const row of document.querySelectorAll(`${G} .dsg-row:not(.dsg-row-header)`)) { const n = Number((row.querySelector(".dsg-cell-gutter")?.textContent ?? "").trim()); if (Number.isFinite(n) && n > 0) m.set(n, txt(row, cCode) || txt(row, cDesc) || "·"); }
        const max = Math.max(0, ...m.keys()); return Array.from({ length: max }, (_, k) => m.get(k + 1) ?? "?"); }, [GRID, cCode, cDesc]);
      const sig = out.join("|"); if (sig === last && out.length) break; last = sig;
    }
    return out;
  } finally { await page.setViewportSize(vp); await sleep(500); }
}
const dbOrderC = async () => (await q("select coalesce(nullif(payload->>'codigo',''), payload->>'descripcion') c from inv_me_materials where (payload->>'codigo' like 'ZZC-%' or payload->>'descripcion' like 'ZZC %') and coalesce((payload->>'archived')::boolean,false)=false order by load_seq")).map((r) => r.c);
const snapshot = async () => (await q("select coalesce(nullif(payload->>'codigo',''), payload->>'descripcion') c, payload->>'stockActual' s, load_seq::text l from inv_me_materials where (payload->>'codigo' like 'ZZC-%' or payload->>'descripcion' like 'ZZC %') and coalesce((payload->>'archived')::boolean,false)=false order by load_seq")).map((r) => `${r.c}=${r.s}@${r.l}`).join(";");
const realSnap = async () => JSON.stringify((await q("select count(*)::int n, coalesce(sum((payload->>'stockActual')::numeric),0)::text s from inv_me_materials where (coalesce(payload->>'codigo','') <> '' or coalesce(payload->>'descripcion','') <> '') and not (coalesce(payload->>'codigo','') like 'ZZC-%' or coalesce(payload->>'descripcion','') like 'ZZC %')"))[0]);
const stockOfKey = async (c) => c.startsWith("ZZC-") ? await stockCol(c) : Number((await q("select (payload->>'stockActual')::float s from inv_me_materials where payload->>'descripcion'=$1 and coalesce((payload->>'archived')::boolean,false)=false", [c]))[0]?.s);
let dep, dg, env;
try {
  await cleanupC();
  const realBefore = await realSnap();
  dep = await openAs(E2E_USERS.deposito);
  dg = await openAs(E2E_USERS.materiaPrima, "tablet");
  env = await openAs(E2E_USERS.envasado);
  const post = (page, resource, action, payload) => page.request.post("/api/v1/inventory", { data: { resource, action, payload } });
  const ingresar = (page, code, qty, n, ubicacion = "") => post(page, "me_ingresos", "upsert", { id: randomUUID(), fecha: "2026-12-10", proveedor: "Prov", cliente: "CLI C", remitoNro: `ZC-R${n}`, codigo: code, descripcionInsumo: "ZZC envase", bultos: 1, cantidad: qty, ubicacion });
  await openInv(dep); await openInv(dg);
  const cCode = await colIdx(dep.page, "código"); const cIns = await colIdx(dep.page, "insumo"); const cQty = await colIdx(dep.page, "cantidad total");
  const bothSee = async (code, qty) => (await hasQtyOnScreen(dep.page, code, qty)) && (await hasQtyOnScreen(dg.page, code, qty));

  // 1) INGRESO AUTOMÁTICO
  const i1 = await ingresar(dg.page, "ZZC-A", 2000, 1, "A07");
  check("1. Ingreso automático 2.000 registrado", i1.ok(), String(i1.status()));
  check("1. Inventario ME crea ZZC-A con 2.000 (un solo material) en ambos perfiles, sin recargar", await waitFor(async () => (await activeMats("ZZC-A")).length === 1 && (await ledger("ZZC-A")) === 2000 && (await bothSee("ZZC-A", 2000)), 90_000));
  check("1. Mapa A07 = 2.000", await waitFor(async () => { const it = await mapItems("ZZC-A"); return it.length === 1 && it[0].qty === 2000; }, 30_000), JSON.stringify(await mapItems("ZZC-A")));

  // 2) AJUSTE MANUAL (en la grilla) 2.000 → 1.800
  await fillFrom(dep.page, cCode, "ZZC-A", cQty, ["1800"]);
  await settle(dep.page);
  check("2. Ajuste manual a 1.800: stock 1.800 con un ajuste auditado de −200, sin otro movimiento", await waitFor(async () => (await ledger("ZZC-A")) === 1800 && Number((await q("select count(*)::int n from inv_ajustes a join inv_me_materials m on m.id::text=a.payload->>'entityId' where m.payload->>'codigo'='ZZC-A' and (a.payload->>'diferencia')::numeric=-200"))[0].n) === 1, 30_000));
  check("2. Mapa baja a 1.800 y ambos perfiles lo ven", await waitFor(async () => (await mapItems("ZZC-A"))[0]?.qty === 1800 && (await bothSee("ZZC-A", 1800)), 60_000));

  // 3) PEGAR DESDE EXCEL: 24 filas (incluye ZZC-A ya existente con 1.500, filas sin código y una fila totalmente vacía)
  const lines = ["Código\tInsumo\tCliente\tCantidad total\tUbicación"]; const expectedOrder = []; const pasted = new Map();
  for (let i = 0; i < 24; i++) {
    if (i === 11) { lines.push("\t\t\t\t"); continue; }
    const isA = i === 5; const noCode = i === 17 || i === 20;
    const code = isA ? "ZZC-A" : noCode ? "" : `ZZC-P${String(i).padStart(2, "0")}`;
    const desc = isA ? "ZZC envase" : `ZZC P${i}`; const qty = isA ? 1500 : 100 + i;
    lines.push(`${code}\t${desc}\tCLI C\t${qty}\t${["B01", "B02", "B03"][i] ?? ""}`);
    expectedOrder.push(code || desc); pasted.set(code || desc, qty);
  }
  await openInv(dep);
  await pasteImport(dep, lines.join("\n"));
  await settle(dep.page);
  const newOnes = expectedOrder.filter((c) => c !== "ZZC-A");
  const db1 = await dbOrderC();
  check("3. Pegado: ninguna fila perdida ni duplicada (23 filas con datos; ZZC-A sigue siendo UNA)", db1.length === 23 && new Set(db1).size === 23 && expectedOrder.every((c) => db1.includes(c)), `${db1.length} filas`);
  const mis3 = []; for (const [c, qn] of pasted) { const got = await stockOfKey(c); if (got !== (c.startsWith("ZZC-") ? qn : 0)) mis3.push(`${c}: ${got} (esperado ${qn})`); }
  const pend = await Promise.all([...pasted].filter(([c]) => !c.startsWith("ZZC-")).map(async ([c, qn]) => Number((await q("select (payload->>'stockPendiente')::float s from inv_me_materials where payload->>'descripcion'=$1 and coalesce((payload->>'archived')::boolean,false)=false", [c]))[0]?.s) === qn));
  check("3. Filas pegadas SIN código: se guardan incompletas, sin crear stock; la cantidad queda como pendiente", pend.length === 2 && pend.every(Boolean));
  check("3. Pegado: stocks = cantidades pegadas; ZZC-A queda en 1.500 por un ajuste (no duplicó)", mis3.length === 0, mis3.slice(0, 6).join(" | "));
  check("3. Mapa: ZZC-A sigue en A07 con 1.500 y las primeras filas pegadas en B01/B02/B03", await waitFor(async () => { const a = await mapItems("ZZC-A"); const p = await Promise.all(["ZZC-P00", "ZZC-P01", "ZZC-P02"].map(mapItems)); return a.length === 1 && a[0].qty === 1500 && p.every((x) => x.length === 1); }, 60_000));
  await openInv(dep); await openInv(dg);
  const order = async (s) => screenOrder(s.page, await colIdx(s.page, "código"), await colIdx(s.page, "insumo"));
  const seqD = await order(dep); const seqG = await order(dg);
  // nota: el Excel pegado incluye ZZC-A en la posición 5 → como ya existía, no se mueve; las nuevas son consecutivas (sin contar a ZZC-A)
  const pasteOnly = expectedOrder.filter((c) => c !== "ZZC-A");
  const consec = (seq) => { const pos = pasteOnly.map((c) => seq.indexOf(c)); return pos.every((p) => p >= 0) && pos.every((p, k) => k === 0 || p === pos[k - 1] + 1); };
  const blanksBetween = (seq) => { const a = seq.indexOf(pasteOnly[0]); const b = seq.indexOf(pasteOnly[pasteOnly.length - 1]); return seq.slice(a, b + 1).filter((x) => x === "·").length; };
  const tailBl = (seq) => seq.slice(seq.indexOf(pasteOnly[pasteOnly.length - 1]) + 1).filter((x) => x === "·").length;
  for (const [seq, lab] of [[seqD, "Depósito"], [seqG, "Depósito General"]]) {
    check(`3. Orden en pantalla (${lab}): filas nuevas consecutivas en el orden del Excel, 0 vacías intercaladas, ≥10 vacías al final, ZZC-A una sola vez`, consec(seq) && blanksBetween(seq) === 0 && tailBl(seq) >= 10 && seq.filter((x) => x === "ZZC-A").length === 1, `consecutivas=${consec(seq)} intercaladas=${blanksBetween(seq)} cola=${tailBl(seq)}`);
  }
  check("3. Orden en pantalla = orden en PostgreSQL (load_seq)", (() => { const d = seqD.filter((x) => x !== "·" && x !== "?"); return d.length === db1.length && d.every((x, i) => x === db1[i]); })());

  // 4) CONSUMO POR OA (300 de ZZC-A: 1.500 → 1.200)
  const m = (await activeMats("ZZC-A"))[0];
  const oaRes = await env.page.request.post("/api/v1/orders", { data: { type: "OA", fromScratch: true, product: "CREMA ZZC", code: "PT-ZC", client: "CLI C", lot: "L-ZC", assignedSector: "ENVASADO_MASIVO" } });
  const oa = (await oaRes.json()).order; const fd = oa.formData;
  fd.materials = [{ id: "ln1", nro: 1, codigo: "ZZC-A", nombreInsumo: "Envase", recibidos: "", desechados: "", usados: "300", fecha: "", responsable: "", materialId: m.id, cliente: "CLI C", unidad: "u" }];
  await env.page.request.patch(`/api/v1/orders/${oa.id}`, { data: { expectedVersion: oa.version, formData: fd } });
  const dv = await env.page.request.post(`/api/v1/orders/${oa.id}/deliver`, { data: { confirm: true, allowIncomplete: true } });
  check("4. OA consume 300: Inventario ME = 1.200 en ambos perfiles (sin recargar)", dv.ok() && await waitFor(async () => (await ledger("ZZC-A")) === 1200 && (await bothSee("ZZC-A", 1200)), 90_000), String(dv.status()));
  check("4. Mapa = 1.200", await waitFor(async () => (await mapItems("ZZC-A"))[0]?.qty === 1200, 30_000), JSON.stringify(await mapItems("ZZC-A")));

  // 5) NUEVO INGRESO +500 → 1.700; el resto de los materiales no se toca
  const i2 = await ingresar(dg.page, "ZZC-A", 500, 2, "A07");
  check("5. Nuevo ingreso +500: 1.700 (Inventario ME y mapa)", i2.ok() && await waitFor(async () => (await ledger("ZZC-A")) === 1700 && (await mapItems("ZZC-A"))[0]?.qty === 1700 && (await bothSee("ZZC-A", 1700)), 90_000));
  const mis5 = []; for (const c of newOnes) { const got = await stockOfKey(c); if (got !== (c.startsWith("ZZC-") ? pasted.get(c) : 0)) mis5.push(`${c}: ${got} (esperado ${pasted.get(c)})`); }
  check("5. Los materiales pegados conservan EXACTAMENTE su cantidad (sin cambios involuntarios)", mis5.length === 0, mis5.slice(0, 6).join(" | "));
  check("5. Un solo ZZC-A (sin duplicados) y sin stocks negativos", (await activeMats("ZZC-A")).length === 1 && Number((await q("select count(*)::int n from inv_me_materials where (payload->>'stockActual')::numeric < 0 and (payload->>'codigo' like 'ZZC-%' or payload->>'descripcion' like 'ZZC %')"))[0].n) === 0);

  // 6) LISTA ↔ PLANILLA (15 ciclos, Depósito PC y Depósito General tablet): nada cambia
  const before = await snapshot();
  const seqBefore = (await order(dep)).join("|");
  for (const [s, tablet, lab] of [[dep, false, "PC"], [dg, true, "tablet"]]) {
    let okCycles = 0;
    for (let i = 0; i < 15; i++) {
      const tap = (l) => (tablet ? l.tap() : l.click());
      await tap(s.page.getByTestId("os-table-mode-toggle")); await s.page.getByTestId("os-table-mode-list-active").waitFor({ timeout: 60_000 });
      await tap(s.page.getByTestId("os-table-mode-toggle")); await s.page.getByTestId("os-table-mode-excel-active").waitFor({ timeout: 60_000 });
      okCycles++;
    }
    check(`6. ${lab}: 15 ciclos Planilla↔Lista sin error`, okCycles === 15);
  }
  await settle(dep.page); await settle(dg.page);
  check("6. Tras alternar vistas: orden, cantidades y posiciones en PostgreSQL idénticos", (await snapshot()) === before);
  await openInv(dep);
  check("6. Orden en pantalla idéntico tras alternar vistas y recargar", (await order(dep)).join("|") === seqBefore);

  // 7) Sin colores de advertencia ni respuestas inesperadas; existencias reales intactas
  check("7. Sin colores de advertencia, sin 409 ni 5xx durante todo el circuito", (await warnCells(dep.page)).length === 0 && (await warnCells(dg.page)).length === 0 && bad.length === 0, bad.join(" | ").slice(0, 300));
  check("7. Existencias NO ZZC de la base (cantidad de materiales y stock total) sin cambios", (await realSnap()) === realBefore, `${realBefore} → ${await realSnap()}`);
} catch (e) {
  check(`Excepción: ${String(e.message).slice(0, 400)}`, false);
} finally {
  await cleanupC().catch(() => undefined);
  await browser.close(); await pool.end();
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} OK`);
  process.exit(failed ? 1 : 0);
}
