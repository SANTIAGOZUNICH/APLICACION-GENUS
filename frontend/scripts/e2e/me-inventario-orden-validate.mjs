// E2E REAL (Chromium, build de producción, base DESCARTABLE): «Pegar desde Excel» de Inventario ME deja las filas CONSECUTIVAS y en el ORDEN EXACTO del Excel
// (se mide la posición REAL en pantalla, no solo que existan en la base), el orden persiste, y el selector Planilla/Lista funciona en ambas vistas (PC y tablet).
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
mkdirSync(process.env.OUT ?? "/tmp/me-inv-orden", { recursive: true });
const results = [];
const check = (name, ok, extra = "") => { results.push({ name, ok }); console.log(`${ok ? "OK  " : "FAIL"} ${name}${extra ? " — " + String(extra).slice(0, 300) : ""}`); };
const pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
pool.on("error", () => undefined);
const q = async (t, p = []) => { try { return (await pool.query(t, p)).rows; } catch (e) { if (!/Connection terminated|ECONNRESET/i.test(String(e?.message))) throw e; return (await pool.query(t, p)).rows; } };
await assertMarkedDatabase(q);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, timeout = 60_000) => { const end = Date.now() + timeout; while (Date.now() < end) { if (await fn()) return true; await sleep(400); } return false; };
const browser = await chromium.launch({ executablePath: process.env.GENUS_E2E_CHROMIUM_PATH || undefined });
const GRID = '[data-testid$="-grid"]';
const POS = ["A01", "A02", "A03", "B01", "B02", "C01", "D01", "E01"];

async function openAs(user, kind = "desktop") {
  const ctx = await browser.newContext({ baseURL: BASE, viewport: kind === "tablet" ? { width: 1180, height: 820 } : { width: 1900, height: 900 }, permissions: ["clipboard-read", "clipboard-write"], ...(kind === "tablet" ? { hasTouch: true, deviceScaleFactor: 1.5 } : {}) });
  await ctx.addInitScript(() => { document.addEventListener("DOMContentLoaded", () => { const st = document.createElement("style"); st.textContent = '[data-testid="notif-toaster"]{display:none!important}'; document.head.appendChild(st); }); });
  const page = await ctx.newPage();
  page.on("console", (m) => { if (m.text().startsWith("[scan]")) console.log(m.text()); });
  await page.goto("/login");
  await page.locator('input[type="email"]').fill(user.email);
  await page.locator('input[type="password"]').fill(E2E_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 60_000 });
  return { ctx, page, user, kind };
}
const nav = (page, label) => page.getByRole("button", { name: new RegExp(`^${label}$`) }).or(page.getByRole("link", { name: new RegExp(`^${label}$`) })).first().click({ timeout: 120_000 });
async function openInv(s) {
  await s.page.goto("/mi-trabajo");
  await nav(s.page, "Inventario ME");
  await s.page.locator(`${GRID} .dsg-container`).first().waitFor({ timeout: 120_000 });
  await sleep(2500);
}
const colMap = (page) => page.evaluate((G) => { const out = {}; for (const h of document.querySelectorAll(`${G} .dsg-row-header .dsg-cell`)) { const m = /genus-col-(\d+)/.exec(h.className); if (m) out[h.textContent.trim().toLowerCase()] = Number(m[1]); } return out; }, GRID);
const colIdx = async (page, start) => { for (let i = 0; i < 20; i++) { const m = await colMap(page); const k = Object.keys(m).find((t) => t.startsWith(start)); if (k != null) return m[k]; await sleep(300); } throw new Error(`columna ${start}`); };

/**
 * Orden REAL en pantalla de TODAS las filas (por el NÚMERO DE FILA que muestra la planilla): código, o la descripción si no tiene código, o «·» si está vacía.
 * Para no depender del desplazamiento de la hoja virtualizada se agranda la ventana del navegador hasta que entran todas las filas, se lee una vez y se restaura.
 */
async function screenOrder(page) {
  const cCode = await colIdx(page, "código"); const cDesc = await colIdx(page, "insumo");
  const vp = page.viewportSize();
  const read = () => page.evaluate(([G, cCode, cDesc]) => {
    const txt = (row, c) => { const e = row.querySelector(`.genus-col-${c}`); return e ? (e.querySelector("input,textarea")?.value || e.innerText || "").trim() : ""; };
    const m = new Map();
    for (const row of document.querySelectorAll(`${G} .dsg-row:not(.dsg-row-header)`)) { const n = Number((row.querySelector(".dsg-cell-gutter")?.textContent ?? "").trim()); if (Number.isFinite(n) && n > 0) m.set(n, txt(row, cCode) || txt(row, cDesc) || "·"); }
    const cont = document.querySelector(`${G} .dsg-container`);
    return { rows: [...m.entries()], sh: cont.scrollHeight, ch: cont.clientHeight };
  }, [GRID, cCode, cDesc]);
  const settle = async () => {
    let last = null; let stable = 0; let r = null;
    for (let i = 0; i < 80 && stable < 3; i++) { await sleep(250); r = await read(); const sig = r.rows.length + ":" + r.sh + ":" + r.ch + ":" + r.rows[0]?.[0]; stable = sig === last ? stable + 1 : 0; last = sig; }
    return stable >= 3 ? r : null;
  };
  try {
    await page.setViewportSize({ width: vp.width, height: 100_000 });
    await page.evaluate((G) => document.querySelector(`${G} .dsg-container`).scrollTo({ top: 0, behavior: "instant" }), GRID);
    const top = await settle();
    if (!top) { console.log("[diag] screenOrder sin lectura estable (arriba)"); return []; }
    const merged = new Map(top.rows);
    if (top.ch < top.sh - 40) { // más filas que el alto máximo de la ventana: se lee también el tramo final
      await page.evaluate((G) => { const c = document.querySelector(`${G} .dsg-container`); c.scrollTo({ top: c.scrollHeight, behavior: "instant" }); }, GRID);
      const bottom = await settle();
      if (!bottom) { console.log("[diag] screenOrder sin lectura estable (abajo)"); return []; }
      for (const [n, v] of bottom.rows) merged.set(n, v);
    }
    const max = Math.max(...merged.keys()); const out = [];
    for (let n = 1; n <= max; n++) out.push(merged.has(n) ? merged.get(n) : "?");
    return out;
  } finally {
    await page.setViewportSize(vp);
    await sleep(600);
  }
}
const mkExcel = (prefix, n, { existing = [] } = {}) => {
  const lines = ["Código\tInsumo\tCliente\tCantidad total\tUbicación"]; const expected = [];
  for (let i = 0; i < n; i++) {
    if (i % 29 === 28) { lines.push("\t\t\t\t"); continue; } // fila totalmente vacía del Excel: se ignora
    const inc = i % 17 === 16;
    const code = inc ? "" : (existing[i] ?? `${prefix}${String(i).padStart(5, "0")}`);
    const desc = `ZZO ${prefix}${i}`;
    lines.push(`${code}\t${desc}\tCLI ${i % 7}\t${100 + i}\t${!inc && i < 8 && !existing[i] ? POS[i % POS.length] : ""}`);
    expected.push(code || desc);
  }
  return { tsv: lines.join("\n"), expected };
};
async function pasteImport(s, tsv) {
  await s.page.getByTestId("me-inventario-paste-open").click();
  const dlg = s.page.getByRole("dialog");
  await dlg.waitFor({ timeout: 30_000 });
  await dlg.locator("textarea").first().fill(tsv);
  const btn = dlg.getByRole("button", { name: /^Importar \d+/ });
  await btn.waitFor({ timeout: 120_000 });
  await btn.click();
  await dlg.waitFor({ state: "hidden", timeout: 300_000 });
}
const dbOrder = async (prefix, only = null) => (await q("select coalesce(nullif(payload->>'codigo',''), payload->>'descripcion') c from inv_me_materials where (payload->>'codigo' like $1 or payload->>'descripcion' like $2) and coalesce((payload->>'archived')::boolean,false)=false order by load_seq", [`${prefix}%`, `ZZO ${prefix}%`])).map((r) => r.c).filter((c) => !only || only.includes(c));
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
/** Verifica en la pantalla: las filas importadas son consecutivas y en el orden de `expected`; después hay ≥10 vacías. */
function verifyLayout(seq, expected) {
  const first = seq.indexOf(expected[0]);
  if (first < 0) return { ok: false, why: "no está la primera fila" };
  const block = seq.slice(first, first + expected.length);
  if (!same(block, expected)) { const i = block.findIndex((x, k) => x !== expected[k]); return { ok: false, why: `difiere en la posición ${i}: pantalla «${block[i]}» vs Excel «${expected[i]}» (vacías intercaladas: ${block.filter((x) => x === "·").length})` }; }
  const after = seq.slice(first + expected.length);
  const blanks = after.filter((x) => x === "·").length;
  return { ok: blanks >= 10, why: `vacías disponibles al final: ${blanks}`, blanks };
}
const stockOf = async (code) => Number((await q("select (payload->>'stockActual')::float s from inv_me_materials where payload->>'codigo'=$1 and coalesce((payload->>'archived')::boolean,false)=false", [code]))[0]?.s ?? NaN);
const mapItems = async (code) => q("select i.quantity::float8 qty, u.code loc from deposito_ubicacion_items i join deposito_ubicaciones u on u.id = i.location_id where i.codigo = $1", [code]);
const cleanup = async () => {
  await q("delete from deposito_ubicacion_items where codigo like '0ZO%' or codigo like 'ZZOG-%'").catch(() => undefined);
  await q("delete from inv_ajustes where payload->>'entityId' in (select id::text from inv_me_materials where payload->>'codigo' like '0ZO%' or payload->>'codigo' like 'ZZOG-%')").catch(() => undefined);
  await q("delete from inv_me_materials where payload->>'codigo' like '0ZO%' or payload->>'codigo' like 'ZZOG-%' or payload->>'descripcion' like 'ZZO %'").catch(() => undefined);
};

let dep, gen;
try {
  await cleanup();
  dep = await openAs(E2E_USERS.deposito, "desktop");
  gen = await openAs(E2E_USERS.materiaPrima, "tablet");
  await openInv(dep);

  // ===== Vista por defecto =====
  check("Vista predeterminada: Planilla (selector visible y planilla activa)", (await dep.page.getByTestId("os-table-mode-excel-active").count()) === 1 && (await dep.page.locator(`${GRID} .dsg-container`).count()) >= 1);

  // ===== Pegados 10 / 100 (inventario vacío → con materiales) / 500 / 1000 / 2000 =====
  let prevAll = [];
  const plan = [[10, dep], [100, dep], [500, dep], [1000, gen], [2000, dep]].filter(([n]) => !process.env.ONLY_N || process.env.ONLY_N.split(",").includes(String(n)));
  for (const [n, s] of plan) {
    const prefix = `0ZO${n}-`;
    // 100 y 500: incluyen materiales que YA existen (actualización de cantidad, sin moverlos ni duplicarlos).
    const existing = n === 100 ? Object.fromEntries(prevAll.slice(0, 5).map((c, i) => [i * 3, c])) : {};
    if (s !== dep) await openInv(s); else if (n !== 10) { await s.page.reload(); await openInv(s); }
    const { tsv, expected } = mkExcel(prefix, n, { existing });
    const exp = expected.filter((_, i) => !(i % 29 === 28 && false));
    await pasteImport(s, tsv);
    const newExpected = exp.filter((c, i) => !existing[i] || true);
    const importedOnly = newExpected.filter((c) => !Object.values(existing).includes(c)); // nuevos (los existentes conservan su lugar anterior)
    await waitFor(async () => (await dbOrder(prefix, importedOnly)).length === importedOnly.length, 180_000);
    const seq = await screenOrder(s.page);
    const v = verifyLayout(seq, importedOnly);
    if (!v.ok && process.env.DIAG) { const f = Math.max(0, seq.indexOf(importedOnly[0])); console.log("[diag] filas", f + 1, "a", f + 14, JSON.stringify(seq.slice(f, f + 14)), "total filas leídas:", seq.length, "?:", seq.filter((x) => x === "?").length); }
    check(`${n} materiales pegados (${s === dep ? "Depósito PC" : "Depósito General tablet"}${Object.keys(existing).length ? ", con existentes" : n === 10 ? ", inventario vacío" : ""}): orden EXACTO del Excel, consecutivos y ≥10 vacías al final`, v.ok, v.why);
    check(`${n}: ninguna fila vacía intercalada entre los materiales importados`, !seq.slice(seq.indexOf(importedOnly[0]), seq.indexOf(importedOnly[0]) + importedOnly.length).includes("·"));
    check(`${n}: el orden en PostgreSQL es el del Excel`, same(await dbOrder(prefix, importedOnly), importedOnly));
    await s.page.reload(); await openInv(s);
    const seq2 = await screenOrder(s.page);
    check(`${n}: tras recargar el orden se mantiene`, same(seq2.slice(seq2.indexOf(importedOnly[0]), seq2.indexOf(importedOnly[0]) + importedOnly.length), importedOnly));
    const other = s === dep ? gen : dep;
    await openInv(other);
    const seq3 = await screenOrder(other.page);
    check(`${n}: desde el otro perfil/dispositivo se ve el mismo orden`, same(seq3.slice(seq3.indexOf(importedOnly[0]), seq3.indexOf(importedOnly[0]) + importedOnly.length), importedOnly));
    if (n === 10) prevAll = importedOnly.filter((c) => c.startsWith("0ZO"));
    // stock y ubicaciones intactos (cantidad pegada = stock final; las primeras con ubicación están en el mapa)
    const probe = importedOnly.find((c) => c.startsWith("0ZO"));
    const idx = Number(probe.slice(prefix.length));
    check(`${n}: stock = cantidad pegada y ubicación en el mapa`, (await stockOf(probe)) === 100 + idx && (idx >= 8 || (await waitFor(async () => (await mapItems(probe)).length === 1, 60_000))));
  }

  // ===== Selector Lista / Planilla: 20 veces en PC y 20 en tablet, sin tocar datos =====
  const snap = async () => JSON.stringify(await q("select md5(string_agg(id::text || coalesce(payload->>'stockActual','') || coalesce(payload->>'ubicacion',''), ',' order by load_seq)) h, count(*)::int n from inv_me_materials"));
  const ajustes0 = Number((await q("select count(*)::int n from inv_ajustes"))[0].n);
  for (const s of [dep, gen]) {
    await openInv(s);
    const before = await snap();
    let okAll = true; let why = "";
    for (let i = 0; i < 20; i++) {
      const tap = async (loc) => { try { await (s.kind === "tablet" ? loc.tap({ timeout: 15_000 }) : loc.click({ timeout: 15_000 })); } catch (e) { console.log("[diag] toggle no clickeable en", s.kind, "ciclo", i, "; testids:", JSON.stringify(await s.page.evaluate(() => [...document.querySelectorAll("[data-testid*=mode],[data-testid*=view-switch]")].map((x) => x.getAttribute("data-testid") + (x.getBoundingClientRect().width ? "" : "(oculto)")))), "url", s.page.url(), JSON.stringify((await s.page.evaluate(() => document.body.innerText.slice(0, 300) + "|grids=" + document.querySelectorAll("[data-testid$=-grid]").length + "|tables=" + document.querySelectorAll("table").length)))); throw e; } };
      await tap(s.page.getByTestId("os-table-mode-toggle")); // → lista
      const listOk = await waitFor(async () => (await s.page.getByTestId("os-table-mode-list-active").count()) === 1 && (await s.page.locator("table.os-table tbody tr").count()) > 0, 20_000);
      await tap(s.page.getByTestId("os-table-mode-toggle")); // → planilla
      const gridOk = await waitFor(async () => (await s.page.getByTestId("os-table-mode-excel-active").count()) === 1 && (await s.page.locator(`${GRID} .dsg-container`).count()) >= 1, 20_000);
      if (!listOk || !gridOk) { okAll = false; why = `ciclo ${i + 1}: lista=${listOk} planilla=${gridOk}`; break; }
    }
    check(`Cambiar Planilla↔Lista 20 veces (${s.kind === "tablet" ? "tablet, Depósito General" : "PC, Depósito"}): el selector responde siempre en ambas vistas`, okAll, why);
    check(`${s.kind}: cambiar de vista no modifica datos, orden, cantidades ni ubicaciones`, (await snap()) === before && Number((await q("select count(*)::int n from inv_ajustes"))[0].n) === ajustes0);
  }
  // Usuario «atrapado» en lista (preferencia guardada) y lista sin resultados: vuelve a planilla con el selector.
  await dep.page.evaluate(() => localStorage.setItem("genus_os_table_mode:me-inventario", "list"));
  await dep.page.goto("/mi-trabajo"); await nav(dep.page, "Inventario ME"); await dep.page.getByTestId("os-table-mode-list-active").waitFor({ timeout: 120_000 });
  check("Preferencia «lista» guardada: se ve la lista y el selector permanente", (await dep.page.getByTestId("os-table-mode-toggle").count()) === 1);
  await dep.page.getByPlaceholder("Buscar…").first().fill("zzzz-no-existe").catch(() => undefined);
  await sleep(600);
  check("Lista sin resultados de búsqueda: el selector sigue visible", (await dep.page.getByTestId("os-table-view-switch").count()) >= 1);
  await dep.page.getByPlaceholder("Buscar…").first().fill("").catch(() => undefined);
  await dep.page.getByTestId("os-table-mode-toggle").click();
  check("Desde la lista se vuelve a la planilla", await waitFor(async () => (await dep.page.locator(`${GRID} .dsg-container`).count()) >= 1, 30_000));

  // ===== Inventario ya importado con huecos (importación anterior): se repara sin borrar ni reordenar =====
  const now = new Date().toISOString();
  const mk = (codigo, desc) => { const id = crypto.randomUUID(); return q("insert into inv_me_materials (id, payload) values ($1::uuid, $2)", [id, { id, codigo, descripcion: desc, cliente: "", ubicacion: "", unidad: "u", cantidadPorBulto: null, stockActual: 0, stockMinimo: null, puntoReposicion: null, responsable: "", observacion: "", archived: false, updatedAt: now }]); };
  await mk("ZZOG-1", "ZZO gap uno");
  for (let i = 0; i < 50; i++) await mk("", "");
  await mk("ZZOG-2", "ZZO gap dos");
  const total0 = Number((await q("select count(*)::int n from inv_me_materials where coalesce((payload->>'archived')::boolean,false)=false"))[0].n);
  await dep.page.reload(); await openInv(dep);
  const okGap = await waitFor(async () => { const sq = await screenOrder(dep.page); const a = sq.indexOf("ZZOG-1"); return a >= 0 && sq[a + 1] === "ZZOG-2"; }, 90_000);
  check("Materiales ya importados con ~50 filas vacías entre medio: quedan consecutivos y sin borrar nada", okGap && Number((await q("select count(*)::int n from inv_me_materials where coalesce((payload->>'archived')::boolean,false)=false"))[0].n) === total0);
} catch (e) {
  console.log("ERROR", e?.stack ?? e);
  check("ejecución sin excepciones", false, String(e?.message ?? e).slice(0, 200));
} finally {
  await cleanup().catch(() => undefined);
  await browser.close().catch(() => undefined);
  await pool.end().catch(() => undefined);
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} OK`);
process.exit(failed.length ? 1 : 0);
