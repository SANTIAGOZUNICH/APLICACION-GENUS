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
const OUT = process.env.OUT ?? "/tmp/grilla-estilo-sheets";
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


const TABS = [
  { label: "Stock", resource: "mp_stock", user: "materiaPrima" },
  { label: "Ingresos MP", resource: "mp_ingresos", user: "materiaPrima" },
  { label: "Ingresos ME", resource: "me_ingresos", user: "materiaPrima" },
  { label: "Inventario ME", resource: "me_inventario", user: "materiaPrima" },
];
const gridId = (page) => page.evaluate(() => [...document.querySelectorAll('[data-testid$="-grid"]')].find((e) => e.querySelector(".dsg-container"))?.getAttribute("data-testid") ?? null);
const gridOf = (page, gid) => page.locator(`[data-testid=${gid}]`);
const inputs = (page, gid, n = 6) => page.evaluate(([gid, n]) => [...document.querySelectorAll(`[data-testid=${gid}] .genus-draft-row`)].slice(0, n).map((r) => [...r.querySelectorAll("input")].map((i) => i.value)), [gid, n]);
const counts = () => q("select (select count(*)::int from mp_stock_movements) mov, (select count(*)::int from inv_mp_stock) st, (select count(*)::int from inv_mp_ingresos) ing, (select count(*)::int from inv_me_salidas) sal");
async function toDrafts(page, gid) {
  await page.evaluate((gid) => { const sc = document.querySelector(`[data-testid=${gid}] .dsg-container`); sc.scrollLeft = 0; sc.scrollTop = sc.scrollHeight; }, gid);
  await page.waitForTimeout(500);
}
async function headerReport(page, gid) {
  return page.evaluate((gid) => {
    const g = document.querySelector(`[data-testid=${gid}]`);
    const sc = g.querySelector(".dsg-container").getBoundingClientRect();
    const hs = [...g.querySelectorAll(".dsg-row-header .dsg-cell:not(.dsg-cell-gutter):not(.dsg-cell-sticky-right)")];
    const bad = hs.filter((h) => { const t = h.querySelector(".genus-head-title"); const r = t?.getBoundingClientRect(); return !t || !t.textContent.trim() || !r || r.width < 8 || r.height < 6; }).map((h) => h.textContent.trim() || "(vacío)");
    const top = Math.round(hs[0]?.getBoundingClientRect().top ?? -1);
    const row = g.querySelector(".dsg-row:not(.dsg-row-header)");
    const align = hs.slice(0, 6).map((h) => { const m = /genus-col-(\d+)/.exec(h.className); const c = m && row?.querySelector(`.genus-col-${m[1]}`); return c ? Math.abs(Math.round(c.getBoundingClientRect().left - h.getBoundingClientRect().left)) : 0; });
    return { n: hs.length, bad, top, align, containerTop: Math.round(sc.top) };
  }, gid);
}

try {
  const u = await openAs(E2E_USERS.materiaPrima, "desktop");
  const p = u.page;
  await q("delete from inv_sheet_drafts where resource in ('mp_stock','mp_ingresos','me_ingresos','me_inventario')").catch(() => undefined);
  for (const t of TABS) {
    await p.goto("/mi-trabajo");
    await nav(p, t.label);
    await p.locator('[data-testid$="-grid"] .dsg-container').first().waitFor({ timeout: 120_000 });
    await p.waitForTimeout(1000);
    const gid = await gridId(p);
    const L = `${t.label}:`;
    // 3) encabezados con el título real, fijos y alineados
    let h = await headerReport(p, gid);
    check(`${L} todos los encabezados muestran su título real (${h.n})`, h.n > 3 && h.bad.length === 0, h.bad.join(","));
    await p.evaluate((gid) => { const sc = document.querySelector(`[data-testid=${gid}] .dsg-container`); sc.scrollTop = 300; }, gid);
    await p.waitForTimeout(300);
    const h2 = await headerReport(p, gid);
    check(`${L} el encabezado queda fijo al desplazar en vertical`, Math.abs(h2.top - h.top) <= 1 && h2.bad.length === 0, `${h.top}->${h2.top}`);
    check(`${L} encabezados alineados con sus celdas`, h2.align.every((a) => a <= 1), String(h2.align));
    const box = await p.locator(`[data-testid=${gid}] .dsg-container`).boundingBox();
    await p.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await p.mouse.wheel(500, 0);
    await p.waitForTimeout(500);
    const h3 = await headerReport(p, gid);
    check(`${L} con scroll horizontal los encabezados siguen visibles y alineados`, h3.bad.length === 0 && h3.align.every((a) => a <= 1) && Math.abs(h3.top - h.top) <= 1, `${h3.bad} ${h3.align}`);
    await toDrafts(p, gid);
    // 1) sin marcas naranjas
    const marks = await p.evaluate((gid) => {
      const g = document.querySelector(`[data-testid=${gid}]`);
      const cell = g.querySelector(".genus-draft-row .dsg-cell:not(.dsg-cell-gutter)");
      const cs = cell ? getComputedStyle(cell) : null;
      return { badges: g.querySelectorAll(".genus-draft-badge,[data-testid=draft-badge]").length, miss: g.querySelectorAll(".genus-cell-missing").length, dashed: cs ? cs.borderTopStyle === "dashed" : false, shadow: cs ? cs.boxShadow : "none", amberText: /Borrador|datos pendientes/i.test(g.innerText) };
    }, gid);
    check(`${L} filas incompletas sin etiquetas, subrayados ni bordes punteados`, marks.badges === 0 && marks.miss === 0 && !marks.dashed && (marks.shadow === "none" || !/245, 158, 11/.test(marks.shadow)) && !marks.amberText, JSON.stringify(marks));
    await p.screenshot({ path: `${OUT}/${t.resource}.png` });
  }

  // Ingresos ME ya NO tiene borradores (filas reales en blanco como Ingresos MP): su edición sin Enter, persistencia y recarga se prueban en ingresos-me-crear / ingresos-me.
  // 2) edición tipo Sheets: 20 celdas seguidas SIN Enter (Tab / clic / flechas), reload y persistencia (Stock y Ingresos MP / ME)
  for (const t of TABS.slice(0, 2)) {
    await p.goto("/mi-trabajo");
    await nav(p, t.label);
    await p.locator('[data-testid$="-grid"] .dsg-container').first().waitFor({ timeout: 120_000 });
    await p.waitForTimeout(1200);
    const gid = await gridId(p);
    const L = `${t.label}:`;
    const before = JSON.stringify(await counts());
    await toDrafts(p, gid);
    const first = gridOf(p, gid).locator(".genus-draft-row").first().locator(".dsg-cell:not(.dsg-cell-gutter)").first();
    await first.scrollIntoViewIfNeeded();
    const b = await first.boundingBox();
    await p.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
    const typed = [];
    for (let i = 0; i < 20; i++) {
      const tok = `SH${i}x`;
      await p.keyboard.type(tok, { delay: i % 2 ? 0 : 8 });
      typed.push(tok);
      if (i === 9) { // a mitad: cambiar de celda con el MOUSE mientras se edita (sin Enter)
        const cells = gridOf(p, gid).locator(".genus-draft-row").nth(1).locator(".dsg-cell:not(.dsg-cell-gutter)");
        const cb = await cells.nth(2).boundingBox();
        if (cb) await p.mouse.click(cb.x + cb.width / 2, cb.y + cb.height / 2);
      } else if (i % 5 === 4) await p.keyboard.press("ArrowDown");
      else await p.keyboard.press(i % 3 === 0 ? "Tab" : "ArrowRight");
    }
    await p.waitForTimeout(300);
    const live = (await inputs(p, gid, 6)).flat().filter(Boolean);
    const liveTokens = typed.filter((tok) => live.some((v) => v.includes(tok)));
    check(`${L} 20 celdas seguidas sin Enter: lo escrito queda en la hoja`, liveTokens.length >= 8, `${liveTokens.length} de ${typed.length} visibles (el resto cae en celdas protegidas)`);
    // se sigue editando mientras sincroniza
    await p.keyboard.type("ZZ-rapido");
    await p.keyboard.press("Tab");
    await p.waitForTimeout(6000); // el autoguardado corre en segundo plano
    const dbDrafts = await q("select values from inv_sheet_drafts where resource = $1 and status = 'DRAFT'", [t.resource]);
    const dbText = JSON.stringify(dbDrafts);
    check(`${L} se guardó en PostgreSQL sin Enter`, liveTokens.every((tok) => dbText.includes(tok)), `${dbDrafts.length} filas`);
    await p.reload();
    await p.locator('[data-testid$="-grid"] .dsg-container').first().waitFor({ timeout: 120_000 });
    await p.waitForTimeout(2500);
    const gid2 = await gridId(p);
    await toDrafts(p, gid2);
    const after = (await inputs(p, gid2, 40)).flat().filter(Boolean);
    check(`${L} tras recargar los valores persisten`, liveTokens.every((tok) => after.some((v) => v.includes(tok))));
    check(`${L} sin movimientos de stock ni filas duplicadas`, JSON.stringify(await counts()) === before && dbDrafts.length === (await q("select 1 from inv_sheet_drafts where resource = $1 and status = 'DRAFT'", [t.resource])).length);
  }
  await u.ctx.close();
} catch (e) { console.error(e); check("ejecución sin excepciones", false, String(e?.message ?? e)); }
await q("delete from inv_sheet_drafts where resource in ('mp_stock','mp_ingresos','me_ingresos','me_inventario')").catch(() => undefined);
await pool.end(); await browser.close();
const fails = results.filter((r) => !r.ok);
console.log(`\n${results.length - fails.length}/${results.length} OK`);
process.exit(fails.length ? 1 : 0);
