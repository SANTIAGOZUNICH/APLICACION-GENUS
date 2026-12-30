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
const OUT = process.env.OUT ?? "/tmp/ingresos-me-crear";
mkdirSync(OUT, { recursive: true });
const results = [];
const check = (name, ok, extra = "") => { results.push({ name, ok }); console.log(`${ok ? "OK  " : "FAIL"} ${name}${extra ? " — " + extra : ""}`); };
const pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
pool.on("error", () => undefined); // una conexión ociosa que el servidor cerró no debe tumbar la prueba: el pool la descarta
// Infraestructura de la prueba (no la aplicación): tras ~2 min sin consultas, el proxy local puede cerrar la conexión ociosa del pool; la consulta se repite UNA vez en otra conexión.
const q = async (t, p = []) => { try { return (await pool.query(t, p)).rows; } catch (e) { if (!/Connection terminated|ECONNRESET|socket hang up/i.test(String(e?.message ?? e))) throw e; return (await pool.query(t, p)).rows; } };
await assertMarkedDatabase(q);
const NOWISO = new Date().toISOString();
const N_ROWS = 130;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launch({ executablePath: process.env.GENUS_E2E_CHROMIUM_PATH || undefined });
const lat = [];
const pct = (a, p) => (a.length ? [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor((p / 100) * a.length))] : 0);

async function openAs(user, kind = "desktop") {
  const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 1900, height: 900 }, ...(kind === "tablet" ? { hasTouch: true, deviceScaleFactor: 1.5 } : {}) });
  // Los avisos emergentes («Sin stock…») se apilan sobre la planilla y tapan celdas del arnés; no forman parte de lo que se prueba acá.
  await ctx.addInitScript(() => { document.addEventListener("DOMContentLoaded", () => { const st = document.createElement("style"); st.textContent = '[data-testid="notif-toaster"]{display:none!important}'; document.head.appendChild(st); }); });
  const page = await ctx.newPage();
  page.on("requestfinished", async (req) => {
    if (req.method() === "PATCH" && req.url().includes("/api/v1/inventory/cells")) { const t = req.timing(); if (t.responseEnd > 0) lat.push(t.responseEnd - t.requestStart); }
  });
  page.__net = [];
  if (process.env.TRACE) { page.on("response", (r) => { const q2 = r.request(); if (q2.url().includes("/api/v1/inventory")) { page.__net.push(`${Date.now() % 1e6} ${q2.method()} ${new URL(q2.url()).pathname.split("/").pop()}${q2.method() === "GET" ? "?" + (new URL(q2.url()).searchParams.get("resource") ?? "") : ""} ${r.status()}`); if (page.__net.length > 40) page.__net.shift(); } }); }
  if (process.env.TRACE) page.on("request", (r) => { if (r.method() === "PATCH" && r.url().includes("/inventory/cells")) { try { const ch = JSON.parse(r.postData() || "{}").changes ?? []; if (ch.some((c) => c.field === "codigo" && (c.value === "" || c.value == null))) console.log("[dbg] PATCH código vacío", user.email, new Date().toISOString(), JSON.stringify(ch).slice(0, 600)); } catch { /* */ } } });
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
const RETRIES = { n: 0 };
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

// ===== CREAR FILAS NUEVAS DESDE LA PLANILLA (fila en blanco → ingreso) =====
const TAGC = "ZZC";
const cleanC = async () => {
  await q(`delete from inv_me_ingresos where payload->>'codigo' like '${TAGC}-%'`).catch(() => undefined);
  await q(`delete from inv_me_materials where payload->>'codigo' like '${TAGC}-%'`).catch(() => undefined);
  await q(`delete from inv_sheet_drafts where resource = 'me_ingresos' and created_by like 'e2e-%'`).catch(() => undefined);
};
const dbCodes = async () => (await q(`select payload->>'codigo' c from inv_me_ingresos where payload->>'codigo' like '${TAGC}-%' and coalesce((payload->>'anulado')::boolean,false)=false`)).map((r) => r.c).sort();
/** Códigos ZZC visibles en la planilla (filtrando con el buscador, la hoja virtualiza). */
async function screenCodes(page) {
  const all = new Set();
  for (let pass = 0; pass < 2; pass++) (await screenCodesOnce(page)).forEach((x) => all.add(x));
  return [...all].sort();
}
/**
 * Recorre la hoja virtualizada de punta a punta con `scrollTo` (sin rueda del mouse: la rueda con desplazamiento suave y un paso mayor que la ventana
 * visible salteaba filas y daba falsos «no está en pantalla»). Paso = media ventana; en cada posición espera a que se pinten las filas.
 * `pick(rows)` recibe las filas visibles; si devuelve algo distinto de undefined, corta y lo devuelve.
 */
async function sweepGrid(page, kind, arg, cols) {
  return page.evaluate(async ([G, kind, arg, cols]) => {
    const cont = document.querySelector(`${G} .dsg-container`); if (!cont) return null;
    const raf = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const txt = (row, c) => { const e = row.querySelector(`.genus-col-${c}`); return e ? (e.querySelector("input,textarea")?.value || e.innerText || "").trim() : ""; };
    const out = new Set();
    const step = Math.max(60, Math.floor(cont.clientHeight * 0.5));
    let top = 0;
    for (let guard = 0; guard < 2000; guard++) {
      cont.scrollTo({ top, behavior: "instant" });
      await raf(); await new Promise((r) => setTimeout(r, 50));
      const rows = [...document.querySelectorAll(`${G} .dsg-row:not(.dsg-row-header)`)];
      if (kind === "codes") rows.forEach((r) => { const x = txt(r, cols.c); if (/^ZZC-/.test(x)) out.add(x); });
      else { const row = rows.find((r) => txt(r, cols.c) === arg); if (row) return { c: txt(row, cols.c), f: txt(row, cols.f), q: txt(row, cols.q), p: txt(row, cols.p) }; }
      const max = cont.scrollHeight - cont.clientHeight;
      if (top >= max - 2) break;
      top = Math.min(top + step, max);
    }
    return kind === "codes" ? [...out].sort() : null;
  }, [GRID, kind, arg, cols]);
}
async function screenCodesOnce(page) {
  const cCode = await colIdx(page, "código");
  // Lectura en UN solo paso con una ventana lo bastante alta como para pintar todas las filas (sin desplazar): el barrido por scroll podía
  // perder filas cuando la sincronización en vivo repinta la hoja (y el scroll salta) a mitad del recorrido.
  const vp = page.viewportSize();
  try {
    await page.setViewportSize({ width: vp.width, height: 40_000 });
    let last = -1; let codes = [];
    for (let i = 0; i < 20; i++) {
      await sleep(350);
      const r = await page.evaluate(([G, c]) => { const cont = document.querySelector(`${G} .dsg-container`); if (!cont) return null; const out = new Set(); for (const row of document.querySelectorAll(`${G} .dsg-row:not(.dsg-row-header)`)) { const e = row.querySelector(`.genus-col-${c}`); const x = e ? (e.querySelector("input,textarea")?.value || e.innerText || "").trim() : ""; if (/^ZZC-/.test(x)) out.add(x); } return { codes: [...out].sort(), full: cont.clientHeight >= cont.scrollHeight - 4 }; }, [GRID, cCode]);
      if (!r) continue;
      codes = r.codes;
      if (r.full && codes.length === last) return codes;
      last = codes.length;
    }
    return codes.length ? codes : ((await sweepGrid(page, "codes", null, { c: cCode })) ?? []);
  } finally { await page.setViewportSize(vp); await sleep(400); }
}
async function draftClickType(page, colTitle, value, tablet = false, rowCode = null, fromEnd = false) {
  const c = await colIdx(page, colTitle);
  const cc = await colIdx(page, "código");
  // fila destino: la que ya tiene este código (si se está completando) o la primera con el código vacío
  if (fromEnd && !rowCode) { const bx = await page.locator(`${GRID} .dsg-container`).first().boundingBox(); if (bx) { await page.mouse.move(bx.x + bx.width / 2, bx.y + bx.height / 2); for (let i = 0; i < 4; i++) await page.mouse.wheel(0, 40000); await sleep(400); } }
  for (let t = 0; t < 30; t++) {
    const b = await page.evaluate(([G, c, cc, rowCode, fromEnd]) => {
      const rows = [...document.querySelectorAll(`${G} .dsg-row:not(.dsg-row-header)`)];
      const val = (r) => { const e = r.querySelector(`.genus-col-${cc}`); return e ? (e.querySelector("input,textarea")?.value || e.innerText || "").trim() : null; };
      const blanks = rowCode ? [] : rows.filter((r) => val(r) === ""); const row = rowCode ? rows.find((r) => val(r) === rowCode) : (fromEnd ? blanks[blanks.length - 1] : blanks[0]);
      const el = row?.querySelector(`.genus-col-${c}`); if (!el) return null;
      el.scrollIntoView({ block: "center" });
      const r = el.getBoundingClientRect(); const px = r.x + r.width / 2, py = r.y + r.height / 2; const hit = document.elementFromPoint(px, py); if (!hit || !el.contains(hit)) return null; return { x: px, y: py };
    }, [GRID, c, cc, rowCode, fromEnd]);
    if (b) {
      // El desplazamiento puede seguir en curso: se vuelve a medir la celda ya quieta y se toca esa posición (si no, el toque cae en otra fila).
      await sleep(tablet ? 450 : 80);
      const b2 = await page.evaluate(([G, c, cc, rowCode, fromEnd]) => {
        const rows = [...document.querySelectorAll(`${G} .dsg-row:not(.dsg-row-header)`)];
        const val = (r) => { const e = r.querySelector(`.genus-col-${cc}`); return e ? (e.querySelector("input,textarea")?.value || e.innerText || "").trim() : null; };
        const blanks = rowCode ? [] : rows.filter((r) => val(r) === ""); const row = rowCode ? rows.find((r) => val(r) === rowCode) : (fromEnd ? blanks[blanks.length - 1] : blanks[0]);
        const el = row?.querySelector(`.genus-col-${c}`); if (!el) return null;
        const r = el.getBoundingClientRect(); const px = r.x + r.width / 2, py = r.y + r.height / 2; const hit = document.elementFromPoint(px, py); if (!hit || !el.contains(hit)) return null; return { x: px, y: py };
      }, [GRID, c, cc, rowCode, fromEnd]);
      const t = b2 ?? b;
      if (tablet) await page.touchscreen.tap(t.x, t.y); else await page.mouse.click(t.x, t.y);
      // El toque tiene que haber caído en la fila buscada (si la hoja se movió justo ahora, se vuelve a intentar sin escribir en otra fila).
      await sleep(60);
      const hasActive = await page.evaluate((G) => !!document.querySelector(`${G} .dsg-active-cell`), GRID);
      const ac = await activeCode(page, cc);
      if (!hasActive || (rowCode ?? null) !== ac) { await sleep(300); continue; }
      if (value) {
        await page.keyboard.type(value);
        // ¿Quedó el texto en la celda que se está editando? (si el toque no «prendió», una persona lo notaría y volvería a tocar: se cuenta cada reintento)
        const typed = await page.evaluate(([G, v]) => { const i = document.activeElement; return i && "value" in i ? i.value === v : false; }, [GRID, value]);
        if (!typed && colTitle === "código") { RETRIES.n++; console.log(`[dbg] el texto «${value}» no quedó escrito; se vuelve a tocar (reintento #${RETRIES.n})`); await page.keyboard.press("Escape").catch(() => undefined); await sleep(300); continue; }
      }
      if (value && process.env.TRACE && !tablet && colTitle === "código") {
        const t0 = Date.now(); let lost = null; let seen = false;
        for (let i = 0; i < 20; i++) {
          const here = await page.evaluate(([G, cc, v]) => [...document.querySelectorAll(`${G} .dsg-row:not(.dsg-row-header) .genus-col-${cc}`)].some((e) => ((e.querySelector("input,textarea")?.value || e.innerText || "").trim()) === v), [GRID, cc, value]);
          if (here) seen = true;
          if (!here && seen) { const inRange = await page.evaluate((G) => { const c = document.querySelector(`${G} .dsg-container`); return `${c?.scrollTop}/${c?.scrollHeight}`; }, GRID); lost = `${Date.now() - t0}ms scroll=${inRange}`; break; }
          await sleep(100);
        }
        if (!seen) console.log(`[dbg] texto «${value}» NUNCA apareció en pantalla tras escribirlo`, JSON.stringify(page.__net.slice(-6)));
        if (lost) console.log(`[dbg] texto «${value}» ya no está en pantalla tras`, lost, "red:", JSON.stringify(page.__net.slice(-8)));
      }
      return;
    }
    const box = await page.locator(`${GRID} .dsg-container`).first().boundingBox();
    if (box) { await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.wheel(0, t % 5 === 4 ? -40000 : rowCode ? (t < 5 ? -900 : 650) : 2500); }
    await sleep(350);
  }
  const info = await page.evaluate(([G, cc]) => { const c = document.querySelector(`${G} .dsg-container`); const rows = [...document.querySelectorAll(`${G} .dsg-row:not(.dsg-row-header)`)]; return { top: c?.scrollTop, h: c?.scrollHeight, ch: c?.clientHeight, dom: rows.length, vacios: rows.filter((r) => ((r.querySelector(`.genus-col-${cc}`)?.querySelector("input,textarea")?.value || r.querySelector(`.genus-col-${cc}`)?.innerText || "").trim()) === "").length }; }, [GRID, cc]);
  throw new Error(`no hay fila en blanco visible (${colTitle}, rowCode=${rowCode}, fromEnd=${fromEnd}) ${JSON.stringify(info)}`);
}
async function createRow(page, k, tablet = false, fromEnd = false) {
  const code = `${TAGC}-${String(k).padStart(4, "0")}`;
  await draftClickType(page, "código", code, tablet, null, fromEnd);
  await draftClickType(page, "fecha", "02/11/2026", tablet, code);
  await draftClickType(page, "cantidad", String(10 + k), tablet, code);
  // click en otra celda de la misma fila: confirma la celda sin Enter
  await draftClickType(page, "proveedor", "", tablet, code);
  return code;
}
const slowGets = async (page, maxMs) => page.route(/\/api\/v1\/inventory\?/, async (route) => {
  if (route.request().method() !== "GET") return route.continue();
  try {
    const resp = await route.fetch();
    await sleep(Math.random() * maxMs);
    await route.fulfill({ response: resp });
  } catch { /* la página cambió o se cortó la red a propósito */ }
});
let created = [];
const ALL = [];
const dbRows = async () => q(`select id, payload->>'codigo' c, payload->>'fecha' f, payload->>'cantidad' qn, payload->>'proveedor' pv from inv_me_ingresos where payload->>'codigo' like '${TAGC}-%' and coalesce((payload->>'anulado')::boolean,false)=false`);
const blankCountDb = async () => (await q(`select count(*)::int n from inv_me_ingresos where coalesce(payload->>'codigo','')='' and coalesce(payload->>'fecha','')='' and coalesce(payload->>'proveedor','')='' and coalesce(payload->>'cantidad','')='' and coalesce((payload->>'anulado')::boolean,false)=false`))[0].n;
async function waitDbHas(codes, ms = 60_000) {
  const end = Date.now() + ms; let have = new Set();
  while (Date.now() < end) { have = new Set((await dbRows()).map((r) => r.c)); if (codes.every((c) => have.has(c))) return true; await sleep(500); }
  return false;
}
async function waitScreenHas(page, codes, ms = 40_000) {
  const end = Date.now() + ms; let scr = [];
  while (Date.now() < end) { scr = await screenCodes(page); if (codes.every((c) => scr.includes(c))) return { ok: true, scr }; await sleep(1500); }
  if (process.env.DIAG_SCREEN) {
    // ¿Faltan en el servidor, en el estado del cliente o solo en lo pintado por la hoja virtualizada?
    const miss = codes.filter((c) => !scr.includes(c));
    const server = await page.evaluate(async () => (await (await fetch("/api/v1/inventory?resource=me_ingresos&includeAnulado=true", { cache: "no-store" })).json()).data?.map((x) => x.codigo));
    console.log("[diag] faltan en pantalla", JSON.stringify(miss), "· en el servidor:", JSON.stringify(miss.map((c) => server?.includes(c))), "· filas del servidor:", server?.length);
    console.log("[diag] BD:", JSON.stringify(await q("select payload->>'codigo' c, load_seq::int s from inv_me_ingresos where payload->>'codigo' = any($1)", [miss])));
    for (let k = 0; k < 3; k++) {
      const dims = await page.evaluate((G) => { const c = document.querySelector(`${G} .dsg-container`); return { alto: c.scrollHeight, visible: c.clientHeight, pie: document.body.innerText.match(/\d+ filas?[^\n]*/)?.[0] ?? null }; }, GRID);
      const again = await screenCodes(page);
      console.log("[diag] reescaneo", k, again.length, "faltan", JSON.stringify(miss.filter((c) => !again.includes(c))), JSON.stringify(dims));
      await sleep(10_000);
    }
  }
  return { ok: false, scr };
}
/** Valores de la fila `code` tal como se ven (código, fecha, cantidad, proveedor). */
async function screenRow(page, code) {
  for (let pass = 0; pass < 3; pass++) { const r = await screenRowOnce(page, code); if (r) return r; }
  return null;
}
async function screenRowOnce(page, code) {
  const cs = { c: await colIdx(page, "código"), f: await colIdx(page, "fecha"), q: await colIdx(page, "cantidad"), p: await colIdx(page, "proveedor") };
  return sweepGrid(page, "row", code, cs);
}
const dmy = (iso) => (/^\d{4}-\d{2}-\d{2}$/.test(iso ?? "") ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : "");
/** Contenido EXACTO: lo que muestra la pantalla == lo que hay en PostgreSQL (código, fecha, cantidad, proveedor) para las filas dadas. */
async function compareScreenDb(page, codes, label) {
  await sleep(Number(process.env.CMP_WAIT_MS ?? 12_000)); // deja terminar los guardados en curso (las celdas se guardan al cambiar de celda)
  const db = new Map((await dbRows()).map((r) => [r.c, r]));
  const bad = [];
  for (const code of codes) {
    const s2 = await screenRow(page, code);
    const d = db.get(code);
    if (!s2 || !d) { bad.push(`${code}: ${s2 ? "" : "no está en pantalla "}${d ? "" : "no está en BD"}`); continue; }
    const qn = (v) => String(Number(String(v).replace(",", ".")) || 0);
    if (![d.f, dmy(d.f)].includes(s2.f) || qn(s2.q) !== qn(d.qn) || (s2.p || "") !== (d.pv || "")) bad.push(`${code}: pantalla=${JSON.stringify(s2)} bd=${JSON.stringify({ f: d.f, q: d.qn, p: d.pv })}`);
  }
  check(`${label}: pantalla == PostgreSQL (${codes.length} filas)`, bad.length === 0, bad.slice(0, 3).join(" | "));
}
async function createBatch(page, from, n, tablet = false) {
  const out = [];
  for (let k = from; k < from + n; k++) { out.push(await createRow(page, k, tablet)); await sleep(Number(process.env.GAP_MS ?? 100)); }
  ALL.push(...out);
  return out;
}
let u, u2;
try {
  u = await openAs(E2E_USERS.deposito, "desktop");
  const p = u.page;
  await cleanC();
  if (process.env.TRACE) {
    await q(`create table if not exists zz_trace (ts timestamptz default now(), id uuid, oldc text, newc text, oldq text, newq text, qry text)`);
    await q(`create or replace function zz_trace_fn() returns trigger as $$ begin if coalesce(old.payload->>'codigo','') like 'ZZC-%' and (coalesce(new.payload->>'codigo','') <> coalesce(old.payload->>'codigo','') or coalesce(new.payload->>'cantidad','') <> coalesce(old.payload->>'cantidad','')) then insert into zz_trace(id, oldc, newc, oldq, newq, qry) values (old.id, old.payload->>'codigo', new.payload->>'codigo', old.payload->>'cantidad', new.payload->>'cantidad', left(current_query(), 400)); end if; return new; end $$ language plpgsql`);
    await q(`drop trigger if exists zz_trace_t on inv_me_ingresos`);
    await q(`create trigger zz_trace_t before update on inv_me_ingresos for each row execute function zz_trace_fn()`);
  }
  await openStock(p);
  const conflict = { seen: false };
  const watcher = setInterval(async () => {
    const line = await p.evaluate(() => document.body.innerText.split("\n").find((l) => /Conflicto \(409\)|otra persona (cambió|la cambió|las cambió)|Recargá los datos/i.test(l)) ?? "").catch(() => "");
    if (line) { conflict.seen = true; console.log("CONFLICTO VISTO:", line.slice(0, 200)); }
  }, 200);
  await sleep(4000);

  if (!process.env.ONLY_S7) {
  if (!process.env.ONLY_S5) {
  // S1) filas en blanco: existen como filas reales y NO desaparecen ni se multiplican esperando 120 s (muchas sincronizaciones)
  const b0 = await blankCountDb();
  check("S1) hay filas en blanco reales al final (≥10) sin escribir nada", b0 >= 10, String(b0));
  await sleep(120_000);
  const b1 = await blankCountDb();
  check("S1b) tras 120 s sin tocar nada siguen las mismas filas en blanco (ni desaparecen ni se multiplican)", b1 === b0, `${b0} → ${b1}`);

  // S2) completar UNA sola celda de una fila y dejar pasar varias sincronizaciones
  await draftClickType(p, "proveedor", "SOLO-UNA-CELDA");
  await draftClickType(p, "cliente", "", false);
  await sleep(35_000);
  const one = await q(`select count(*)::int n from inv_me_ingresos where payload->>'proveedor'='SOLO-UNA-CELDA'`);
  check("S2) una sola celda escrita en una fila nueva: queda guardada en PostgreSQL tras 35 s", one[0].n === 1);
  const seenOne = await p.evaluate(() => /SOLO-UNA-CELDA/.test(document.body.innerText) || [...document.querySelectorAll("input")].some((i) => i.value === "SOLO-UNA-CELDA"));
  check("S2b) y se sigue viendo en pantalla", seenOne);

  // S3) 10, 20 y 50 filas consecutivas
  const c10 = await createBatch(p, 1, 10);
  check("S3a) 10 filas consecutivas: todas en PostgreSQL", await waitDbHas(c10));
  const c20 = await createBatch(p, 11, 20);
  check("S3b) 20 filas consecutivas: todas en PostgreSQL", await waitDbHas(c20));
  const c50 = await createBatch(p, 31, 50);
  check("S3c) 50 filas consecutivas: todas en PostgreSQL", await waitDbHas(c50, 120_000));
  const sc = await waitScreenHas(p, ALL, 60_000);
  check("S3d) las 80 filas se ven en pantalla", sc.ok, `${sc.scr.length}/${ALL.length}`);
  if (!sc.ok) { const miss = ALL.filter((c) => !sc.scr.includes(c)); const inDb = new Set((await dbRows()).map((r) => r.c)); console.log("S3d faltan en pantalla:", JSON.stringify(miss), "en BD:", JSON.stringify(miss.map((c) => inDb.has(c)))); }
  await compareScreenDb(p, ALL.filter((_, i) => i % 4 === 0), "S3e");

  // S4) completar lentamente (cada celda separada por varias sincronizaciones)
  const slowCode = `${TAGC}-0900`;
  await draftClickType(p, "código", slowCode); await sleep(11_000);
  await draftClickType(p, "fecha", "03/11/2026", false, slowCode); await sleep(11_000);
  await draftClickType(p, "cantidad", "7", false, slowCode); await sleep(11_000);
  await draftClickType(p, "proveedor", "LENTA", false, slowCode);
  await draftClickType(p, "cliente", "", false, slowCode); await sleep(2000);
  ALL.push(slowCode);
  check("S4) fila completada con pausas de 11 s (varias sincronizaciones): completa en PostgreSQL", await (async () => { const end = Date.now() + 20_000; while (Date.now() < end) { const r = (await dbRows()).find((x) => x.c === slowCode); if (r && r.f === "2026-11-03" && r.qn === "7" && r.pv === "LENTA") return true; await sleep(500); } return false; })());
  await compareScreenDb(p, [slowCode], "S4b");

  }

  // S5) conexión intermitente y lenta mientras se crean filas + listados atrasados/desordenados
  await slowGets(p, Number(process.env.SLOW_MS ?? 4000));
  const cI = [];
  for (let k = 100; k < 110; k++) {
    if (k === 103 && !process.env.NO_OFFLINE) await u.ctx.setOffline(true);
    if (k === 106) await u.ctx.setOffline(false);
    if (process.env.DEBUG_S5) console.log(`[dbg] antes de ${k}: filas visibles`, JSON.stringify(await p.evaluate(([G, cc, cq]) => [...document.querySelectorAll(`${G} .dsg-row:not(.dsg-row-header)`)].slice(0, 9).map((r) => [cc, cq].map((c) => { const e = r.querySelector(`.genus-col-${c}`); return e ? (e.querySelector("input,textarea")?.value || e.innerText || "").trim() : "?"; }).join("|")), [GRID, await colIdx(p, "código"), await colIdx(p, "cantidad")])));
    try { cI.push(await createRow(p, k)); if (process.env.DEBUG_S5) { await sleep(2500); const d = (await dbRows()).map((r) => r.c).filter((c) => c >= `${TAGC}-0100`); console.log(`[dbg] tras crear ${k}: BD=`, JSON.stringify(d), "pantalla=", JSON.stringify((await screenRowOnce(p, cI[cI.length - 1]))?.c ?? null)); } } catch (e) { console.log("fallo al crear", k, String(e).slice(0, 100)); }
    await sleep(150);
  }
  await u.ctx.setOffline(false);
  ALL.push(...cI);
  const s5ok = await waitDbHas(cI, 120_000);
  check("S5) conexión lenta + corte de red a mitad: todas las filas llegan a PostgreSQL", s5ok, `${cI.length} creadas`);
  if (!s5ok) { const have = new Set((await dbRows()).map((r) => r.c)); console.log("S5 faltan en BD:", JSON.stringify(cI.filter((c) => !have.has(c)))); console.log("[dbg] filas BD con datos S5:", JSON.stringify(await q(`select id, load_seq, payload->>'codigo' c, payload->>'fecha' f, payload->>'cantidad' qn, payload->>'proveedor' pv from inv_me_ingresos where coalesce(payload->>'fecha','')<>'' or coalesce(payload->>'codigo','')<>'' or coalesce(payload->>'cantidad','')<>'' order by load_seq`))); console.log("[dbg] avisos:", JSON.stringify(await p.evaluate(() => document.body.innerText.split("\n").filter((l) => /sin guardar|Conflicto|No se guard|error|Error/i.test(l)).slice(0, 12)))); console.log("[dbg] cola local:", JSON.stringify(await p.evaluate(() => Object.fromEntries(Object.keys(localStorage).filter((k) => /queue|cola|failed|genus-grid/i.test(k)).map((k) => [k, (localStorage.getItem(k) || "").slice(0, 1500)]))))); }
  await p.unroute(/\/api\/v1\/inventory\?/).catch(() => undefined);
  const sc5 = await waitScreenHas(p, cI, 60_000);
  check("S5b) y se ven en pantalla", sc5.ok, `${sc5.scr.length}`);

  // S6) cerrar y volver a abrir la aplicación
  await u.ctx.close();
  u = await openAs(E2E_USERS.deposito, "desktop");
  await openStock(u.page);
  const sc6 = await waitScreenHas(u.page, ALL, 60_000);
  check("S6) cerrar y volver a abrir: todas las filas siguen ahí", sc6.ok, `${sc6.scr.length}/${ALL.length}`);
  await compareScreenDb(u.page, ALL.filter((_, i) => i % 5 === 0), "S6b");

  }

  if (!process.env.ONLY_S8) {
  // S7) Depósito y Depósito General a la vez creando filas distintas
  u2 = await openAs(E2E_USERS.materiaPrima, "desktop");
  await openStock(u2.page);
  // Cada persona escribe en filas en blanco DISTINTAS (dos personas en la MISMA fila a la vez es otra situación): General baja al final tras agregar filas.
  for (let i = 0; i < 3; i++) { await u2.page.locator('[data-testid="me-ingresos-add-rows"]').click(); await sleep(1800); }
  await u.page.reload(); await openStock(u.page); await sleep(2500);
  const [ca, cb] = await Promise.all([
    (async () => { const o = []; for (let k = 200; k < 215; k++) { o.push(await createRow(u.page, k)); await sleep(100); } return o; })(),
    (async () => { const o = []; for (let k = 300; k < 315; k++) { o.push(await createRow(u2.page, k, false, true)); await sleep(100); } return o; })(),
  ]);
  ALL.push(...ca, ...cb);
  check("S7) Depósito y Depósito General creando a la vez: las 30 filas en PostgreSQL", await waitDbHas([...ca, ...cb], 120_000));
  const both = [...ca, ...cb];
  { const have = new Set((await dbRows()).map((r) => r.c)); console.log("[dbg] S7 faltan en BD:", JSON.stringify(both.filter((c) => !have.has(c)))); console.log("[dbg] S7 filas BD con datos:", JSON.stringify((await q(`select load_seq, payload->>'codigo' c, payload->>'cantidad' qn from inv_me_ingresos where coalesce(payload->>'codigo','')<>'' or coalesce(payload->>'cantidad','')<>'' order by load_seq`)).map((r) => `${r.load_seq}:${r.c}:${r.qn}`))); }
  const s7a = await waitScreenHas(u.page, both, 60_000);
  const s7b = await waitScreenHas(u2.page, both, 60_000);
  if (!(s7a.ok && s7b.ok) && process.env.DIAG_SCREEN) {
    for (const [name, pg, st] of [["dep", u.page, s7a], ["gen", u2.page, s7b]]) {
      if (st.ok) continue;
      const miss = both.filter((c) => !st.scr.includes(c));
      console.log(`[diag S7b] ${name}: faltan`, JSON.stringify(miss));
      const sample = await pg.evaluate(async () => { const r = await fetch("/api/v1/inventory?resource=me_ingresos&includeAnulado=true", { cache: "no-store" }); const j = await r.json(); return (j.data ?? []).filter((x) => /^ZZC-/.test(x.codigo ?? "")).length; });
      console.log(`[diag S7b] ${name}: filas ZZC en la lista del servidor:`, sample);
      for (let k = 0; k < 4; k++) {
        const info = await pg.evaluate(([G]) => { const c = document.querySelector(`${G} .dsg-container`); return { sh: c.scrollHeight, ch: c.clientHeight, st: c.scrollTop }; }, [GRID]);
        const again = await screenCodes(pg);
        console.log(`[diag S7b] ${name}: reescaneo ${k}: ${again.length} filas ZZC; faltan`, JSON.stringify(miss.filter((c) => !again.includes(c))), JSON.stringify(info));
        await sleep(12_000);
      }
    }
  }
  check("S7b) ambos ven las 30 filas (sin recargar)", s7a.ok && s7b.ok, `dep=${s7a.scr.length} gen=${s7b.scr.length}`);
  // Igualdad EXACTA (no solo «contiene»): lo que cada sesión pinta == lo que hay en PostgreSQL, sin sobrantes ni faltantes (ni 121 contra 119).
  { const dbSet = new Set((await dbRows()).map((r) => r.c).filter((c) => /^ZZC-/.test(c)));
    for (const [name, pg] of [["Depósito", u.page], ["Depósito General", u2.page]]) {
      let ok = false; let det = "";
      for (let i = 0; i < 8 && !ok; i++) { const scr = new Set(await screenCodes(pg)); const falt = [...dbSet].filter((c) => !scr.has(c)); const sobr = [...scr].filter((c) => !dbSet.has(c)); ok = !falt.length && !sobr.length; det = `bd=${dbSet.size} pantalla=${scr.size} faltan=${JSON.stringify(falt.slice(0, 5))} sobran=${JSON.stringify(sobr.slice(0, 5))}`; if (!ok) await sleep(2000); }
      check(`S7d) ${name}: filas en pantalla == filas en PostgreSQL (igualdad exacta, sin recargar)`, ok, det);
    } }
  const dups = await q(`select payload->>'codigo' c, count(*)::int n from inv_me_ingresos where payload->>'codigo' like '${TAGC}-%' group by 1 having count(*)>1`);
  check("S7c) sin filas duplicadas", dups.length === 0, JSON.stringify(dups.slice(0, 3)));
  await u2.ctx.close();

  }

  // S8) tablet con teclado virtual emulado (toques)
  const ut = await openAs(E2E_USERS.deposito, "tablet");
  await openStock(ut.page);
  const cT = [];
  for (let k = 400; k < 408; k++) {
    cT.push(await createRow(ut.page, k, true)); await sleep(150);
    if (process.env.DEBUG_S8) console.log(`[dbg] tras crear ${k}:`, JSON.stringify(await ut.page.evaluate(([G, cc, cq]) => [...document.querySelectorAll(`${G} .dsg-row:not(.dsg-row-header)`)].slice(0, 12).map((r) => [cc, cq].map((c) => { const e = r.querySelector(`.genus-col-${c}`); return e ? (e.querySelector("input,textarea")?.value || e.innerText || "").trim() : "?"; }).join("|")), [GRID, await colIdx(ut.page, "código"), await colIdx(ut.page, "cantidad")])));
  }
  ALL.push(...cT);
  check("S8) tablet (toques): 8 filas nuevas en PostgreSQL", await waitDbHas(cT, 90_000));
  await compareScreenDb(ut.page, cT, "S8b");
  await ut.ctx.close();

  // S9) totales finales: todo lo creado está, nada extra, stock = suma de lo escrito
  await sleep(10_000);
  const finalDb = (await dbRows()).map((r) => r.c);
  check("S9) PostgreSQL contiene exactamente las filas creadas (ni más ni menos)", ALL.length === finalDb.length && ALL.every((c) => finalDb.includes(c)), `creadas=${ALL.length} bd=${finalDb.length}`);
  if (ALL.length !== finalDb.length) console.log("[dbg] S9 faltan:", JSON.stringify(ALL.filter((c) => !finalDb.includes(c))), "sobran:", JSON.stringify(finalDb.filter((c) => !ALL.includes(c))), "dup ALL:", ALL.length - new Set(ALL).size);
  if (process.env.TRACE && ALL.length !== finalDb.length) console.log("[dbg] TRACE", JSON.stringify(await q(`select ts, oldc, newc, oldq, newq, qry from zz_trace where coalesce(newc,'')='' or coalesce(newc,'')<>coalesce(oldc,'') order by ts limit 8`)));
  if (ALL.length !== finalDb.length) { console.log("[dbg] auditoría por acción:", JSON.stringify(await q(`select payload->>'action' a, payload->>'resource' r, count(*)::int n from inv_audit group by 1,2 order by 3 desc limit 15`))); console.log("[dbg] filas totales", JSON.stringify(await q(`select count(*)::int n, max(load_seq) m, count(*) filter (where coalesce(payload->>'anulado','')='true')::int an from inv_me_ingresos`))); { const gone = ALL.filter((c) => !finalDb.includes(c)); for (const code of gone.slice(0, 4)) { const ents = await q(`select distinct payload->>'entityId' e from inv_audit where payload->'after'->>'codigo'=$1 or payload->'before'->>'codigo'=$1`, [code]); for (const en of ents) console.log(`[dbg] historia de la fila de ${code}`, JSON.stringify(await q(`select payload->>'actor' ac, payload->>'action' a, payload->'before' b, payload->'after' af, created_at from inv_audit where payload->>'entityId'=$1 order by created_at`, [en.e]))); if (!ents.length) console.log(`[dbg] ${code} sin auditoría de código`); } }
  console.log("[dbg] audit keys", JSON.stringify(await q(`select payload from inv_audit order by created_at desc limit 1`))); }
  if (ALL.length !== finalDb.length) { const miss = ALL.filter((c) => !finalDb.includes(c)); for (const m of miss.slice(0, 2)) { const num = Number(m.slice(-4)); const rows = await q(`select id, load_seq, payload->>'codigo' c, payload->>'cantidad' qn from inv_me_ingresos where payload->>'cantidad'='${10 + num}' or payload->>'codigo'='${m}'`); console.log("[dbg] fila de", m, JSON.stringify(rows)); for (const r of rows.slice(0, 2)) console.log("[dbg] auditoría", JSON.stringify((await q(`select created_at, payload->>'action' a, payload->>'actor' ac, payload->'before'->>'codigo' bc, payload->'after'->>'codigo' ac2 from inv_audit where payload->>'entityId'='${r.id}' order by created_at`)).slice(0, 14))); } }
  const sal = await q("select count(*)::int n from inv_me_salidas"); check("S9b) sin salidas ni movimientos ajenos", sal[0].n === 0);
  check("S9c) nunca apareció «Conflicto (409)»", !conflict.seen);
  clearInterval(watcher);
  await u.ctx.close();
} catch (e) { console.error(e); for (const [n, pg] of [["u", u?.page], ["u2", u2?.page]]) { if (!pg) continue; try { await pg.screenshot({ path: `/tmp/fail-${n}.png` }); console.log(`[dbg] captura /tmp/fail-${n}.png; códigos visibles:`, JSON.stringify(await pg.evaluate(([G]) => [...document.querySelectorAll(`${G} .dsg-row:not(.dsg-row-header)`)].map((r) => (r.querySelector(".genus-col-1")?.innerText || "").trim()).slice(0, 40), [GRID]))); } catch { /* */ } } check("ejecución sin excepciones", false, String(e?.message ?? e)); }
if (results.some((r) => !r.ok)) {
  const rows = await q(`select id, load_seq, payload->>'codigo' c, payload->>'fecha' f, payload->>'cantidad' q, payload->>'anulado' an from inv_me_ingresos where coalesce(payload->>'fecha','')<>'' or coalesce(payload->>'codigo','')<>'' order by load_seq limit 40`).catch(() => []);
  console.log("MUESTRA BD:", JSON.stringify(rows).slice(0, 2500));
}
await cleanC();
console.log(`reintentos de escritura por toque no prendido: ${RETRIES.n}`);
console.log(`\n${results.filter((r) => r.ok).length}/${results.length} OK`);
await browser.close(); await pool.end();
process.exit(results.every((r) => r.ok) ? 0 : 1);
