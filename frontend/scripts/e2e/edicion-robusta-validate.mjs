// E2E (Chromium real, escritorio y TÁCTIL, build de producción, base DESCARTABLE) del motor de edición sobre filas REALES de Stock MP
// (las que van por PATCH /inventory/cells): sin «Conflicto (409)» falsos al escribir y borrar una letra, 100 ediciones seguidas sin Enter,
// borrar 50 celdas, pegar 500 celdas, red lenta, dos sesiones a la vez y táctil. Siempre compara el contenido EXACTO en PostgreSQL.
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
const OUT = process.env.OUT ?? "/tmp/edicion-robusta";
mkdirSync(OUT, { recursive: true });
const results = [];
const check = (name, ok, extra = "") => { results.push({ name, ok }); console.log(`${ok ? "OK  " : "FAIL"} ${name}${extra ? " — " + extra : ""}`); };
const pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
const q = async (t, p = []) => (await pool.query(t, p)).rows;
await assertMarkedDatabase(q);
const NOWISO = new Date().toISOString();
const N_ROWS = 140;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launch({ executablePath: process.env.GENUS_E2E_CHROMIUM_PATH || undefined });
const lat = [];
const pct = (a, p) => (a.length ? [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor((p / 100) * a.length))] : 0);

async function openAs(user, kind = "desktop") {
  const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 1900, height: 900 }, ...(kind === "tablet" ? { hasTouch: true, deviceScaleFactor: 1.5 } : {}) });
  const page = await ctx.newPage();
  page.on("requestfinished", async (req) => {
    if (req.method() === "PATCH" && req.url().includes("/api/v1/inventory/cells")) { const t = req.timing(); if (t.responseEnd > 0) lat.push(t.responseEnd - t.requestStart); }
  });
  if (process.env.DEBUG_ROB) {
    page.on("request", (r) => { if (r.method() === "PATCH") { const c = JSON.parse(r.postData() || "{}").changes?.[0]; console.log("PATCH", c?.id?.slice(0, 4), c?.field, JSON.stringify(c?.value), "esperaba", JSON.stringify(c?.expectedValue)); } });
    page.on("response", async (r) => { if (r.request().method() === "PATCH") console.log("   ->", r.status(), (await r.text()).slice(0, 120)); });
  }
  await page.goto("/login");
  await page.locator('input[type="email"]').fill(user.email);
  await page.locator('input[type="password"]').fill(E2E_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 60_000 });
  return { ctx, page };
}
const nav = (page, label) => page.getByRole("button", { name: new RegExp(`^${label}$`) }).or(page.getByRole("link", { name: new RegExp(`^${label}$`) })).first().click({ timeout: 120_000 });
const GRID = '[data-testid$="-grid"]';
async function openStock(page) {
  await page.goto("/mi-trabajo");
  await nav(page, "Stock");
  await page.locator(`${GRID} .dsg-container`).first().waitFor({ timeout: 120_000 });
  await page.waitForTimeout(1500);
}
/** Mapa título → índice de columna (genus-col-N). */
const colMap = (page) => page.evaluate((G) => {
  const out = {};
  for (const h of document.querySelectorAll(`${G} .dsg-row-header .dsg-cell`)) { const m = /genus-col-(\d+)/.exec(h.className); if (m) out[h.textContent.trim().toLowerCase()] = Number(m[1]); }
  return out;
}, GRID);
const colIdx = async (page, start) => { const m = await colMap(page); const k = Object.keys(m).find((t) => t.startsWith(start)); if (k == null) throw new Error(`columna ${start} no está: ${Object.keys(m)}`); return m[k]; };
/** Código de la fila donde está la celda activa. */
const activeCode = (page, codeCol) => page.evaluate(([G, c]) => {
  const a = document.querySelector(`${G} .dsg-active-cell`); if (!a) return null;
  const r = a.getBoundingClientRect(); const cy = r.top + r.height / 2;
  const row = [...document.querySelectorAll(`${G} .dsg-row:not(.dsg-row-header)`)].find((x) => { const b = x.getBoundingClientRect(); return cy >= b.top && cy <= b.bottom; });
  const cell = row?.querySelector(`.genus-col-${c}`); return cell ? ((cell.querySelector('input,textarea')?.value || cell.innerText || '').trim() || null) : null;
}, [GRID, codeCol]);
const codeOf = (base, k) => `ZZR-${String(base + k).padStart(5, "0")}`;
/** Lleva la hoja arriba, toca la primera fila visible y devuelve su número de código (el resto se deduce: la hoja va ordenada por código). */
async function topBase(page, col, codeCol, tablet = false) {
  for (let t = 0; t < 8; t++) {
    const box = await page.locator(`${GRID} .dsg-container`).first().boundingBox();
    if (box) { await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); for (let k = 0; k < 4; k++) await page.mouse.wheel(0, -4000); }
    await sleep(500 + t * 200);
    await press(page, tablet, 0, col);
    await sleep(300 + t * 200);
    const n = Number(/(\d+)$/.exec((await activeCode(page, codeCol)) ?? "")?.[1] ?? NaN);
    if (n === 1) return n;
  }
  await page.screenshot({ path: `${OUT}/topbase-fallo.png` }).catch(() => undefined);
  console.log("topBase fallo; código activo:", await activeCode(page, codeCol), "| dialogs:", await page.locator("[role=dialog]").count(), (await page.locator("[role=dialog]").first().innerText().catch(() => "")).slice(0, 500).replace(/\n/g, " / "), "| texto:", (await page.evaluate(() => document.body.innerText)).slice(0, 400).replace(/\n/g, " | "));
  throw new Error("no se pudo llevar la hoja a la primera fila");
}
/** Centro (x,y) de la celda de la fila visible n (0 = primera) en la columna c. */
async function cellBox(page, n, c) {
  return page.evaluate(([G, n, c]) => {
    const rows = [...document.querySelectorAll(`${G} .dsg-row:not(.dsg-row-header)`)];
    const cell = rows[n]?.querySelector(`.genus-col-${c}`); if (!cell) return null;
    cell.scrollIntoView({ block: "nearest", inline: "nearest" });
    const r = cell.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }, [GRID, n, c]);
}
async function press(page, tablet, n, c) {
  const b = await cellBox(page, n, c); if (!b) throw new Error(`celda ${n},${c} no visible`);
  if (tablet) await page.touchscreen.tap(b.x, b.y); else await page.mouse.click(b.x, b.y);
}
const bodyHasConflict = (page) => page.evaluate(() => /Conflicto \(409\)|otra persona (cambió|la cambió|las cambió)|Recargá los datos/i.test(document.body.innerText));
const payload = async (codes, field) => Object.fromEntries((await q(`select payload->>'codigo' c, payload->>$1 v from inv_mp_stock where payload->>'codigo' = any($2)`, [field, codes])).map((r) => [r.c, r.v ?? ""]));
const movs = () => q("select count(*)::int n from mp_stock_movements").then((r) => r[0].n);
async function settle(page, ms = 25_000) {
  // espera a que no queden guardados pendientes (indicador compacto) y a que la red esté quieta
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const st = await page.evaluate(() => document.querySelector('[data-testid$="-status"]')?.getAttribute("data-state") ?? "idle").catch(() => "idle");
    if (st !== "saving") break;
    await sleep(200);
  }
  await sleep(700);
}
async function waitDbAll(expected, field, ms = 40_000) {
  const end = Date.now() + ms; let last = {};
  while (Date.now() < end) {
    last = await payload(Object.keys(expected), field);
    if (Object.entries(expected).every(([c, v]) => (last[c] ?? "") === v)) return { ok: true, last };
    await sleep(500);
  }
  return { ok: false, last };
}

async function seed() {
  await q(`delete from inv_mp_stock where payload->>'codigo' like 'ZZR-%'`);
  await q(`insert into inv_mp_stock (id, payload, updated_at) select md5('zzr-stock-' || g.n)::uuid, jsonb_build_object('id', md5('zzr-stock-' || g.n)::uuid::text, 'codigo','ZZR-' || lpad(g.n::text,5,'0'),'descripcion','Base ' || g.n,'proveedor','Prov','cliente','CL','producto','PR','lote','L' || g.n,'cantidadKg',10,'ubicacion','U1','vencimiento','2028-01-31','estadoStock','Stock OK','origen','manual','archived',false,'createdBy','zzr','updatedBy','zzr','createdAt','${NOWISO}','updatedAt','${NOWISO}'), now() from generate_series(1, ${N_ROWS}) g(n)`);
}
const cleanup = () => q(`delete from inv_mp_stock where payload->>'codigo' like 'ZZR-%'`).catch(() => undefined);

try {
  await seed();
  const movBefore = await movs();
  const u = await openAs(E2E_USERS.materiaPrima, "desktop");
  const p = u.page;
  await openStock(p);
  const map = await colMap(p);
  console.log("columnas:", JSON.stringify(map));
  const cCode = await colIdx(p, "código");
  const cDesc = await colIdx(p, "descripción");
  const cProd = await colIdx(p, "producto");
  const cCli = await colIdx(p, "cliente");
  const filas = await p.evaluate((G) => document.querySelectorAll(`${G} .dsg-row:not(.dsg-row-header)`).length, GRID);
  check(`Stock MP carga con filas reales (visibles ${filas}, sembradas ${N_ROWS})`, filas >= 10);
  let conflictSeen = false;
  const watcher = setInterval(async () => {
    if (conflictSeen) return;
    const line = await p.evaluate(() => document.body.innerText.split("\n").find((l) => /Conflicto \(409\)|otra persona (cambió|la cambió|las cambió)|Recargá los datos/i.test(l)) ?? null).catch(() => null);
    if (line) { conflictSeen = true; console.log("CONFLICTO VISTO:", line.slice(0, 220)); }
  }, 150);

  if (!process.env.ONLY8) {
  // ── 1) escribir una letra y borrarla enseguida (Descripción h→vacío, Producto 9→vacío), con distintas esperas ──
  const rowsUsed = [];
  const b1 = await topBase(p, cDesc, cCode);
  for (let i = 0; i < 12; i++) {
    const gap = [0, 20, 60, 150, 400, 900][i % 6];
    const col = i % 2 ? cProd : cDesc;
    const ch = i % 2 ? "9" : "h";
    await press(p, false, i % 8, col);
    const code = codeOf(b1, i % 8);
    await p.keyboard.type(ch);
    await press(p, false, (i % 8) + 1, col); // confirma sin Enter
    await sleep(gap);
    await press(p, false, i % 8, col);
    await p.keyboard.press("Backspace"); // borra el contenido de la celda seleccionada
    await press(p, false, (i % 8) + 1, col);
    rowsUsed.push({ code, col: i % 2 ? "producto" : "descripcion" });
  }
  const exp1 = Object.fromEntries(rowsUsed.map((r) => [r.code, ""]));
  void exp1;
  let allEmpty = true; const bad = [];
  for (const field of ["descripcion", "producto"]) {
    const exp = Object.fromEntries(rowsUsed.filter((r) => r.col === field).map((r) => [r.code, ""]));
    const w = await waitDbAll(exp, field, 60_000);
    if (!w.ok) { allEmpty = false; bad.push(...Object.entries(exp).filter(([c]) => (w.last[c] ?? "") !== "").map(([c]) => `${c}.${field}=${JSON.stringify(w.last[c])}`)); }
  }
  check("1) letra escrita y borrada enseguida: PostgreSQL queda vacío en las 12 celdas", allEmpty, bad.join(" "));
  if (process.env.DEBUG_ROB) {
    console.log("DEBUG body:", (await p.evaluate(() => document.body.innerText)).split("\n").filter((l) => /conflicto|guardar|reintent|descartar|cambió|pendiente|error|no se/i.test(l)).slice(0, 12).join(" | "));
    await p.screenshot({ path: `${OUT}/paso1.png` });
    if (process.env.DEBUG_ROB === "1") { await cleanup(); process.exit(0); }
  }
  if (process.env.STOP_AFTER === "1") { await cleanup(); process.exit(0); }
  check("1b) nunca apareció «Conflicto (409)» ni pidió recargar", !conflictSeen);

  // ── 2) 100 celdas editables consecutivas SIN Enter (flecha abajo), contenido exacto en PostgreSQL ──
  const exp100 = {};
  const b2 = await topBase(p, cCli, cCode);
  const tokensRun = `R${Date.now().toString(36)}`;
  for (let i = 0; i < 100; i++) {
    const code = codeOf(b2, i);
    const tok = `${tokensRun}-${i}`;
    await p.keyboard.type(tok, { delay: i % 3 === 0 ? 0 : 4 });
    if (code) exp100[code] = tok;
    await p.keyboard.press(i % 10 === 9 ? "ArrowDown" : "ArrowDown");
  }
  const w2 = await waitDbAll(exp100, "cliente");
  check(`2) 100 edición consecutivas sin Enter: PostgreSQL exacto (${Object.keys(exp100).length} filas distintas)`, w2.ok && Object.keys(exp100).length === 100, w2.ok ? "" : JSON.stringify(Object.entries(exp100).filter(([c, v]) => w2.last[c] !== v).slice(0, 3)));
  check("2b) sin conflictos falsos durante las 100 ediciones", !conflictSeen);

  // ── 3) borrar 50 celdas consecutivas (rango con Mayús+Flecha → Suprimir) ──
  const base = await topBase(p, cCli, cCode);
  const firstCode = codeOf(base, 0);
  const del50 = Array.from({ length: 50 }, (_, k) => `ZZR-${String(base + k).padStart(5, "0")}`);
  const before3 = await payload(Object.keys(await payload(["ZZR-00001"], "cliente")).length ? Array.from({ length: N_ROWS }, (_, k) => `ZZR-${String(k + 1).padStart(5, "0")}`) : [], "cliente");
  for (let i = 0; i < 49; i++) await p.keyboard.press("Shift+ArrowDown");
  await p.keyboard.press("Delete");
  const w3 = await waitDbAll(Object.fromEntries(del50.map((c) => [c, ""])), "cliente", 60_000);
  await sleep(1500);
  const after3 = await payload(Object.keys(before3), "cliente");
  const untouched = Object.keys(before3).filter((c) => !del50.includes(c)).every((c) => after3[c] === before3[c]);
  check(`3) borrar un rango de 50 celdas (desde ${firstCode}): las 50 quedan vacías en PostgreSQL y el resto intacto`, w3.ok && untouched, `rango ok=${w3.ok} resto intacto=${untouched}`);
  if (process.env.STOP_AFTER === "3") { await cleanup(); process.exit(0); }
  check("3b) sin conflictos al borrar el rango", !conflictSeen);

  // ── 4) pegar 500 celdas (100 filas × 5 columnas) con el portapapeles ──
  await u.ctx.grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => undefined);
  const cProv = await colIdx(p, "proveedor");
  const pasteCols = [cProd, cProv, cCli, cDesc]; // producto · proveedor · cliente · descripción (contiguas y editables)
  const contiguous = pasteCols.every((c, i) => i === 0 || c === pasteCols[i - 1] + 1);
  const PASTE_ROWS = 125; // 125 filas × 4 columnas = 500 celdas
  if (contiguous) {
    const tsv = Array.from({ length: PASTE_ROWS }, (_, r) => pasteCols.map((_, c) => `PG${r}-${c}`).join("\t")).join("\n");
    await p.evaluate((t) => navigator.clipboard.writeText(t), tsv);
    await topBase(p, pasteCols[0], cCode);
    await p.keyboard.press("Control+V");
    await sleep(1200);
    const conf = p.locator("[role=dialog]").getByRole("button", { name: /^(Aplicar|Confirmar|Pegar \d|Sí)/i }).first();
    if (await conf.isVisible().catch(() => false)) await conf.click();
    await settle(p, 60_000);
    const end = Date.now() + 60_000; let got = 0;
    while (Date.now() < end) { got = (await q(`select count(*)::int n from inv_mp_stock where payload->>'codigo' like 'ZZR-%' and payload->>'descripcion' like 'PG%-3'`))[0].n; if (got >= PASTE_ROWS) break; await sleep(700); }
    const exactRows = await q(`select payload->>'producto' pr, payload->>'proveedor' pv, payload->>'cliente' cl, payload->>'descripcion' ds from inv_mp_stock where payload->>'codigo' like 'ZZR-%' and payload->>'descripcion' like 'PG%-3' order by payload->>'codigo'`);
    const exact = exactRows.every((r, i) => { const n = /^PG(\d+)-3$/.exec(r.ds)?.[1]; return n != null && r.pr === `PG${n}-0` && r.pv === `PG${n}-1` && r.cl === `PG${n}-2`; });
    check(`4) pegar 500 celdas desde Excel: ${got} filas × 4 columnas exactas en PostgreSQL`, got === PASTE_ROWS && exact, `filas=${got}`);
  } else check("4) pegar 500 celdas (columnas contiguas no disponibles)", false, JSON.stringify(map));
  check("4b) sin conflictos tras pegar", !conflictSeen);

  // ── 5) red lenta (1.2 s + variación) y edición durante la sincronización ──
  await p.route("**/api/v1/inventory**", async (route) => { await sleep(800 + Math.random() * 900); await route.continue().catch(() => undefined); });
  const exp5 = {};
  const b5 = await topBase(p, cDesc, cCode);
  for (let i = 0; i < 30; i++) {
    const code = codeOf(b5, i);
    const tok = `SLOW${i}`;
    const t0 = Date.now();
    await p.keyboard.type(tok);
    await p.keyboard.press(i % 2 ? "ArrowDown" : "Tab");
    if (i % 2 === 0) await p.keyboard.press("Shift+Tab");
    if (i % 2 === 0) await p.keyboard.press("ArrowDown");
    const shown = await p.evaluate((G) => document.activeElement?.tagName ?? "", GRID);
    void shown; void t0;
    if (code) exp5[code] = tok;
  }
  const w5 = await waitDbAll(exp5, "descripcion", 90_000);
  check(`5) red lenta + edición durante la sincronización: ${Object.keys(exp5).length} valores exactos en PostgreSQL`, w5.ok, w5.ok ? "" : JSON.stringify(Object.entries(exp5).filter(([c, v]) => w5.last[c] !== v).slice(0, 3)));
  check("5b) sin conflictos con red lenta", !conflictSeen);
  await sleep(3000);
  await p.unroute("**/api/v1/inventory**", undefined).catch(() => undefined);

  // ── 6) recargar: lo confirmado persiste ──
  await p.reload();
  await p.locator(`${GRID} .dsg-container`).first().waitFor({ timeout: 120_000 });
  await p.waitForTimeout(2000);
  const w6 = await waitDbAll(exp5, "descripcion", 5000);
  check("6) tras recargar los valores siguen exactos", w6.ok);

  // ── 7) dos sesiones a la vez sobre las mismas filas, columnas distintas ──
  const u2 = await openAs(E2E_USERS.materiaPrima, "desktop");
  await openStock(u2.page);
  const exp7a = {}, exp7b = {};
  const run7 = async (page, col, field, tag, store) => {
    const b7 = await topBase(page, col, cCode);
    for (let i = 0; i < 15; i++) { const code = codeOf(b7, i); const tok = `${tag}${i}`; await page.keyboard.type(tok); await page.keyboard.press("ArrowDown"); if (code) store[code] = tok; }
  };
  await Promise.all([run7(p, cDesc, "descripcion", "AA", exp7a), run7(u2.page, cProd, "producto", "BB", exp7b)]);
  const w7a = await waitDbAll(exp7a, "descripcion", 40_000);
  const w7b = await waitDbAll(exp7b, "producto", 40_000);
  check("7) dos sesiones a la vez (columnas distintas, mismas filas): ambas quedan exactas en PostgreSQL", w7a.ok && w7b.ok);
  check("7b) sin conflictos falsos en ninguna de las dos", !conflictSeen && !(await bodyHasConflict(u2.page)));
  await u2.ctx.close();

  }
  // ── 8) TÁCTIL (tablet): toque, escribir, tocar otra celda sin Enter ──
  const ut = await openAs(E2E_USERS.materiaPrima, "tablet");
  await openStock(ut.page);
  const exp8 = {};
  const b8 = await topBase(ut.page, cDesc, cCode, true);
  for (let i = 0; i < 20; i++) {
    await press(ut.page, true, i % 12, cDesc);
    const code = codeOf(b8, i % 12);
    const tok = `TAB${i}`;
    await sleep(120); // con el dedo un toque ABRE la edición (no hay F2): se selecciona el texto y se reemplaza, como haría el usuario
    await ut.page.keyboard.press("Control+A");
    await ut.page.keyboard.type(tok);
    await press(ut.page, true, (i % 12) + 1, cDesc); // un toque en otra celda confirma y selecciona
    if (code) exp8[code] = tok;
  }
  const w8 = await waitDbAll(exp8, "descripcion", 40_000);
  check(`8) tablet táctil: ${Object.keys(exp8).length} celdas tocar-escribir-tocar, exactas en PostgreSQL`, w8.ok, w8.ok ? "" : JSON.stringify(Object.entries(exp8).filter(([c, v]) => w8.last[c] !== v).slice(0, 4).map(([c, v]) => [c, v, w8.last[c]])));
  check("8b) sin conflictos en tablet", !(await bodyHasConflict(ut.page)));
  await ut.ctx.close();

  // ── 9) integridad ──
  const movAfter = await movs();
  check("9) ninguna edición descriptiva movió stock (movimientos intactos)", movAfter === movBefore, `${movBefore}→${movAfter}`);
  const dup = await q(`select payload->>'codigo' c, count(*)::int n from inv_mp_stock where payload->>'codigo' like 'ZZR-%' group by 1 having count(*) > 1`);
  check("9b) sin filas duplicadas", dup.length === 0);
  clearInterval(watcher);
  console.log(`latencia PATCH (red→respuesta, ms): n=${lat.length} p50=${Math.round(pct(lat, 50))} p95=${Math.round(pct(lat, 95))} p99=${Math.round(pct(lat, 99))}`);
  await u.ctx.close();
} catch (e) { console.error(e); check("ejecución sin excepciones", false, String(e?.message ?? e)); }
await cleanup();
await pool.end(); await browser.close();
const fails = results.filter((r) => !r.ok);
console.log(`\n${results.length - fails.length}/${results.length} OK`);
process.exit(fails.length ? 1 : 0);
