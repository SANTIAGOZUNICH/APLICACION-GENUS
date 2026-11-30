// E2E Chromium (teclado/mouse/portapapeles REALES) de la grilla compartida GenusGrid — PR 3 de 4:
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
const OUT = process.env.OUT ?? "/tmp/grilla-sheets-pr3";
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
const resetPatches = () => { patches = []; };
async function openPlan(email) {
  const c = await browser.newContext({ baseURL: BASE, viewport: { width: 2200, height: 800 } });
  await c.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE });
  const p = await c.newPage();
  await p.clock.setFixedTime(DAY);
  p.on("console", (m) => { if (m.type() === "error" && !/401|Failed to load resource/.test(m.text())) console.log("   [console.error]", m.text().slice(0, 250)); });
  p.on("pageerror", (e) => console.log("   [pageerror]", String(e).slice(0, 250)));
  p.on("request", (r) => {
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
  await p.route(/\/api\/v1\/notifications/, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ notifications: [], items: [] }) }));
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
    await page.waitForTimeout(80);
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

try {
  await seed();
  const alfa = [30, 31, 32, 33, 34];
  for (const i of alfa) await q("update work_items set notes = $2 where client = $1", [C(i), `alfa ${i}`]);
  await q("update work_items set notes = 'ALFA mayus' where client = $1", [C(35)]);
  await q("update work_items set notes = 'ALFA bloqueada' , quality_status = 'aprobado' where client = $1", [C(57)]);
  await q("update work_items set notes = 'dato fijo' where client = $1", [C(20)]);
  ({ ctx, page } = await openPlan(E2E_USERS.produccion.email));
  const order = await fullOrder();
  check("S0 la grilla muestra las 60 filas sembradas", order.length === N);
  await page.evaluate(() => { window.__ctrlF = []; window.addEventListener("keydown", (e) => { if (e.ctrlKey && e.key.toLowerCase() === "f") window.__ctrlF.push(e.defaultPrevented); }); });

  if (want("U")) {
  // ── DESHACER / REHACER de un pegado masivo (persistido) ──
  step("U: deshacer pegado masivo");
  const before = [];
  for (let i = 1; i <= 8; i++) before.push(await dbVal(C(i), "planned_quantity"));
  await setClip(Array.from({ length: 8 }, (_, i) => String(7001 + i)).join("\n"));
  resetPatches();
  await scrollToTop();
  await click(C(1), "cantidad");
  await page.keyboard.press("Control+v");
  await maybeConfirm();
  check("U1 el pegado de 8 celdas queda guardado (una solicitud)", (await saved()) === "saved" && patches.length === 1 && patches[0].changes.length === 8, `req=${patches.length}`);
  check("U2 Postgres tiene lo pegado", (await dbVal(C(8), "planned_quantity")) === "7008" && (await dbVal(C(1), "planned_quantity")) === "7001");
  const evBefore = (await q("select count(*)::int n from operational_events"))[0].n;
  await page.waitForTimeout(500);
  await page.keyboard.press("Control+z");
  const undone = await waitDb(async () => (await dbVal(C(8), "planned_quantity")) === before[7] && (await dbVal(C(1), "planned_quantity")) === before[0], 20_000);
  check("U3 Ctrl+Z revierte TODO el pegado como UNA acción, persistido en Postgres", undone && patches.length === 2 && patches[1].changes.length === 8, `req=${patches.length} ${JSON.stringify(before)}`);
  const evAfter = (await q("select count(*)::int n from operational_events"))[0].n;
  check("U4 conserva auditoría: el deshacer también deja eventos", evAfter > evBefore, `${evBefore}→${evAfter}`);
  await page.waitForTimeout(500);
  await page.keyboard.press("Control+y");
  check("U5 Ctrl+Y rehace el pegado completo", await waitDb(async () => (await dbVal(C(8), "planned_quantity")) === "7008" && (await dbVal(C(3), "planned_quantity")) === "7003", 20_000));
  await page.waitForTimeout(500);
  await page.keyboard.press("Control+Shift+z");
  check("U6 Ctrl+Shift+Z también rehace (aquí: nada que rehacer, no cambia datos)", (await dbVal(C(8), "planned_quantity")) === "7008");
  await page.keyboard.press("Control+z");
  await waitDb(async () => (await dbVal(C(8), "planned_quantity")) === before[7], 20_000);
  await page.reload();
  await grid().locator(".dsg-row").nth(1).waitFor();
  const shown = await cellValue(await cellOf(C(8), "cantidad"));
  check("U7 tras recargar la página, lo deshecho sigue deshecho (viene de Postgres)", shown === before[7] && (await dbVal(C(1), "planned_quantity")) === before[0], shown);
  }

  if (want("V")) {
  // ── DESHACER con un cambio ajeno en el medio: nunca se pisa ──
  step("V1: cambio ajeno que la hoja todavía no cargó → 409 visible, nada se pisa");
  await setClip("8101\n8102\n8103");
  await scrollToTop();
  await click(C(10), "cantidad");
  await page.keyboard.press("Control+v");
  await maybeConfirm();
  await saved();
  check("V1a pegado de 3 celdas guardado", (await dbVal(C(11), "planned_quantity")) === "8102");
  check("V1b otra persona cambia C(11) por la API", await foreignChange(C(11), "plannedQuantity", "9999"));
  await page.waitForTimeout(400);
  await page.keyboard.press("Control+z");
  await page.waitForTimeout(1500);
  check("V1c Postgres conserva el cambio ajeno (9999): el deshacer no lo pisó", (await dbVal(C(11), "planned_quantity")) === "9999", await dbVal(C(11), "planned_quantity"));
  const failedBar = page.locator(`[data-testid="${GRID}-failed"]`);
  check("V1d el conflicto se ve claramente (barra roja con motivo)", (await failedBar.count()) > 0 && /modific|otra persona|Recarg|conflict/i.test(await failedBar.innerText().catch(() => "")), (await failedBar.innerText().catch(() => "")).slice(0, 160));
  await failedBar.getByRole("button", { name: "Descartar" }).first().click().catch(() => undefined);
  await page.reload();
  await grid().locator(".dsg-row").nth(1).waitFor();

  step("V2: cambio ajeno YA cargado (recarga por otra edición propia) → se omite esa celda y se avisa");
  const base10 = await dbVal(C(10), "planned_quantity"); // 8101: el deshacer del paso anterior no se aplicó (409)
  const base12 = await dbVal(C(12), "planned_quantity");
  await setClip("8201\n8202\n8203");
  await scrollToTop();
  await click(C(10), "cantidad");
  await page.keyboard.press("Control+v");
  await maybeConfirm();
  await saved();
  check("V2a pegado de 3 celdas guardado", (await dbVal(C(12), "planned_quantity")) === "8203");
  check("V2b otra persona cambia C(11) por la API", await foreignChange(C(11), "plannedQuantity", "7777"));
  await click(C(20), "obs");
  await page.keyboard.type("propio");
  await page.keyboard.press("Enter");
  await saved();
  check("V2c una edición propia posterior recarga la hoja", (await dbVal(C(20), "notes")) === "propio");
  await page.waitForTimeout(700);
  await page.keyboard.press("Control+z"); // deshace la edición propia
  await waitDb(async () => (await dbVal(C(20), "notes")) === "dato fijo", 20_000);
  await page.waitForTimeout(700);
  resetPatches();
  await page.keyboard.press("Control+z"); // deshace el pegado: C(11) cambió por otra persona
  await waitDb(async () => (await dbVal(C(10), "planned_quantity")) === base10 && (await dbVal(C(12), "planned_quantity")) === base12, 20_000);
  check("V2d se revierten las celdas intactas (C10, C12)", (await dbVal(C(10), "planned_quantity")) === base10 && (await dbVal(C(12), "planned_quantity")) === base12, `${await dbVal(C(10), "planned_quantity")} ${await dbVal(C(12), "planned_quantity")}`);
  check("V2e la celda cambiada por otra persona NO se pisa (7777)", (await dbVal(C(11), "planned_quantity")) === "7777", await dbVal(C(11), "planned_quantity"));
  check("V2f el lote enviado tenía solo 2 celdas (la ajena se omitió antes de enviar)", patches.length === 1 && patches[0].changes.length === 2, JSON.stringify(patches.map((p) => p.changes.length)));
  const notice = await page.locator(`[data-testid="${GRID}-notice"]`).innerText().catch(() => "");
  check("V2g se informa qué celda se omitió y por qué", /otra persona/.test(notice) && /7777/.test(notice), notice.slice(0, 200));
  }

  if (want("E")) {
  // ── Conflicto de edición normal: valor esperado por celda ──
  step("E: edición con valor esperado");
  await scrollToTop();
  await q("update work_items set notes = 'orig E' where client = $1", [C(40)]);
  await page.reload();
  await grid().locator(".dsg-row").nth(1).waitFor();
  const cellE = await cellOf(C(40), "obs");
  await cellE.dblclick();
  await page.keyboard.press("Control+a");
  await page.keyboard.type("mia");
  check("E1 otra persona cambia la misma celda mientras se escribe", await foreignChange(C(40), "notes", "ajena"));
  await page.keyboard.press("Enter");
  await saved();
  await page.waitForTimeout(600);
  check("E2 el servidor rechaza (409 por versión): no se pisa el valor ajeno", (await dbVal(C(40), "notes")) === "ajena", await dbVal(C(40), "notes"));
  const fb = page.locator(`[data-testid="${GRID}-failed"]`);
  check("E3 el conflicto de la celda se muestra (rojo + motivo)", (await fb.count()) > 0 && (await fb.innerText()).length > 10, (await fb.innerText().catch(() => "")).slice(0, 200));
  const reload = fb.getByRole("button", { name: /Recargar datos/ });
  if (await reload.count()) { await reload.click(); await page.waitForTimeout(1500); }
  await fb.getByRole("button", { name: "Reintentar" }).first().click().catch(() => undefined);
  await page.waitForTimeout(1500);
  check("E4 tras recargar, reintentar tampoco pisa: la hoja ya trae el cambio ajeno y el valor esperado no coincide", (await dbVal(C(40), "notes")) === "ajena", await dbVal(C(40), "notes"));
  await fb.getByRole("button", { name: "Descartar" }).first().click().catch(() => undefined);
  }

  if (want("F")) {
  // ── BUSCAR Y REEMPLAZAR ──
  step("F: buscar y reemplazar");
  await page.reload();
  await grid().locator(".dsg-row").nth(1).waitFor();
  const findPanel = page.locator(`[data-testid="${GRID}-find-panel"]`);
  // sin celda activa y con el foco fuera de la grilla, Ctrl+F es del navegador
  await page.evaluate(() => { window.__ctrlF = []; const i = document.createElement("input"); i.id = "ajeno"; i.style.cssText = "position:fixed;top:0;left:0;z-index:99999"; document.body.appendChild(i); i.focus(); });
  await page.keyboard.press("Control+f");
  check("F1 con el foco en otro campo, Ctrl+F NO se secuestra", (await findPanel.count()) === 0 && (await page.evaluate(() => window.__ctrlF)).every((x) => x === false));
  await page.evaluate(() => document.getElementById("ajeno")?.remove());
  await scrollToTop();
  await click(C(30), "obs");
  await page.keyboard.press("Control+f");
  await findPanel.waitFor({ timeout: 5000 });
  await page.waitForTimeout(600);
  const ae = await page.evaluate(() => { const e = document.activeElement; return `${e?.tagName}/${e?.getAttribute("data-testid")}/${e?.className}`; });
  check("F2 Ctrl+F con una celda activa abre la búsqueda y enfoca el campo", await page.evaluate((id) => document.activeElement?.getAttribute("data-testid") === `${id}-find-text`, GRID), ae);
  console.log("   opciones de columna:", JSON.stringify(await page.locator(`[data-testid="${GRID}-find-col"] option`).evaluateAll((os) => os.map((o) => `${o.value}|${o.textContent}`))));
  await page.keyboard.type("alfa");
  const count = page.locator(`[data-testid="${GRID}-find-count"]`);
  await page.waitForFunction((id) => /de 7/.test(document.querySelector(`[data-testid="${id}-find-count"]`)?.textContent ?? ""), GRID, { timeout: 8000 }).catch(() => undefined);
  check("F3 cuenta las coincidencias (5 + mayúsculas + protegida = 7)", /1 de 7/.test(await count.innerText()), await count.innerText());
  check("F4 resalta las coincidencias en la hoja (una es la actual)", (await grid().locator(".genus-cell-match").count()) >= 1 && (await grid().locator(".genus-cell-match-cur").count()) === 1);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  check("F5 Enter pasa a la siguiente (3 de 7)", /3 de 7/.test(await count.innerText()), await count.innerText());
  await page.keyboard.press("Shift+Enter");
  check("F6 Shift+Enter vuelve a la anterior (2 de 7)", /2 de 7/.test(await count.innerText()), await count.innerText());
  await page.locator(`[data-testid="${GRID}-find-col"]`).selectOption("notes");
  await page.locator(`[data-testid="${GRID}-replace-text"]`).fill("BETA");
  const preview = await page.locator(`[data-testid="${GRID}-replace-preview"]`).innerText();
  check("F7 vista previa del conteo antes de reemplazar (6 celdas; la protegida se informa)", /6 celdas/.test(preview) && /protegid|solo lectura/.test(preview), preview);
  resetPatches();
  await page.locator(`[data-testid="${GRID}-replace-all"]`).click();
  await page.locator(`[data-testid="${GRID}-replace-confirm"]`).click();
  await maybeConfirm();
  await saved();
  const after = [];
  for (const i of [30, 31, 32, 33, 34, 35]) after.push(await dbVal(C(i), "notes"));
  check("F8 el reemplazo masivo se guarda como UN lote", patches.length === 1 && patches[0].changes.length === 6, `req=${patches.length}`);
  check("F9 las celdas editables cambiaron (sin distinguir mayúsculas)", after.every((v, i) => v === (i === 5 ? "BETA mayus" : `BETA ${30 + i}`)), JSON.stringify(after));
  check("F10 la celda protegida (calidad decidió) NO se tocó", (await dbVal(C(57), "notes")) === "ALFA bloqueada", await dbVal(C(57), "notes"));
  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);
  await page.keyboard.press("Control+z");
  check("F11 Ctrl+Z deshace el reemplazo masivo completo", await waitDb(async () => (await dbVal(C(30), "notes")) === "alfa 30" && (await dbVal(C(35), "notes")) === "ALFA mayus", 20_000));
  check("F12 Esc cierra la búsqueda", (await findPanel.count()) === 0);
  }

  if (want("M")) {
  // ── MENÚ CONTEXTUAL ──
  step("M: menú contextual");
  await q("update work_items set notes = 'base ctx' where client = $1", [C(45)]);
  for (const i of [46, 47, 48]) await q("update work_items set notes = 'viejo' where client = $1", [C(i)]);
  await page.reload();
  await grid().locator(".dsg-row").nth(1).waitFor();
  const menu = page.locator(`[data-testid="${GRID}-ctx-menu"]`);
  await scrollToTop();
  await (await cellOf(C(45), "obs")).click({ button: "right" });
  await menu.waitFor({ timeout: 5000 });
  const labels = await menu.locator("button").allInnerTexts();
  check("M1 clic derecho abre el menú con copiar / cortar / pegar / borrar / rellenar", ["Copiar", "Cortar", "Pegar", "Borrar contenido", "Rellenar abajo", "Rellenar a la derecha"].every((l) => labels.some((x) => x.startsWith(l))), JSON.stringify(labels));
  check("M2 sin modelo de filas, NO ofrece insertar ni eliminar fila", !labels.some((x) => /Insertar fila|Eliminar fila/.test(x)), JSON.stringify(labels));
  await menu.locator("button", { hasText: "Copiar" }).click();
  check("M3 «Copiar» pone el valor en el portapapeles", (await readClip()) === "base ctx", JSON.stringify(await readClip()));
  await selectRange(C(45), "obs", C(48), "obs");
  await (await cellOf(C(47), "obs")).click({ button: "right" });
  await menu.waitFor();
  resetPatches();
  await menu.locator("button", { hasText: "Rellenar abajo" }).click();
  await maybeConfirm();
  await saved();
  check("M4 «Rellenar abajo» copia la primera celda al rango en UN lote", (await dbVal(C(46), "notes")) === "base ctx" && (await dbVal(C(48), "notes")) === "base ctx" && patches.length === 1 && patches[0].changes.length === 3, `req=${patches.length}`);
  await selectRange(C(46), "obs", C(47), "obs");
  await (await cellOf(C(46), "obs")).click({ button: "right" });
  await menu.waitFor();
  await menu.locator("button", { hasText: "Borrar contenido" }).click();
  await maybeConfirm();
  await saved();
  check("M5 «Borrar contenido» vacía las celdas (el registro sigue existiendo)", (await dbVal(C(46), "notes")) === "" || (await dbVal(C(46), "notes")) === null, String(await dbVal(C(46), "notes")));
  check("M5b borrar contenido no borra registros", (await q("select count(*)::int n from work_items where client in ($1,$2) and deleted_at is null", [C(46), C(47)]))[0].n === 2);
  await setClip("pegado menu");
  await (await cellOf(C(49), "obs")).click({ button: "right" });
  await menu.waitFor();
  await menu.locator("button", { hasText: "Pegar" }).click();
  await maybeConfirm();
  await saved();
  check("M6 «Pegar» desde el menú escribe el portapapeles", await waitDb(async () => (await dbVal(C(49), "notes")) === "pegado menu", 15_000));
  await click(C(50), "obs");
  await page.keyboard.press("Escape");
  await selectRange(C(48), "obs", C(50), "obs");
  await page.keyboard.press("Control+d");
  await maybeConfirm();
  await saved();
  check("M7 Ctrl+D rellena hacia abajo", await waitDb(async () => (await dbVal(C(49), "notes")) === "base ctx" && (await dbVal(C(50), "notes")) === "base ctx", 15_000), `${await dbVal(C(49), "notes")}/${await dbVal(C(50), "notes")}`);
  await (await cellOf(C(45), "obs")).click({ button: "right" });
  await menu.waitFor();
  await page.keyboard.press("Escape");
  check("M8 Esc cierra el menú", (await menu.count()) === 0);
  }

  if (want("R")) {
  // ── COLUMNAS: redimensionar, ordenar, filtrar, barra de contenido ──
  step("R: columnas, orden, filtro, barra de contenido");
  await scrollToTop();
  const ci = COL.producto - 1;
  const w0 = (await colHeader(ci).boundingBox()).width;
  const grip = page.locator(`[data-testid="genus-grip-product"]`).first();
  await colHeader(ci).hover();
  const gb = await grip.boundingBox();
  await page.mouse.move(gb.x + gb.width / 2, gb.y + gb.height / 2);
  await page.mouse.down();
  await page.mouse.move(gb.x + gb.width / 2 + 90, gb.y + gb.height / 2, { steps: 6 });
  await page.mouse.up();
  await page.waitForTimeout(400);
  await page.waitForTimeout(700);
  const w1 = (await colHeader(ci).boundingBox()).width;
  check("R1 arrastrar el borde del encabezado agranda la columna (+90 px)", Math.abs(w1 - (w0 + 90)) < 6, `${w0} → ${w1}`);
  await page.reload();
  await grid().locator(".dsg-row").nth(1).waitFor();
  const w2 = (await colHeader(ci).boundingBox()).width;
  check("R2 el ancho elegido se recuerda al recargar", Math.abs(w2 - w1) < 6, `${w1} → ${w2}`);
  await page.locator(`[data-testid="genus-grip-product"]`).first().dblclick();
  await page.waitForTimeout(400);
  const w3 = (await colHeader(ci).boundingBox()).width;
  check("R3 doble clic en el borde autoajusta al contenido", Math.abs(w3 - w2) > 4 && w3 >= 48, `${w2} → ${w3}`);
  await page.locator(`[data-testid="${GRID}-reset-widths"]`).click();
  await page.waitForTimeout(300);
  check("R4 «Restablecer anchos» vuelve al original", Math.abs((await colHeader(ci).boundingBox()).width - w0) < 6);

  const firstClient = async () => { await scrollToTop(); return firstClientRaw(); };
  const firstClientRaw = () => grid().evaluate((g) => {
    const rows = [...g.querySelectorAll(".dsg-row:not(.dsg-row-header)")].map((r) => ({ top: r.getBoundingClientRect().top, c: [...r.querySelectorAll("input")].map((i) => i.value).find((v) => /^E2E-PS-/.test(v)) ?? null })).filter((x) => x.c);
    rows.sort((a, b) => a.top - b.top);
    return rows[0]?.c ?? null;
  });
  await colHeader(COL.cliente - 1).hover();
  const sortBtn = page.locator(`[data-testid="genus-head-sort-client"]`).first();
  await sortBtn.click();
  await sortBtn.click();
  await page.waitForTimeout(400);
  check("R5 ordenar descendente por Cliente (vista; no cambia datos)", (await firstClient()) === C(60), String(await firstClient()));
  await page.locator(`[data-testid="${GRID}-clear-view"]`).click();
  await page.locator(`[data-testid="genus-head-filterbtn-client"]`).first().click({ force: true });
  await page.locator(`[data-testid="genus-head-filter-client"]`).fill("PS-07");
  await page.waitForTimeout(400);
  check("R6 filtrar por columna deja solo las filas que coinciden", (await dataRows().count()) === 1 && (await firstClient()) === C(7), String(await dataRows().count()));
  await page.locator(`[data-testid="${GRID}-clear-view"]`).click();
  await page.waitForTimeout(300);
  check("R7 «Quitar orden / filtros» restaura la vista completa", (await firstClient()) === C(1));

  await scrollToTop();
  await click(C(20), "obs");
  const bar = page.locator(`[data-testid="${GRID}-formula-input"]`);
  check("R8 la barra de contenido muestra el valor completo de la celda activa", (await bar.inputValue()) === (await dbVal(C(20), "notes")), await bar.inputValue());
  await bar.click();
  await bar.fill("desde la barra");
  await bar.press("Enter");
  await saved();
  check("R9 editar en la barra y confirmar guarda en Postgres", await waitDb(async () => (await dbVal(C(20), "notes")) === "desde la barra", 15_000));
  await click(C(57), "obs");
  check("R10 en una celda protegida la barra es de solo lectura", await bar.evaluate((el) => el.readOnly));
  }
} catch (e) {
  check("ejecución sin excepciones", false, String(e?.stack ?? e).slice(0, 700));
  try { await page.screenshot({ path: `${OUT}/error.png` }); } catch {}
} finally {
  await ctx?.close();
  await browser.close();
  await pool.end();
}
const bad = results.filter((r) => !r.ok);
console.log(`\n${results.length - bad.length}/${results.length} OK`);
process.exit(bad.length ? 1 : 0);
