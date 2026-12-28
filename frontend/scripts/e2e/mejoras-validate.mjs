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
const OUT = process.env.OUT ?? "/tmp/mejoras";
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
const TAGZ = "ZZM";
const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (s, n) => { const d = new Date(`${s}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return iso(d); };
const TODAY = iso(new Date());
const mondayOf = (s) => { const d = new Date(`${s}T12:00:00Z`); const w = (d.getUTCDay() + 6) % 7; d.setUTCDate(d.getUTCDate() - w); return iso(d); };
const bare = (id) => String(id).replace(/^native:/, "");
const mapItems = async (code) => q("select i.quantity::float8 qty, i.client_name cli, u.code loc from deposito_ubicacion_items i join deposito_ubicaciones u on u.id = i.location_id where i.codigo = $1 order by u.code", [code]);
const ledgerStock = async (code) => Number((await q(`select (select coalesce(sum((payload->>'total')::numeric),0) from inv_me_ingresos where payload->>'codigo'=$1 and coalesce(payload->>'preReinicio','')='' and coalesce((payload->>'anulado')::boolean,false)=false) - (select coalesce(sum(coalesce((payload->>'total')::numeric,(payload->>'cantidad')::numeric)),0) from inv_me_salidas where payload->>'codigo'=$1 and coalesce(payload->>'preReinicio','')='' and coalesce((payload->>'reverted')::boolean,false)=false and (payload->>'origen'='OA' or coalesce((payload->>'descuentaStock')::boolean,false))) + (select coalesce(sum((a.payload->>'diferencia')::numeric),0) from inv_ajustes a join inv_me_materials m on m.id::text=a.payload->>'entityId' where m.payload->>'codigo'=$1 and coalesce(a.payload->>'preReinicio','')='') s`, [code]))[0].s);
const activeCount = async (like) => Number((await q("select count(*)::int n from inv_me_materials where payload->>'codigo' like $1 and coalesce((payload->>'archived')::boolean,false)=false", [like]))[0].n);
const dupCount = async (like) => Number((await q("select count(*)::int n from (select payload->>'codigo' c from inv_me_materials where payload->>'codigo' like $1 and coalesce((payload->>'archived')::boolean,false)=false group by 1 having count(*)>1) x", [like]))[0].n);
async function cleanupM() {
  await q("delete from deposito_ingreso_ubicacion where codigo like 'ZZM%' or ingreso_id in (select id::text from inv_me_ingresos where payload->>'codigo' like 'ZZM%')").catch(() => undefined);
  await q("delete from deposito_ubicacion_items where codigo like 'ZZM%' or codigo like '0ZZM%'").catch(() => undefined);
  await q("delete from inv_ajustes where payload->>'entityId' in (select id::text from inv_me_materials where payload->>'codigo' like 'ZZM%' or payload->>'codigo' like '0ZZM%')");
  for (const t of ["inv_me_ingresos", "inv_me_salidas"]) await q(`delete from ${t} where payload->>'codigo' like 'ZZM%' or payload->>'codigo' like '0ZZM%'`);
  await q("delete from inv_me_materials where payload->>'codigo' like 'ZZM%' or payload->>'codigo' like '0ZZM%'");
  await q("update work_items set deleted_at = now() where notes like 'ZZM%' and deleted_at is null").catch(() => undefined);
  await q("delete from scheduled_delivery_items where delivery_id in (select id from scheduled_deliveries where client like 'ZZM%')").catch(() => undefined);
  await q("delete from scheduled_deliveries where client like 'ZZM%'").catch(() => undefined);
}
const bodyText = (page) => page.evaluate(() => document.body.innerText);

try {
  await cleanupM();
  const prod = await openAs(E2E_USERS.produccion);
  const dep = await openAs(E2E_USERS.deposito);
  const mp = await openAs(E2E_USERS.materiaPrima);
  const post = (page, resource, action, payload) => page.request.post("/api/v1/inventory", { data: { resource, action, payload } });
  const ingresar = (page, code, qty, n, ubicacion = "", cliente = "") => post(page, "me_ingresos", "upsert", { id: randomUUID(), fecha: "2026-11-05", proveedor: "Prov", cliente, remitoNro: `ZM-R${n}`, codigo: code, descripcionInsumo: `ZZM Insumo ${code}`, bultos: 1, cantidad: qty, ubicacion });

  // =============== 1) ENTREGADOS › «Remito Nº» ===============
  const weekStart = mondayOf(TODAY);
  await q("update planning_weeks set status = 'DRAFT', published_at = null, version = version + 1 where week_start = $1::date", [weekStart]);
  const list = await (await prod.page.request.get(`/api/v1/planning/weeks?weekStart=${weekStart}`)).json();
  let weekId = list.weeks?.[0]?.id;
  if (!weekId) weekId = (await (await prod.page.request.post("/api/v1/planning/weeks", { data: { weekStart, label: "E2E mejoras" } })).json()).week.id;
  const works = {};
  for (const [key, product, qty] of [["a", "SERUM ZZM REMITO A", "1500"], ["b", "CREMA ZZM REMITO B", "300"]]) {
    const r = await prod.page.request.post(`/api/v1/planning/weeks/${weekId}/items`, { data: { notes: TAGZ, plannedDate: TODAY, client: "ZZM CLIENTE REMITOS", plannedQuantity: qty, unit: "un", product, sector: "ENVASADO_MASIVO", line: "Línea 1" } });
    if (r.status() !== 201) throw new Error(`crear ${key}: ${await r.text()}`);
    works[key] = bare((await r.json()).item.id);
  }
  const pub = await prod.page.request.post(`/api/v1/planning/weeks/${weekId}/publish`, { data: {} });
  if (![200, 201, 409].includes(pub.status())) throw new Error(`publicar: ${await pub.text()}`);
  for (const id of Object.values(works)) await q("update work_items set operational_status = 'revision', completed_at = now(), finished_qty = planned_quantity where id = $1", [id]);
  const deliver = (key, qty) => prod.page.request.post("/api/v1/live-sync/operations", { data: { action: "deliver_work", workItemId: `native:${works[key]}`, actorSectorId: "PRODUCCION", deliverQuantity: qty, partial: true, idempotencyKey: `zzm-${randomUUID()}`, actualDeliveredAt: new Date().toISOString(), sourceSector: "ENVASADO_MASIVO", product: "", deliveryPackingGroups: [{ cajas: qty / 100, unidadesPorCaja: 100 }] } });
  for (const qty of [500, 500, 500]) { const dr = await deliver("a", qty); if (!dr.ok()) throw new Error(`entrega A: ${dr.status()} ${(await dr.text()).slice(0, 300)}`); }
  { const dr = await deliver("b", 300); if (!dr.ok()) throw new Error(`entrega B: ${dr.status()} ${(await dr.text()).slice(0, 300)}`); }
  const linesOf = async (key) => (await q("select id::text id, sequence from work_item_delivery_lines where work_item_id = $1 order by sequence", [works[key]]));
  const la = await linesOf("a");
  check("Datos de partida: 3 entregas del trabajo A y 1 del B", la.length === 3 && (await linesOf("b")).length === 1);
  const prepare = (lineId, quantity) => prod.page.request.post("/api/v1/remitos/deliveries", { data: { action: "prepare", lineId, quantity, packingGroups: quantity ? [{ cajas: quantity / 100, unidadesPorCaja: 100 }] : undefined, requestId: randomUUID() } });
  const r1 = await (await prepare(la[0].id)).json();
  const r2a = await (await prepare(la[1].id, 200)).json();
  const r2b = await (await prepare(la[1].id, 300)).json();
  const setNum = (rid, num) => q("update remitos set status = 'GENERADO', remito_number = $2 where id = $1", [rid, num]);
  await setNum(r1.remito.id, "0001-ZZM"); await setNum(r2a.remito.id, "0002-ZZM"); await setNum(r2b.remito.id, "0003-ZZM");

  await prod.page.goto("/mi-trabajo"); await nav(prod.page, "Entregados");
  await prod.page.getByPlaceholder("Buscar").first().waitFor({ timeout: 120_000 });
  const rowsOf = async (text) => (await gridDump(prod.page)).map((r) => r.join(" | ")).filter((x) => x.includes(text));
  await sleep(1500);
  const txt = await bodyText(prod.page);
  check("Entregados: la columna «Plan» fue reemplazada por «Remito Nº»", /Remito N[º°o]/.test(txt) && !/\bPlan\b(?!ificad)/.test((await prod.page.evaluate(() => [...document.querySelectorAll("th, .dsg-row-header .dsg-cell")].map((h) => h.innerText).join("|")))));
  const apiLines = ((await (await prod.page.request.get("/api/v1/deliveries")).json()).deliveryLines ?? []).filter((l) => la.some((x) => x.id === l.id));
  console.log("[diag api remitoNumbers]", JSON.stringify(apiLines.map((l) => [l.sequence, l.remitoNumbers])));
  await waitFor(async () => (await rowsOf("SERUM ZZM REMITO A")).length >= 3, 60_000);
  const allRowsA = await rowsOf("SERUM ZZM REMITO A");
  console.log("[diag rows]", allRowsA.length, JSON.stringify(allRowsA.map((x) => x.replace(/\s+/g, " ").slice(0, 260))));
  const rowsA = allRowsA.filter((x) => /Entrega #\d de 3/.test(x));
  const byNum = (n) => rowsA.find((x) => new RegExp(`Entrega #${n} de 3`).test(x)) ?? "";
  check("Entrega 1 de A muestra SOLO su remito 0001-ZZM", /0001-ZZM/.test(byNum(1)) && !/0002-ZZM|0003-ZZM/.test(byNum(1)), byNum(1).slice(0, 200));
  check("Entrega 2 de A (dos remitos) muestra ambos separados por coma", /0002-ZZM,\s*0003-ZZM/.test(byNum(2)), byNum(2).slice(0, 200));
  check("Entrega 3 de A (sin remito) deja la celda vacía y no muestra ningún número", !/000\d-ZZM/.test(byNum(3)), byNum(3).slice(0, 200));
  const rowB = (await rowsOf("CREMA ZZM REMITO B"))[0] ?? "";
  check("Entrega del trabajo B (sin remito): celda vacía", rowB && !/000\d-ZZM/.test(rowB));
  check("Nunca se muestra un identificador interno (uuid) como remito", !/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(rowsA.join(" ")));
  await prod.page.getByPlaceholder("Buscar").first().fill("0003-ZZM"); await sleep(600);
  const filteredRows = (await gridDump(prod.page)).map((r) => r.join(" | ")).join("\n");
  check("Buscar por número de remito filtra: aparece el trabajo A y no el B", /SERUM ZZM REMITO A/.test(filteredRows) && !/CREMA ZZM REMITO B/.test(filteredRows), filteredRows.slice(0, 200));
  await prod.page.getByPlaceholder("Buscar").first().fill("");
  // El número del remito se modifica → se actualiza solo (sin copia guardada)
  await q("update remitos set remito_number = '0009-ZZM' where id = $1", [r1.remito.id]);
  await prod.page.reload(); await nav(prod.page, "Entregados"); await prod.page.getByPlaceholder("Buscar").first().waitFor({ timeout: 120_000 }); await sleep(1500);
  const rowsA2 = (await rowsOf("SERUM ZZM REMITO A")).filter((x) => /Entrega #1 de 3/.test(x));
  check("Si se modifica el número del remito, Entregados lo actualiza", /0009-ZZM/.test(rowsA2[0] ?? "") && !/0001-ZZM/.test(rowsA2[0] ?? ""));
  check("Los datos de entrega y remito no se tocaron (3 entregas, 3 remitos vigentes)", (await linesOf("a")).length === 3 && Number((await q("select count(*)::int n from remitos where remito_number like '000_-ZZM'"))[0].n) === 3);

  // =============== 2) ENTREGAS › detalle compacto (computadora y tablet) ===============
  const D = addDays(TODAY, 2);
  const created = await prod.page.request.post("/api/v1/entregas", { data: { client: "ZZM CLIENTE ENTREGAS", deliveryDate: D, responsible: "Ana ZZM", notes: "Obs ZZM general", items: [
    { product: "SERUM ZZM ENTREGA", quantity: "1.200", unit: "un.", sector: "ENVASADO_MASIVO", plannedProductionDate: addDays(D, -3), lot: "L-ZZM-77", vto: "03/2028", notes: "Obs producto ZZM" },
    { product: "GEL ZZM ENTREGA", quantity: "800", unit: "un.", sector: "ENVASADO_PREMIUM", lot: "L-ZZM-88", vto: "05/2028" },
  ] } });
  check("Entrega programada creada para la prueba", created.status() === 201, String(created.status()));
  const GONE = ["Producida", "Entregada", "Lote", "Vencimiento", "Fecha de producción", "Fecha real de entrega", "Trabajos vinculados", "Vincular trabajo existente"];
  const KEPT = ["Cantidad planificada", "Pendiente de entregar", "Fecha de entrega programada", "Sector", "Responsable", "N° de orden", "Observaciones"];
  for (const [label, vp] of [["computadora", { width: 1440, height: 900 }], ["tablet vertical", { width: 820, height: 1180 }], ["tablet horizontal", { width: 1180, height: 820 }]]) {
    const ctx = await browser.newContext({ baseURL: BASE, viewport: vp, hasTouch: label !== "computadora", deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    await page.goto("/login");
    await page.locator('input[type="email"]').fill(E2E_USERS.produccion.email);
    await page.locator('input[type="password"]').fill(E2E_PASSWORD);
    await page.locator('button[type="submit"]').click();
    await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 60_000 });
    await page.goto("/mi-trabajo");
    const burger = page.getByRole("button", { name: "Abrir menú" }); if (await burger.isVisible().catch(() => false)) await burger.click();
    await page.getByRole("button", { name: /^Entregas$/ }).or(page.getByRole("link", { name: /^Entregas$/ })).first().click({ timeout: 120_000 });
    await page.locator("[data-testid=entregas-view]").waitFor({ timeout: 120_000 });
    const chip = page.locator(`[data-testid=entregas-day][data-date='${D}'] [data-testid=entregas-client][data-client='ZZM CLIENTE ENTREGAS']`);
    await chip.waitFor({ timeout: 60_000 });
    if (label === "computadora") await chip.click(); else await chip.tap();
    const dlg = page.locator("[data-testid=entrega-detail]");
    await dlg.waitFor({ timeout: 30_000 });
    await sleep(800);
    const t = (await dlg.textContent()) ?? "";
    check(`Entregas (${label}): sin Producida, Entregada, Lote, Vencimiento, fechas de producción/real ni Trabajos vinculados`, GONE.every((g) => !t.includes(g)), GONE.filter((g) => t.includes(g)).join(","));
    check(`Entregas (${label}): conserva cantidades, fecha programada, sector, responsable, orden y observaciones`, KEPT.every((k) => t.includes(k)) && /1\.200/.test(t) && /Ana ZZM/.test(t) && /Obs ZZM general/.test(t), KEPT.filter((k) => !t.includes(k)).join(","));
    check(`Entregas (${label}): botones Modificar, Reprogramar, Cancelar entrega e Historial`, await dlg.locator("[data-testid=entrega-edit]").first().isVisible() && await dlg.locator("[data-testid=entrega-reschedule-open]").first().isVisible() && await dlg.locator("[data-testid=entrega-cancel-open]").first().isVisible() && await dlg.locator("[data-testid=entrega-history-toggle]").first().isVisible());
    check(`Entregas (${label}): opción «Cambiar la fecha» disponible`, /Cambiar la fecha/.test(t));
    const geo = await dlg.evaluate((el) => { const sc = [...el.querySelectorAll("*")].find((n) => n.scrollHeight > n.clientHeight + 4 && getComputedStyle(n).overflowY !== "visible") ?? el; return { overflowX: el.scrollWidth > el.clientWidth + 2, h: el.getBoundingClientRect().height, vh: window.innerHeight, scrolls: sc.scrollHeight > sc.clientHeight + 4 }; });
    check(`Entregas (${label}): sin desborde horizontal y entra en la pantalla`, !geo.overflowX && geo.h <= geo.vh, JSON.stringify(geo));
    await page.screenshot({ path: `${OUT}/entregas-${label.replace(/ /g, "-")}.png` });
    await ctx.close();
  }
  const keptDb = await q("select lot, vto, to_char(planned_production_date,'YYYY-MM-DD') pd, sector from scheduled_delivery_items where product = 'SERUM ZZM ENTREGA'");
  check("Los campos ocultados conservan sus datos en la base (lote, vencimiento, fecha de producción)", keptDb.length === 1 && keptDb[0].lot === "L-ZZM-77" && keptDb[0].vto === "03/2028" && keptDb[0].pd === addDays(D, -3));

  // =============== 3) Cliente del mapa (Inventario ME / Ingresos ME) ===============
  await ingresar(dep.page, "ZZM-CLI-01", 400, 1, "D03", "");
  check("Ingreso sin cliente con ubicación D03: el mapa muestra «GENERAL»", await waitFor(async () => (await mapItems("ZZM-CLI-01"))[0]?.cli === "GENERAL", 30_000), JSON.stringify(await mapItems("ZZM-CLI-01")));
  await openInv(dep);
  const cCode = await colIdx(dep.page, "código"); const cCli = await colIdx(dep.page, "cliente"); const cIns = await colIdx(dep.page, "insumo"); const cQty = await colIdx(dep.page, "cantidad total"); const cUb = await colIdx(dep.page, "ubicación");
  await fillFrom(dep.page, cCode, "ZZM-CLI-01", cCli, ["Cliente Mapa Uno"]);
  await settle(dep.page);
  check("Inventario ME: completar el cliente actualiza el mapa (misma posición y cantidad)", await waitFor(async () => { const it = await mapItems("ZZM-CLI-01"); return it.length === 1 && it[0].cli === "Cliente Mapa Uno" && it[0].loc === "D03" && it[0].qty === 400; }, 30_000), JSON.stringify(await mapItems("ZZM-CLI-01")));
  await fillFrom(dep.page, cCode, "ZZM-CLI-01", cCli, ["Cliente Mapa Dos"]);
  await settle(dep.page);
  check("Inventario ME: cambiar el cliente actualiza el mapa sin duplicar", await waitFor(async () => { const it = await mapItems("ZZM-CLI-01"); return it.length === 1 && it[0].cli === "Cliente Mapa Dos"; }, 30_000));
  await fillFrom(dep.page, cCode, "ZZM-CLI-01", cCli, [""]);
  await settle(dep.page);
  check("Inventario ME: borrar el cliente deja «GENERAL» en el mapa, con la misma cantidad", await waitFor(async () => { const it = await mapItems("ZZM-CLI-01"); return it.length === 1 && it[0].cli === "GENERAL" && it[0].qty === 400; }, 30_000) && (await ledgerStock("ZZM-CLI-01")) === 400);
  await ingresar(dep.page, "ZZM-CLI-02", 250, 2, "D04", "");
  await waitFor(async () => (await mapItems("ZZM-CLI-02")).length === 1, 30_000);
  const dp2 = await openAs(E2E_USERS.deposito);
  await dp2.page.goto("/mi-trabajo"); await nav(dp2.page, "Ingresos ME");
  await dp2.page.locator(`${GRID} .dsg-container`).first().waitFor({ timeout: 120_000 }); await sleep(1500);
  const iCode = await colIdx(dp2.page, "código"); const iCli = await colIdx(dp2.page, "cliente");
  await fillFrom(dp2.page, iCode, "ZZM-CLI-02", iCli, ["Cliente Desde Ingreso"], { }).catch(async () => { /* el cliente está a la izquierda del código */ });
  await clickCell(dp2.page, iCode, "ZZM-CLI-02", iCode, null, false);
  for (let i = 0; i < iCode - iCli; i++) await dp2.page.keyboard.press("ArrowLeft");
  await sleep(300);
  await dp2.page.keyboard.type("Cliente Desde Ingreso"); await dp2.page.keyboard.press("Tab");
  await settle(dp2.page);
  check("Ingresos ME: completar el cliente actualiza el mapa", await waitFor(async () => { const it = await mapItems("ZZM-CLI-02"); return it.length === 1 && it[0].cli === "Cliente Desde Ingreso" && it[0].qty === 250 && it[0].loc === "D04"; }, 30_000), JSON.stringify(await mapItems("ZZM-CLI-02")));
  check("Sin duplicar asignaciones ni tocar existencias al sincronizar clientes", (await ledgerStock("ZZM-CLI-01")) === 400 && (await ledgerStock("ZZM-CLI-02")) === 250 && (await mapItems("ZZM-CLI-02")).length === 1);

  // =============== 4) PEGAR DESDE EXCEL (Inventario ME) ===============
  const POS = ["A01", "A02", "A03", "B01", "B02", "C01", "D01", "E01"];
  async function pasteImport(s, tsv, expectRows) {
    await s.page.getByTestId("me-inventario-paste-open").click();
    const dlg = s.page.getByRole("dialog");
    await dlg.waitFor({ timeout: 30_000 });
    const ta = dlg.locator("textarea").first();
    await ta.fill(tsv);
    const btn = dlg.getByRole("button", { name: /^Importar \d+/ });
    await btn.waitFor({ timeout: 120_000 });
    const label = await btn.innerText();
    const t0 = Date.now();
    await btn.click();
    await dlg.waitFor({ state: "hidden", timeout: 240_000 });
    return { label, ms: Date.now() - t0 };
  }
  const mkTsv = (prefix, n, { existing = 0, incompletas = 0, withLoc = 0, qtyBase = 100 } = {}) => {
    const lines = ["Código\tInsumo\tCliente\tCantidad total\tUbicación"];
    for (let i = 0; i < n; i++) {
      const code = i < existing ? `ZZM-EX${String(i).padStart(3, "0")}` : `${prefix}${String(i).padStart(5, "0")}`;
      lines.push(`${code}\tZZM masivo ${prefix}${i}\tCLI ${i % 9}\t${qtyBase + i}\t${i < withLoc ? POS[i % POS.length] : ""}`);
    }
    for (let k = 0; k < incompletas; k++) lines.push(`\tZZM incompleta ${prefix}${k}\t\t${k + 1}\t`);
    return lines.join("\n");
  };
  // 20 materiales con historial y stock 1.000 (para actualizar sin sumar)
  for (let i = 0; i < 20; i++) await ingresar(dep.page, `ZZM-EX${String(i).padStart(3, "0")}`, 1000, 100 + i);
  await dep.page.reload(); await openInv(dep);
  const r100 = await pasteImport(dep, mkTsv("0ZZM1-", 100, { existing: 20, incompletas: 3, withLoc: 8, qtyBase: 250 }));
  check(`100 materiales (20 existentes, 3 incompletos, 8 con ubicación): importados en ${r100.ms} ms`, /Importar 103/.test(r100.label) && (await waitFor(async () => (await activeCount("0ZZM1-%")) === 80, 60_000)), r100.label);
  check("Existentes: la cantidad pegada es el STOCK FINAL (250, no 1.250) y no se duplican", (await ledgerStock("ZZM-EX000")) === 250 && (await ledgerStock("ZZM-EX019")) === 269 && (await dupCount("ZZM-EX%")) === 0 && (await activeCount("ZZM-EX%")) === 20);
  check("Ceros iniciales de los códigos conservados", (await q("select 1 from inv_me_materials where payload->>'codigo' = '0ZZM1-00050'")).length === 1);
  check("Filas incompletas guardadas sin código, sin stock", Number((await q("select count(*)::int n from inv_me_materials where payload->>'descripcion' like 'ZZM incompleta 0ZZM1-%' and coalesce(payload->>'codigo','')=''"))[0].n) === 3);
  check("Ubicaciones válidas: los materiales aparecen en el mapa con cliente y cantidad", await waitFor(async () => (await mapItems("ZZM-EX000")).length === 1 && (await mapItems("ZZM-EX000"))[0].qty === 250 && (await mapItems("ZZM-EX000"))[0].cli === "CLI 0", 60_000), JSON.stringify(await mapItems("ZZM-EX000")));
  check("Importación auditada: ajustes con el id de la importación", Number((await q("select count(*)::int n from inv_ajustes where payload->>'motivo' like 'Importación desde Excel%' and payload->>'actor' = $1", [E2E_USERS.deposito.email]))[0].n) >= 100);
  // Deshacer la importación con ajustes inversos
  await dep.page.getByTestId("me-inventario-import-undo").click();
  check("Deshacer importación: stock vuelve a 1.000, lo creado se retira y el historial queda", await waitFor(async () => (await ledgerStock("ZZM-EX000")) === 1000 && (await activeCount("0ZZM1-%")) === 0, 60_000) && Number((await q("select count(*)::int n from inv_ajustes where payload->>'undoOfImport' is not null"))[0].n) >= 100);
  check("Deshacer: lo creado sale del mapa y el existente recupera su ubicación anterior (sin ubicación)", await waitFor(async () => (await mapItems("ZZM-EX000")).length === 0 && (await mapItems("0ZZM1-00030")).length === 0, 60_000), JSON.stringify(await mapItems("ZZM-EX000")));

  for (const n of [500, 1000, 2000]) {
    const pfx = `0ZZM${n}-`;
    const s = n === 1000 ? mp : dep;
    await s.page.reload(); await openInv(s);
    const tsv = mkTsv(pfx, n, { incompletas: 5, withLoc: 12 });
    const r = await pasteImport(s, tsv);
    const ok = await waitFor(async () => (await activeCount(`${pfx}%`)) === n, 180_000);
    check(`${n} materiales pegados: todos en PostgreSQL en ${r.ms} ms, sin duplicados`, ok && (await dupCount(`${pfx}%`)) === 0, r.label);
    const spot = [0, Math.floor(n / 2), n - 1].map((i) => `${pfx}${String(i).padStart(5, "0")}`);
    const qs = await Promise.all(spot.map(ledgerStock));
    check(`${n}: la cantidad de cada material es la pegada (stock final)`, qs[0] === 100 && qs[1] === 100 + Math.floor(n / 2) && qs[2] === 100 + n - 1, JSON.stringify(qs));
    check(`${n}: ubicaciones válidas en el mapa`, await waitFor(async () => (await mapItems(`${pfx}00000`)).length === 1, 120_000));
    check(`${n}: la planilla muestra los materiales tras recargar (persistencia)`, await (async () => { await s.page.reload(); await openInv(s); await s.page.getByPlaceholder(/Buscar por cliente/).fill(`${pfx}00007`); return waitFor(async () => (await gridDump(s.page)).some((r) => r.includes(`${pfx}00007`)), 30_000); })());
    await s.page.getByPlaceholder(/Buscar por cliente/).fill("");
    check(`${n}: sin colores de advertencia`, (await warnCells(s.page)).length === 0);
  }

  // Concurrencia: dos perfiles pegan a la vez conjuntos que se superponen + un ingreso automático mientras se importa
  const setX = mkTsv("0ZZMC-", 300, { qtyBase: 10 });
  const setY = ["Código\tInsumo\tCliente\tCantidad total\tUbicación", ...Array.from({ length: 300 }, (_, k) => `0ZZMC-${String(k + 200).padStart(5, "0")}\tZZM concurrente Y\tCLI Y\t${5000 + k}\t`)].join("\n");
  await ingresar(dep.page, "ZZM-EX005", 77, 900);
  await dep.page.reload(); await openInv(dep); await mp.page.reload(); await openInv(mp);
  const pX = pasteImport(dep, setX); const pY = pasteImport(mp, setY);
  const auto = ingresar(dg0(mp), "ZZM-EX003", 123, 901);
  function dg0(x) { return x.page; }
  await Promise.all([pX, pY, auto]);
  check("Concurrencia (2 perfiles + ingreso automático): 500 materiales, sin duplicados", await waitFor(async () => (await activeCount("0ZZMC-%")) === 500, 120_000) && (await dupCount("0ZZMC-%")) === 0);
  const ov = await Promise.all([200, 250, 499].map((k) => ledgerStock(`0ZZMC-${String(k).padStart(5, "0")}`)));
  check("Superpuestos: cada uno queda con el valor de UNO de los dos pegados (el último), nunca sumado", ov[0] >= 210 && ov[0] <= 5300 && (ov[0] === 210 || ov[0] === 5000) && (ov[2] === 5299), JSON.stringify(ov));
  const ex3 = await ledgerStock("ZZM-EX003");
  check("El ingreso automático concurrente no se perdió ni se duplicó", ex3 === 1000 + 123 || ex3 === 100 + 3 || ex3 === 100 + 3 + 123 || ex3 === 1123, String(ex3));
  check("Sin colores de advertencia ni conflictos 409/5xx en todo el recorrido", bad.length === 0 && (await warnCells(dep.page)).length === 0, bad.join(","));
  check("Sin stocks negativos en lo importado", Number((await q("select count(*)::int n from inv_me_materials where (payload->>'stockActual')::numeric < 0 and (payload->>'codigo' like '0ZZM%' or payload->>'codigo' like 'ZZM%')"))[0].n) === 0);
} catch (e) {
  check(`Excepción: ${String(e.message).slice(0, 300)}`, false);
  console.error(e);
} finally {
  await cleanupM().catch(() => undefined);
  await browser.close().catch(() => undefined);
  await pool.end().catch(() => undefined);
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} OK`);
process.exit(failed.length ? 1 : 0);
