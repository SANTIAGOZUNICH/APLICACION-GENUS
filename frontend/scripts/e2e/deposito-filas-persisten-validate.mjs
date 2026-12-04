// E2E (Chromium real, build de producción, base DESCARTABLE): «+ 10 filas» en las planillas de Depósito/MP.
// Las filas pedidas a mano NO desaparecen (antes se recortaban a 8 en la primera sincronización, a los ~5 s), se guardan como borradores
// vacíos en PostgreSQL SIN tocar stock, sobreviven a recargar / cambiar de pestaña / cerrar sesión, se completan cuando se quiere y se
// borran a mano (individual o varias a la vez). Prueba con 10, 20 y 50 filas, esperando 60 s, editando y recargando.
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
const OUT = process.env.OUT ?? "/tmp/deposito-filas-persisten";
mkdirSync(OUT, { recursive: true });
const results = [];
const check = (name, ok, extra = "") => { results.push({ name, ok }); console.log(`${ok ? "OK  " : "FAIL"} ${name}${extra ? " — " + extra : ""}`); };
const pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
const q = async (t, p = []) => (await pool.query(t, p)).rows;
await assertMarkedDatabase(q);
const TAG = "FP";
const TIPS = {
  desktop: { viewport: { width: 1280, height: 900 } },
  tablet: { viewport: { width: 1180, height: 820 }, hasTouch: true, isMobile: false, deviceScaleFactor: 1.5 },
};
const browser = await chromium.launch({ executablePath: process.env.GENUS_E2E_CHROMIUM_PATH || undefined });
async function openAs(user, kind = "desktop") {
  const ctx = await browser.newContext({ baseURL: BASE, ...TIPS[kind] });
  const page = await ctx.newPage();
  await page.goto("/login");
  await page.locator('input[type="email"]').fill(user.email);
  await page.locator('input[type="password"]').fill(E2E_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 60_000 });
  return { ctx, page };
}
const nav = (page, label) => page.getByRole("button", { name: new RegExp(`^${label}$`) }).or(page.getByRole("link", { name: new RegExp(`^${label}$`) })).first().click({ timeout: 120_000 });
async function openTab(page, label, gid) {
  await page.goto("/mi-trabajo");
  await nav(page, label);
  await page.locator(`[data-testid=${gid}]`).waitFor({ timeout: 120_000 });
  await page.waitForTimeout(800);
}
const waitDb = async (fn, timeout = 20_000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 250)); }
  return false;
};
async function colMap(page, gid) {
  return page.evaluate((gid) => {
    const out = {};
    for (const h of document.querySelectorAll(`[data-testid=${gid}] .dsg-row-header .dsg-cell`)) {
      const m = /genus-col-(\d+)/.exec(h.className);
      if (m) out[h.textContent.trim().toLowerCase()] = Number(m[1]);
    }
    return out;
  }, gid);
}
/** Lleva la hoja al final (filas en blanco) y centra la columna, como haría el usuario al desplazarse. */
async function scrollToDraftCol(page, gid, colIdx, k = 0, touch = false) {
  // Vertical: al final de la hoja (filas en blanco). Horizontal: con la RUEDA del mouse, como el usuario: la guardia de scroll de la planilla
  // (scroll-guard.ts) revierte a propósito los desplazamientos programáticos sin gesto (scrollLeft = …), que no son lo que hace una persona.
  await page.evaluate((gid) => { const sc = document.querySelector(`[data-testid=${gid}] .dsg-container`); if (sc) sc.scrollTop = sc.scrollHeight; }, gid);
  const box = await page.locator(`[data-testid=${gid}] .dsg-container`).boundingBox();
  if (box) await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  for (let i = 0; i < 40; i++) {
    const geo = await page.evaluate(([gid, c, k]) => {
      const grid = document.querySelector(`[data-testid=${gid}]`);
      const sc = grid.querySelector(".dsg-container").getBoundingClientRect();
      const cell = grid.querySelectorAll(".genus-draft-row")[k]?.querySelector(`.genus-col-${c}`);
      if (!cell) return null;
      const r = cell.getBoundingClientRect();
      return { left: r.left - sc.left, right: r.right - sc.left, width: sc.width };
    }, [gid, colIdx, k]);
    if (!geo) { await hscroll(page, gid, colIdx < 4 ? -300 : 300); await page.waitForTimeout(250); continue; } // columna todavía no dibujada (la planilla virtualiza): seguir hacia la derecha
    // zona libre: entre la columna fija de la izquierda (~170 px) y la fija de la derecha (~190 px)
    if (geo.left >= 170 && geo.right <= geo.width - 190) break;
    await hscroll(page, gid, geo.left < 170 ? Math.min(-120, geo.left - 170) : Math.max(120, geo.right - (geo.width - 190)));
    await page.waitForTimeout(250);
  }
  await page.waitForTimeout(200);
}
/** Desplazamiento horizontal COMO UN USUARIO (rueda del mouse o gesto táctil): la guardia de scroll revierte los `scrollLeft = …` programáticos. */
async function hscroll(page, gid, dx) {
  // El desplazamiento usa la rueda también en la tablet (el CDP táctil no desplaza esta hoja); lo que se prueba con el dedo es TOCAR y escribir.
  const box = await page.locator(`[data-testid=${gid}] .dsg-container`).boundingBox();
  if (!box) return;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(dx, 0);
}
/** Celda de la fila en blanco número `k` (0 = la primera libre) en la columna con ese título. */
async function draftCell(page, gid, k, title, touch = false) {
  // Si la página está navegando (recarga justo antes), se espera a que termine y se reintenta una vez: no es un fallo de la planilla.
  try { return await draftCellOnce(page, gid, k, title, touch); } catch (e) {
    if (!/Execution context was destroyed|navigation/i.test(String(e))) throw e;
    await page.waitForLoadState("domcontentloaded").catch(() => undefined);
    await page.locator(`[data-testid=${gid}]`).waitFor({ timeout: 60_000 });
    await page.waitForTimeout(1500);
    return await draftCellOnce(page, gid, k, title, touch);
  }
}
async function draftCellOnce(page, gid, k, title, touch = false) {
  // La planilla virtualiza columnas: se desplaza a la derecha hasta que aparezca el encabezado buscado.
  // Al borde izquierdo NO se empuja más: un desplazamiento horizontal pasado el límite dispara «atrás» del navegador.
  for (let i = 0; i < 30; i++) {
    const left = await page.evaluate((gid) => document.querySelector(`[data-testid=${gid}] .dsg-container`)?.scrollLeft ?? 0, gid);
    if (left <= 0) break;
    await hscroll(page, gid, -Math.min(left, 400));
    await page.waitForTimeout(120);
  }
  await page.waitForTimeout(350); // la planilla vuelve a dibujar las primeras columnas
  let c;
  for (let i = 0; i < 25 && c === undefined; i++) {
    { const m = await colMap(page, gid); const t = title.toLowerCase(); c = m[t] ?? Object.entries(m).find(([k]) => k.startsWith(`${t} `))?.[1]; } // «Fecha / Ingreso» = Fecha
    if (c === undefined) {
      await hscroll(page, gid, 260);
      await page.waitForTimeout(150);
    }
  }
  if (c === undefined) throw new Error(`columna no encontrada: ${title} (${Object.keys(await colMap(page, gid))})`);
  await scrollToDraftCol(page, gid, c, k, touch);
  return page.locator(`[data-testid=${gid}] .genus-draft-row`).nth(k).locator(`.genus-col-${c}`).first();
}
async function typeDraft(page, gid, k, title, value, kind) {
  // Escribe y verifica que la celda muestre lo tecleado; si el toque cayó en otra parte (hoja virtualizada/desplazándose) reintenta.
  const norm = (t) => String(t).replace(/[^\p{L}\p{N}]/gu, "");
  for (let attempt = 0; attempt < 3; attempt++) {
    await typeDraftOnce(page, gid, k, title, value, kind);
    const shown = await (await draftCell(page, gid, k, title, kind === "tablet")).evaluate((el) => (el.innerText || el.textContent || [...el.querySelectorAll("input,textarea")].map((i) => i.value).join(" ") || "")).catch(() => "");
    if (norm(shown).includes(norm(value))) return;
  }
  throw new Error(`no se pudo escribir «${value}» en ${title}`);
}
async function typeDraftOnce(page, gid, k, title, value, kind) {
  const c = await draftCell(page, gid, k, title, kind === "tablet");
  // La hoja se ajusta al alto de la ventana: la fila en blanco puede quedar bajo el encabezado fijo o fuera de la vista.
  await c.evaluate((el) => {
    const sc = el.closest(".dsg-container");
    if (!sc) return;
    const r = el.getBoundingClientRect();
    const s = sc.getBoundingClientRect();
    if (r.top < s.top + 44 || r.bottom > s.bottom - 8) sc.scrollTop += r.top - s.top - 60;
  });
  // Espera a que la celda deje de moverse (desplazamiento por rueda con inercia) antes de tocar.
  let b = null;
  for (let i = 0; i < 12; i++) {
    await page.waitForTimeout(250);
    const nb = await c.boundingBox();
    if (nb && b && Math.abs(nb.x - b.x) < 0.5 && Math.abs(nb.y - b.y) < 0.5) { b = nb; break; }
    b = nb;
  }
  if (!b) throw new Error(`celda sin caja: ${title}`);
  const x = b.x + b.width / 2;
  const y = b.y + b.height / 2;
  if (kind === "tablet") await page.touchscreen.tap(x, y); else await page.mouse.click(x, y);
  await page.keyboard.type(value);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(400);
}
const blankCount = (page, gid) => page.locator(`[data-testid=${gid}] .genus-draft-row`).count();
const stockRows = (desc) => q("select payload from inv_mp_stock where payload->>'descripcion' = $1", [desc]);
const ingRows = (desc) => q("select payload from inv_mp_ingresos where payload->>'descripcion' = $1", [desc]);

async function cleanup() {
  for (const t of ["inv_mp_stock", "inv_mp_ingresos"]) await q(`delete from ${t} where payload::text like '%${TAG} %'`);
  await q(`delete from mp_stock_movements where codigo like 'INT-MP-%' and created_at > now() - interval '1 day' and reason like '%${TAG}%'`).catch(() => undefined);
}
const draftsDb = (resource) => q("select id, status, values from inv_sheet_drafts where resource = $1 and status = 'DRAFT'", [resource]);
const stockSnapshot = async () => JSON.stringify([(await q("select count(*)::int n from inv_mp_stock"))[0].n, (await q("select count(*)::int n from mp_stock_movements"))[0].n, (await q("select coalesce(sum(stock_actual),0)::float8 s from mp_stock_balances"))[0].s]);
const addRows = async (page, gid) => { await page.locator(`[data-testid=${gid}-drafts-add]`).click(); await page.waitForTimeout(300); };
const lastBlankVisible = async (page, gid) => {
  await page.evaluate((gid) => { const sc = document.querySelector(`[data-testid=${gid}] .dsg-container`); if (sc) sc.scrollTop = sc.scrollHeight; }, gid);
  await page.waitForTimeout(400);
  return blankCount(page, gid);
};

try {
  await cleanup();
  await q("delete from inv_sheet_drafts where resource in ('mp_stock','mp_ingresos')");
  const u = await openAs(E2E_USERS.materiaPrima, "desktop");
  const p = u.page;
  const GS = "mp-stock-grid";
  await openTab(p, "Stock", GS);
  const snap0 = await stockSnapshot();
  const base = await blankCount(p, GS);
  check("Stock: filas en blanco iniciales", base >= 6, String(base));

  // ---- 10 filas, esperando 60 s (la causa del bug aparecía a los 5-6 s) ----
  await addRows(p, GS);
  await waitDb(async () => (await draftsDb("mp_stock")).length >= 10, 20_000);
  check("«+ 10 filas»: se guardan 10 borradores vacíos en PostgreSQL", (await draftsDb("mp_stock")).length === 10, String((await draftsDb("mp_stock")).length));
  const ids10 = (await draftsDb("mp_stock")).map((r) => r.id).sort();
  await p.waitForTimeout(62_000);
  const after60 = await lastBlankVisible(p, GS);
  const ids10b = (await draftsDb("mp_stock")).map((r) => r.id).sort();
  check("a los 62 s las filas siguen: en pantalla (≥10) y en la base (las mismas 10)", after60 >= 10 && JSON.stringify(ids10) === JSON.stringify(ids10b), `ui=${after60}`);
  check("no se tocó el stock (sin filas, movimientos ni saldos nuevos)", (await stockSnapshot()) === snap0);

  // ---- editar algunas filas (completa una → se crea el lote; otra queda parcial) y recargar ----
  await typeDraft(p, GS, 0, "Descripción", `${TAG} Fila A`, "desktop");
  await typeDraft(p, GS, 0, "Lote", "FP-A1", "desktop");
  await typeDraft(p, GS, 0, "Kg lote", "7", "desktop");
  check("completar una fila pedida a mano crea el lote (una sola vez)", await waitDb(async () => (await stockRows(`${TAG} Fila A`)).length === 1, 20_000));
  await typeDraft(p, GS, 0, "Descripción", `${TAG} Fila parcial`, "desktop");
  await p.waitForTimeout(3500);
  const partial = (await draftsDb("mp_stock")).find((r) => r.values?.["DESCRIPCIÓN MATERIA PRIMA"] === `${TAG} Fila parcial`);
  check("una fila parcial queda guardada como borrador (sin crear lote)", Boolean(partial) && (await stockRows(`${TAG} Fila parcial`)).length === 0);
  const nBeforeReload = (await draftsDb("mp_stock")).length;
  await p.reload();
  await p.locator(`[data-testid=${GS}]`).waitFor({ timeout: 120_000 });
  await p.waitForTimeout(2500);
  const afterReload = await lastBlankVisible(p, GS);
  check("al recargar siguen las filas vacías y la parcial", afterReload >= 9 && (await draftsDb("mp_stock")).length === nBeforeReload, `ui=${afterReload} db=${(await draftsDb("mp_stock")).length}/${nBeforeReload}`);
  // cambiar de pestaña y volver
  await nav(p, "Ingresos MP");
  await p.locator("[data-testid=mp-ingresos-grid]").waitFor({ timeout: 120_000 });
  await nav(p, "Stock");
  await p.locator(`[data-testid=${GS}]`).waitFor({ timeout: 120_000 });
  await p.waitForTimeout(1500);
  check("al cambiar de pestaña y volver siguen todas", (await lastBlankVisible(p, GS)) >= 9);

  // ---- 20 y 50 filas más ----
  const n0 = (await draftsDb("mp_stock")).length;
  await addRows(p, GS); await addRows(p, GS); // 20
  await waitDb(async () => (await draftsDb("mp_stock")).length >= n0 + 20, 25_000);
  check("20 filas más: se guardan", (await draftsDb("mp_stock")).length === n0 + 20, String((await draftsDb("mp_stock")).length - n0));
  for (let i = 0; i < 5; i++) await addRows(p, GS); // 50
  await waitDb(async () => (await draftsDb("mp_stock")).length >= n0 + 70, 40_000);
  check("50 filas más: se guardan", (await draftsDb("mp_stock")).length === n0 + 70, String((await draftsDb("mp_stock")).length - n0));
  await p.waitForTimeout(15_000); // varios ciclos de sincronización
  check("tras varias sincronizaciones no se pierde ninguna (70 + las anteriores)", (await draftsDb("mp_stock")).length === n0 + 70);

  // ---- otra sesión (cerrar sesión / otro navegador): las filas vienen del servidor ----
  const u2 = await openAs(E2E_USERS.materiaPrima, "desktop");
  await openTab(u2.page, "Stock", GS);
  await u2.page.waitForTimeout(2000);
  check("en otra sesión (sin copia local) aparecen las filas guardadas en PostgreSQL", (await lastBlankVisible(u2.page, GS)) >= 9);

  // ---- borrado manual: individual y varias a la vez ----
  const dBefore = (await draftsDb("mp_stock")).length;
  const c = await draftCell(u2.page, GS, 0, "Descripción");
  await c.scrollIntoViewIfNeeded();
  const b = await c.boundingBox();
  await u2.page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  await u2.page.locator(`[data-testid=${GS}-delete-rows]`).click();
  check("borrar UNA fila a mano la elimina (borrado lógico) y las demás siguen", await waitDb(async () => (await draftsDb("mp_stock")).length === dBefore - 1, 15_000), String((await draftsDb("mp_stock")).length));
  const c2 = await draftCell(u2.page, GS, 1, "Descripción");
  const c3 = await draftCell(u2.page, GS, 5, "Descripción");
  const b2 = await c2.boundingBox();
  await u2.page.mouse.click(b2.x + b2.width / 2, b2.y + b2.height / 2);
  const b3 = await c3.boundingBox();
  await u2.page.keyboard.down("Shift");
  await u2.page.mouse.click(b3.x + b3.width / 2, b3.y + b3.height / 2);
  await u2.page.keyboard.up("Shift");
  await u2.page.locator(`[data-testid=${GS}-delete-rows]`).click();
  check("borrar VARIAS filas a la vez (selección) las elimina", await waitDb(async () => (await draftsDb("mp_stock")).length <= dBefore - 5, 20_000), String(dBefore - (await draftsDb("mp_stock")).length));
  await u2.page.waitForTimeout(8000);
  check("las filas borradas NO reaparecen tras sincronizar", (await draftsDb("mp_stock")).length <= dBefore - 5);
  check("el stock real quedó intacto salvo el lote que se creó a propósito", (await q("select count(*)::int n from inv_mp_stock"))[0].n === JSON.parse(snap0)[0] + 1);
  await u2.ctx.close();
  await u.ctx.close();
} catch (e) {
  console.error(e);
  results.push({ name: "excepción", ok: false });
} finally {
  await cleanup().catch(() => undefined);
  await q("delete from inv_sheet_drafts where resource in ('mp_stock','mp_ingresos')").catch(() => undefined);
  await browser.close();
  await pool.end();
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} OK`);
process.exit(failed.length ? 1 : 0);
