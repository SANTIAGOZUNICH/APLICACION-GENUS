// E2E Chromium (teclado/mouse/portapapeles REALES) de la grilla compartida GenusGrid — PR 4 de 4:
// copiar, cortar, pegar, borrar rangos, manija de relleno (4 direcciones) y guardado en lote, sobre
// Producción → Plan semanal (tabla NO «hoja continua»: la manija de relleno ahora existe en todas las editables).
// Base DESCARTABLE (ver run-grilla-sheets-pr2-local.sh). Verifica contra Postgres y cuenta las requests de red.
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { chromium, request } from "playwright";
import { assertE2eEnvironment, assertMarkedDatabase } from "./e2e-safety.mjs";
import { E2E_PASSWORD, E2E_USERS } from "./e2e-fixtures.mjs";

const require = createRequire(import.meta.url);
const { Pool, neonConfig } = require("@neondatabase/serverless");
neonConfig.webSocketConstructor = require("ws");

assertE2eEnvironment();
const BASE = process.env.GENUS_E2E_BASE_URL ?? "http://localhost:3280";
const OUT = process.env.OUT ?? "/tmp/grilla-sheets-pr4";
mkdirSync(OUT, { recursive: true });
const results = [];
const check = (name, ok, extra = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${extra ? " — " + extra : ""}`);
};
const pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
const q = async (text, params = []) => (await pool.query(text, params)).rows;
await assertMarkedDatabase(q);

const GRID = "plan-semanal-detalle-grid";
const COL = { linea: 1, fecha: 2, entrega: 3, cliente: 4, producto: 5, cantidad: 6, unidad: 7, estado: 8, obs: 9 };
const TAG = "PS";
const N = 60;
const pad = (n) => String(n).padStart(2, "0");
const isoLocal = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, 10, 0, 0);
const mondayOf = (d) => addDays(d, -((d.getDay() + 6) % 7));
const now = new Date();
const DAY = now.getDay() === 0 ? addDays(now, 1) : now.getDay() === 6 ? addDays(now, 2) : addDays(now, 0);
const C = (i) => `E2E-${TAG}-${pad(i)}`;

const item = async (client) => (await q("select id, planned_quantity, unit, notes, client, product, delivery_date, version from work_items where client = $1 and deleted_at is null", [client]))[0];
const waitDb = async (fn, timeout = 15_000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
};
const ymd = (v) => (v == null ? null : v instanceof Date ? `${v.getUTCFullYear()}-${pad(v.getUTCMonth() + 1)}-${pad(v.getUTCDate())}` : String(v).slice(0, 10));

async function seed() {
  await q("update work_items set deleted_at = now() where (client like 'E2E-%' or client like 'PS-PASTE-%') and deleted_at is null");
  await q("update planning_weeks set status = 'DRAFT', published_at = null, version = version + 1 where week_start = $1::date", [isoLocal(mondayOf(DAY))]);
  const api = await request.newContext({ baseURL: BASE });
  const login = await api.post("/api/v1/auth/login", { data: { email: E2E_USERS.produccion.email, password: E2E_PASSWORD } });
  if (login.status() !== 200) throw new Error(`login ${login.status()}`);
  const weekStart = isoLocal(mondayOf(DAY));
  const list = await (await api.get(`/api/v1/planning/weeks?weekStart=${weekStart}`)).json();
  let weekId = list.weeks?.[0]?.id;
  if (!weekId) {
    const res = await api.post("/api/v1/planning/weeks", { data: { weekStart, label: "E2E" } });
    weekId = (await res.json()).week.id;
  }
  for (let i = 1; i <= N; i++) {
    const res = await api.post(`/api/v1/planning/weeks/${weekId}/items`, {
      data: { plannedDate: isoLocal(DAY), client: C(i), product: `PROD ${pad(i)}`, plannedQuantity: String(100 + i), unit: "u", sector: "ENVASADO_MASIVO", line: "Línea 1" },
    });
    if (res.status() !== 201) throw new Error(`seed ${i}: ${res.status()} ${await res.text()}`);
  }
  await api.post(`/api/v1/planning/weeks/${weekId}/publish`, { data: {} });
  await api.dispose();
}

const browser = await chromium.launch({ executablePath: process.env.GENUS_E2E_CHROMIUM_PATH || undefined });
let ctx, page;
process.on("unhandledRejection", (e) => console.log("unhandledRejection", String(e).slice(0, 200)));
// Requests de guardado por celda (una por lote): se cuentan y se guardan sus cuerpos.
let patches = [];
let notifReqs = 0;
const resetPatches = () => { patches = []; };
async function openPlan(email, opts = {}) {
  const c = await browser.newContext({ baseURL: BASE, viewport: opts.viewport ?? { width: 2200, height: 1100 }, ...(opts.touch ? { hasTouch: true, isMobile: true, deviceScaleFactor: 2 } : {}) });
  await c.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE });
  const p = await c.newPage();
  await p.clock.setFixedTime(DAY);
  p.on("console", (m) => { if (m.type() === "error" && !/401|Failed to load resource/.test(m.text())) console.log("   [console.error]", m.text().slice(0, 250)); });
  p.on("pageerror", (e) => console.log("   [pageerror]", String(e).slice(0, 250)));
  p.on("request", (r) => {
    if (/\/api\/v1\/notifications/.test(r.url())) notifReqs += 1;
    if (r.method() === "PATCH" && /\/api\/v1\/work-items\/cells/.test(r.url())) patches.push(JSON.parse(r.postData() ?? "{}"));
  });
  await p.goto("/login");
  await p.locator('input[type="email"]').fill(email);
  await p.locator('input[type="password"]').fill(E2E_PASSWORD);
  await p.locator('button[type="submit"]').click();
  await p.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 60_000 });
  await p.goto("/plan-semanal");
  await p.locator(`[data-testid="${GRID}"] .dsg-row`).nth(1).waitFor({ timeout: 90_000 });
  // La campana de avisos vuelve a pedir /notifications sin parar (≈50 pedidos/s, ya pasa en main): no aporta a esta prueba y
  // satura el servidor de desarrollo, así que se responde vacío.
  p.setDefaultTimeout(20_000);
  return { ctx: c, page: p };
}

const grid = () => page.locator(`[data-testid="${GRID}"]`);
const dataRows = () => grid().locator(".dsg-row:not(.dsg-row-header)");
const settle = async (ms = 250) => page.waitForTimeout(ms);
const rowIndexOf = (client) => grid().evaluate((g, c) => [...g.querySelectorAll(".dsg-row:not(.dsg-row-header)")].findIndex((r) => [...r.querySelectorAll("input")].some((x) => x.value === c)), client);
async function cellOf(client, col) {
  let idx = await rowIndexOf(client);
  for (let i = 0; i < 60 && idx < 0; i++) {
    await grid().evaluate((g, y) => { g.querySelector(".dsg-container").scrollTop = y; }, i * 120);
    await page.waitForTimeout(70);
    idx = await rowIndexOf(client);
  }
  if (idx < 0) throw new Error(`fila ${client} no está en el DOM`);
  return dataRows().nth(idx).locator(".dsg-cell").nth(COL[col]);
}
/** Elemento de la celda (no un localizador por posición: la hoja virtualizada reordena las filas del DOM al desplazarse). */
async function cellHandle(client, col) {
  for (let i = 0; i < 200; i++) {
    const h = await grid().evaluateHandle((g, [c, colIdx]) => {
      const row = [...g.querySelectorAll(".dsg-row:not(.dsg-row-header)")].find((r) => [...r.querySelectorAll("input")].some((x) => x.value === c));
      return row ? (row.querySelectorAll(".dsg-cell")[colIdx] ?? null) : null;
    }, [client, COL[col]]);
    const el = h.asElement();
    if (el) return el;
    await grid().evaluate((g, y) => { g.querySelector(".dsg-container").scrollTop = y; }, (i % 60) * 120);
    await page.waitForTimeout(70);
  }
  throw new Error(`celda ${client}/${col} no está en el DOM`);
}
const cellValue = async (cell) => {
  const input = cell.locator("input");
  return (await input.count()) ? await input.first().inputValue() : (await cell.innerText()).trim();
};
const status = () => page.locator(`[data-testid="${GRID}-status"]`).getAttribute("data-state");
const saved = async () => {
  await page.waitForFunction((id) => ["saved", "error"].includes(document.querySelector(`[data-testid="${id}-status"]`)?.getAttribute("data-state") ?? ""), GRID, { timeout: 20_000 }).catch(() => undefined);
  return status();
};
// El clic puede perderse si cae justo cuando la hoja se repinta tras un guardado: se verifica que la celda quedó activa y se repite.
const click = async (client, col, opts) => {
  if (opts) return (await cellOf(client, col)).click(opts);
  for (let i = 0; i < 4; i++) {
    const h = await cellHandle(client, col);
    await h.click().catch(() => undefined);
    await page.waitForTimeout(120);
    const ok = await grid().evaluate((g, el) => { const a = g.querySelector(".dsg-active-cell"); if (!a) return false; const r = a.getBoundingClientRect(), c = el.getBoundingClientRect(); return Math.abs(r.left - c.left) < 3 && Math.abs(r.top - c.top) < 3; }, h).catch(() => false);
    if (ok) return;
  }
};
const scrollToTop = async () => { await grid().evaluate((g) => { g.querySelector(".dsg-container").scrollTop = 0; }); await settle(200); };
const stable = async (fn) => {
  let prev = null;
  for (let i = 0; i < 10; i++) {
    const cur = JSON.stringify(await fn());
    if (cur === prev) break;
    prev = cur;
    await page.waitForTimeout(90);
  }
  return JSON.parse(prev);
};
const activeAtRaw = () =>
  grid().evaluate((g) => {
    const a = g.querySelector(".dsg-active-cell");
    if (!a) return null;
    const ar = a.getBoundingClientRect();
    const row = [...g.querySelectorAll(".dsg-row:not(.dsg-row-header)")].find((r) => Math.abs(r.getBoundingClientRect().top - ar.top) < 3);
    if (!row) return { client: null, col: -1 };
    const cells = [...row.querySelectorAll(".dsg-cell")];
    const col = cells.findIndex((c) => Math.abs(c.getBoundingClientRect().left - ar.left) < 3);
    const client = [...row.querySelectorAll("input")].map((i) => i.value).find((v) => /^E2E-PS-|^PS-PASTE/.test(v)) ?? null;
    return { client, col };
  });
const activeAt = () => stable(activeAtRaw);
const selectionSize = () =>
  stable(() =>
    grid().evaluate((g) => {
      const s = g.querySelector(".dsg-selection-rect");
      if (!s) return null;
      const sr = s.getBoundingClientRect();
      const rows = [...g.querySelectorAll(".dsg-row:not(.dsg-row-header)")].filter((r) => { const b = r.getBoundingClientRect(); const y = (b.top + b.bottom) / 2; return y > sr.top && y < sr.bottom; });
      const cols = [...g.querySelector(".dsg-row-header").querySelectorAll(".dsg-cell")].filter((c) => { const b = c.getBoundingClientRect(); const x = (b.left + b.right) / 2; return !c.classList.contains("dsg-cell-gutter") && !c.classList.contains("dsg-cell-sticky-right") && x > sr.left && x < sr.right; });
      return { rows: rows.length, cols: cols.length };
    })
  );
const editing = () => grid().evaluate((g) => { const el = document.activeElement; return !!(el && g.contains(el) && el.tagName === "INPUT" && el.classList.contains("dsg-input")); });
const withTimeout = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`timeout ${what}`)), ms))]);
const setClip = (text) => withTimeout(page.evaluate((t) => navigator.clipboard.writeText(t), text), 10_000, "setClip");
const readClip = () => withTimeout(page.evaluate(() => navigator.clipboard.readText()), 10_000, "readClip");
const want = (g) => !process.env.ONLY || process.env.ONLY.split(",").includes(g);
const step = (n) => console.log(`   › ${n}`);
const selectRange = async (c1, col1, c2, col2) => {
  await click(c1, col1);
  await (await cellOf(c2, col2)).click({ modifiers: ["Shift"] });
};
/** Confirma el diálogo «Revisar cambios» (tablas no planilla piden confirmar > 5 celdas, borrados múltiples, protegidas). */
async function confirmPreview() {
  const apply = page.locator(`[data-testid="${GRID}-preview-apply"]`);
  await apply.waitFor({ timeout: 8000 });
  await apply.click();
}
/** Tras una acción: si la tabla pide revisar los cambios (> 5 celdas, columna sensible, borrado múltiple), confirma. */
async function maybeConfirm() {
  await page.waitForTimeout(450);
  if (await page.locator(`[data-testid="${GRID}-preview-apply"]`).count()) await confirmPreview();
}
async function dismissPreview() {
  const dlg = page.locator(`[data-testid="${GRID}-preview"]`);
  if (await dlg.count()) await dlg.getByRole("button", { name: /Entendido|Cancelar/ }).click();
}
/** El foco no se pierde: la celda activa sigue ahí, nada quedó en edición y el teclado sigue navegando. */
async function focusIntact(label, client, col) {
  await page.waitForTimeout(600); // deja terminar la animación de cierre del diálogo (que devuelve el foco)
  const a = await activeAt();
  const ok1 = !!a && a.client === client && a.col === COL[col];
  const ed = await editing();
  const activeTag = await page.evaluate(() => document.activeElement?.tagName ?? "");
  const activeDesc = await page.evaluate(() => { const e = document.activeElement; return e && e !== document.body ? `${e.tagName} ${(e.textContent ?? "").trim().slice(0, 30)} ${e.getAttribute("data-testid") ?? ""} dlg=${!!e.closest('[role="dialog"]')}` : "body"; });
  if (process.env.DBG && (await page.locator('[role="dialog"]').count())) { console.log("   DBG diálogo abierto:", (await page.locator('[role="dialog"]').first().innerText()).slice(0, 300).replace(/\n/g, " | ")); await page.screenshot({ path: `${OUT}/dialogo-abierto.png` }); }
  const last = COL[col] >= COL.obs; // la última columna no tiene vecina a la derecha
  await page.keyboard.press(last ? "ArrowLeft" : "ArrowRight");
  const b = await activeAt();
  const moved = !!b && b.col === COL[col] + (last ? -1 : 1);
  await page.keyboard.press(last ? "ArrowRight" : "ArrowLeft");
  check(`${label}: no se pierde el foco (celda activa, sin edición colgada, teclado sigue andando)`, ok1 && !ed && ["BODY", "DIV"].includes(activeTag) && moved, JSON.stringify({ a, b, ed, activeTag, activeDesc }));
}
async function fullOrder() {
  const out = [];
  for (let y = 0; y < 60 * 36 + 400; y += 200) {
    await grid().evaluate((g, yy) => { g.querySelector(".dsg-container").scrollTop = yy; }, y);
    await page.waitForTimeout(140);
    const vis = await grid().evaluate((g) => [...g.querySelectorAll(".dsg-row:not(.dsg-row-header)")].map((r) => [...r.querySelectorAll("input")].map((i) => i.value).find((v) => /^E2E-PS-/.test(v)) ?? null));
    for (const c of vis) if (c && !out.includes(c)) out.push(c);
  }
  await scrollToTop();
  return out;
}
const api2 = async () => {
  const a = await request.newContext({ baseURL: BASE });
  const login = await a.post("/api/v1/auth/login", { data: { email: E2E_USERS.produccion.email, password: E2E_PASSWORD } });
  if (login.status() !== 200) throw new Error(`login ${login.status()}`);
  return a;
};
/** Otra persona (otra sesión) cambia una celda por la API real, con la versión que tiene la base. */
async function foreignChange(client, field, value) {
  const row = (await q("select id, version from work_items where client = $1 and deleted_at is null", [client]))[0];
  const a = await api2();
  const res = await a.patch("/api/v1/work-items/cells", { data: { actorSectorId: "PRODUCCION", changes: [{ id: `native:${row.id}`, field, value, expectedVersion: Number(row.version) }] } });
  const ok = res.status() === 200;
  if (!ok) console.log("   foreignChange falló:", res.status(), (await res.text()).slice(0, 200));
  await a.dispose();
  return ok;
}
const dbVal = async (client, col) => (await q(`select ${col} v from work_items where client = $1 and deleted_at is null`, [client]))[0]?.v;
const colHeader = (idx) => grid().locator(`.dsg-cell-header.genus-col-${idx}`).first();
const numOfPatchChanges = () => patches.reduce((n, p) => n + (p.changes?.length ?? 0), 0);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bar = (id) => page.locator(`[data-testid="${GRID}-${id}"]`);
const previewCount = () => page.locator(`[data-testid="${GRID}-preview-apply"]`).count();
const notice = async () => ((await bar("notice").count()) ? (await bar("notice").first().innerText()) : "");
async function openFilterPanel() {
  if (!(await bar("filters-panel").count())) await bar("filters-btn").click();
}

try {
  await seed();
  for (let i = 1; i <= 12; i++) await q("update work_items set notes = $2 where client = $1", [C(i), `nota ${i}`]);
  ({ ctx, page } = await openPlan(E2E_USERS.produccion.email));
  const order = await fullOrder();
  check("S0 la grilla muestra las 60 filas sembradas", order.length === N);

  if (want("D")) {
    step("escritorio: Plan semanal en modo planilla");
    check("D1 Plan semanal usa el modo planilla (barra de vista, marco de hoja, barra de acciones)", (await bar("viewbar").count()) === 1 && (await page.locator(`[data-testid="${GRID}-frame"]`).count()) === 1 && (await bar("touchbar").count()) === 1);
    const fh = (await page.locator(`[data-testid="${GRID}-frame"]`).boundingBox())?.height ?? 0;
    check("D1b la hoja de un detalle que está bajo el calendario no se achica al mínimo (≥ 340 px)", fh >= 340, `alto=${Math.round(fh)}`);
    // campana: sin bucle (≈50/s antes del arreglo). Se cuenta durante 4 s sin tocar nada.
    notifReqs = 0;
    await sleep(4000);
    check("D2 la campana de avisos NO pide /notifications sin parar (≤ 4 pedidos en 4 s; antes ≈ 200)", notifReqs <= 4, `pedidos=${notifReqs}`);

    resetPatches();
    // pegar 8 valores en Observaciones (sin vista previa en modo planilla; UN solo guardado)
    await setClip(Array.from({ length: 8 }, (_, i) => `pegado ${i + 1}`).join("\n"));
    await click(C(1), "obs");
    await page.keyboard.press("ControlOrMeta+V");
    await saved();
    check("D3 pegar 8 celdas guarda directo (sin diálogo) en UNA solicitud", patches.length === 1 && patches[0].changes.length === 8 && (await previewCount()) === 0, `patches=${patches.length} cambios=${patches[0]?.changes?.length}`);
    check("D3b Postgres tiene lo pegado", (await dbVal(C(8), "notes")) === "pegado 8" && (await dbVal(C(1), "notes")) === "pegado 1");

    // acción MIXTA (celda sensible «Producto» + celdas normales «Cantidad»): UNA confirmación, UN guardado, UN Deshacer
    resetPatches();
    const q1 = await dbVal(C(2), "planned_quantity");
    await setClip("PRODNUEVO 1\t5001\nPRODNUEVO 2\t5002");
    await click(C(2), "producto");
    await page.keyboard.press("ControlOrMeta+V");
    await page.locator(`[data-testid="${GRID}-preview-apply"]`).waitFor({ timeout: 8000 });
    check("D4 una acción que mezcla columna sensible y normales pide UNA sola confirmación con las 4 celdas", patches.length === 0 && (await page.locator(`[data-testid="${GRID}-preview"]`).innerText()).includes("PRODNUEVO 1") && (await page.locator(`[data-testid="${GRID}-preview"]`).innerText()).includes("5001"));
    await bar("preview-apply").click();
    await saved();
    check("D5 se guarda en UN lote con las 4 celdas", patches.length === 1 && patches[0].changes.length === 4, `patches=${patches.length} cambios=${patches[0]?.changes?.length}`);
    check("D5b Postgres: producto y cantidad actualizados", (await dbVal(C(3), "product")) === "PRODNUEVO 2" && (await dbVal(C(3), "planned_quantity")).toString().startsWith("5002"));
    resetPatches();
    await page.keyboard.press("ControlOrMeta+Z");
    await saved();
    check("D6 Deshacer revierte las 4 celdas de la acción mixta en UN solo paso", patches.length === 1 && patches[0].changes.length === 4 && (await dbVal(C(2), "product")) === "PROD 02" && (await dbVal(C(2), "planned_quantity")).toString().startsWith(String(q1).split(".")[0]), `patches=${patches.length} cambios=${patches[0]?.changes?.length} prod=${await dbVal(C(2), "product")}`);

    // vista unificada: el filtro de ENCABEZADO y el de la BARRA son el mismo
    step("vista unificada");
    await scrollToTop();
    await colHeader(COL.cliente - 1).hover();
    await page.locator(`[data-testid="genus-head-filterbtn-client"]`).first().click({ force: true });
    await page.locator(`[data-testid="genus-head-filter-client"]`).fill("PS-07");
    await settle(400);
    check("V1 filtrar en el encabezado muestra 1 fila y la barra cuenta «Mostrando 1 de 60»", (await dataRows().count()) === 1 && /Mostrando 1 de 60/.test(await bar("filter-count").innerText()), await bar("filter-count").innerText().catch(() => "sin contador"));
    await bar("filters-btn").click();
    check("V2 el panel «Filtros y orden» de la barra muestra el MISMO filtro", (await page.locator(`[data-testid="${GRID}-filter"][data-col="client"]`).inputValue()) === "PS-07");
    await page.locator(`[data-testid="${GRID}-filter"][data-col="client"]`).fill("PS-08");
    await settle(400);
    check("V3 cambiar el filtro en la barra cambia la grilla (y el encabezado)", (await dataRows().count()) === 1 && (await dataRows().first().locator("input").evaluateAll((els) => els.map((e) => e.value))).includes(C(8)) && (await page.locator(`[data-testid="genus-head-filter-client"]`).count() === 0 || (await page.locator(`[data-testid="genus-head-filter-client"]`).inputValue()) === "PS-08"));
    await page.reload();
    await page.locator(`[data-testid="${GRID}"] .dsg-row`).nth(1).waitFor({ timeout: 60_000 });
    check("V4 la vista se recuerda al recargar (filtro + contador)", (await dataRows().count()) === 1 && /Mostrando 1 de 60/.test(await bar("filter-count").innerText()));
    await bar("view-reset").click();
    await settle(400);
    await settle(800);
    await grid().evaluate((g) => { g.querySelector(".dsg-container").scrollTop = 1e6; });
    await settle(600);
    const lastC = await grid().evaluate((g) => { const rows = [...g.querySelectorAll(".dsg-row:not(.dsg-row-header)")].map((r) => ({ t: r.getBoundingClientRect().top, c: [...r.querySelectorAll("input")].map((i) => i.value).find((v) => /^E2E-PS-/.test(v)) ?? null })).filter((x) => x.c); rows.sort((a, b) => b.t - a.t); return rows[0]?.c; });
    const dims = await grid().evaluate((g) => { const c = g.querySelector(".dsg-container"); return [c.scrollHeight, c.clientHeight, c.scrollTop, g.querySelectorAll(".dsg-row").length]; });
    console.log("   dims", JSON.stringify(dims));
    const v5 = [await bar("clear-view").count(), await bar("filter-count").count(), lastC];
    check("V5 «Restablecer vista» limpia orden y filtros de AMBOS (la grilla vuelve a 60 y no queda «Quitar orden / filtros»)", v5[0] === 0 && v5[1] === 0 && dims[0] >= N * 30, JSON.stringify([v5, dims]));
    await scrollToTop();
    await openFilterPanel();
    await page.locator(`[data-testid="${GRID}-sort-col"]`).selectOption("client");
    await page.locator(`[data-testid="${GRID}-sort-dir"]`).click();
    await settle(400);
    const firstC = await grid().evaluate((g) => { const rows = [...g.querySelectorAll(".dsg-row:not(.dsg-row-header)")].map((r) => ({ t: r.getBoundingClientRect().top, c: [...r.querySelectorAll("input")].map((i) => i.value).find((v) => /^E2E-PS-/.test(v)) ?? null })).filter((x) => x.c); rows.sort((a, b) => a.t - b.t); return rows[0]?.c; });
    check("V6 ordenar desde la barra ordena la grilla (descendente) y activa «Quitar orden / filtros»", firstC === C(60) && (await bar("clear-view").count()) === 1, String(firstC));
    await bar("clear-view").click();
    await settle(300);
    check("V7 «Quitar orden / filtros» de la grilla también limpia la barra", (await fullOrder())[0] === C(1));
    await bar("view-reset").click().catch(() => undefined);
  }

  await ctx.close();

  // ── TÁCTIL (emulación Chromium: hasTouch + isMobile; NO es un dispositivo real) ──
  for (const dev of [{ name: "tablet", viewport: { width: 820, height: 1180 } }, { name: "teléfono", viewport: { width: 390, height: 844 } }]) {
    if (!want("T")) break;
    step(`táctil: ${dev.name} ${dev.viewport.width}×${dev.viewport.height}`);
    ({ ctx, page } = await openPlan(E2E_USERS.produccion.email, { touch: true, viewport: dev.viewport }));
    const cdp = await ctx.newCDPSession(page);
    const touch = (type, pts) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: pts });
    const toGrid = () => page.locator(`[data-testid="${GRID}-frame"]`).evaluate((g) => g.scrollIntoView({ block: "start" }));
    await toGrid();
    // En tablet/teléfono las columnas se virtualizan (el Cliente sale del DOM al ir a Observaciones): la fila se ubica por su
    // posición (arriba de todo: la fila n de la hoja es la n-ésima del DOM) y la columna por su encabezado.
    const centerOf = async (client, col) => {
      if (col === "obs") { await grid().evaluate((g) => { const c = g.querySelector(".dsg-container"); c.scrollLeft = c.scrollWidth; }); await page.waitForTimeout(150); }
      const n = Number(client.slice(-2));
      const hb = await colHeader(COL[col] - 1).boundingBox();
      const rb = await dataRows().nth(n - 1).boundingBox();
      return { x: Math.round(hb.x + hb.width / 2), y: Math.round(rb.y + rb.height / 2) };
    };
    const activeIsAt = (pt) => grid().evaluate((g, pt) => { const a = g.querySelector(".dsg-active-cell"); if (!a) return false; const r = a.getBoundingClientRect(); return pt.x >= r.left && pt.x <= r.right && pt.y >= r.top && pt.y <= r.bottom; }, pt);
    const T = `${dev.name}:`;
    const pageOverflow = () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

    const phone = dev.viewport.width < 500;
    const TC = phone ? "fecha" : "obs";
    // 1) un toque selecciona (sin editar)
    let p = await centerOf(C(3), TC);
    await page.touchscreen.tap(p.x, p.y);
    await settle(300);
    await toGrid();
    p = await centerOf(C(3), TC);
    check(`${T} T1 un toque selecciona la celda (sin abrir edición)`, (await activeIsAt(p)) && !(await editing()));
    // 2) segundo toque sobre la activa = editar (el dedo conserva «segundo toque edita»). Al seleccionar aparece la línea de
    //    estado y la hoja se corre unos píxeles: se vuelve a medir.
    await toGrid();
    p = await centerOf(C(3), TC);
    await page.touchscreen.tap(p.x, p.y);
    await settle(300);
    check(`${T} T2 el segundo toque sobre la celda activa abre la edición`, await editing());
    await page.keyboard.press("Escape");
    await settle(200);

    // 3) mantener apretado y arrastrar = seleccionar un rango (CDP táctil real)
    await toGrid();
    const p3 = await centerOf(C(1), TC);
    const p6 = await centerOf(C(4), TC);
    await touch("touchStart", [{ x: p3.x, y: p3.y }]);
    await sleep(400);
    for (let i = 1; i <= 8; i++) { await touch("touchMove", [{ x: p3.x, y: Math.round(p3.y + ((p6.y - p3.y) * i) / 8) }]); await sleep(40); }
    await sleep(120);
    await touch("touchEnd", []);
    await settle(400);
    await page.screenshot({ path: `${OUT}/${dev.viewport.width}-T3.png` });
    const sz = await selectionSize();
    check(`${T} T3 mantener y arrastrar con el dedo selecciona un rango (4 filas × 1 columna)`, !!sz && sz.rows === 4 && sz.cols === 1 && (await bar("ctx-menu").count()) === 0, JSON.stringify(sz));

    // 4) barra de acciones táctil visible y usable
    const tb = await bar("touchbar").boundingBox();
    check(`${T} T4 la barra Copiar / Pegar / Borrar / Rellenar está visible dentro de la pantalla`, !!tb && tb.x >= -1 && tb.x + tb.width <= dev.viewport.width + 1, JSON.stringify(tb));

    // 5) manija de relleno (solo tablet: en el teléfono la columna Observaciones queda fuera de pantalla sin desplazar)
    if (!phone) {
    // 5) con el dedo: arrastra de C(3) a C(7) en Observaciones
    resetPatches();
    await q("update work_items set notes = 'semilla táctil' where client = $1", [C(1)]);
    await page.reload();
    await page.locator(`[data-testid="${GRID}"] .dsg-row`).nth(1).waitFor({ timeout: 60_000 });
    await toGrid();
    p = await centerOf(C(1), TC);
    await page.touchscreen.tap(p.x, p.y);
    await settle(400);
    await page.screenshot({ path: `${OUT}/${dev.viewport.width}-T5a.png` });
    const hh = (await bar("fill-handle").count()) ? await bar("fill-handle").boundingBox() : null;
    check(`${T} T5a la manija de relleno aparece junto a la celda seleccionada`, !!hh && hh.width >= 12);
    if (hh) {
      const hx = Math.round(hh.x + hh.width / 2), hy = Math.round(hh.y + hh.height / 2);
      await toGrid();
      const p7 = await centerOf(C(4), TC).catch(() => null);
      const targetY = p7 ? p7.y : hy + 4 * 36;
      const hh2 = (await bar("fill-handle").count()) ? await bar("fill-handle").boundingBox() : null;
      const sy = hh2 ? Math.round(hh2.y + hh2.height / 2) : hy;
      await touch("touchStart", [{ x: hx, y: sy }]);
      for (let i = 1; i <= 10; i++) { await touch("touchMove", [{ x: hx, y: Math.round(sy + ((targetY + 8 - sy) * i) / 10) }]); await sleep(40); }
      await touch("touchEnd", []);
      await saved();
      await settle(500);
      const vals = [];
      for (let i = 1; i <= 6; i++) vals.push(await dbVal(C(i), "notes"));
      console.log('   vals', JSON.stringify(vals), 'y', sy, targetY);
      check(`${T} T5 arrastrar la manija con el dedo rellena hacia abajo (copia) y guarda en Postgres`, vals.slice(0, 4).every((v) => v === "semilla táctil") && vals[4] !== "semilla táctil", JSON.stringify(vals));
    }

    }
    // 6) pulsación larga (sin mover) abre el menú contextual dentro de la pantalla
    await toGrid();
    p = await centerOf(C(2), TC);
    await touch("touchStart", [{ x: p.x, y: p.y }]);
    await sleep(900);
    await touch("touchEnd", []);
    await settle(300);
    await page.screenshot({ path: `${OUT}/${dev.viewport.width}-T6.png` });
    const menu = bar("ctx-menu");
    const mb = (await menu.count()) ? await menu.boundingBox() : null;
    check(`${T} T6 la pulsación larga abre el menú contextual completo dentro de la pantalla`, !!mb && mb.x >= -1 && mb.y >= -1 && mb.x + mb.width <= dev.viewport.width + 1 && mb.y + mb.height <= dev.viewport.height + 1, JSON.stringify(mb));
    if (mb) {
      await page.getByRole("menuitem", { name: /Copiar/ }).first().tap().catch(async () => { await page.locator(`[data-testid="${GRID}-ctx-menu"] button`).first().tap(); });
      await settle(300);
      check(`${T} T6b elegir una opción con el dedo cierra el menú`, (await bar("ctx-menu").count()) === 0);
    }

    // 7) buscar y reemplazar en tablet / teléfono
    await toGrid();
    await bar("find-btn").tap();
    await settle(400);
    const fp = await bar("find-panel").boundingBox();
    check(`${T} T7 el panel de buscar entra en la pantalla (sin desbordar)`, !!fp && fp.x >= -1 && fp.x + fp.width <= dev.viewport.width + 1, JSON.stringify(fp));
    await bar("find-text").fill("semilla");
    await settle(300);
    check(`${T} T7b buscar cuenta las coincidencias`, /celdas? en/.test(await bar("find-count").innerText()), await bar("find-count").innerText());
    const nb = await bar("find-next").boundingBox();
    check(`${T} T7c los botones del panel se pueden tocar (≥ 28 px) y caben`, !!nb && nb.height >= 28 && nb.x + nb.width <= dev.viewport.width + 1, JSON.stringify(nb));
    await bar("find-close").tap().catch(() => undefined);
    check(`${T} T8 la página no se desborda en horizontal`, (await pageOverflow()) <= 2, `desborde=${await pageOverflow()}`);
    await ctx.close();
  }
} catch (e) {
  check("ejecución sin excepciones", false, String(e?.stack ?? e).slice(0, 700));
  try { await page.screenshot({ path: `${OUT}/error.png` }); } catch {}
} finally {
  await ctx?.close().catch(() => undefined);
  await browser.close();
  await pool.end();
}
const bad = results.filter((r) => !r.ok);
console.log(`\n${results.length - bad.length}/${results.length} OK`);
process.exit(bad.length ? 1 : 0);
