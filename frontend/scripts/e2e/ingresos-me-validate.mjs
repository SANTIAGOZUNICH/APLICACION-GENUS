// E2E (Chromium real, escritorio y TÁCTIL, build de producción, base DESCARTABLE) de INGRESOS ME (Depósito y Depósito General, misma planilla compartida):
// misma edición que Ingresos MP — sin «Conflicto (409)» falsos, 100 celdas sin Enter, borrar 50, pegar 500, red lenta, dos depósitos a la vez, táctil,
// insertar/mover/eliminar filas, filas incompletas que persisten, sin tachados y stock de Inventario ME correcto. Siempre compara PostgreSQL.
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
const OUT = process.env.OUT ?? "/tmp/ingresos-me";
mkdirSync(OUT, { recursive: true });
const results = [];
const check = (name, ok, extra = "") => { results.push({ name, ok }); console.log(`${ok ? "OK  " : "FAIL"} ${name}${extra ? " — " + extra : ""}`); };
const pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
const q = async (t, p = []) => (await pool.query(t, p)).rows;
await assertMarkedDatabase(q);
const NOWISO = new Date().toISOString();
const N_ROWS = 130;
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
  if (process.env.DEBUG_ROB) page.on("console", (m) => { if (m.text().startsWith("[DBG]")) console.log(m.text().slice(0, 300)); });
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
  await nav(page, "Ingresos ME");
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
const codeOf = (base, k) => `ZZI-${String(base + k).padStart(5, "0")}`;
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
const payload = async (codes, field) => Object.fromEntries((await q(`select payload->>'codigo' c, payload->>$1 v from inv_me_ingresos where payload->>'codigo' = any($2) and coalesce((payload->>'anulado')::boolean,false)=false`, [field, codes])).map((r) => [r.c, r.v ?? ""]));
const movs = () => q("select count(*)::int n from inv_me_salidas").then((r) => r[0].n);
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


const RUN = `ZZI`;
const NROW = N_ROWS;
const cleanupAll = async () => {
  await q(`delete from inv_me_ingresos where payload->>'codigo' like 'ZZI-%'`).catch(() => undefined);
  await q(`delete from inv_me_materials where payload->>'codigo' like 'ZZI-%'`).catch(() => undefined);
  await q(`delete from inv_sheet_drafts where resource = 'me_ingresos' and created_by like 'e2e-%'`).catch(() => undefined);
};
const ingRows = (field) => q(`select payload->>'codigo' c, payload->>$1 v from inv_me_ingresos where payload->>'codigo' like 'ZZI-%' and coalesce((payload->>'anulado')::boolean,false)=false order by 1`, [field]);
async function seed(page) {
  await cleanupAll();
  for (let n = 1; n <= NROW; n++) {
    const r = await page.request.post("/api/v1/inventory", { data: { action: "upsert", resource: "me_ingresos", payload: { id: crypto.randomUUID(), fecha: "2026-11-02", ingresoNro: `ZI-${n}`, proveedor: "Prov", cliente: "CL", remitoNro: `ZI-R${n}`, codigo: `ZZI-${String(n).padStart(5, "0")}`, descripcionInsumo: `Insumo ${n}`, bultos: 1, cantidad: 10, ubicacion: "U1" } } });
    if (!r.ok()) throw new Error(`seed ${n}: ${r.status()} ${(await r.text()).slice(0, 200)}`);
  }
}
const stockZ = async (codigo) => Number((await q(`select coalesce(sum((payload->>'total')::numeric),0) s from inv_me_ingresos where payload->>'codigo' = $1 and coalesce((payload->>'anulado')::boolean,false)=false`, [codigo]))[0].s);
const aud = () => q(`select count(*)::int n from inv_audit where payload->>'module'='me_ingresos' and payload->>'action'='cell_edit'`).then((r) => r[0].n);

try {
  const u = await openAs(E2E_USERS.deposito, "desktop");
  const p = u.page;
  await seed(p);
  const movBefore = await movs();
  await openStock(p);
  const map = await colMap(p);
  console.log("columnas:", JSON.stringify(map));
  const cCode = await colIdx(p, "código");
  const cProv = await colIdx(p, "proveedor");
  const cCli = await colIdx(p, "cliente");
  const cProd = await colIdx(p, "producto");
  const cRem = await colIdx(p, "remito");
  const cCant = await colIdx(p, "cantidad");
  const filas = await p.evaluate((G) => document.querySelectorAll(`${G} .dsg-row:not(.dsg-row-header)`).length, GRID);
  check(`Ingresos ME carga con filas reales (visibles ${filas}, sembradas ${NROW})`, filas >= 10);
  check("0) sin tachados ni «ANULADO» en la vista normal", (await p.locator(".genus-cell-anulado").count()) === 0 && !(await p.evaluate(() => /ANULADO/.test(document.body.innerText))));
  check("0b) sin etiquetas de borrador ni marcas naranjas", !(await p.evaluate(() => /borrador/i.test(document.body.innerText))));
  let conflictSeen = false;
  const watcher = setInterval(async () => {
    if (conflictSeen) return;
    const line = await p.evaluate(() => document.body.innerText.split("\n").find((l) => /Conflicto \(409\)|otra persona (cambió|la cambió|las cambió)|Recargá los datos|Otro usuario modificó/i.test(l)) ?? null).catch(() => null);
    if (line) { conflictSeen = true; console.log("CONFLICTO VISTO:", line.slice(0, 220)); }
  }, 150);

  // 1) escribir una letra y borrarla enseguida (varias esperas)
  const used = [];
  const b1 = await topBase(p, cProv, cCode);
  for (let i = 0; i < 12; i++) {
    const gap = [0, 20, 60, 150, 400, 900][i % 6];
    const col = i % 2 ? cProd : cProv;
    await press(p, false, i % 8, col);
    await p.keyboard.type(i % 2 ? "9" : "h");
    await press(p, false, (i % 8) + 1, col);
    await sleep(gap);
    await press(p, false, i % 8, col);
    await p.keyboard.press("Backspace");
    await press(p, false, (i % 8) + 1, col);
    used.push({ code: codeOf(b1, i % 8), f: i % 2 ? "producto" : "proveedor" });
  }
  let ok1 = true; const bad1 = [];
  for (const f of ["proveedor", "producto"]) {
    const exp = Object.fromEntries(used.filter((r) => r.f === f).map((r) => [r.code, ""]));
    const w = await waitDbAll(exp, f, 60_000);
    if (!w.ok) { ok1 = false; bad1.push(...Object.entries(exp).filter(([c]) => (w.last[c] ?? "") !== "").map(([c]) => `${c}.${f}=${JSON.stringify(w.last[c])}`)); }
  }
  check("1) letra escrita y borrada enseguida: PostgreSQL queda vacío en las 12 celdas", ok1, bad1.join(" "));
  check("1b) nunca apareció «Conflicto (409)» ni pidió recargar", !conflictSeen);

  // 2) 100 celdas consecutivas sin Enter
  const exp100 = {};
  const b2 = await topBase(p, cCli, cCode);
  const run = `R${Date.now().toString(36)}`;
  for (let i = 0; i < 100; i++) {
    const tok = `${run}-${i}`;
    await p.keyboard.type(tok, { delay: i % 3 === 0 ? 0 : 4 });
    exp100[codeOf(b2, i)] = tok;
    await p.keyboard.press("ArrowDown");
  }
  const w2 = await waitDbAll(exp100, "cliente", 120_000);
  check("2) 100 ediciones consecutivas sin Enter: PostgreSQL exacto", w2.ok, w2.ok ? "" : JSON.stringify(Object.entries(exp100).filter(([c, v]) => w2.last[c] !== v).slice(0, 3)));
  console.log(`latencia PATCH hasta aquí (ms): n=${lat.length} p50=${Math.round(pct(lat, 50))} p95=${Math.round(pct(lat, 95))} p99=${Math.round(pct(lat, 99))}`);
  if (!w2.ok) {
    const where = await q(`select payload->>'codigo' c, payload->>'cliente' v, payload->>'ingresoNro' n from inv_me_ingresos where payload->>'cliente' like $1 order by 1`, [`${run}%`]);
    console.log("DEBUG paso2: tokens guardados:", where.length, "primeros/últimos:", JSON.stringify(where.slice(0, 3)), JSON.stringify(where.slice(-3)), "faltan desde", Object.keys(exp100).find((c) => !where.some((w) => w.c === c)));
    const ord = await p.evaluate((G) => [...document.querySelectorAll(`${G} .dsg-row:not(.dsg-row-header)`)].slice(0, 20).map((r) => r.querySelector(".genus-col-6")?.querySelector("input")?.value || r.querySelector(".genus-col-6")?.innerText), GRID);
    console.log("DEBUG paso2 texto:", (await p.evaluate(() => document.body.innerText)).split("\n").filter((l) => /guardar|conflic|reintent|pendiente|error|no se|sin conex|guardando|guardado/i.test(l)).slice(0, 10).join(" | "));
    console.log("DEBUG paso2 clientes en pantalla:", JSON.stringify(await p.evaluate(([G, c]) => [...document.querySelectorAll(`${G} .dsg-row:not(.dsg-row-header)`)].slice(0, 20).map((r) => { const e = r.querySelector(`.genus-col-${c}`); return (e?.querySelector("input")?.value ?? e?.innerText ?? "").slice(0, 14); }), [GRID, cCli])));
    console.log("DEBUG paso2: códigos en pantalla:", JSON.stringify(ord));
    if (process.env.STOP_AFTER === "2") { await cleanupAll(); process.exit(0); }
  }
  check("2b) sin conflictos falsos", !conflictSeen);

  // 3) borrar 50 celdas (rango)
  const base3 = await topBase(p, cCli, cCode);
  const del50 = Array.from({ length: 50 }, (_, k) => codeOf(base3, k));
  const before3 = await payload(Array.from({ length: NROW }, (_, k) => codeOf(1, k)), "cliente");
  for (let i = 0; i < 49; i++) await p.keyboard.press("Shift+ArrowDown");
  await p.keyboard.press("Delete");
  const w3 = await waitDbAll(Object.fromEntries(del50.map((c) => [c, ""])), "cliente", 60_000);
  await sleep(1500);
  const after3 = await payload(Object.keys(before3), "cliente");
  const untouched = Object.keys(before3).filter((c) => !del50.includes(c)).every((c) => after3[c] === before3[c]);
  check("3) borrar un rango de 50 celdas: quedan vacías en PostgreSQL y el resto intacto", w3.ok && untouched, `rango=${w3.ok} resto=${untouched}`);
  check("3b) sin conflictos al borrar", !conflictSeen);

  // 4) pegar 500 celdas (125 filas × 4 columnas contiguas) desde el portapapeles
  await u.ctx.grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => undefined);
  const pasteCols = [cProv, cCli, cProd, cRem];
  const contiguous = pasteCols.every((c, i) => i === 0 || c === pasteCols[i - 1] + 1);
  const PR = 125;
  if (contiguous) {
    const tsv = Array.from({ length: PR }, (_, r) => pasteCols.map((_, c) => `PG${r}-${c}`).join("\t")).join("\n");
    await p.evaluate((t) => navigator.clipboard.writeText(t), tsv);
    await topBase(p, pasteCols[0], cCode);
    await p.keyboard.press("Control+V");
    await sleep(1200);
    const conf = p.locator("[role=dialog]").getByRole("button", { name: /^(Aplicar|Confirmar|Pegar \d|Sí)/i }).first();
    if (await conf.isVisible().catch(() => false)) await conf.click();
    await settle(p, 60_000);
    const end = Date.now() + 60_000; let got = 0;
    while (Date.now() < end) { got = (await q(`select count(*)::int n from inv_me_ingresos where payload->>'codigo' like 'ZZI-%' and payload->>'remitoNro' like 'PG%-3'`))[0].n; if (got >= PR) break; await sleep(700); }
    const ex = await q(`select payload->>'proveedor' a, payload->>'cliente' b, payload->>'producto' c, payload->>'remitoNro' d from inv_me_ingresos where payload->>'codigo' like 'ZZI-%' and payload->>'remitoNro' like 'PG%-3'`);
    const exact = ex.every((r) => { const n = /^PG(\d+)-3$/.exec(r.d)?.[1]; return n != null && r.a === `PG${n}-0` && r.b === `PG${n}-1` && r.c === `PG${n}-2`; });
    check(`4) pegar 500 celdas desde Excel: ${got} filas × 4 columnas exactas en PostgreSQL`, got === PR && exact, `filas=${got}`);
  } else check("4) pegar 500 celdas (columnas contiguas)", false, JSON.stringify(map));
  check("4b) sin conflictos tras pegar", !conflictSeen);

  // 5) cantidad: el stock de Inventario ME (Σ ingresos) sigue a lo escrito, sin duplicar
  const b5 = await topBase(p, cCant, cCode);
  const audBefore = await aud();
  const exp5 = {};
  for (let i = 0; i < 10; i++) { await p.keyboard.type(String(20 + i)); exp5[codeOf(b5, i)] = String(20 + i); await p.keyboard.press("ArrowDown"); }
  const w5 = await waitDbAll(exp5, "cantidad", 40_000);
  await sleep(1500);
  let stockOk = true; for (let i = 0; i < 10; i++) if ((await stockZ(codeOf(b5, i))) !== 20 + i) stockOk = false;
  check("5) editar CANTIDAD en 10 filas: PostgreSQL exacto y stock del código = lo escrito (una sola vez)", w5.ok && stockOk);
  check("5b) la auditoría registró las ediciones", (await aud()) > audBefore);

  // 6) red lenta + edición durante la sincronización
  await p.route("**/api/v1/inventory**", async (route) => { await sleep(800 + Math.random() * 900); await route.continue().catch(() => undefined); });
  const exp6 = {};
  const b6 = await topBase(p, cProv, cCode);
  for (let i = 0; i < 30; i++) {
    const tok = `SLOW${i}`;
    await p.keyboard.type(tok);
    await p.keyboard.press(i % 2 ? "ArrowDown" : "Tab");
    if (i % 2 === 0) { await p.keyboard.press("Shift+Tab"); await p.keyboard.press("ArrowDown"); }
    exp6[codeOf(b6, i)] = tok;
  }
  const w6 = await waitDbAll(exp6, "proveedor", 90_000);
  check("6) red lenta + edición durante la sincronización: 30 valores exactos en PostgreSQL", w6.ok, w6.ok ? "" : JSON.stringify(Object.entries(exp6).filter(([c, v]) => w6.last[c] !== v).slice(0, 3)));
  check("6b) sin conflictos con red lenta", !conflictSeen);
  await sleep(3000);
  await p.unroute("**/api/v1/inventory**", undefined).catch(() => undefined);

  // 7) recargar: persiste
  await p.reload();
  await openStock(p);
  check("7) tras recargar los valores siguen exactos", (await waitDbAll(exp6, "proveedor", 5000)).ok);

  // 8) Depósito y Depósito General a la vez (misma planilla compartida), columnas distintas
  const u2 = await openAs(E2E_USERS.materiaPrima, "desktop");
  await openStock(u2.page);
  const ea = {}, eb = {};
  const run8 = async (page, col, tag, store) => { const b = await topBase(page, col, cCode); for (let i = 0; i < 15; i++) { await page.keyboard.type(`${tag}${i}`); store[codeOf(b, i)] = `${tag}${i}`; await page.keyboard.press("ArrowDown"); } };
  await Promise.all([run8(p, cProv, "DEP", ea), run8(u2.page, cProd, "GEN", eb)]);
  const wa = await waitDbAll(ea, "proveedor", 40_000);
  const wb = await waitDbAll(eb, "producto", 40_000);
  check("8) Depósito y Depósito General a la vez: ambos exactos en PostgreSQL", wa.ok && wb.ok);
  check("8b) sin conflictos falsos en ninguno", !conflictSeen && !(await bodyHasConflict(u2.page)));
  // 8c) lo que escribe uno lo ve el otro sin recargar
  await sleep(14_000);
  const seen = await u2.page.evaluate((G) => [...document.querySelectorAll(`${G} input`)].some((i) => /^DEP\d+$/.test(i.value)) || /DEP\d+/.test(document.querySelector(G)?.innerText ?? ""), GRID);
  check("8c) Depósito General ve lo escrito en Depósito sin recargar la página", seen);
  await u2.ctx.close();

  // 11) TÁCTIL
  const ut = await openAs(E2E_USERS.materiaPrima, "tablet");
  await openStock(ut.page);
  const e11 = {};
  const b11 = await topBase(ut.page, cProv, cCode, true);
  for (let i = 0; i < 20; i++) {
    await press(ut.page, true, i % 12, cProv);
    await sleep(120);
    await ut.page.keyboard.press("Control+A");
    await ut.page.keyboard.type(`TAB${i}`);
    await press(ut.page, true, (i % 12) + 1, cProv);
    e11[codeOf(b11, i % 12)] = `TAB${i}`;
  }
  const w11 = await waitDbAll(e11, "proveedor", 40_000);
  check("11) tablet táctil: 20 celdas tocar-escribir-tocar, exactas en PostgreSQL", w11.ok, w11.ok ? "" : JSON.stringify(Object.entries(e11).filter(([c, v]) => w11.last[c] !== v).slice(0, 4)));
  check("11b) sin conflictos en tablet", !(await bodyHasConflict(ut.page)));
  await ut.ctx.close();

  // 9) insertar, mover y eliminar filas (una y varias); stock revertido y trazabilidad (anulado, no borrado)
  const ROW = (k) => `[data-testid$="-row-${k}"]`;
  const nBefore = (await ingRows("codigo")).length;
  const b9 = await topBase(p, cProv, cCode);
  await press(p, false, 2, cProv);
  await p.locator(ROW("below")).first().click();
  await sleep(800);
  await press(p, false, 3, cProv);
  await p.locator(ROW("down")).first().click();
  await sleep(800);
  await press(p, false, 1, cProv);
  await p.locator(ROW("up")).first().click();
  await sleep(1500);
  const orderOk = (await ingRows("codigo")).length === nBefore; // insertar/mover no crea ni pierde ingresos
  check("9) insertar / bajar / subir filas: no se crean ni pierden ingresos", orderOk);
  // eliminar 3 filas de golpe (Shift+Flechas → Eliminar filas)
  // Tras mover filas el orden de la hoja cambió: se leen los códigos reales de las filas 6 a 8 (consecutivas) y esas se eliminan.
  const box = await p.locator(`${GRID} .dsg-container`).first().boundingBox();
  await p.mouse.move(box.x + box.width / 2, box.y + box.height / 2); for (let k = 0; k < 4; k++) await p.mouse.wheel(0, -4000);
  await sleep(900);
  const kill = await p.evaluate(([G, c]) => [...document.querySelectorAll(`${G} .dsg-row:not(.dsg-row-header)`)].slice(6, 9).map((r) => { const e = r.querySelector(`.genus-col-${c}`); return (e?.querySelector("input")?.value ?? e?.innerText ?? "").trim(); }), [GRID, cCode]);
  check("9b0) se identificaron 3 filas consecutivas reales para eliminar", kill.length === 3 && kill.every((c) => /^ZZI-\d{5}$/.test(c)), JSON.stringify(kill));
  const stockBefore = await Promise.all(kill.map(stockZ));
  await press(p, false, 6, cProv);
  await p.keyboard.press("Shift+ArrowDown"); await p.keyboard.press("Shift+ArrowDown");
  await p.locator('[data-testid$="-delete-rows"]').first().click();
  const confirmDel = p.locator("[role=dialog]").getByRole("button", { name: /Eliminar|Confirmar|Sí/i }).first();
  if (await confirmDel.isVisible().catch(() => false)) await confirmDel.click();
  const endDel = Date.now() + 30_000; let anul = 0;
  while (Date.now() < endDel) { anul = (await q(`select count(*)::int n from inv_me_ingresos where payload->>'codigo' = any($1) and coalesce((payload->>'anulado')::boolean,false)=true`, [kill]))[0].n; if (anul === 3) break; await sleep(500); }
  const stockAfter = await Promise.all(kill.map(stockZ));
  check("9b) eliminar 3 filas: quedan anuladas (trazables) y el stock del código se revierte", anul === 3 && stockAfter.every((s) => s === 0) && stockBefore.every((s) => s > 0), `anul=${anul} antes=${stockBefore} después=${stockAfter}`);
  await sleep(1500);
  check("9c) las filas eliminadas desaparecen de la vista (sin tachados)", (await p.locator(".genus-cell-anulado").count()) === 0 && !(await p.evaluate((k) => k.some((c) => document.body.innerText.includes(c)), kill)));

  // 10) fila incompleta: las filas en blanco son REALES (como Ingresos MP); se escribe una sola celda, persiste tras recargar y sigue sin ser ingreso con stock
  const stockAntes10 = (await q(`select count(*)::int n from inv_me_ingresos where coalesce(payload->>'codigo','')<>''`))[0].n;
  const colCode = await colIdx(p, "código");
  const findBlank = () => p.evaluate(([G, c, cp]) => {
    const rows = [...document.querySelectorAll(`${G} .dsg-row:not(.dsg-row-header)`)];
    const txt = (r, k) => { const e = r.querySelector(`.genus-col-${k}`); return e ? (e.querySelector("input,textarea")?.value || e.innerText || "").trim() : null; };
    const r = rows.find((x) => txt(x, c) === "" && txt(x, cp) === "");
    const el = r?.querySelector(`.genus-col-${cp}`); if (!el) return null;
    el.scrollIntoView({ block: "center" });
    const b = el.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  }, [GRID, colCode, cProv]);
  let lastRow = null;
  for (let t = 0; t < 14 && !lastRow; t++) {
    lastRow = await findBlank();
    if (!lastRow) { await p.mouse.move(600, 500); await p.mouse.wheel(0, 3000); await sleep(400); }
  }
  check("10-pre) hay filas en blanco REALES al final de la planilla", Boolean(lastRow));
  if (lastRow) { await sleep(300); lastRow = (await findBlank()) ?? lastRow; await p.mouse.click(lastRow.x, lastRow.y); await p.keyboard.type("INCOMPLETA-ZI"); await p.keyboard.press("ArrowUp"); }
  await settle(p, 20_000);
  const endD = Date.now() + 20_000; let dn = 0;
  while (Date.now() < endD) { dn = (await q(`select count(*)::int n from inv_me_ingresos where payload->>'proveedor' = 'INCOMPLETA-ZI' and coalesce(payload->>'codigo','')=''`))[0].n; if (dn >= 1) break; await sleep(500); }
  check("10) fila incompleta: queda guardada en PostgreSQL como fila real (sin código: no suma stock)", dn === 1 && (await q(`select count(*)::int n from inv_me_ingresos where coalesce(payload->>'codigo','')<>''`))[0].n === stockAntes10 && (await q(`select count(*)::int n from inv_sheet_drafts where resource='me_ingresos'`))[0].n === 0);
  await p.reload();
  await openStock(p);
  await sleep(1500);
  let back = false;
  for (let t = 0; t < 80 && !back; t++) {
    back = await p.evaluate(() => [...document.querySelectorAll("input")].some((i) => i.value === "INCOMPLETA-ZI") || /INCOMPLETA-ZI/.test(document.body.innerText));
    if (back) break;
    await p.mouse.move(600, 500);
    await p.mouse.wheel(0, 450);
    await sleep(250);
  }
  if (!back) console.log("DEBUG 10b:", JSON.stringify(await p.evaluate(([G]) => { const c = document.querySelector(`${G} .dsg-container`); return { top: c?.scrollTop, h: c?.scrollHeight, ch: c?.clientHeight, filas: document.querySelectorAll(`${G} .dsg-row`).length, html: /INCOMPLETA-ZI/.test(document.documentElement.innerHTML) }; }, [GRID])), JSON.stringify(await q(`select load_seq, payload->>'codigo' c, payload->>'proveedor' pv from inv_me_ingresos where payload->>'proveedor'='INCOMPLETA-ZI'`)), JSON.stringify(await q(`select count(*)::int n from inv_me_ingresos`)));
  check("10b) tras recargar la fila incompleta sigue ahí", back);

  // 12) integridad
  check("12) ninguna edición creó salidas ni movimientos ajenos", (await movs()) === movBefore);
  const dup = await q(`select payload->>'ingresoNro' c, count(*)::int n from inv_me_ingresos where payload->>'codigo' like 'ZZI-%' group by 1 having count(*) > 1`);
  check("12b) sin ingresos duplicados", dup.length === 0);
  clearInterval(watcher);
  console.log(`latencia PATCH (ms): n=${lat.length} p50=${Math.round(pct(lat, 50))} p95=${Math.round(pct(lat, 95))} p99=${Math.round(pct(lat, 99))}`);
  await u.ctx.close();
} catch (e) { console.error(e); check("ejecución sin excepciones", false, String(e?.message ?? e)); }
await cleanupAll();
await pool.end(); await browser.close();
const fails = results.filter((r) => !r.ok);
console.log(`\n${results.length - fails.length}/${results.length} OK`);
process.exit(fails.length ? 1 : 0);
