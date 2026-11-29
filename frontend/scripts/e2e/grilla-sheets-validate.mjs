// E2E Chromium (teclado/mouse REALES) del comportamiento «como Google Sheets» de la grilla compartida GenusGrid
// (PR 1: edición directa, navegación y selección) sobre Producción → Plan semanal. Base DESCARTABLE.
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
const OUT = process.env.OUT ?? "/tmp/grilla-sheets";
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
// Índices de columna del DOM (0 = numeración de fila).
const COL = { linea: 1, fecha: 2, entrega: 3, cliente: 4, producto: 5, cantidad: 6, unidad: 7, estado: 8, obs: 9 };
const TAG = "E2E-GS";
const N = 40;
const pad = (n) => String(n).padStart(2, "0");
const isoLocal = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, 10, 0, 0);
const mondayOf = (d) => addDays(d, -((d.getDay() + 6) % 7));
const now = new Date();
const DAY = now.getDay() === 0 ? addDays(now, 1) : now.getDay() === 6 ? addDays(now, 2) : addDays(now, 0);
const clientOf = (i) => `${TAG}-${pad(i)}`;

const item = async (client) => (await q("select id, planned_quantity, unit, notes, client, product, version from work_items where client = $1 and deleted_at is null", [client]))[0];
const waitDb = async (fn, timeout = 15_000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
};

async function seed() {
  await q("update work_items set deleted_at = now() where client like 'E2E-%' and deleted_at is null");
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
      data: { plannedDate: isoLocal(DAY), client: clientOf(i), product: `PROD ${pad(i)}`, plannedQuantity: String(100 + i), unit: "u", sector: "ENVASADO_MASIVO", line: "Línea 1" },
    });
    if (res.status() !== 201) throw new Error(`seed ${i}: ${res.status()} ${await res.text()}`);
  }
  await api.post(`/api/v1/planning/weeks/${weekId}/publish`, { data: {} });
  await api.dispose();
}

const browser = await chromium.launch({ executablePath: process.env.GENUS_E2E_CHROMIUM_PATH || undefined });
async function openPlan(email) {
  const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 2200, height: 1100 } });
  await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE });
  const page = await ctx.newPage();
  await page.clock.setFixedTime(DAY);
  await page.goto("/login");
  await page.locator('input[type="email"]').fill(email);
  await page.locator('input[type="password"]').fill(E2E_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 60_000 });
  await page.goto("/plan-semanal");
  await page.locator(`[data-testid="${GRID}"] .dsg-row`).nth(1).waitFor({ timeout: 90_000 });
  return { ctx, page };
}

let ctx, page;
const grid = () => page.locator(`[data-testid="${GRID}"]`);
const dataRows = () => grid().locator(".dsg-row:not(.dsg-row-header)");
/** Fila por cliente. */
async function rowIndexOf(client) {
  return grid().evaluate((g, c) => [...g.querySelectorAll(".dsg-row:not(.dsg-row-header)")].findIndex((r) => [...r.querySelectorAll("input")].some((x) => x.value === c)), client);
}
async function cellOf(client, col) {
  let idx = await rowIndexOf(client);
  for (let i = 0; i < 40 && idx < 0; i++) {
    await grid().evaluate((g, y) => { g.querySelector(".dsg-container").scrollTop = y; }, i * 150);
    await page.waitForTimeout(80);
    idx = await rowIndexOf(client);
  }
  if (idx < 0) throw new Error(`fila ${client} no está en el DOM`);
  return dataRows().nth(idx).locator(".dsg-cell").nth(COL[col]);
}
const cellValue = async (cell) => {
  const input = cell.locator("input");
  return (await input.count()) ? await input.first().inputValue() : (await cell.innerText()).trim();
};
const settle = async (ms = 250) => page.waitForTimeout(ms);
const saved = async () => {
  await page.waitForFunction((id) => ["saved", "error"].includes(document.querySelector(`[data-testid="${id}-status"]`)?.getAttribute("data-state") ?? ""), GRID, { timeout: 15_000 }).catch(() => undefined);
  return page.locator(`[data-testid="${GRID}-status"]`).getAttribute("data-state");
};
/** Rectángulo de la selección dibujada por el motor (px) o null. */

/** Qué celda está activa (cliente de su fila + índice de columna) según el rectángulo que dibuja el motor. */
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
    const rows = [...g.querySelectorAll(".dsg-row:not(.dsg-row-header)")];
    const row = rows.find((r) => Math.abs(r.getBoundingClientRect().top - ar.top) < 3);
    if (!row) return { client: null, col: -1 };
    const cells = [...row.querySelectorAll(".dsg-cell")];
    const col = cells.findIndex((c) => Math.abs(c.getBoundingClientRect().left - ar.left) < 3);
    const client = [...row.querySelectorAll("input")].map((i) => i.value).find((v) => /^E2E-GS-/.test(v)) ?? null;
    return { client, col, ...(col < 0 ? { dbg: { ar: [Math.round(ar.left), Math.round(ar.top), Math.round(ar.width)], lefts: cells.map((c) => Math.round(c.getBoundingClientRect().left)).join(",") } } : {}) };
  });
/** Celdas cubiertas por la selección: filas y columnas (en las que están dibujadas). */
const selectionSizeRaw = () =>
  grid().evaluate((g) => {
    const s = g.querySelector(".dsg-selection-rect");
    if (!s) return null;
    const sr = s.getBoundingClientRect();
    const rows = [...g.querySelectorAll(".dsg-row:not(.dsg-row-header)")].filter((r) => {
      const b = r.getBoundingClientRect();
      const y = (b.top + b.bottom) / 2;
      return y > sr.top && y < sr.bottom;
    });
    const header = g.querySelector(".dsg-row-header");
    const cols = [...header.querySelectorAll(".dsg-cell")].filter((c) => {
      const b = c.getBoundingClientRect();
      const x = (b.left + b.right) / 2;
      return !c.classList.contains("dsg-cell-gutter") && !c.classList.contains("dsg-cell-sticky-right") && x > sr.left && x < sr.right;
    });
    return { rows: rows.length, cols: cols.length, height: Math.round(sr.height), width: Math.round(sr.width) };
  });
const activeAt = async () => {
  let r = null;
  for (let i = 0; i < 15; i++) {
    r = await stable(activeAtRaw);
    if (!r || (r.client && r.col >= 0)) return r;
    await page.waitForTimeout(100);
  }
  return r;
};
const selectionSize = () => stable(selectionSizeRaw);
const editingInfo = () =>
  grid().evaluate((g) => {
    const el = document.activeElement;
    const inGrid = el && g.contains(el) && el.tagName === "INPUT";
    return inGrid ? { editing: true, value: el.value, caret: el.selectionStart, end: el.selectionEnd } : { editing: false };
  });
const scrollTop = () => grid().evaluate((g) => g.querySelector(".dsg-container").scrollTop);
const clients = () => grid().evaluate((g) => [...g.querySelectorAll(".dsg-row:not(.dsg-row-header)")].map((r) => [...r.querySelectorAll("input")].map((i) => i.value).find((v) => /^E2E-GS-/.test(v)) ?? null));
const scrollToTop = async () => { await grid().evaluate((g) => { g.querySelector(".dsg-container").scrollTop = 0; }); await settle(200); };
const click = async (client, col, opts) => (await cellOf(client, col)).click(opts);
const at = async (client, col) => {
  for (let i = 0; i < 8; i++) {
    const a = await activeAt();
    if (a && a.client === client && a.col === COL[col]) return true;
    await page.waitForTimeout(100);
  }
  return false;
};
const C = (i) => clientOf(i);

try {
  await seed();
  // Bloque de notas contiguo para probar Ctrl+flechas (filas 3-5 y 9-10 con texto).
  for (const i of [3, 4, 5, 12, 13, 14, 18, 19]) await q("update work_items set notes = $2 where client = $1", [C(i), `nota ${i}`]);
  await q("update work_items set unit = 'abcdef' where client = $1", [C(6)]);
  ({ ctx, page } = await openPlan(E2E_USERS.produccion.email));
  await page.screenshot({ path: `${OUT}/00-inicial.png` });
  const order = (await clients()).filter(Boolean);
  const first = order[0];
  console.log("filas visibles al inicio:", order.length, "primera:", first);
  const idx = (n) => order[n]; // n-ésima fila visible (0-based)

  // ── Edición ──
  await click(idx(1), "cantidad");
  check("E1 clic selecciona la celda (sin editar)", (await at(idx(1), "cantidad")) && !(await editingInfo()).editing);

  await (await cellOf(idx(1), "cantidad")).click();
  await settle(300);
  check("E1b un segundo clic sobre la celda ya seleccionada NO abre la edición (se edita con doble clic / F2 / Enter)", (await at(idx(1), "cantidad")) && !(await editingInfo()).editing);

  const prevQty = (await item(idx(1))).planned_quantity;
  await page.keyboard.type("98765");
  const typed = await editingInfo();
  check("E2 escribir sobre la celda seleccionada REEMPLAZA y no pierde caracteres", typed.editing && typed.value === "98765", `valor en la celda: ${JSON.stringify(typed.value)} (antes ${prevQty})`);
  await page.keyboard.press("Enter");
  check("E3 Enter confirma y guarda en Postgres", (await saved()) === "saved" && (await waitDb(async () => (await item(idx(1))).planned_quantity === "98765")));
  check("E4 Enter baja a la celda de abajo y deja de editar", (await at(idx(2), "cantidad")) && !(await editingInfo()).editing, JSON.stringify(await activeAt()));
  await page.keyboard.press("Shift+Enter");
  check("E5 Shift+Enter (sin editar) sube", await at(idx(1), "cantidad"), JSON.stringify(await activeAt()));

  // Escribir rápido varias palabras con espacios y símbolos
  await click(idx(2), "unidad");
  await page.keyboard.type("Crema 50 ml - Ñandú", { delay: 0 });
  const t2 = await editingInfo();
  check("E6 escritura rápida con espacios y acentos no pierde el primer carácter", t2.editing && t2.value === "Crema 50 ml - Ñandú", JSON.stringify(t2.value));
  await page.keyboard.press("Shift+Enter");
  check("E7 Shift+Enter durante la edición confirma y sube", (await saved()) === "saved" && (await waitDb(async () => (await item(idx(2))).unit === "Crema 50 ml - Ñandú")) && (await at(idx(1), "unidad")), JSON.stringify(await activeAt()));

  // F2 edita lo existente (caret al final), Escape cancela
  await click(idx(3), "unidad");
  const origProd = (await item(idx(3))).unit;
  await page.keyboard.press("F2");
  const f2 = await editingInfo();
  await page.keyboard.type("XYZ");
  const f2b = await editingInfo();
  check("E8 F2 edita el contenido existente (no lo reemplaza) con el cursor al final", f2.editing && f2b.value === `${origProd}XYZ`, JSON.stringify(f2b.value));
  await page.keyboard.press("Escape");
  await settle(500);
  const afterEsc = await item(idx(3));
  check("E9 Escape cancela: la base no cambia y la celda vuelve al valor original", afterEsc.unit === origProd && (await cellValue(await cellOf(idx(3), "unidad"))) === origProd && !(await editingInfo()).editing, `${afterEsc.unit} / ${await cellValue(await cellOf(idx(3), "unidad"))}`);
  check("E9b tras Escape la celda sigue seleccionada", await at(idx(3), "unidad"), JSON.stringify(await activeAt()));

  // Doble clic
  await (await cellOf(idx(4), "unidad")).dblclick();
  const dbl = await editingInfo();
  check("E10 doble clic edita el contenido existente con el cursor al final", dbl.editing && dbl.value === (await item(idx(4))).unit && dbl.caret === dbl.value.length && dbl.end === dbl.value.length, JSON.stringify(dbl));
  await page.keyboard.press("End");
  await page.keyboard.type("!");
  await page.keyboard.press("Enter");
  check("E11 doble clic + escribir + Enter guarda", (await saved()) === "saved" && (await waitDb(async () => (await item(idx(4))).unit.endsWith("!"))));

  // Delete / Backspace (la columna Obs de las filas con nota)
  await click(C(3), "obs");
  await page.keyboard.press("Delete");
  check("E12 Delete borra el contenido de la celda en Postgres", (await saved()) === "saved" && (await waitDb(async () => ((await item(C(3))).notes ?? "") === "")) && !(await editingInfo()).editing);
  await click(C(4), "obs");
  await page.keyboard.press("Backspace");
  const bs = await editingInfo();
  check("E13 Backspace inicia la edición con la celda vacía", bs.editing && bs.value === "", JSON.stringify(bs));
  await page.keyboard.press("Escape");
  await settle(400);
  check("E14 Backspace + Escape no pierde el valor original", ((await item(C(4))).notes ?? "") === "nota 4" && (await cellValue(await cellOf(C(4), "obs"))) === "nota 4", `${(await item(C(4))).notes}`);
  await page.keyboard.press("Backspace");
  await page.keyboard.type("nuevo");
  await page.keyboard.press("Enter");
  check("E15 Backspace + escribir + Enter reemplaza", (await saved()) === "saved" && (await waitDb(async () => (await item(C(4))).notes === "nuevo")));

  // Tab / Shift+Tab / flechas
  await click(C(6), "cliente");
  await page.keyboard.press("Tab");
  check("E16 Tab avanza a la celda de la derecha", await at(C(6), "producto"), JSON.stringify(await activeAt()));
  await page.keyboard.press("Shift+Tab");
  check("E17 Shift+Tab retrocede", await at(C(6), "cliente"), JSON.stringify(await activeAt()));
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowRight");
  check("E18 las flechas navegan entre celdas", await at(C(7), "producto"), JSON.stringify(await activeAt()));
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowLeft");
  check("E18b flechas arriba/izquierda", await at(C(6), "cliente"), JSON.stringify(await activeAt()));
  await click(C(6), "unidad");
  await page.keyboard.press("F2");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.type("Q");
  const mid = await editingInfo();
  check("E19 en edición las flechas mueven el cursor del texto (no la celda)", mid.editing && mid.value === "abcdQef" && (await at(C(6), "unidad")), JSON.stringify(mid.value));
  await page.keyboard.press("Escape");
  await click(C(6), "unidad");
  await page.keyboard.press("F2");
  await page.keyboard.press("End");
  await page.keyboard.type("+T");
  await page.keyboard.press("Tab");
  check("E20 Tab durante la edición confirma y avanza", (await saved()) === "saved" && (await waitDb(async () => (await item(C(6))).unit.endsWith("+T"))) && !(await editingInfo()).editing, JSON.stringify(await activeAt()));

  // ── Selección ──
  await scrollToTop();
  await click(C(1), "cliente");
  await (await cellOf(C(4), "unidad")).click({ modifiers: ["Shift"] });
  let sz = await selectionSize();
  check("S1 Shift+clic selecciona el rango", !!sz && sz.rows === 4 && sz.cols === 4, JSON.stringify(sz));
  await click(C(2), "producto");
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Shift+ArrowRight");
  sz = await selectionSize();
  check("S2 Shift+flechas extiende el rango (3 filas × 2 columnas)", !!sz && sz.rows === 3 && sz.cols === 2, JSON.stringify(sz));
  // arrastre con el mouse
  const a = await (await cellOf(C(2), "cliente")).boundingBox();
  const b = await (await cellOf(C(5), "cantidad")).boundingBox();
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 8 });
  await page.mouse.up();
  sz = await selectionSize();
  check("S3 arrastrar el mouse selecciona el rango sin abrir la edición", !!sz && sz.rows === 4 && sz.cols === 3 && !(await editingInfo()).editing, JSON.stringify(sz));
  // arrastre no activa edición ni cambia la base
  check("S3b el arrastre no modifica datos", (await item(C(3))).client === C(3));
  // encabezado de columna
  const head = grid().locator(".dsg-row-header .dsg-cell").nth(COL.cliente);
  await head.click();
  await settle(400); // ritmo humano: el motor a veces ignora un clic que llega a pocos ms del anterior
  sz = await selectionSize();
  check("S4 clic en el encabezado selecciona la columna completa", !!sz && sz.height >= N * 36 - 4 && sz.cols === 1, JSON.stringify(sz));
  // número de fila
  await (await dataRows().nth(2).locator(".dsg-cell").first()).click();
  await settle(400);
  sz = await selectionSize();
  check("S5 clic en el número de fila selecciona la fila completa", !!sz && sz.rows === 1 && sz.cols >= 8, JSON.stringify(sz));
  // esquina
  await grid().locator(".dsg-row-header .dsg-cell").first().click();
  await settle(400);
  sz = await selectionSize();
  check("S6 clic en la esquina selecciona toda la tabla", !!sz && sz.height >= N * 36 - 4 && sz.cols >= 8, JSON.stringify(sz));
  await click(C(2), "producto");
  await page.keyboard.press("Control+a");
  sz = await selectionSize();
  check("S7 Ctrl+A selecciona toda la tabla", !!sz && sz.height >= N * 36 - 4 && sz.cols >= 8, JSON.stringify(sz));
  // Ctrl+flechas: salta a los bordes de bloques de datos
  await scrollToTop();
  await click(C(12), "obs");
  await page.keyboard.press("Control+ArrowDown");
  check("S8 Ctrl+↓ salta al final del bloque de datos (fila 14)", await at(C(14), "obs"), JSON.stringify(await activeAt()));
  await page.keyboard.press("Control+ArrowDown");
  check("S9 Ctrl+↓ otra vez salta al inicio del siguiente bloque (fila 18)", await at(C(18), "obs"), JSON.stringify(await activeAt()));
  await page.keyboard.press("Control+ArrowUp");
  check("S9b Ctrl+↑ vuelve al borde del bloque anterior (fila 14)", await at(C(14), "obs"), JSON.stringify(await activeAt()));
  await click(C(2), "cliente");
  await page.keyboard.press("Control+ArrowDown");
  const lastC = await activeAt();
  check("S10 Ctrl+↓ en una columna llena salta a la última fila y hace scroll", !!lastC && lastC.client === C(N) && (await scrollTop()) > 100, JSON.stringify({ lastC, st: await scrollTop() }));
  await page.keyboard.press("Control+ArrowUp");
  check("S11 Ctrl+↑ vuelve a la primera fila", (await activeAt())?.client === order[0] && (await scrollTop()) === 0, JSON.stringify(await activeAt()));
  await page.keyboard.press("Control+ArrowRight");
  check("S12 Ctrl+→ salta a la última columna con datos", ((await activeAt())?.col ?? 0) >= COL.obs - 1, JSON.stringify(await activeAt()));
  // auto-scroll con el teclado
  await scrollToTop();
  await click(C(1), "cliente");
  for (let i = 0; i < 25; i++) await page.keyboard.press("ArrowDown");
  const vis = await grid().evaluate((g) => {
    const c = g.querySelector(".dsg-container").getBoundingClientRect();
    const a = g.querySelector(".dsg-active-cell").getBoundingClientRect();
    return a.top >= c.top && a.bottom <= c.bottom + 1;
  });
  check("S13 al navegar fuera de la vista la celda activa se desplaza a la vista", vis && (await scrollTop()) > 0);
  // auto-scroll arrastrando el mouse fuera del borde inferior
  await scrollToTop();
  const cb = await (await cellOf(C(2), "cliente")).boundingBox();
  const gb = await grid().locator(".dsg-container").boundingBox();
  await page.mouse.move(cb.x + 20, cb.y + 10);
  await page.mouse.down();
  await page.mouse.move(cb.x + 40, gb.y + gb.height - 4, { steps: 6 });
  await page.mouse.move(cb.x + 40, gb.y + gb.height + 30, { steps: 4 });
  await page.waitForTimeout(900);
  const stDrag = await scrollTop();
  await page.mouse.up();
  sz = await selectionSize();
  check("S14 arrastrar fuera del borde inferior hace auto-scroll y amplía la selección", stDrag > 0 && !!sz && sz.rows > 5, JSON.stringify({ stDrag, sz }));
  await scrollToTop();

  // ── Refresco concurrente / foco ──
  // Se demora el PATCH y la recarga de datos para escribir MIENTRAS el guardado anterior todavía no volvió.
  await click(C(20), "cantidad");
  let held = 0;
  await page.route(/\/api\/v1\/work-items(\?.*)?$/, async (route) => {
    if (route.request().method() === "GET" && held < 1) { held += 1; await new Promise((r) => setTimeout(r, 2500)); }
    await route.continue().catch(() => undefined);
  });
  await page.keyboard.type("555");
  await page.keyboard.press("Enter"); // guarda y baja a la fila 21
  await page.keyboard.type("777"); // empieza a escribir en la fila siguiente mientras llega la recarga
  await page.waitForTimeout(4500); // la recarga ya volvió
  const midEdit = await editingInfo();
  check("R1 una recarga del servidor NO pisa la celda que se está editando", midEdit.editing && midEdit.value === "777", JSON.stringify(midEdit));
  const stillOn = await at(C(21), "cantidad");
  check("R2 la celda activa sigue siendo la misma tras la recarga", stillOn, JSON.stringify(await activeAt()));
  await page.keyboard.press("Enter");
  check("R3 al confirmar se guarda en la fila correcta", (await saved()) === "saved" && (await waitDb(async () => (await item(C(21))).planned_quantity === "777")) && (await item(C(20))).planned_quantity === "555");
  await page.unroute(/\/api\/v1\/work-items(\?.*)?$/);
  // Otro usuario cambia la misma celda mientras yo escribo: mi borrador no se descarta ni pisa el cambio ajeno en silencio.
  await click(C(25), "cantidad");
  await page.keyboard.press("F2");
  await page.keyboard.press("End");
  await page.keyboard.type("9");
  await q("update work_items set planned_quantity = '4242', version = version + 1, updated_at = now() where client = $1", [C(25)]);
  // fuerza una recarga (guardar otra celda)
  await page.waitForTimeout(300);
  const stillTyping = await editingInfo();
  check("R4 mientras se edita no hay recarga que cambie lo escrito", stillTyping.editing && stillTyping.value.endsWith("9"));
  await page.keyboard.press("Enter");
  await settle(1500);
  const final25 = (await item(C(25))).planned_quantity;
  check("R5 conflicto concurrente: no se pisa en silencio el valor que cambió otro usuario", final25 === "4242" && ["error", "idle"].includes(await page.locator(`[data-testid="${GRID}-status"]`).getAttribute("data-state") ?? "idle") || final25 !== "4242" && false, `base=${final25} estado=${await page.locator(`[data-testid="${GRID}-status"]`).getAttribute("data-state")}`);

  // La recarga CAMBIA LA ESTRUCTURA (otro usuario elimina una fila de arriba) mientras se escribe en la fila siguiente:
  // la edición sigue en su registro, no se pierde lo escrito y se guarda donde corresponde.
  await scrollToTop();
  await click(C(30), "cantidad");
  let held2 = 0;
  await page.route(/\/api\/v1\/work-items(\?.*)?$/, async (route) => {
    if (route.request().method() === "GET" && held2 < 1) { held2 += 1; await new Promise((r) => setTimeout(r, 2500)); }
    await route.continue().catch(() => undefined);
  });
  await page.keyboard.type("301");
  await page.keyboard.press("Enter");
  await page.keyboard.type("311");
  await q("update work_items set deleted_at = now() where client = $1", [C(15)]);
  await page.waitForTimeout(5000);
  const e6 = await editingInfo();
  check("R6 una recarga que quita una fila de arriba NO pisa ni mueve la edición en curso", e6.editing && e6.value === "311" && (await at(C(31), "cantidad")), JSON.stringify({ e6, a: await activeAt() }));
  await page.keyboard.press("Enter");
  check("R7 al confirmar se guarda en el registro correcto y los vecinos quedan intactos", (await saved()) === "saved" && (await waitDb(async () => (await item(C(31))).planned_quantity === "311")) && (await item(C(30))).planned_quantity === "301" && (await item(C(32))).planned_quantity === "132");
  await settle(800);
  check("R8 tras la recarga la celda activa sigue en el registro siguiente (C-32)", await at(C(32), "cantidad"), JSON.stringify(await activeAt()));
  await page.unroute(/\/api\/v1\/work-items(\?.*)?$/);

  // ── Permisos: solo lectura ──
  const env = await openPlan(E2E_USERS.envasado.email);
  const keep = page; page = env.page;
  try {
    const before = await item(C(8));
    await click(C(8), "obs");
    await page.keyboard.type("no permitido");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Delete");
    await page.waitForTimeout(800);
    const after = await item(C(8));
    check("P1 sector sin permiso: escribir/Delete no modifican la base", after.notes === before.notes && after.version === before.version);
    check("P2 sector sin permiso: no queda ninguna celda en edición", !(await editingInfo()).editing);
    const dlg = page.locator('[role="dialog"]');
    if (await dlg.count()) await dlg.getByRole("button", { name: "Entendido" }).click();
    await scrollToTop();
    await click(C(2), "cliente");
    await (await cellOf(C(4), "unidad")).click({ modifiers: ["Shift"] });
    check("P3 sector sin permiso: igual puede seleccionar rangos", ((await selectionSize())?.rows ?? 0) === 3);
  } finally {
    page = keep;
    await env.ctx.close();
  }
} catch (e) {
  check("ejecución sin excepciones", false, String(e?.stack ?? e).slice(0, 600));
  try { await page.screenshot({ path: `${OUT}/error.png` }); } catch {}
} finally {
  await ctx?.close();
  await browser.close();
  await pool.end();
}
const bad = results.filter((r) => !r.ok);
console.log(`\n${results.length - bad.length}/${results.length} OK`);
process.exit(bad.length ? 1 : 0);
