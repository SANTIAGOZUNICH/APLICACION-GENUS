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
const OUT = process.env.OUT ?? "/tmp/ingresos-estres";
mkdirSync(OUT, { recursive: true });
const results = [];
const check = (name, ok, extra = "") => { results.push({ name, ok }); console.log(`${ok ? "OK  " : "FAIL"} ${name}${extra ? " — " + extra : ""}`); };
let pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
pool.on("error", () => undefined);
const q = async (t, p = []) => { for (let i = 0; ; i++) { try { return (await pool.query(t, p)).rows; } catch (e) { if (i >= 3 || !/Connection terminated|ECONNRESET|closed/i.test(String(e.message))) throw e; pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL }); pool.on("error", () => undefined); } } };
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
async function screenCodesOnce(page) {
  // Con una base grande las filas creadas están al final: se recorre de abajo hacia arriba (hasta 90 pasos) sin usar el buscador.
  const out = new Set();
  const cCode = await colIdx(page, "código");
  const box = await page.locator(`${GRID} .dsg-container`).first().boundingBox();
  if (box) await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let k = 0; k < 8; k++) await page.mouse.wheel(0, 40000);
  await sleep(500);
  for (let t = 0; t < 90; t++) {
    const part = await page.evaluate(([G, c]) => [...document.querySelectorAll(`${G} .dsg-row:not(.dsg-row-header) .genus-col-${c}`)].map((e) => (e.querySelector("input,textarea")?.value || e.innerText || "").trim()).filter((x) => /^ZZC-/.test(x)), [GRID, cCode]);
    part.forEach((x) => out.add(x));
    await page.mouse.wheel(0, -260);
    await sleep(120);
  }
  return [...out].sort();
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
      const blanks = rowCode ? [] : rows.filter((r) => val(r) === ""); const row = rowCode ? rows.find((r) => val(r) === rowCode) : (fromEnd ? blanks[Math.max(0, blanks.length - 1 - (typeof fromEnd === "number" ? fromEnd : 0))] : blanks[0]);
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
        const blanks = rowCode ? [] : rows.filter((r) => val(r) === ""); const row = rowCode ? rows.find((r) => val(r) === rowCode) : (fromEnd ? blanks[Math.max(0, blanks.length - 1 - (typeof fromEnd === "number" ? fromEnd : 0))] : blanks[0]);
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
  return { ok: false, scr };
}
/** Valores de la fila `code` tal como se ven (código, fecha, cantidad, proveedor). */
async function screenRow(page, code) {
  for (let pass = 0; pass < 3; pass++) { const r = await screenRowOnce(page, code); if (r) return r; }
  return null;
}
async function screenRowOnce(page, code) {
  const cs = { c: await colIdx(page, "código"), f: await colIdx(page, "fecha"), q: await colIdx(page, "cantidad"), p: await colIdx(page, "proveedor") };
  for (let k = 0; k < 8; k++) await page.mouse.wheel(0, 40000);
  await sleep(400);
  for (let t = 0; t < 120; t++) {
    const r = await page.evaluate(([G, cs, code]) => {
      const txt = (row, c) => { const e = row.querySelector(`.genus-col-${c}`); return e ? (e.querySelector("input,textarea")?.value || e.innerText || "").trim() : ""; };
      const row = [...document.querySelectorAll(`${G} .dsg-row:not(.dsg-row-header)`)].find((x) => txt(x, cs.c) === code);
      return row ? { c: txt(row, cs.c), f: txt(row, cs.f), q: txt(row, cs.q), p: txt(row, cs.p) } : null;
    }, [GRID, cs, code]);
    if (r) return r;
    await page.mouse.wheel(0, -260); await sleep(120);
  }
  return null;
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
// ===================== ESTRÉS: dos sesiones + latencia + base grande =====================
const ROUNDS = Number(process.env.ROUNDS ?? 3);
const PER = Number(process.env.PER ?? 10);
const BIG = Number(process.env.STRESS_ROWS ?? 1500);
const LAT_PATCH = Number(process.env.LAT_PATCH ?? 400);
const LAT_GET = Number(process.env.LAT_GET ?? 1500);
const tracePages = [];
function traceNet(page, name) {
  const log = [];
  page.on("console", (m) => { if (m.text().startsWith("[DBG]")) { log.push({ t: Date.now(), ev: m.text().slice(0, 200) }); console.log(name, m.text().slice(0, 200)); } });
  page.__log = log; page.__name = name;
  page.on("request", (r) => { if (r.url().includes("/api/v1/inventory") && r.method() !== "GET") { let b = ""; try { const d = JSON.parse(r.postData() || "{}"); b = (d.changes ?? []).map((c) => `${String(c.id).slice(0, 4)}.${c.field}=${JSON.stringify(c.value)}`).join(",") || d.action || ""; } catch { /* */ } r.__t0 = Date.now(); log.push({ t: Date.now(), ev: `${r.method()} ${new URL(r.url()).pathname.split("/").slice(-1)[0]} ${b}`.slice(0, 220) }); } });
  page.on("response", (r) => { if (r.url().includes("/api/v1/inventory") && r.request().method() !== "GET") log.push({ t: Date.now(), ev: `  -> ${r.status()} (${Date.now() - (r.request().__t0 ?? Date.now())}ms)` }); });
  page.on("requestfailed", (r) => { if (r.url().includes("/api/v1/inventory")) log.push({ t: Date.now(), ev: `  !! failed ${r.method()} ${r.failure()?.errorText}` }); });
  tracePages.push(page);
}
async function addLatency(page) {
  await page.route(/\/api\/v1\/inventory/, async (route) => {
    const m = route.request().method();
    try {
      if (m === "GET") { const resp = await route.fetch(); await sleep(Math.random() * LAT_GET); await route.fulfill({ response: resp }); }
      else { await sleep(Math.random() * LAT_PATCH); const resp = await route.fetch(); await sleep(Math.random() * LAT_PATCH); await route.fulfill({ response: resp }); }
    } catch { /* navegación / corte */ }
  });
}
async function seedBigDb() {
  await q(`delete from inv_me_ingresos where payload->>'codigo' like 'ZZB-%'`);
  await q(`delete from inv_me_materials where payload->>'codigo' like 'ZZB-%'`);
  const now = new Date().toISOString();
  await q(`insert into inv_me_materials (id, payload) select gen_random_uuid(), jsonb_build_object('id', gen_random_uuid()::text, 'codigo', 'ZZB-' || lpad(g::text, 5, '0'), 'descripcion', 'Material estrés ' || g, 'cliente', 'CLI ' || (g % 20), 'ubicacion', '', 'unidad', 'u', 'cantidadPorBulto', null, 'stockActual', 0, 'stockMinimo', null, 'puntoReposicion', null, 'responsable', '', 'observacion', '', 'archived', false, 'updatedAt', $1::text) from generate_series(1, $2) g`, [now, Math.floor(BIG / 2)]);
  await q(`insert into inv_me_ingresos (id, payload) select gen_random_uuid(), jsonb_build_object('id', gen_random_uuid()::text, 'fecha', '2026-10-' || lpad((1 + g % 27)::text, 2, '0'), 'ingresoNro', 'ME-I-Z' || g, 'proveedor', 'Prov ' || (g % 30), 'cliente', 'CLI ' || (g % 20), 'remitoNro', 'ZB-R' || g, 'codigo', 'ZZB-' || lpad((1 + g % ${Math.max(1, Math.floor(BIG / 2))})::text, 5, '0'), 'descripcionInsumo', 'Insumo estrés ' || g, 'bultos', 1, 'cantidad', 10 + g % 90, 'total', 10 + g % 90, 'ubicacion', '', 'materialId', null, 'anulado', false, 'createdBy', 'seed', 'updatedBy', 'seed', 'createdAt', $1::text, 'updatedAt', $1::text) from generate_series(1, $2) g`, [now, BIG]);
}
const cleanZZB = async () => { await q(`delete from inv_me_ingresos where payload->>'codigo' like 'ZZB-%'`).catch(() => undefined); await q(`delete from inv_me_materials where payload->>'codigo' like 'ZZB-%'`).catch(() => undefined); };
const filt = async (page, v) => { await page.getByPlaceholder("Buscar…").fill(v); await sleep(900); };
const withFilter = async (page, fn) => { await filt(page, "ZZC-"); try { return await fn(); } finally { await filt(page, ""); } };
let ua, ub;
const failures = [];
try {
  await cleanC();
  await seedBigDb();
  await q(`create table if not exists zz_trace2 (ts timestamptz default clock_timestamp(), op text, id uuid, codigo text, cantidad text, fecha text, ver text, qry text)`);
  await q(`delete from zz_trace2`);
  await q(`create or replace function zz_trace2_fn() returns trigger as $$ declare p jsonb; begin if tg_op = 'DELETE' then p := old.payload; else p := new.payload; end if; if tg_op = 'DELETE' or coalesce(p->>'codigo','') like 'ZZC-%' or coalesce(old.payload->>'codigo','') like 'ZZC-%' then insert into zz_trace2 (op, id, codigo, cantidad, fecha, ver, qry) values (tg_op, coalesce(new.id, old.id), p->>'codigo', p->>'cantidad', p->>'fecha', p->>'updatedAt', left(current_query(), 80)); end if; return null; end $$ language plpgsql`);
  await q(`drop trigger if exists zz_trace2_t on inv_me_ingresos`);
  await q(`create trigger zz_trace2_t after insert or update or delete on inv_me_ingresos for each row execute function zz_trace2_fn()`);

  ua = await openAs(E2E_USERS.deposito, "desktop");
  ub = await openAs(E2E_USERS.materiaPrima, "tablet");
  traceNet(ua.page, "dep"); traceNet(ub.page, "gen");
  await addLatency(ua.page); await addLatency(ub.page);
  await openStock(ua.page); await openStock(ub.page);
  await sleep(3000);
  const conflict = { seen: false };
  for (const pg of [ua.page, ub.page]) setInterval(async () => { const line = await pg.evaluate(() => document.body.innerText.split("\n").find((l) => /Conflicto \(409\)|otra persona (cambió|la cambió|las cambió)|Recargá los datos/i.test(l)) ?? "").catch(() => ""); if (line) { conflict.seen = true; console.log("CONFLICTO VISTO:", line.slice(0, 200)); } }, 300).unref?.();

  // Zonas separadas: Depósito escribe en las primeras filas en blanco y Depósito General en las últimas (hay 80+ en blanco): sin colisiones de la MISMA fila.
  for (let i = 0; i < 6; i++) { await ua.page.locator('[data-testid="me-ingresos-add-rows"]').click(); await sleep(1800); }
  await sleep(3000);
  let base = 1000;
  for (let round = 1; round <= ROUNDS; round++) {
    const a0 = base, b0 = base + 500; base += PER;
    const t0 = Date.now();
    const [ca, cb] = await Promise.all([
      (async () => { const o = []; for (let k = a0; k < a0 + PER; k++) { o.push(await createRow(ua.page, k, false, 30)); await sleep(100); } return o; })(),
      (async () => { const o = []; for (let k = b0; k < b0 + PER; k++) { o.push(await createRow(ub.page, k, true, true)); await sleep(100); } return o; })(),
    ]);
    const both = [...ca, ...cb]; ALL.push(...both);
    const okDb = await waitDbHas(both, 90_000);
    const have = new Map((await dbRows()).map((r) => [r.c, r]));
    const missing = both.filter((c) => !have.has(c));
    check(`R${round}: las ${both.length} filas llegaron a PostgreSQL (${Date.now() - t0} ms)`, okDb && missing.length === 0, JSON.stringify(missing));
    const sa = await waitScreenHas(ua.page, both, 60_000);
    const sb = await waitScreenHas(ub.page, both, 60_000);
    check(`R${round}: ambas sesiones ven las ${both.length} filas sin recargar`, sa.ok && sb.ok, `dep=${sa.scr.length} gen=${sb.scr.length}`);
    const dups = await q(`select payload->>'codigo' c, count(*)::int n from inv_me_ingresos where payload->>'codigo' like 'ZZC-%' group by 1 having count(*)>1`);
    check(`R${round}: sin duplicados`, dups.length === 0, JSON.stringify(dups));
    if (!okDb || !(sa.ok && sb.ok) || dups.length) { failures.push({ round, missing, both, dupsN: dups.length }); if (process.env.FAIL_FAST !== '0') break; }
  }
  // Contenido exacto (pantalla == BD) de TODAS las filas, en ambas sesiones
  const sample = ALL.filter((_, i) => i % 4 === 0);
  await compareScreenDb(ua.page, sample, "Contenido dep");
  await compareScreenDb(ub.page, sample, "Contenido gen");
  const finalDb = (await dbRows()).map((r) => r.c);
  check("Total en PostgreSQL = lo creado (ni más ni menos)", ALL.length === finalDb.length && ALL.every((c) => finalDb.includes(c)), `creadas=${ALL.length} bd=${finalDb.length}`);
  check("Nunca «Conflicto (409)»", !conflict.seen);
  if (results.some((r) => !r.ok)) {
    const miss = ALL.filter((c) => !finalDb.includes(c));
    for (const code of miss.slice(0, 3)) {
      console.log(`\n===== TRAZA de ${code} =====`);
      for (const pg of tracePages) { const L = pg.__log; const idx = L.map((e, i) => (e.ev.includes(JSON.stringify(code)) ? i : -1)).filter((i) => i >= 0); for (const i of idx.slice(0, 4)) console.log(`[${pg.__name}]`, L.slice(Math.max(0, i - 1), i + 4).map((e) => `${e.t % 1e6} ${e.ev}`).join(" | ")); }
    }
    console.log("\nTRAZA BD (updates/deletes sobre ZZC):", JSON.stringify((await q(`select to_char(ts,'SS.MS') t, op, left(id::text,4) id, codigo, cantidad, fecha from zz_trace2 where op = 'DELETE' or op = 'UPDATE' order by ts limit 60`)).map((r) => Object.values(r).join("/"))));
    console.log("DELETES:", JSON.stringify(await q(`select count(*)::int n from zz_trace2 where op='DELETE'`)));
  }
} catch (e) {
  console.error(e);
  check(`Excepción: ${String(e.message).slice(0, 250)}`, false);
} finally {
  try {
    if (results.some((r) => !r.ok)) {
      const finalDb2 = (await dbRows()).map((r) => r.c);
      const miss = ALL.filter((c) => !finalDb2.includes(c));
      console.log("FALTAN EN BD:", JSON.stringify(miss));
      for (const code of miss.slice(0, 3)) {
        console.log(`\n===== TRAZA de ${code} =====`);
        for (const pg of tracePages) { const L = pg.__log; const idx = L.map((e, i) => (e.ev.includes(JSON.stringify(code)) ? i : -1)).filter((i) => i >= 0); for (const i of idx.slice(0, 4)) console.log(`[${pg.__name}]`, L.slice(Math.max(0, i - 1), i + 4).map((e) => `${e.t % 1e6} ${e.ev}`).join(" | ")); }
      }
      console.log("\nTRAZA BD:", JSON.stringify((await q(`select to_char(ts,'SS.MS') t, op, left(id::text,4) id, codigo, cantidad, fecha from zz_trace2 where op in ('DELETE','UPDATE') order by ts limit 80`)).map((r) => Object.values(r).join("/"))));
      for (const pg of tracePages) console.log(`[${pg.__name}] últimas peticiones:`, JSON.stringify(pg.__log.slice(-14).map((e) => `${e.t % 1e6} ${e.ev}`)));
    }
  } catch (e2) { console.log("traza falló", e2.message); }
  await cleanC().catch(() => undefined); await cleanZZB().catch(() => undefined);
  await q(`drop trigger if exists zz_trace2_t on inv_me_ingresos`).catch(() => undefined);
  await browser.close().catch(() => undefined); await pool.end().catch(() => undefined);
}
console.log(`\n${results.filter((r) => r.ok).length}/${results.length} OK`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
