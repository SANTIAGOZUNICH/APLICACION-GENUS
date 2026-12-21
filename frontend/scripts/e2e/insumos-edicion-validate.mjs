// E2E en Chromium real — INSUMOS de Depósito (Ingresos ME): edición libre como Google Sheets, recuperación de ingresos anulados,
// guardado confiable, persistencia (recargar / cerrar sesión / otra sesión), conflicto entre dos sesiones, nada desaparece y
// contraste en tema oscuro. Base DESCARTABLE; login real con el usuario del sector DEPOSITO. Teclado/mouse/portapapeles reales.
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
const OUT = process.env.OUT ?? "/tmp/insumos-edicion";
mkdirSync(OUT, { recursive: true });
const results = [];
const check = (name, ok, extra = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${extra ? " — " + extra : ""}`);
};
const pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
const q = async (t, p = []) => (await pool.query(t, p)).rows;
await assertMarkedDatabase(q);

const GRID = "me-ingresos-grid";
const TAG = "R-IE-";
const cleanup = async () => {
  await q(`delete from inv_me_ingresos where payload->>'remitoNro' like '${TAG}%'`).catch(() => undefined);
  await q(`delete from inv_me_materials where payload->>'descripcion' like 'E2E-IE %' or payload->>'codigo' like 'IE-%' or payload->>'codigo' like '000%'`).catch(() => undefined);
  await q(`delete from inv_audit where payload->>'reason' like '%E2E-IE%'`).catch(() => undefined);
};
const browser = await chromium.launch({ executablePath: process.env.GENUS_E2E_CHROMIUM_PATH || undefined });
const debugPages = [];
const U = E2E_USERS.deposito;

async function login(page) {
  await page.goto("/login");
  await page.locator('input[type="email"]').fill(U.email);
  await page.locator('input[type="password"]').fill(E2E_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 60_000 });
}
async function openSession(opts = {}) {
  const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 1700, height: 1000 }, colorScheme: "dark", ...opts });
  await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(BASE).origin }).catch(() => undefined);
  const page = await ctx.newPage();
  page.setDefaultTimeout(30_000);
  debugPages.push(page);
  await login(page);
  return { ctx, page };
}
const nav = (page, label) => page.getByRole("button", { name: new RegExp(`^${label}$`) }).or(page.getByRole("link", { name: new RegExp(`^${label}$`) })).first().click({ timeout: 120_000 });
async function openIngresos(page) {
  if (!page.url().includes("/mi-trabajo")) await page.goto("/mi-trabajo");
  await nav(page, "Ingresos ME");
  await page.locator(`[data-testid="${GRID}"]`).waitFor({ timeout: 120_000 });
  await page.waitForTimeout(800);
}
const waitFor = async (fn, timeout = 20_000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
};

/** Una sesión de trabajo sobre la grilla (los helpers viven en el cierre para soportar dos sesiones). */
function sheet(page) {
  const grid = () => page.locator(`[data-testid="${GRID}"]`);
  const colMap = async () =>
    grid().evaluate((g) => {
      const out = {};
      for (const h of g.querySelectorAll(".dsg-row-header .dsg-cell")) {
        const m = /genus-col-(\d+)/.exec(h.className);
        if (m) out[h.textContent.trim().toLowerCase()] = Number(m[1]);
      }
      return out;
    });
  /** Elemento de la celda de la fila cuyo REMITO vale `remito` y la columna `title` (clases genus-col-N: estables con la virtualización). */
  async function cell(remito, title) {
    const map = await colMap();
    const idx = map[title.toLowerCase()];
    if (idx == null) throw new Error(`columna ${title} no existe: ${JSON.stringify(map)}`);
    for (let i = 0; i < 80; i++) {
      const h = await grid().evaluateHandle((g, [r, c]) => {
        const row = [...g.querySelectorAll(".dsg-row:not(.dsg-row-header)")].find((x) => [...x.querySelectorAll("input")].some((inp) => inp.value === r));
        return row ? (row.querySelector(`.genus-col-${c}`) ?? null) : null;
      }, [remito, idx]);
      const el = h.asElement();
      if (el) return el;
      await grid().evaluate((g, y) => { g.querySelector(".dsg-container").scrollTop = y; }, (i % 40) * 120);
      await page.waitForTimeout(60);
    }
    throw new Error(`celda ${remito}/${title} no está en el DOM`);
  }
  async function click(remito, title, opts) {
    for (let i = 0; i < 4; i++) {
      const el = await cell(remito, title);
      await el.click(opts).catch(() => undefined);
      await page.waitForTimeout(120);
      const ok = await grid().evaluate((g, e) => { const a = g.querySelector(".dsg-active-cell"); if (!a) return false; const r = a.getBoundingClientRect(), c = e.getBoundingClientRect(); return Math.abs(r.left - c.left) < 3 && Math.abs(r.top - c.top) < 3; }, el).catch(() => false);
      if (ok) return;
    }
  }
  const value = async (remito, title) => {
    const el = await cell(remito, title);
    return el.evaluate((c) => { const i = c.querySelector("input"); return i ? i.value : c.innerText.trim(); });
  };
  const state = () => page.locator(`[data-testid="${GRID}-status"]`).getAttribute("data-state");
  const settled = () => waitFor(async () => ["saved", "idle"].includes(await state()), 30_000);
  const confirmIfAsked = async () => {
    const apply = page.locator(`[data-testid="${GRID}-preview-apply"]`);
    if (await apply.isVisible().catch(() => false)) await apply.click();
    else if (await apply.waitFor({ timeout: 1200 }).then(() => true, () => false)) await apply.click();
  };
  async function type(remito, title, text, { confirm = false } = {}) {
    await click(remito, title);
    await page.keyboard.type(text);
    await page.keyboard.press("Enter");
    if (confirm) await confirmIfAsked();
  }
  const failedBar = () => page.locator(`[data-testid="${GRID}-failed"]`);
  const pageText = () => page.locator("body").innerText();
  return { grid, cell, click, value, state, settled, type, failedBar, pageText, confirmIfAsked, colMap };
}

const dbRow = async (remito) => (await q(`select id, payload from inv_me_ingresos where payload->>'remitoNro' = $1`, [remito]))[0];
const dbField = async (remito, f) => (await dbRow(remito))?.payload?.[f];
const stockOf = async (api, codigo) => ((await (await api.get("/api/v1/inventory?resource=me_inventario")).json()).data ?? []).find((r) => r.codigo === codigo)?.cantidadTotal;
const mkIngreso = (over) => ({ action: "upsert", resource: "me_ingresos", payload: { fecha: "2026-11-02", proveedor: "PROV E2E", bultos: 1, descripcionInsumo: "E2E-IE insumo", ...over } });

try {
  await cleanup();
  const A = await openSession();
  const pageA = A.page;
  const api = pageA.request;
  await openIngresos(pageA);
  const S = sheet(pageA);
  let patchCount = 0;
  pageA.on("request", (r) => { if (r.method() === "PATCH" && r.url().includes("/inventory/cells")) patchCount += 1; });

  // ─── 1) crear un ingreso (formulario) ───
  await pageA.getByRole("button", { name: "Nuevo ingreso", exact: true }).click();
  const dlg = pageA.locator("div.fixed.inset-0").filter({ hasText: "Nuevo ingreso ME" });
  const set = async (label, v) => dlg.locator("label").filter({ hasText: new RegExp(`^${label}`) }).locator("input").first().fill(v);
  await set("FECHA", "2026-11-02"); await set("PROVEEDOR", "PROV E2E"); await set("CLIENTE", "CLI-A"); await set("REMITO Nº", `${TAG}1`);
  await set("CÓDIGO", "IE-ALFA"); await set("DESCRIPCIÓN INSUMO", "E2E-IE insumo A"); await set("BULTOS", "1"); await set("CANTIDAD", "100");
  await dlg.getByRole("button", { name: "Guardar" }).click();
  await dlg.waitFor({ state: "detached", timeout: 30_000 }).catch(() => undefined);
  check("1) crear ingreso: queda en Postgres con su código y cantidad", (await dbField(`${TAG}1`, "codigo")) === "IE-ALFA" && (await dbField(`${TAG}1`, "total")) === 100);

  // Filas de apoyo: R2 sin código (como las que llegan de una foto de remito), R3-R6 normales; R5 y R6 con el mismo código/cantidad/fecha.
  const ID2 = "aaaaaaaa-0000-4000-8000-0000000000e2";
  await q(`insert into inv_me_ingresos (id, payload, updated_at) values ($1, $2::jsonb, now())`, [ID2, JSON.stringify({ id: ID2, fecha: "2026-11-02", ingresoNro: "ME-I-E2E02", proveedor: "PROV E2E", cliente: "", producto: "", remitoNro: `${TAG}2`, codigo: "", descripcionInsumo: "E2E-IE sin código", bultos: 1, cantidad: 40, total: 40, ubicacion: "", materialId: null, anulado: false, anuladoAt: null, anuladoReason: null, createdBy: "e2e", updatedBy: "e2e", createdAt: "2026-11-02T10:00:00.000Z", updatedAt: "2026-11-02T10:00:00.000Z" })]);
  for (const [n, code, qty] of [[3, "IE-C3", 10], [4, "IE-C4", 11], [5, "IE-DUP", 7], [6, "IE-DUP", 7]]) {
    const r = await api.post("/api/v1/inventory", { data: mkIngreso({ remitoNro: `${TAG}${n}`, codigo: code, cantidad: qty }) });
    if (r.status() !== 200) throw new Error(`no pude crear R${n}: ${r.status()} ${await r.text()}`);
  }
  await pageA.reload();
  await openIngresos(pageA);
  check("   apoyo: las 6 filas se ven en la hoja", (await Promise.all([1, 2, 3, 4, 5, 6].map((n) => S.value(`${TAG}${n}`, "REMITO Nº").then((v) => v === `${TAG}${n}`, () => false)))).every(Boolean));

  // ─── 2) cargar un código después (incluye ceros iniciales) ───
  patchCount = 0;
  await S.type(`${TAG}2`, "CÓDIGO", "000789", { confirm: true });
  await S.settled();
  const rowCod = await dbRow(`${TAG}2`);
  check("2) el código se carga después y queda EXACTO con ceros iniciales («000789»)", rowCod?.payload?.codigo === "000789", String(rowCod?.payload?.codigo));
  check("2b) el material del código existe y el stock del ingreso se suma (40)", (await stockOf(api, "000789")) === 40, String(await stockOf(api, "000789")));
  check("2c) la celda muestra el código sin perder los ceros", (await S.value(`${TAG}2`, "CÓDIGO")) === "000789");

  // ─── 3) modificar CLIENTE y PRODUCTO, uno detrás del otro sin esperar ───
  await S.type(`${TAG}1`, "CLIENTE", "CLIENTE NUEVO");
  await S.type(`${TAG}1`, "PRODUCTO", "PRODUCTO NUEVO");
  await S.settled();
  await pageA.waitForTimeout(600);
  check("3) cliente y producto se guardan en Postgres", (await dbField(`${TAG}1`, "cliente")) === "CLIENTE NUEVO" && (await dbField(`${TAG}1`, "producto")) === "PRODUCTO NUEVO");
  const txt3 = await S.pageText();
  check("3b) nunca aparece «Ingreso anulado…» ni barra de cambios sin guardar", !/Ingreso anulado/.test(txt3) && (await S.failedBar().count()) === 0 && !(await pageA.getByRole("button", { name: "Reintentar" }).count()));

  // ─── 4) borrar y reemplazar ───
  await S.click(`${TAG}1`, "CLIENTE");
  await pageA.keyboard.press("Delete");
  await S.settled();
  check("4) Suprimir vacía el cliente en Postgres", await waitFor(async () => (await dbField(`${TAG}1`, "cliente")) === ""));
  await S.type(`${TAG}1`, "CLIENTE", "CLIENTE FINAL");
  await S.settled();
  check("4b) escribir encima reemplaza el valor", await waitFor(async () => (await dbField(`${TAG}1`, "cliente")) === "CLIENTE FINAL"));

  // ─── 5) copiar / pegar múltiples registros ───
  await S.click(`${TAG}1`, "CLIENTE");
  await (await S.cell(`${TAG}1`, "PRODUCTO")).click({ modifiers: ["Shift"] });
  await pageA.keyboard.press("Control+c");
  await S.click(`${TAG}3`, "CLIENTE");
  await pageA.keyboard.press("Control+v");
  await S.settled();
  check("5) copiar CLIENTE+PRODUCTO de una fila y pegarlos en otra", await waitFor(async () => (await dbField(`${TAG}3`, "cliente")) === "CLIENTE FINAL" && (await dbField(`${TAG}3`, "producto")) === "PRODUCTO NUEVO"));
  await S.type(`${TAG}4`, "CLIENTE", "CLIENTE C4");
  await S.type(`${TAG}4`, "PRODUCTO", "PRODUCTO C4");
  await S.settled();
  await S.click(`${TAG}3`, "CLIENTE");
  await (await S.cell(`${TAG}4`, "PRODUCTO")).click({ modifiers: ["Shift"] });
  await pageA.keyboard.press("Control+c");
  await S.click(`${TAG}5`, "CLIENTE");
  await pageA.keyboard.press("Control+v");
  await S.settled();
  check("5b) copiar un bloque de 2 filas × 2 columnas y pegarlo en otras 2 filas", await waitFor(async () => (await dbField(`${TAG}5`, "cliente")) === "CLIENTE FINAL" && (await dbField(`${TAG}6`, "producto")) === "PRODUCTO C4" && (await dbField(`${TAG}6`, "cliente")) === "CLIENTE C4"), JSON.stringify([await dbField(`${TAG}5`, "cliente"), await dbField(`${TAG}6`, "cliente")]));

  // ─── 6) arrastrar valores (manija de relleno) ───
  await S.type(`${TAG}3`, "CLIENTE", "CLIENTE ARRASTRE");
  await S.settled();
  await pageA.waitForTimeout(1200);
  await S.click(`${TAG}3`, "CLIENTE");
  const handle = pageA.locator(`[data-testid="${GRID}-fill-handle"]`);
  await handle.waitFor({ timeout: 8000 });
  const target = await S.cell(`${TAG}6`, "CLIENTE");
  await target.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await pageA.waitForTimeout(400);
  const hb = await handle.boundingBox();
  const tb = await target.boundingBox();
  await pageA.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2);
  await pageA.mouse.down();
  await pageA.mouse.move(tb.x + tb.width / 2, tb.y + tb.height / 2, { steps: 12 });
  await pageA.waitForTimeout(250);
  await pageA.mouse.up();
  await S.confirmIfAsked();
  await S.settled();
  check("6) arrastrar la manija copia el valor hacia abajo (R4, R5, R6)", await waitFor(async () => (await dbField(`${TAG}4`, "cliente")) === "CLIENTE ARRASTRE" && (await dbField(`${TAG}6`, "cliente")) === "CLIENTE ARRASTRE"), JSON.stringify([4, 5, 6].map((n) => null)));
  await pageA.screenshot({ path: `${OUT}/01-edicion-oscuro.png` });

  // ─── 7) recargar ───
  const snapshot = async () => (await q(`select payload->>'remitoNro' r, payload->>'codigo' c, payload->>'cliente' cl, payload->>'producto' p from inv_me_ingresos where payload->>'remitoNro' like '${TAG}%' order by 1`));
  const before7 = JSON.stringify(await snapshot());
  await pageA.reload();
  await openIngresos(pageA);
  check("7) tras recargar, la hoja muestra lo guardado (cliente, producto y código con ceros)", (await S.value(`${TAG}1`, "CLIENTE")) === "CLIENTE FINAL" && (await S.value(`${TAG}1`, "PRODUCTO")) === "PRODUCTO NUEVO" && (await S.value(`${TAG}2`, "CÓDIGO")) === "000789");
  check("7b) y la base no cambió por recargar", JSON.stringify(await snapshot()) === before7);

  // ─── 8) cerrar sesión y volver a entrar ───
  await A.ctx.clearCookies();
  await pageA.goto("/mi-trabajo");
  await pageA.waitForURL((u) => u.pathname.startsWith("/login"), { timeout: 30_000 }).catch(() => undefined);
  check("8) sin sesión se pide iniciar sesión de nuevo", pageA.url().includes("/login"));
  await login(pageA);
  await openIngresos(pageA);
  check("8b) al volver a entrar, los datos siguen ahí", (await S.value(`${TAG}1`, "CLIENTE")) === "CLIENTE FINAL" && (await S.value(`${TAG}2`, "CÓDIGO")) === "000789" && (await S.value(`${TAG}6`, "CLIENTE")) === "CLIENTE ARRASTRE");

  // ─── 9) otra sesión / otro contexto de navegador ───
  const B = await openSession({ viewport: { width: 1400, height: 900 } });
  await openIngresos(B.page);
  const SB = sheet(B.page);
  check("9) otra sesión (otro navegador) ve los mismos datos y el código con ceros", (await SB.value(`${TAG}1`, "CLIENTE")) === "CLIENTE FINAL" && (await SB.value(`${TAG}2`, "CÓDIGO")) === "000789" && (await SB.value(`${TAG}3`, "PRODUCTO")) === "PRODUCTO NUEVO");

  // ─── 10) anular y recuperar ───
  const idR1 = (await dbRow(`${TAG}1`)).id;
  const stock0 = await stockOf(api, "IE-ALFA");
  const rowEl = async (remito) => (await S.cell(remito, "REMITO Nº")).evaluateHandle((c) => c.closest(".dsg-row"));
  void rowEl;
  // El botón «Eliminar» de la fila vive en la columna de acciones: se busca por la fila.
  const delBtn = pageA.locator(".dsg-row", { has: pageA.locator(`input[value="${TAG}1"]`) }).getByRole("button", { name: "Eliminar" }).first();
  if (await delBtn.count()) {
    await delBtn.evaluate((b) => b.click());
  } else {
    // respaldo: la fila pudo salir de la ventana virtual; se anula por API como la UI de Eliminar (mismo endpoint)
    await api.post("/api/v1/inventory", { data: { action: "delete", resource: "me_ingresos", id: idR1, reason: "E2E-IE anular" } });
  }
  const confirm = pageA.locator("[data-testid=lifecycle-confirm-submit]");
  if (await confirm.isVisible().catch(() => false)) {
    await pageA.locator("[data-testid=lifecycle-confirm-reason]").fill("E2E-IE anulado por error").catch(() => undefined);
    await confirm.click();
  }
  check("10) anular: el ingreso queda ANULADO en Postgres (no se borra)", await waitFor(async () => (await dbField(`${TAG}1`, "anulado")) === true));
  check("10b) el stock del código baja la cantidad anulada", (await stockOf(api, "IE-ALFA")) === (stock0 ?? 100) - 100, `${stock0} → ${await stockOf(api, "IE-ALFA")}`);
  await pageA.waitForTimeout(800);
  await pageA.reload();
  await openIngresos(pageA);
  check("10c0) vista normal: el anulado no se muestra (sin tachados)", (await S.grid().locator('.genus-cell-anulado').count()) === 0);
  await pageA.locator("[data-testid=me-ingresos-show-anulados]").check();
  await pageA.waitForTimeout(500);
  check("10c) el anulado sigue visible (atenuado) con estilo de anulado y el interruptor «Ver anulados»", (await S.value(`${TAG}1`, "REMITO Nº")) === `${TAG}1` && (await pageA.locator("[data-testid=me-ingresos-show-anulados]").count()) === 1 && (await S.grid().locator('.genus-cell-anulado').count()) > 0);
  // fila anulada no editable: no sale ningún guardado ni barra de error
  await pageA.waitForTimeout(2500);
  patchCount = 0;
  await S.click(`${TAG}1`, "CLIENTE");
  await pageA.keyboard.type("INTENTO");
  await pageA.keyboard.press("Enter");
  await pageA.waitForTimeout(1500);
  const anuladoCellClass = await (await S.cell(`${TAG}1`, "CLIENTE")).getAttribute("class");
  check("10d) la fila anulada NO se escribe: sin guardado, sin cambios y sin «Reintentar»", patchCount === 0 && (await dbField(`${TAG}1`, "cliente")) === "CLIENTE FINAL" && (await S.failedBar().count()) === 0 && !(await pageA.getByRole("button", { name: "Reintentar" }).count()), JSON.stringify({ patchCount, cliente: await dbField(`${TAG}1`, "cliente"), bar: await S.failedBar().count() }));
  check("10e) la celda anulada se ve protegida (candado, estilo de anulado) y con explicación al pasar el mouse", /genus-cell-protected/.test(anuladoCellClass ?? "") && /genus-cell-anulado/.test(anuladoCellClass ?? "") && /Recuperar ingreso/.test((await (await S.cell(`${TAG}1`, "CLIENTE")).evaluate((c) => c.querySelector(".genus-cell-wrap")?.getAttribute("title") ?? "")) ?? ""));
  await pageA.screenshot({ path: `${OUT}/02-anulado.png` });

  // recuperar (con doble clic en el botón de confirmar)
  await pageA.locator(".dsg-row", { has: pageA.locator(`input[value="${TAG}1"]`) }).locator("[data-testid=me-ingreso-recuperar]").first().evaluate((b) => b.click());
  const rdlg = pageA.locator("[data-testid=recover-ingreso-dialog]");
  await rdlg.waitFor({ timeout: 10_000 });
  await pageA.locator("[data-testid=recover-ingreso-reason]").fill("E2E-IE se anuló por error");
  await pageA.locator("[data-testid=recover-ingreso-submit]").evaluate((b) => { b.click(); b.click(); });
  await rdlg.waitFor({ state: "detached", timeout: 30_000 }).catch(() => undefined);
  check("10f) recuperar: el ingreso vuelve a estar vigente en Postgres, con quién y motivo", await waitFor(async () => (await dbField(`${TAG}1`, "anulado")) === false) && (await dbField(`${TAG}1`, "recoveredBy")) === U.email && /se anuló por error/.test(await dbField(`${TAG}1`, "recoveredReason")));
  const aud = await q(`select payload from inv_audit where payload->>'entityId' = $1 and payload->>'action' = 'recover'`, [idR1]);
  check("10g) la recuperación queda auditada UNA sola vez aunque se hizo doble clic", aud.length === 1 && aud[0].payload.actor === U.email && /E2E-IE/.test(aud[0].payload.reason));

  // ─── 11) corregir el ingreso recuperado ───
  await pageA.waitForTimeout(800);
  await S.type(`${TAG}1`, "CLIENTE", "CLIENTE RECUPERADO");
  await S.type(`${TAG}1`, "PRODUCTO", "PRODUCTO RECUPERADO");
  await S.settled();
  check("11) el ingreso recuperado se corrige normalmente (cliente y producto) y sin avisos de anulado", await waitFor(async () => (await dbField(`${TAG}1`, "cliente")) === "CLIENTE RECUPERADO" && (await dbField(`${TAG}1`, "producto")) === "PRODUCTO RECUPERADO") && !/Ingreso anulado/.test(await S.pageText()));

  // ─── 12) stock y ubicaciones ───
  check("12) stock exacto tras recuperar: vuelve a 100 (sin duplicar)", (await stockOf(api, "IE-ALFA")) === 100, String(await stockOf(api, "IE-ALFA")));
  await S.type(`${TAG}1`, "CANTIDAD", "150", { confirm: true });
  await S.settled();
  check("12b) corregir la cantidad recalcula total y stock (150) con auditoría", await waitFor(async () => (await dbField(`${TAG}1`, "total")) === 150) && (await stockOf(api, "IE-ALFA")) === 150 && (await q(`select 1 from inv_audit where payload->>'entityId' = $1 and payload->>'action' = 'cell_edit'`, [idR1])).length >= 3);
  check("12c) ubicaciones: la recuperación no creó movimientos del mapa (no duplica)", (await q(`select 1 from deposito_ubicacion_movements where detail->>'ingresoId' = $1`, [idR1])).length === 0);

  // ─── 13) edición simultánea desde dos sesiones ───
  // Datos descriptivos: gana la última edición válida (planilla), sin bloquear a nadie ni pedir recargar.
  await S.type(`${TAG}4`, "PRODUCTO", "VALOR-A");
  await S.settled();
  await SB.type(`${TAG}4`, "PRODUCTO", "VALOR-B"); // la 2.ª sesión todavía tiene los datos viejos
  await waitFor(async () => (await dbField(`${TAG}4`, "producto")) === "VALOR-B", 20_000);
  check("13) descriptivo con datos viejos en la 2.ª sesión: gana la última edición (Postgres = VALOR-B), sin bloqueo", (await dbField(`${TAG}4`, "producto")) === "VALOR-B");
  check("13b) y no aparece ningún conflicto ni barra roja en la 2.ª sesión", (await SB.failedBar().count()) === 0 && (await S.failedBar().count()) === 0);
  await B.page.screenshot({ path: `${OUT}/03-conflicto.png` });
  // Cantidades (mueven stock): una 2.ª sesión con datos viejos NO pisa el valor de la 1.ª.
  await S.type(`${TAG}4`, "CANTIDAD", "11", { confirm: true });
  await S.settled();
  await SB.type(`${TAG}4`, "CANTIDAD", "22", { confirm: true });
  await waitFor(async () => (await SB.failedBar().count()) > 0, 20_000);
  check("13c) cantidad con datos viejos: NO pisa (Postgres conserva 11) y se informa el motivo", (await dbField(`${TAG}4`, "cantidad")) === 11 && (await SB.failedBar().count()) > 0, (await SB.failedBar().count()) ? (await SB.failedBar().innerText()).slice(0, 160) : "sin barra");
  const reint = SB.failedBar().getByRole("button", { name: "Reintentar" });
  if (await reint.count()) { await reint.first().click(); await B.page.waitForTimeout(2500); }
  check("13d) tras reintentar, la cantidad sigue protegida (11) y solo queda Descartar", (await dbField(`${TAG}4`, "cantidad")) === 11 && !(await SB.failedBar().getByRole("button", { name: "Reintentar" }).count()));
  if (await SB.failedBar().getByRole("button", { name: "Descartar" }).count()) await SB.failedBar().getByRole("button", { name: "Descartar" }).first().click();
  await B.page.waitForTimeout(500);
  check("13e) Descartar limpia el aviso y la hoja muestra el valor vigente 11", (await SB.failedBar().count()) === 0 && Number((await SB.value(`${TAG}4`, "CANTIDAD")).replace(",", ".")) === 11);

  // ─── errores permanentes de validación: una vez, sin «Reintentar» ───
  await S.type(`${TAG}6`, "REMITO Nº", `${TAG}5`); // mismo remito + código + cantidad + fecha que R5 → duplicado
  await waitFor(async () => (await S.failedBar().count()) > 0, 15_000);
  const barTxt = (await S.failedBar().count()) ? await S.failedBar().innerText() : "";
  check("14) un duplicado se rechaza con su motivo y SIN botón «Reintentar» (solo Descartar)", /duplicad/i.test(barTxt) && !(await S.failedBar().getByRole("button", { name: "Reintentar" }).count()) && (await S.failedBar().getByRole("button", { name: "Descartar" }).count()) > 0, barTxt.slice(0, 200));
  check("14b) …y Postgres conserva el remito original de la fila", (await dbField(`${TAG}6`, "remitoNro")) === `${TAG}6`);
  await S.failedBar().getByRole("button", { name: "Descartar" }).first().click();
  await pageA.waitForTimeout(400);
  check("14c) al descartar, la celda vuelve a su valor y no queda aviso", (await S.failedBar().count()) === 0 && (await S.value(`${TAG}6`, "REMITO Nº")) === `${TAG}6`);

  // ─── nada desaparece ───
  await pageA.reload();
  await openIngresos(pageA);
  const dbCodes = (await q(`select payload->>'codigo' c from inv_me_ingresos where payload->>'remitoNro' like '${TAG}%' order by 1`)).map((r) => r.c);
  const uiCodes = [];
  for (const n of [1, 2, 3, 4, 5, 6]) uiCodes.push(await S.value(`${TAG}${n}`, "CÓDIGO"));
  check("15) ningún código ni registro desapareció: 6 registros en Postgres y los 6 códigos visibles en la hoja", dbCodes.length === 6 && uiCodes.sort().join("|") === dbCodes.sort().join("|") && dbCodes.includes("000789") && dbCodes.includes("IE-ALFA"), `${dbCodes.join(",")} / ${uiCodes.join(",")}`);
  check("15b) el código con ceros iniciales sigue intacto tras todo el recorrido", (await dbField(`${TAG}2`, "codigo")) === "000789");

  // ─── contraste en tema oscuro ───
  const contrast = await pageA.evaluate(() => {
    const host = document.querySelector(".genus-grid");
    const lum = (rgb) => { const [r, g, b] = rgb.map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
    const parse = (c) => {
      const m = /color\(srgb ([\d.]+) ([\d.]+) ([\d.]+)/.exec(c);
      if (m) return [Number(m[1]) * 255, Number(m[2]) * 255, Number(m[3]) * 255];
      const n = c.match(/[\d.]+/g)?.map(Number) ?? [0, 0, 0];
      return [n[0], n[1], n[2]];
    };
    const out = {};
    for (const cls of ["genus-cell-saving", "genus-cell-error", "genus-cell-protected", "genus-cell-anulado genus-cell-protected"]) {
      const cell = document.createElement("div");
      cell.className = `dsg-cell ${cls}`;
      cell.innerHTML = '<input class="dsg-input" value="texto" />';
      host.appendChild(cell);
      const bg = parse(getComputedStyle(cell).backgroundColor === "rgba(0, 0, 0, 0)" ? getComputedStyle(host).backgroundColor : getComputedStyle(cell).backgroundColor);
      const fg = parse(getComputedStyle(cell.querySelector("input")).color);
      const [a, b] = [lum(bg), lum(fg)].sort((x, y) => y - x);
      out[cls] = { ratio: Math.round(((a + 0.05) / (b + 0.05)) * 100) / 100, bg: bg.map(Math.round).join(","), fg: fg.map(Math.round).join(",") };
      cell.remove();
    }
    return out;
  });
  console.log("   contraste:", JSON.stringify(contrast));
  check("16) tema oscuro: celdas guardando / error / protegida / anulada con contraste ≥ 4.5:1 (nada blanco ilegible)", Object.values(contrast).every((c) => c.ratio >= 4.5), JSON.stringify(contrast));
  await pageA.screenshot({ path: `${OUT}/04-final.png` });
  await B.ctx.close();
  await A.ctx.close();
} catch (err) {
  console.error(err);
  results.push({ name: "excepción", ok: false });
  for (const [i, p] of debugPages.entries()) await p.screenshot({ path: `${OUT}/debug-${i}.png` }).catch(() => {});
} finally {
  await cleanup().catch(() => undefined);
  await browser.close();
  await pool.end();
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} OK`);
process.exit(failed.length ? 1 : 0);
