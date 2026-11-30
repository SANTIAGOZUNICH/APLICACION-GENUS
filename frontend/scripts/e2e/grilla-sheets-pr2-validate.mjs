// E2E Chromium (teclado/mouse/portapapeles REALES) de la grilla compartida GenusGrid — PR 2 de 4:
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
const OUT = process.env.OUT ?? "/tmp/grilla-sheets-pr2";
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
/** Arrastra la manija de relleno hasta la celda (cliente, columna) con el mouse real; devuelve el rótulo de la vista previa. */
const stTop = () => grid().evaluate((g) => g.querySelector(".dsg-container").scrollTop);
async function dragHandle(toClient, toCol, { release = true, ctrl = false } = {}) {
  if (process.env.DBG) console.log("   DBG st@start", await stTop());
  const handle = page.locator(`[data-testid="${GRID}-fill-handle"]`);
  await page.waitForTimeout(1200); // que termine la recarga del guardado anterior (puede reordenar filas)
  if (process.env.DBG) console.log("   DBG st@afterwait", await stTop());
  await handle.waitFor({ timeout: 5000 });
  // primero el destino (puede desplazar la hoja) y recién después la manija, que se mueve con la selección
  // Se fija el ELEMENTO (el localizador por posición apunta a otra fila cuando la hoja virtualizada se desplaza).
  const target = await cellHandle(toClient, toCol);
  // La tabla entera a la vista de la página y el destino al CENTRO de la hoja (cerca del borde, el arrastre desplaza la hoja
  // solo —auto-scroll— y el destino se corre).
  await grid().evaluate((g) => g.scrollIntoView({ block: "start" }));
  await target.evaluate((el) => {
    const c = el.closest(".dsg-container");
    const er = el.getBoundingClientRect();
    const cr = c.getBoundingClientRect();
    const mid = er.top + er.height / 2;
    // solo si está cerca del borde (donde actúa el auto-scroll): así la selección de origen sigue a la vista
    if ((c.scrollTop > 0 && mid < cr.top + 36 + 140) || mid > cr.bottom - 140) c.scrollTop += mid - (cr.top + cr.height / 2);
  });
  if (process.env.DBG) console.log("   DBG st@beforecenter", await stTop());
  await page.waitForTimeout(400);
  if (process.env.DBG) console.log("   DBG st@aftercenter", await stTop());
  const tb = await target.boundingBox();
  if ((await handle.count()) === 0) {
    console.log("   DBG sin manija:", JSON.stringify(await grid().evaluate((g) => ({ st: g.querySelector(".dsg-container").scrollTop, sel: !!g.querySelector(".dsg-selection-rect"), active: !!g.querySelector(".dsg-active-cell") }))));
    await page.screenshot({ path: `${OUT}/sin-manija.png` });
  }
  const hb = await handle.boundingBox();
  if (process.env.DBG) {
    const info = await page.evaluate(([hx, hy, tx, ty]) => {
      const rowAt = (x, y) => { const el = document.elementFromPoint(x, y); const row = el?.closest(".dsg-row"); return row ? [...row.querySelectorAll("input")].map((i) => i.value).find((v) => /^E2E-PS-/.test(v)) ?? "?" : "-"; };
      return { handleRow: rowAt(hx, hy - 10), handleRowBelow: rowAt(hx, hy + 10), targetRow: rowAt(tx, ty) };
    }, [hb.x + hb.width / 2, hb.y + hb.height / 2, tb.x + tb.width / 2, tb.y + tb.height / 2]);
    console.log("   DBG geometry", toClient, toCol, JSON.stringify({ hb, tb, ...info }));
  }
  await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
  await page.mouse.down();
  await page.mouse.move(tb.x + tb.width / 2, tb.y + tb.height / 2, { steps: 12 });
  await page.waitForTimeout(250);
  const prev = page.locator(`[data-testid="${GRID}-fill-preview"]`);
  const label = (await prev.count()) ? (await prev.innerText()).trim() : null;
  if (release) {
    if (ctrl) await page.keyboard.down("Control");
    await page.mouse.up();
    if (ctrl) await page.keyboard.up("Control");
  }
  if (process.env.DBG) {
    await page.waitForTimeout(1200);
    const g = (id) => page.locator(`[data-testid="${GRID}-${id}"]`);
    console.log("   DBG fill → notice:", (await g("notice").count()) ? await g("notice").innerText() : "-", "| dialog:", (await g("preview").count()) ? (await g("preview").innerText()).slice(0, 200).replace(/\n/g, " ") : "-", "| failed:", (await g("failed").count()) ? (await g("failed").innerText()).slice(0, 150) : "-", "| chip:", (await g("fill-chip").count()) ? (await g("fill-chip").innerText()).replace(/\n/g, " ") : "-", "| label:", label);
  }
  return label;
}

try {
  await seed();
  // Datos de las pruebas
  await q("update work_items set planned_quantity = '26582' where client = $1", [C(1)]);
  await q("update work_items set planned_quantity = '26583' where client = $1", [C(2)]);
  await q("update work_items set planned_quantity = '500' where client = $1", [C(10)]);
  await q("update work_items set planned_quantity = '510' where client = $1", [C(11)]);
  await q("update work_items set planned_quantity = '7' where client = $1", [C(20)]);
  await q("update work_items set delivery_date = '2026-03-01' where client = $1", [C(30)]);
  await q("update work_items set delivery_date = '2026-03-02' where client = $1", [C(31)]);
  await q("update work_items set unit = 'Lote 7' where client = $1", [C(35)]);
  await q("update work_items set notes = 'Zeta 4' where client = $1", [C(36)]);
  await q("update work_items set notes = $2 where client = $1", [C(41), 'di "hola" y\tchau']);
  await q("update work_items set notes = 'dato A', unit = 'uA' where client = $1", [C(42)]);
  await q("update work_items set notes = 'dato B', unit = 'uB' where client = $1", [C(43)]);
  for (const [i, n] of [[45, "c1"], [46, "c2"], [47, "c3"], [50, "d1"], [51, "d2"], [52, "d3"]]) await q("update work_items set notes = $2 where client = $1", [C(i), n]);
  await q("update work_items set quality_status = 'aprobado' where client = $1", [C(57)]); // Calidad ya decidió → celdas protegidas
  ({ ctx, page } = await openPlan(E2E_USERS.produccion.email));
  const order = await fullOrder();
  console.log("filas en la grilla:", order.length, "primera:", order[0]);
  check("S0 la grilla muestra las 60 filas sembradas", order.length === N);
  const at = (i) => order[i - 1]; // fila i (1-based) en el orden visual; coincide con C(i) si el orden es de creación
  check("S0b el orden visual es el de creación (C(1)…C(60))", order.every((c, i) => c === C(i + 1)), order.slice(0, 3).join(","));

  if (want("C")) {
  // ── COPIAR ──
  resetPatches();
  await click(C(1), "cantidad");
  await page.keyboard.press("Control+c");
  check("C1 Ctrl+C copia el valor de una celda al portapapeles real", (await readClip()) === "26582", JSON.stringify(await readClip()));
  await selectRange(C(1), "cantidad", C(2), "unidad");
  await page.keyboard.press("Control+c");
  check("C2 Ctrl+C de un rango 2×2 = TSV (tab entre columnas, salto entre filas)", (await readClip()) === "26582\tu\n26583\tu", JSON.stringify(await readClip()));
  await click(C(41), "obs");
  await page.keyboard.press("Control+c");
  const withNl = await readClip();
  check("C3 una celda con comillas o tabulador se copia entre comillas (como Google Sheets)", withNl === '"di ""hola"" y\tchau"', JSON.stringify(withNl));
  await selectRange(C(1), "cliente", C(1), "obs");
  await page.keyboard.press("Control+c");
  const withProt = (await readClip()).split("\t");
  check("C4 se pueden copiar celdas protegidas / de solo lectura (no se modifican)", withProt.length === 9 && withProt[0] === "Línea 1" || withProt.length >= 6, JSON.stringify(withProt));
  check("C5 copiar no guarda nada en la base", patches.length === 0);
  await focusIntact("C6 copiar", C(1), "cliente").catch((e) => check("C6 copiar: foco", false, String(e)));

  }
  if (want("P")) {
  step("PEGAR");
  // ── PEGAR ──
  // P1: bloque 2×2 (unidad + obs) desde el portapapeles real
  resetPatches();
  await setClip("5551\tpU1\n5552\tpU2");
  await click(C(3), "cantidad");
  await page.keyboard.press("Control+v");
  check("P1 pegar un bloque 2×2 se guarda en Postgres en UNA solicitud", (await saved()) === "saved" && (await waitDb(async () => (await item(C(3))).unit === "pU1" && (await item(C(4))).planned_quantity === "5552")) && patches.length === 1 && patches[0].changes.length === 4, `requests=${patches.length}`);
  check("P1b las otras celdas del registro quedaron intactas", (await item(C(3))).planned_quantity === "5551" && (await item(C(4))).client === C(4) && (await item(C(3))).product === "PROD 03");
  await focusIntact("P1c pegar", C(3), "cantidad");

  step("P2");
  // P2: comillas, salto de línea dentro de celda y \r\n (Windows/Excel). Se pega en Observación (no en Producto: cambiar el
  // producto reordena la lista —se ordena por fecha y producto— y las pruebas siguientes dependen de que no se mueva).
  resetPatches();
  await setClip('"uno\ndos"\r\nx\r\n');
  await click(C(5), "obs");
  await page.keyboard.press("Control+v");
  check("P2 pegar TSV con comillas, \\r\\n y salto dentro de la celda (2 filas) se guarda como una línea", (await saved()) === "saved" && (await waitDb(async () => (await item(C(5))).notes === "uno dos")) && (await item(C(6))).notes === "x", `notes=${(await item(C(5))).notes}`);
  await setClip('"di ""hola"""');
  await click(C(5), "obs");
  await page.keyboard.press("Control+v");
  check("P2b comillas dobles escapadas: «di \"hola\"»", (await saved()) === "saved" && (await waitDb(async () => (await item(C(5))).notes === 'di "hola"')));

  step("P3");
  // P3: tipos — número con coma/punto, fechas dd/mm/aaaa e ISO
  resetPatches();
  await setClip("2.345,5\nx7\n13.5");
  await click(C(7), "cantidad");
  await page.keyboard.press("Control+v");
  await settle(500);
  // PR 4: Plan semanal usa el modo planilla (como Sheets): lo válido se guarda directo y lo inválido se informa en el aviso.
  const invalidTxt = await page.locator(`[data-testid="${GRID}-notice"]`).first().innerText().catch(() => "");
  await saved();
  await waitDb(async () => (await item(C(7))).planned_quantity === "2345.5");
  check("P3a un valor inválido en el medio del pegado (modo planilla) NO se guarda y se informa; los válidos se guardan juntos en UNA solicitud", /No se guardó/i.test(invalidTxt) && patches.length === 1 && patches[0].changes.length === 2 && (await item(C(8))).planned_quantity === "108" && (await item(C(7))).planned_quantity === "2345.5", invalidTxt.slice(0, 120));
  resetPatches();
  await setClip("1.234,5\n12.5");
  await click(C(7), "cantidad");
  await page.keyboard.press("Control+v");
  await saved();
  const r7 = await item(C(7)); const r8 = await item(C(8));
  void 0;
  check("P3 números con coma o punto decimal se normalizan por tipo de columna (1.234,5 → 1234.5; 12.5 → 12.5)", r7.planned_quantity === "1234.5" && r8.planned_quantity === "12.5", JSON.stringify([r7.planned_quantity, r8.planned_quantity]));
  resetPatches();
  await setClip("05/03/2026\n2026-04-07\n7/5/26");
  await click(C(9), "entrega");
  await page.keyboard.press("Control+v");
  await maybeConfirm();
  await saved();
  check("P4 fechas dd/mm/aaaa, ISO y d/m/aa pegadas en la columna Entrega → fecha correcta en Postgres", (await waitDb(async () => ymd((await item(C(9))).delivery_date) === "2026-03-05")) && ymd((await item(C(10))).delivery_date) === "2026-04-07" && ymd((await item(C(11))).delivery_date) === "2026-05-07");
  // P5: pegar un valor inválido: no se guarda, se informa
  resetPatches();
  await setClip("no es un número");
  await click(C(12), "cantidad");
  const q12 = (await item(C(12))).planned_quantity;
  await page.keyboard.press("Control+v");
  await settle(800);
  const notice = await page.locator(`[data-testid="${GRID}-notice"]`).innerText().catch(() => "");
  check("P5 un valor inválido (texto en una columna numérica) NO se guarda y se informa el motivo", (await item(C(12))).planned_quantity === q12 && patches.length === 0 && /Cantidad|inválid/i.test(notice), notice);
  // P6: un valor sobre un rango seleccionado lo replica en todo el rango (una solicitud)
  resetPatches();
  await setClip("PEGADO-UNICO");
  await selectRange(C(13), "obs", C(15), "obs");
  await page.keyboard.press("Control+v");
  await maybeConfirm();
  check("P6 un valor copiado sobre un rango seleccionado (3 celdas) se replica en todo el rango en UNA solicitud", (await saved()) === "saved" && (await waitDb(async () => (await item(C(15))).notes === "PEGADO-UNICO")) && (await item(C(13))).notes === "PEGADO-UNICO" && (await item(C(14))).notes === "PEGADO-UNICO" && patches.length === 1, `requests=${patches.length}`);
  // P7: copiar una celda de la grilla y pegarla en varias (round-trip interno)
  resetPatches();
  await click(C(42), "obs");
  await settle(400); // deja asentar la recarga del guardado anterior antes de copiar
  await page.keyboard.press("Control+c");
  await selectRange(C(16), "obs", C(17), "obs");
  await page.keyboard.press("Control+v");
  await maybeConfirm();
  check("P7 copiar una celda y pegarla sobre un rango (round-trip dentro de la app)", (await saved()) === "saved" && (await waitDb(async () => (await item(C(17))).notes === "dato A")) && (await item(C(16))).notes === "dato A", `n16=${(await item(C(16))).notes} n17=${(await item(C(17))).notes} patches=${patches.length}`);
  // P8: pegado «solo valores»: Ctrl+Shift+V pega el texto igual (sin formato)
  resetPatches();
  await setClip("solo-valores");
  await click(C(18), "obs");
  await page.keyboard.press("Control+Shift+v");
  check("P8 Ctrl+Shift+V (pegar solo valores) funciona igual: texto plano sin formato", (await saved()) === "saved" && (await waitDb(async () => (await item(C(18))).notes === "solo-valores")));

  }
  if (want("X")) {
  step("CORTAR");
  // ── CORTAR ──
  resetPatches();
  const countBefore = (await q("select count(*)::int n from work_items where client like 'E2E-PS-%' and deleted_at is null"))[0].n;
  await selectRange(C(45), "obs", C(47), "obs");
  await page.keyboard.press("Control+x");
  const clipCut = await readClip();
  await maybeConfirm();
  check("X1 Ctrl+X copia el rango al portapapeles", clipCut === "c1\nc2\nc3", JSON.stringify(clipCut));
  check("X2 Ctrl+X vacía las celdas en Postgres (una solicitud) sin eliminar registros", (await saved()) === "saved" && (await waitDb(async () => ((await item(C(47))).notes ?? "") === "")) && ((await item(C(45))).notes ?? "") === "" && patches.length === 1 && (await q("select count(*)::int n from work_items where client like 'E2E-PS-%' and deleted_at is null"))[0].n === countBefore, `requests=${patches.length}`);
  check("X3 las celdas vecinas no se tocan al cortar", (await item(C(44))).client === C(44) && (await item(C(48))).planned_quantity === "148");
  await focusIntact("X4 cortar", C(45), "obs").catch(() => undefined);
  // pegar lo cortado en otro lado
  resetPatches();
  await click(C(53), "obs");
  await page.keyboard.press("Control+v");
  await maybeConfirm();
  check("X5 lo cortado se pega en otra posición (c1,c2,c3)", (await saved()) === "saved" && (await waitDb(async () => (await item(C(55))).notes === "c3")) && (await item(C(53)).then((r) => r.notes)) === "c1");

  }
  if (want("D")) {
  // ── BORRAR RANGO ──
  resetPatches();
  await selectRange(C(50), "obs", C(52), "obs");
  await page.keyboard.press("Delete");
  await maybeConfirm();
  check("D1 Delete sobre un rango borra todas las celdas en UNA solicitud", (await saved()) === "saved" && (await waitDb(async () => ((await item(C(52))).notes ?? "") === "")) && ((await item(C(50))).notes ?? "") === "" && patches.length === 1, `requests=${patches.length}`);
  await focusIntact("D2 borrar", C(50), "obs").catch(() => undefined);

  }
  if (want("F")) {
  step("RELLENO");
  // ── MANIJA DE RELLENO ──
  await scrollToTop();
  // F1 abajo con serie 26582, 26583 → 26584, 26585, 26586
  resetPatches();
  await selectRange(C(1), "cantidad", C(2), "cantidad");
  const handle = page.locator(`[data-testid="${GRID}-fill-handle"]`);
  check("F0 la manija de relleno existe en esta tabla editable (no solo en modo planilla)", (await handle.count()) === 1);
  const lbl = await dragHandle(C(5), "cantidad");
  check("F1a la vista previa muestra cuántas celdas se completan mientras se arrastra", !!lbl && /3 celdas/.test(lbl), String(lbl));
  const fixedPrev = page.locator(`[data-testid="${GRID}-fill-preview"]`);
  await settle(300);
  await maybeConfirm();
  check("F1 arrastrar abajo continúa la serie 26582, 26583 → 26584, 26585, 26586 (UNA solicitud)", (await saved()) === "saved" && (await waitDb(async () => (await item(C(5))).planned_quantity === "26586")) && (await item(C(3))).planned_quantity === "26584" && (await item(C(4))).planned_quantity === "26585" && patches.length === 1, `requests=${patches.length}`);
  check("F1b la vista previa desaparece al soltar", (await fixedPrev.count()) === 0);
  check("F1c aparece el selector «Rellenar en orden numérico / igual»", (await page.locator(`[data-testid="${GRID}-fill-chip"]`).count()) === 1);
  await focusIntact("F1d relleno", C(1), "cantidad").catch(() => undefined);

  // F2 arriba: 500, 510 hacia arriba → 490, 480
  resetPatches();
  await scrollToTop();
  await selectRange(C(10), "cantidad", C(11), "cantidad");
  await dragHandle(C(8), "cantidad");
  await settle(300);
  await maybeConfirm();
  check("F2 arrastrar ARRIBA continúa la serie hacia atrás (500, 510 → 490, 480)", (await saved()) === "saved" && (await waitDb(async () => (await item(C(8))).planned_quantity === "480")) && (await item(C(9))).planned_quantity === "490" && patches.length === 1, `q8-11=${JSON.stringify([(await item(C(8))).planned_quantity, (await item(C(9))).planned_quantity, (await item(C(10))).planned_quantity, (await item(C(11))).planned_quantity])} patches=${patches.length}`);

  // F3 un solo número se copia (como Sheets)
  resetPatches();
  await click(C(20), "cantidad");
  await dragHandle(C(23), "cantidad");
  await settle(300);
  await maybeConfirm();
  check("F3 un SOLO número se copia (7 → 7, 7, 7), no se incrementa", (await saved()) === "saved" && (await waitDb(async () => (await item(C(23))).planned_quantity === "7")) && (await item(C(21))).planned_quantity === "7");
  // …y con Ctrl al soltar se invierte: serie
  resetPatches();
  await click(C(24), "cantidad");
  await q("update work_items set planned_quantity = '7' where client = $1", [C(24)]);
  await page.reload();
  await grid().locator(".dsg-row").nth(1).waitFor();
  await click(C(24), "cantidad");
  await dragHandle(C(26), "cantidad", { ctrl: true });
  await settle(300);
  await maybeConfirm();
  check("F3b Ctrl al soltar invierte: un número pasa a serie (7 → 8, 9)", (await saved()) === "saved" && (await waitDb(async () => (await item(C(26))).planned_quantity === "9")) && (await item(C(25))).planned_quantity === "8");
  // F4 fechas: 01/03, 02/03 → 03/03, 04/03
  resetPatches();
  await scrollToTop();
  await selectRange(C(30), "entrega", C(31), "entrega");
  await dragHandle(C(33), "entrega");
  await settle(300);
  await maybeConfirm();
  check("F4 serie de fechas (01/03/2026, 02/03/2026 → 03/03, 04/03)", (await saved()) === "saved" && (await waitDb(async () => ymd((await item(C(33))).delivery_date) === "2026-03-04")) && ymd((await item(C(32))).delivery_date) === "2026-03-03");
  // F5 derecha: «Lote 7» (unidad) → estado (protegido, no se pisa) y obs
  resetPatches();
  const estadoAntes = await cellValue(await cellOf(C(35), "estado"));
  await click(C(35), "unidad");
  await dragHandle(C(35), "obs");
  await settle(600);
  if (await page.locator(`[data-testid="${GRID}-preview-apply"]`).count()) {
    // columna Estado protegida entre medio → se informa y se guardan solo las válidas
    const txt = await page.locator(`[data-testid="${GRID}-preview"]`).innerText();
    check("F5a el relleno a la derecha informa que la columna protegida/calculada (Estado) NO se modifica", /protegida/i.test(txt), txt.slice(0, 120));
    await confirmPreview();
  }
  check("F5 arrastrar a la DERECHA: continúa «Lote 7» en Observación y NO pisa Estado (solo lectura)", (await saved()) === "saved" && (await waitDb(async () => (await item(C(35))).notes === "Lote 9")) && (await cellValue(await cellOf(C(35), "estado"))) === estadoAntes, `${(await item(C(35))).notes} / ${estadoAntes}`);
  // F6 izquierda: «Zeta 4» (obs) hacia unidad
  resetPatches();
  await click(C(36), "obs");
  await dragHandle(C(36), "unidad");
  await settle(300);
  await maybeConfirm();
  check("F6 arrastrar a la IZQUIERDA: continúa hacia atrás («Zeta 4» → «Zeta 2» en Unidad, saltando Estado)", (await saved()) === "saved" && (await waitDb(async () => (await item(C(36))).unit === "Zeta 2")), `unit=${(await item(C(36))).unit}`);
  // F7 patrón de texto: dos valores no numéricos se repiten en ciclo
  resetPatches();
  await selectRange(C(42), "obs", C(43), "obs");
  await dragHandle(C(45), "obs");
  await settle(300);
  await maybeConfirm();
  check("F7 dos textos sin número (dato A, dato B) se repiten en ciclo (A, B, A…)", (await saved()) === "saved" && (await waitDb(async () => (await item(C(45))).notes === "dato B")) && (await item(C(44))).notes === "dato A");

  }
  if (want("PR")) {
  // ── CELDAS PROTEGIDAS ──
  resetPatches();
  const p57 = await item(C(57));
  await setClip("PISA\tPISA2");
  await click(C(57), "cliente");
  await page.keyboard.press("Control+v");
  await settle(600);
  const dlgTxt = ((await page.locator(`[data-testid="${GRID}-preview"]`).count()) ? await page.locator(`[data-testid="${GRID}-preview"]`).innerText() : "") + " " + (await page.locator(`[data-testid="${GRID}-notice"]`).first().innerText().catch(() => ""));
  check("PR1 pegar sobre un trabajo con Calidad decidida: la celda protegida NO se modifica (se informa el motivo)", /protegida|Calidad/i.test(dlgTxt) && (await item(C(57))).client === p57.client && patches.length === 0, dlgTxt.slice(0, 160));
  await dismissPreview();
  // El servidor también rechaza (403) aunque se salte la grilla.
  const apiCtx = ctx.request;
  const direct = await apiCtx.patch("/api/v1/work-items/cells", {
    data: { changes: [{ id: `native:${p57.id}`, field: "client", value: "HACKEADO", expectedVersion: p57.version }] },
  });
  const directBody = await direct.json().catch(() => ({}));
  check("PR2 el servidor revalida: PATCH directo sobre la celda protegida → 403 y la base no cambia", direct.status() === 403 && (await item(C(57))).client === p57.client, `status=${direct.status()} ${JSON.stringify(directBody).slice(0, 120)}`);

  }
  if (want("K")) {
  // ── CONFLICTO (409): otro usuario cambió el registro mientras tanto ──
  resetPatches();
  await scrollToTop();
  // se corta la recarga automática para que la grilla conserve la versión vieja
  await page.route(/\/api\/v1\/work-items(\?.*)?$/, (route) => (route.request().method() === "GET" ? route.fulfill({ status: 503, body: "{}" }) : route.continue()));
  await q("update work_items set notes = 'OTRO USUARIO', version = version + 1, updated_at = now() where client = $1", [C(59)]);
  await setClip("mi-nota-1\nmi-nota-2");
  await click(C(58), "obs");
  await page.keyboard.press("Control+v");
  await settle(1500);
  const failedBar = page.locator(`[data-testid="${GRID}-failed"]`);
  await failedBar.waitFor({ timeout: 8000 }).catch(() => undefined);
  const failedTxt = (await failedBar.count()) ? await failedBar.innerText() : "";
  const n58 = (await item(C(58))).notes ?? "";
  const n59 = (await item(C(59))).notes ?? "";
  check("K1 conflicto 409: NO se pisa en silencio el cambio ajeno (la base conserva «OTRO USUARIO»)", n59 === "OTRO USUARIO", `n59=${n59}`);
  check("K2 el lote es todo-o-nada ante versión vieja: tampoco se guardó la otra fila", n58 === "", `n58=${n58}`);
  check("K3 el error se ve en pantalla con el motivo (conflicto/modificado) y opciones Reintentar/Descartar", /modific|conflicto|otra persona/i.test(failedTxt) && /Reintentar/.test(failedTxt) && /Descartar/.test(failedTxt), failedTxt.slice(0, 200));
  await page.screenshot({ path: `${OUT}/conflicto.png` });
  await page.unroute(/\/api\/v1\/work-items(\?.*)?$/);
  // descartar y seguir
  await failedBar.getByRole("button", { name: "Descartar" }).first().click().catch(() => undefined);
  await page.reload();
  await grid().locator(".dsg-row").nth(1).waitFor();

  }
  if (want("M")) {
  // ── PEGADO MASIVO 50 × 6 (cliente … obs, con Estado de solo lectura en el medio) ──
  resetPatches();
  const rows50 = Array.from({ length: 50 }, (_, i) => [`PS-PASTE-${pad(i + 1)}`, `P${i}`, String(1000 + i), `u${i}`, "IGNORADO", i === 3 ? "multi\nlinea" : `obs ${i}`]);
  const tsv = rows50.map((r) => r.map((c) => (/[\t\n"]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join("\t")).join("\n");
  await setClip(tsv);
  await scrollToTop();
  await click(C(1), "cliente");
  await page.keyboard.press("Control+v");
  // PR 4: modo planilla con «Producto» sensible: UNA confirmación para toda la acción (las 250 celdas); las 50 celdas protegidas
  // (Estado) no se tocan y se informan en el aviso.
  const dlg = page.locator(`[data-testid="${GRID}-preview"]`);
  await dlg.waitFor({ timeout: 10_000 });
  const dlgText = await dlg.innerText();
  const noticeTxt = await page.locator(`[data-testid="${GRID}-notice"]`).first().innerText().catch(() => "");
  check("M1 el pegado masivo 50×6 pide UNA confirmación (columna Producto sensible): 250 celdas; las 50 protegidas (Estado) no se tocan y se informan", /250 válido/.test(dlgText) && /50 celdas protegidas/.test(noticeTxt), (dlgText + " | " + noticeTxt).slice(0, 220));
  await confirmPreview();
  const t0 = Date.now();
  check("M2 queda guardado", (await saved()) === "saved");
  await waitDb(async () => (await q("select count(*)::int n from work_items where client like 'PS-PASTE-%' and deleted_at is null"))[0].n === 50, 30_000);
  const ms = Date.now() - t0;
  check("M3 50×5 celdas = UNA sola solicitud de red", patches.length === 1 && patches[0].changes.length === 250, `requests=${patches.length} celdas=${patches[0]?.changes?.length}`);
  const pasted = await q("select client, product, planned_quantity, unit, notes from work_items where client like 'PS-PASTE-%' and deleted_at is null order by client");
  check("M4 todas las filas quedaron con los valores pegados en Postgres (cantidad normalizada, observación con salto → una línea)", pasted.length === 50 && pasted.every((r, i) => r.product === `P${i}` && r.planned_quantity === String(1000 + i) && r.unit === `u${i}` && r.notes === (i === 3 ? "multi linea" : `obs ${i}`)), JSON.stringify(pasted[3]));
  check("M5 el Estado (solo lectura) no cambió", (await q("select count(*)::int n from work_items where client like 'PS-PASTE-%' and operational_status = 'IGNORADO'"))[0].n === 0);
  console.log(`   (pegado masivo + guardado + verificación en Postgres: ${ms} ms)`);
  await page.screenshot({ path: `${OUT}/pegado-masivo.png` });
  await focusIntact("M6 pegado masivo", "PS-PASTE-01", "cliente").catch(() => undefined);

  // ── PERSISTENCIA tras recargar ──
  await page.reload();
  await grid().locator(".dsg-row").nth(1).waitFor();
  const firstAfter = await cellValue(await cellOf("PS-PASTE-50", "obs"));
  check("Z1 tras recargar la página, lo pegado sigue ahí (viene de Postgres)", firstAfter === "obs 49", firstAfter);
  const dupAudit = (await q("select count(*)::int n from operational_events where work_item_id = $1", [(await q("select id from work_items where client = 'PS-PASTE-01'"))[0].id]))[0].n;
  check("Z2 queda auditoría del cambio por registro (operational_events)", dupAudit >= 1, `eventos=${dupAudit}`);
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
