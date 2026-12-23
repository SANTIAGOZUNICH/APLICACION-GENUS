// E2E de UI REAL (Chromium, build de producción, base DESCARTABLE): Inventario ME se edita IGUAL que Ingresos ME.
// Todo lo que se escribe, borra, pega, mueve o elimina se hace con teclado / mouse / táctil sobre la grilla (nada de HTTP para eso);
// HTTP solo prepara datos de partida (ingresos, egreso, OA) o consulta. Cantidades, ajustes y movimientos se verifican directo en PostgreSQL.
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
const OUT = process.env.OUT ?? "/tmp/me-inventario-ui";
mkdirSync(OUT, { recursive: true });
const results = [];
const check = (name, ok, extra = "") => { results.push({ name, ok }); console.log(`${ok ? "OK  " : "FAIL"} ${name}${extra ? " — " + extra : ""}`); };
const pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
const q = async (t, p = []) => (await pool.query(t, p)).rows;
await assertMarkedDatabase(q);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, timeout = 30_000) => { const end = Date.now() + timeout; while (Date.now() < end) { if (await fn()) return true; await sleep(300); } return false; };
const browser = await chromium.launch({ executablePath: process.env.GENUS_E2E_CHROMIUM_PATH || undefined });
const CLI = "E2E UI CLIENTE";
const PRODUCT = "CREMA UI E2E";
const GRID = '[data-testid$="-grid"]';
const bad = []; // respuestas no esperadas del guardado (409 falsos, 5xx)

async function openAs(user, kind = "desktop") {
  const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 1900, height: 900 }, permissions: ["clipboard-read", "clipboard-write"], ...(kind === "tablet" ? { hasTouch: true, deviceScaleFactor: 1.5 } : {}) });
  await ctx.addInitScript(() => { document.addEventListener("DOMContentLoaded", () => { const st = document.createElement("style"); st.textContent = '[data-testid="notif-toaster"]{display:none!important}'; document.head.appendChild(st); }); });
  const page = await ctx.newPage();
  page.__pending = 0; page.__last = Date.now();
  page.__trace = [];
  page.on("request", (rq) => { if (rq.method() === "PATCH" && rq.url().includes("/api/v1/inventory/cells")) { try { const b = JSON.parse(rq.postData() || "{}"); page.__trace.push(`${(b.changes || []).length}ch:${(b.changes || []).slice(0, 2).map((c) => `${c.field}=${String(c.value).slice(0, 14)}`).join(",")}`); if (page.__trace.length > 14) page.__trace.shift(); } catch { /* */ } } });
  page.on("request", (rq) => { if (rq.method() === "PATCH" && rq.url().includes("/api/v1/inventory/cells")) { page.__pending++; page.__last = Date.now(); } });
  page.on("requestfailed", (rq) => { if (rq.method() === "PATCH" && rq.url().includes("/api/v1/inventory/cells")) { page.__pending = Math.max(0, page.__pending - 1); page.__last = Date.now(); } });
  page.on("response", (r) => { const rq = r.request(); if (rq.method() === "PATCH" && rq.url().includes("/api/v1/inventory/cells")) { page.__pending = Math.max(0, page.__pending - 1); page.__last = Date.now(); } if (rq.method() === "PATCH" && rq.url().includes("/api/v1/inventory/cells") && r.status() !== 200) { bad.push(`${user.email} ${r.status()}`); r.text().then((t) => console.log("[no-200]", r.status(), t.slice(0, 300))).catch(() => undefined); } });
  await page.goto("/login");
  await page.locator('input[type="email"]').fill(user.email);
  await page.locator('input[type="password"]').fill(E2E_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 60_000 });
  return { ctx, page, user };
}
const nav = (page, label) => page.getByRole("button", { name: new RegExp(`^${label}$`) }).or(page.getByRole("link", { name: new RegExp(`^${label}$`) })).first().click({ timeout: 120_000 });
async function openInv(s) {
  await s.page.goto("/mi-trabajo");
  await nav(s.page, "Inventario ME");
  await s.page.locator(`${GRID} .dsg-container`).first().waitFor({ timeout: 120_000 });
  await sleep(1500);
}
const colMap = (page) => page.evaluate((G) => { const out = {}; for (const h of document.querySelectorAll(`${G} .dsg-row-header .dsg-cell`)) { const m = /genus-col-(\d+)/.exec(h.className); if (m) out[h.textContent.trim().toLowerCase()] = Number(m[1]); } return out; }, GRID);
const colIdx = async (page, start) => { const m = await colMap(page); const k = Object.keys(m).find((t) => t.startsWith(start)); if (k == null) throw new Error(`columna ${start} no está: ${Object.keys(m)}`); return m[k]; };
const val = (e) => (e.querySelector("input,textarea")?.value || e.innerText || "").trim();
/** Centro de la celda (fila cuyo valor en `keyCol` cumple `want`, columna `col`); desplaza la hoja hasta encontrarla. */
async function locate(page, keyCol, want, col, otherEmptyCol = null) {
  for (let t = 0; t < 40; t++) {
    const b = await page.evaluate(([G, keyCol, want, col, other]) => {
      const rows = [...document.querySelectorAll(`${G} .dsg-row:not(.dsg-row-header)`)];
      const row = rows.find((r) => { const k = r.querySelector(`.genus-col-${keyCol}`); if (!k) return false; const v = (k.querySelector("input,textarea")?.value || k.innerText || "").trim(); if (want === "") { const o = other == null ? "" : (r.querySelector(`.genus-col-${other}`)?.querySelector("input,textarea")?.value || r.querySelector(`.genus-col-${other}`)?.innerText || "").trim(); return v === "" && o === ""; } return v === want; });
      const el = row?.querySelector(`.genus-col-${col}`); if (!el) return null;
      el.scrollIntoView({ block: "center" });
      const r = el.getBoundingClientRect(); const px = r.x + r.width / 2, py = r.y + r.height / 2; const hit = document.elementFromPoint(px, py); if (!hit || !el.contains(hit)) return null; return { x: px, y: py };
    }, [GRID, keyCol, want, col, otherEmptyCol]);
    if (b) { await sleep(120); return b; }
    const box = await page.locator(`${GRID} .dsg-container`).first().boundingBox();
    if (box) { await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.wheel(0, t % 6 === 5 ? -60000 : (want === "" ? 450 : 700)); }
    await sleep(300);
  }
  throw new Error(`celda no encontrada: ${want || "(fila en blanco)"} / col ${col}`);
}
const tapOrClick = async (page, b, tablet) => (tablet ? page.touchscreen.tap(b.x, b.y) : page.mouse.click(b.x, b.y));
/** Valor de la columna `keyCol` en la fila de la celda activa. */
const activeKey = (page, keyCol) => page.evaluate(([G, k]) => {
  const a = document.querySelector(`${G} .dsg-active-cell`); if (!a) return null;
  const r = a.getBoundingClientRect(); const cy = r.top + r.height / 2;
  const row = [...document.querySelectorAll(`${G} .dsg-row:not(.dsg-row-header)`)].find((x) => { const b = x.getBoundingClientRect(); return cy >= b.top && cy <= b.bottom; });
  const c = row?.querySelector(`.genus-col-${k}`); return c ? (c.querySelector("input,textarea")?.value || c.innerText || "").trim() : null;
}, [GRID, keyCol]);
/** Toca la celda y comprueba que la celda activa quedó en la fila buscada (el desplazamiento puede seguir en curso: si no coincide, se vuelve a medir y a tocar). */
async function clickCell(page, keyCol, want, col, other, tablet) {
  for (let t = 0; t < 6; t++) {
    const b0 = await locate(page, keyCol, want, col, other);
    await sleep(250);
    const b = await locate(page, keyCol, want, col, other);
    await tapOrClick(page, b, tablet);
    await sleep(200);
    if (want === "" || (await activeKey(page, keyCol)) === want) return;
  }
  throw new Error(`no se pudo activar la celda de ${want} (col ${col})`);
}
/** Toca la celda y escribe una cadena de valores moviéndose con Tab (sin Enter). `null` = solo pasar por la celda; "" = vaciar (Supr). */
async function fillFrom(page, keyCol, want, col, values, { tablet = false, other = null } = {}) {
  await clickCell(page, keyCol, want, col, other, tablet);
  for (const v of values) {
    if (v === "") await page.keyboard.press("Delete");
    else if (v != null) await page.keyboard.type(v);
    await page.keyboard.press("Tab");
    await sleep(40);
  }
}
const noConflict = (page) => page.evaluate(() => !/Conflicto \(409\)|otra persona (cambió|la cambió)|Recargá los datos|Otro usuario modificó/i.test(document.body.innerText));
async function settle(page, ms = 90_000) {
  // Los guardados salen en cola (uno tras otro, como en Ingresos ME): se espera a que no haya ninguno en vuelo y la red esté quieta unos segundos.
  const end = Date.now() + ms;
  while (Date.now() < end) { if (page.__pending === 0 && Date.now() - page.__last > 3500) break; await sleep(250); }
  await sleep(500);
}
const matOf = async (code) => (await q(`select id, payload from inv_me_materials where payload->>'codigo' = $1 and coalesce((payload->>'archived')::boolean,false)=false`, [code]))[0];
async function stockDb(code) {
  const ing = Number((await q(`select coalesce(sum((payload->>'total')::numeric),0) s from inv_me_ingresos where payload->>'codigo' = $1 and coalesce((payload->>'anulado')::boolean,false)=false`, [code]))[0].s);
  const aj = Number((await q(`select coalesce(sum((a.payload->>'diferencia')::numeric),0) s from inv_ajustes a join inv_me_materials m on m.id::text = a.payload->>'entityId' where m.payload->>'codigo' = $1`, [code]))[0].s);
  const sal = Number((await q(`select coalesce(sum(coalesce((payload->>'total')::numeric,(payload->>'cantidad')::numeric)),0) s from inv_me_salidas where payload->>'codigo' = $1 and coalesce((payload->>'reverted')::boolean,false)=false and (payload->>'origen' = 'OA' or coalesce((payload->>'descuentaStock')::boolean,false))`, [code]))[0].s);
  return ing + aj - sal;
}
const ajustes = (code) => q(`select a.payload from inv_ajustes a join inv_me_materials m on m.id::text = a.payload->>'entityId' where m.payload->>'codigo' = $1 order by a.created_at`, [code]);
const field = async (code, f) => (await matOf(code))?.payload?.[f] ?? null;
async function cleanup() {
  await q("delete from deposito_ingreso_ubicacion where ingreso_id in (select id::text from inv_me_ingresos where payload->>'codigo' like 'ZZU-%')").catch(() => undefined);
  await q("delete from deposito_ubicacion_items where codigo like 'ZZU-%'").catch(() => undefined);
  for (const r of await q("select id from operational_orders where product = $1", [PRODUCT])) {
    await q("delete from inv_me_salidas where payload->>'oaId' = $1", [r.id]);
    await q("delete from order_audit_events where order_id = $1", [r.id]);
    await q("delete from order_versions where order_id = $1", [r.id]);
  }
  await q("delete from operational_orders where product = $1", [PRODUCT]);
  await q("delete from inv_ajustes where payload->>'entityId' in (select id::text from inv_me_materials where payload->>'codigo' like 'ZZU-%' or payload->>'descripcion' like 'ZZU %')");
  for (const t of ["inv_me_ingresos", "inv_me_salidas"]) await q(`delete from ${t} where payload->>'codigo' like 'ZZU-%'`);
  await q("delete from inv_me_materials where payload->>'codigo' like 'ZZU-%' or payload->>'descripcion' like 'ZZU %'");
}

try {
  await cleanup();
  const dep = await openAs(E2E_USERS.deposito);
  const dg = await openAs(E2E_USERS.materiaPrima);
  const env = await openAs(E2E_USERS.envasado);
  const post = (page, resource, action, payload) => page.request.post("/api/v1/inventory", { data: { resource, action, payload } });
  const ingreso = (page, code, qty, n) => post(page, "me_ingresos", "upsert", { id: crypto.randomUUID(), fecha: "2026-11-05", proveedor: "Prov", cliente: CLI, remitoNro: `ZU-R${n}`, codigo: code, descripcionInsumo: `Insumo ${code}`, bultos: 1, cantidad: qty, ubicacion: "B02" });

  // Datos de partida: 14 materiales con ingresos (5.000) y egresos; uno además consumido por OA.
  for (let i = 1; i <= 14; i++) { const r = await ingreso(dep.page, `ZZU-E${String(i).padStart(2, "0")}`, 5000, i); if (!r.ok()) throw new Error(`seed ${i}: ${r.status()}`); }
  await post(dep.page, "me_salidas", "upsert", { codigo: "ZZU-E02", cantidad: 500, bultos: 1, cliente: CLI, descripcion: "x", descuentaStock: true, motivoSalida: "DESCARTE" });
  await ingreso(dep.page, "ZZU-AUTO", 800, 99); // material creado AUTOMÁTICAMENTE por un ingreso
  check("Datos de partida: 14 materiales con ingresos + 1 auto-creado", Number((await q("select count(*)::int n from inv_me_materials where payload->>'codigo' like 'ZZU-%'"))[0].n) === 15);

  await openInv(dep);
  await openInv(dg);
  const cCode = await colIdx(dep.page, "código"); const cCli = await colIdx(dep.page, "cliente"); const cIns = await colIdx(dep.page, "insumo"); const cQty = await colIdx(dep.page, "cantidad total"); const cUb = await colIdx(dep.page, "ubicación");
  check("Hay filas en blanco REALES en la base (como Ingresos ME)", Number((await q("select count(*)::int n from inv_me_materials where coalesce(payload->>'codigo','')='' and coalesce(payload->>'descripcion','')='' and coalesce((payload->>'archived')::boolean,false)=false"))[0].n) >= 10);
  check("El material creado por un ingreso se ve en la planilla (no queda detrás de las filas en blanco)", await waitFor(async () => { try { await locate(dep.page, cCode, "ZZU-AUTO", cCode); return true; } catch { return false; } }, 20_000));

  // 1) 50 celdas seguidas SIN Enter en materiales con movimientos (cliente · producto · insumo · ubicación) + 2 más.
  const cProd = await colIdx(dep.page, "producto");
  for (let i = 1; i <= 12; i++) {
    const code = `ZZU-E${String(i).padStart(2, "0")}`;
    await fillFrom(dep.page, cCode, code, cCli, [`CLI ${i}`, `PROD ${i}`, `ZZU INS ${i}`, null, null, `C0${(i % 5) + 1}`]);
  }
  await fillFrom(dep.page, cCode, "ZZU-E13", cCli, ["CLI 13", `PROD 13`]);
  await settle(dep.page);
  let okAll = true;
  for (let i = 1; i <= 12; i++) { const code = `ZZU-E${String(i).padStart(2, "0")}`; const m = await matOf(code); if (!m || m.payload.cliente !== `CLI ${i}` || m.payload.producto !== `PROD ${i}` || m.payload.descripcion !== `ZZU INS ${i}` || m.payload.ubicacion !== `C0${(i % 5) + 1}`) okAll = false; }
  check("50 celdas editadas seguidas con Tab, sin Enter: todas guardadas en PostgreSQL", okAll && (await field("ZZU-E13", "cliente")) === "CLI 13" && (await field("ZZU-E13", "producto")) === "PROD 13");
  check("Sin conflictos 409 ni errores en el guardado", bad.length === 0 && (await noConflict(dep.page)), bad.join(","));
  check("Los materiales con ingresos/egresos mantienen su stock (5.000 · 4.500)", (await stockDb("ZZU-E01")) === 5000 && (await stockDb("ZZU-E02")) === 4500);
  check("Editar celdas no creó ajustes ni movimientos ficticios", (await ajustes("ZZU-E01")).length === 0 && (await ajustes("ZZU-E02")).length === 0);

  // 2) Vaciar 20 celdas (Supr): cliente y producto de 10 filas.
  for (let i = 1; i <= 10; i++) await fillFrom(dep.page, cCode, `ZZU-E${String(i).padStart(2, "0")}`, cCli, ["", ""]);
  await settle(dep.page);
  let cleared = true;
  for (let i = 1; i <= 10; i++) { const m = await matOf(`ZZU-E${String(i).padStart(2, "0")}`); if (!m || (m.payload.cliente ?? "") !== "" || (m.payload.producto ?? "") !== "") cleared = false; }
  check("20 celdas vaciadas con Supr: quedan vacías, los materiales siguen y su stock no cambia", cleared && (await stockDb("ZZU-E03")) === 5000);

  // 3) Material auto-creado por un ingreso: se edita libre (insumo, ubicación) y conserva su stock.
  await fillFrom(dep.page, cCode, "ZZU-AUTO", cCli, ["CLI AUTO", null, "ZZU INS AUTO"]);
  await settle(dep.page);
  check("Material auto-creado por un ingreso se edita libre y conserva su stock (800)", (await field("ZZU-AUTO", "cliente")) === "CLI AUTO" && (await field("ZZU-AUTO", "descripcion")) === "ZZU INS AUTO" && (await stockDb("ZZU-AUTO")) === 800, JSON.stringify(await q("select payload->>'cliente' c, payload->>'descripcion' d from inv_me_materials where payload->>'codigo'='ZZU-AUTO'")));

  // 4) Circuito: ingreso 5.000 → edición a 6.000 (+1.000) → ingreso 2.000 → 8.000 → OA 1.500 → 6.500.
  await fillFrom(dep.page, cCode, "ZZU-E04", cQty, ["6000"]);
  await settle(dep.page);
  const aj = await ajustes("ZZU-E04");
  check("Editar la cantidad a 6.000 deja un ajuste interno +1.000 (sin ingreso ni egreso ficticio)", (await stockDb("ZZU-E04")) === 6000 && aj.length === 1 && Number(aj[0].payload.diferencia) === 1000 && Number(aj[0].payload.cantidadAnterior) === 5000 && Number(aj[0].payload.cantidadNueva) === 6000 && !!aj[0].payload.actor,
    JSON.stringify(aj.map((a) => a.payload.diferencia)));
  await ingreso(dg.page, "ZZU-E04", 2000, 41);
  check("Otro ingreso de 2.000 → 8.000 sobre el MISMO material (sin duplicar)", (await stockDb("ZZU-E04")) === 8000 && Number((await q("select count(*)::int n from inv_me_materials where payload->>'codigo'='ZZU-E04'"))[0].n) === 1);
  const m04 = await matOf("ZZU-E04");
  const oaRes = await env.page.request.post("/api/v1/orders", { data: { type: "OA", fromScratch: true, product: PRODUCT, code: "PT-UI", client: CLI, lot: "L-UI", assignedSector: "ENVASADO_MASIVO" } });
  const oa = (await oaRes.json()).order; const fd = oa.formData;
  fd.materials = [{ id: "ln1", nro: 1, codigo: "ZZU-E04", nombreInsumo: "Insumo", recibidos: "", desechados: "", usados: "1500", fecha: "", responsable: "", materialId: m04.id, cliente: CLI, unidad: "u" }];
  await env.page.request.patch(`/api/v1/orders/${oa.id}`, { data: { expectedVersion: oa.version, formData: fd } });
  const dv = await env.page.request.post(`/api/v1/orders/${oa.id}/deliver`, { data: { confirm: true, allowIncomplete: true } });
  check("El consumo de OA de 1.500 descuenta → 6.500", dv.ok() && (await waitFor(async () => (await stockDb("ZZU-E04")) === 6500)), String(dv.status()));
  await dep.page.reload(); await openInv(dep);
  await dep.page.getByPlaceholder(/Buscar por cliente/).fill("ZZU-E04");
  check("La pantalla muestra 6.500 tras recargar (persistencia)", await waitFor(async () => /6\.?500/.test(await dep.page.evaluate(() => [...document.querySelectorAll(`${'[data-testid$="-grid"]'} input`)].map((i) => i.value).join(" ") + document.body.innerText)), 30_000));
  await dep.page.getByPlaceholder(/Buscar por cliente/).fill("");

  // 5) 20 filas incompletas (solo INSUMO) que no desaparecen y se completan después (código, y cantidad ANTES que código en una).
  for (let k = 1; k <= 20; k++) await fillFrom(dep.page, cCode, "", cIns, [`ZZU incompleta ${k}`], { other: cIns });
  await settle(dep.page);
  check("20 filas incompletas quedaron guardadas (sin código) y siguen en la base", Number((await q("select count(*)::int n from inv_me_materials where payload->>'descripcion' like 'ZZU incompleta %' and coalesce((payload->>'archived')::boolean,false)=false"))[0].n) === 20);
  await dep.page.reload(); await openInv(dep);
  check("Tras recargar las filas incompletas siguen en pantalla", await waitFor(async () => { try { await locate(dep.page, cIns, "ZZU incompleta 7", cIns); return true; } catch { return false; } }, 30_000));
  for (let k = 1; k <= 18; k++) await fillFrom(dep.page, cIns, `ZZU incompleta ${k}`, cCode, [`ZZU-I${String(k).padStart(2, "0")}`, null, null, null, null, k <= 10 ? String(100 + k) : null]);
  // Cantidad escrita ANTES que el código: se anota y se aplica al asignar el código.
  await fillFrom(dep.page, cIns, "ZZU incompleta 19", cQty, ["777"]);
  await settle(dep.page);
  await fillFrom(dep.page, cIns, "ZZU incompleta 19", cCode, ["ZZU-I19"]);
  await settle(dep.page);
  const ok10 = (await Promise.all(Array.from({ length: 10 }, (_, i) => stockDb(`ZZU-I${String(i + 1).padStart(2, "0")}`)))).every((s, i) => s === 101 + i);
  check("Filas completadas después: código + cantidad crean el material con ajuste auditado (sin ingreso ficticio)", ok10 && Number((await q("select count(*)::int n from inv_me_ingresos where payload->>'codigo' like 'ZZU-I%'"))[0].n) === 0);
  check("Cantidad escrita antes del código se aplica al asignar el código (777)", (await stockDb("ZZU-I19")) === 777 && (await ajustes("ZZU-I19")).length === 1);

  // 6) Deshacer / rehacer con el teclado (sobre una edición de celda).
  await fillFrom(dep.page, cCode, "ZZU-E05", cIns, ["ZZU CAMBIO UNDO"]);
  await settle(dep.page);
  check("Edición guardada antes de deshacer", (await field("ZZU-E05", "descripcion")) === "ZZU CAMBIO UNDO");
  const uiBefore = await dep.page.evaluate(([G]) => [...document.querySelectorAll(`${G} input`)].map((i) => i.value).filter((v) => /CAMBIO UNDO/.test(v)).join(","), [GRID]);
  await clickCell(dep.page, cCode, "ZZU-E05", cCode, null, false); await sleep(300);
  await dep.page.keyboard.press("Control+Z");
  await sleep(2500);
  const noticeU = await dep.page.locator('[data-testid$="-notice"]').first().innerText().catch(() => "-");
  const undoOk = await waitFor(async () => (await field("ZZU-E05", "descripcion")) !== "ZZU CAMBIO UNDO");
  check("Ctrl+Z restaura el valor anterior en la base", undoOk, undoOk ? "" : `desc=${await field("ZZU-E05", "descripcion")} pend=${dep.page.__pending} ui=${uiBefore} notice=${noticeU} trace=${dep.page.__trace.join(" | ")}`);
  await dep.page.keyboard.press("Control+Y");
  check("Ctrl+Y vuelve a aplicarlo", await waitFor(async () => (await field("ZZU-E05", "descripcion")) === "ZZU CAMBIO UNDO"));

  // 7) Pegado masivo de 50 filas (código · cliente · producto · insumo) desde el portapapeles real.
  await dep.page.request.post("/api/v1/inventory/rows", { data: { action: "ensure_blank", resource: "me_inventario", count: 90 } });
  await dep.page.reload(); await openInv(dep);
  const tsv = Array.from({ length: 50 }, (_, i) => [`ZZU-P${String(i + 1).padStart(2, "0")}`, `CLI P${i + 1}`, `PROD P${i + 1}`, `ZZU pegado ${i + 1}`].join("\t")).join("\n");
  await dep.page.evaluate((t) => navigator.clipboard.writeText(t), tsv);
  const bp = await locate(dep.page, cCode, "", cCode, cIns);
  await dep.page.mouse.click(bp.x, bp.y); await sleep(200);
  await dep.page.keyboard.press("Control+V");
  const pasteOk = await waitFor(async () => Number((await q("select count(*)::int n from inv_me_materials where payload->>'codigo' like 'ZZU-P%' and payload->>'descripcion' like 'ZZU pegado %'"))[0].n) === 50, 90_000);
  check("Pegar 50 filas desde el portapapeles: las 50 quedan en PostgreSQL", pasteOk, pasteOk ? "" : JSON.stringify(await q("select count(*) filter (where payload->>'codigo' like 'ZZU-P%')::int cod, count(*) filter (where payload->>'descripcion' like 'ZZU pegado %')::int ins, count(*) filter (where payload->>'cliente' like 'CLI P%')::int cli from inv_me_materials")) + " pend=" + dep.page.__pending + " notice=" + (await dep.page.locator('[data-testid$="-notice"]').first().innerText().catch(() => "-")));
  check("Sin duplicados al pegar y sin conflictos", Number((await q("select count(*)::int n from (select payload->>'codigo' c from inv_me_materials where payload->>'codigo' like 'ZZU-P%' and coalesce((payload->>'archived')::boolean,false)=false group by 1 having count(*)>1) x"))[0].n) === 0 && bad.length === 0, bad.join(","));
  // Deshacer / rehacer del propio pegado (50 filas en un solo paso).
  await clickCell(dep.page, cCode, "ZZU-E01", cCode, null, false); await sleep(300);
  await dep.page.keyboard.press("Control+Z");
  check("Ctrl+Z deshace el pegado completo (los códigos pegados vuelven a quedar vacíos, sin perder historia)", await waitFor(async () => Number((await q("select count(*)::int n from inv_me_materials where payload->>'codigo' like 'ZZU-P%'"))[0].n) === 0, 90_000));
  await settle(dep.page);
  await clickCell(dep.page, cCode, "ZZU-E01", cCode, null, false); await sleep(300);
  await dep.page.keyboard.press("Control+Y");
  check("Ctrl+Y vuelve a aplicar el pegado de 50 filas", await waitFor(async () => Number((await q("select count(*)::int n from inv_me_materials where payload->>'codigo' like 'ZZU-P%' and payload->>'descripcion' like 'ZZU pegado %'"))[0].n) === 50, 90_000));
  await settle(dep.page);

  // 8) Mover y eliminar filas (botones de la planilla, selección real).
  const seq = async (code) => Number((await q("select load_seq::float8 s from inv_me_materials where payload->>'codigo' = $1", [code]))[0].s);
  const [s6, s7] = [await seq("ZZU-E06"), await seq("ZZU-E07")];
  await clickCell(dep.page, cCode, "ZZU-E06", cCode, null, false);
  await dep.page.locator('[data-testid$="-row-down"]').first().click(); await settle(dep.page);
  check("Bajar una fila: el orden queda guardado (E06 pasa a estar después de E07)", s6 < s7 && (await seq("ZZU-E06")) > (await seq("ZZU-E07")));
  await clickCell(dep.page, cCode, "ZZU-E08", cCode, null, false);
  const before = Number((await q("select count(*)::int n from inv_me_materials"))[0].n);
  await dep.page.locator('[data-testid$="-row-below"]').first().click(); await settle(dep.page);
  check("Insertar fila debajo: aparece una fila en blanco real en esa posición", Number((await q("select count(*)::int n from inv_me_materials"))[0].n) === before + 1);
  await clickCell(dep.page, cIns, "ZZU incompleta 20", cIns, null, false);
  await dep.page.locator('[data-testid$="-delete-rows"]').first().click(); await settle(dep.page);
  check("Eliminar una fila incompleta: se da de baja (archivada), sin borrar historial", await waitFor(async () => (await q("select payload from inv_me_materials where payload->>'descripcion'='ZZU incompleta 20'"))[0]?.payload?.archived === true));
  await clickCell(dep.page, cCode, "ZZU-E09", cCode, null, false);
  await dep.page.locator('[data-testid$="-delete-rows"]').first().click(); await settle(dep.page);
  check("Eliminar un material con ingresos: queda archivado y sus ingresos NO se borran (quedan anulados con motivo)", await waitFor(async () => (await q("select payload from inv_me_materials where payload->>'codigo'='ZZU-E09'"))[0]?.payload?.archived === true)
    && Number((await q("select count(*)::int n from inv_me_ingresos where payload->>'codigo'='ZZU-E09'"))[0].n) >= 1);

  // 9) Dos depósitos escribiendo A LA VEZ en la misma planilla (Depósito y Depósito General).
  await dg.page.reload(); await openInv(dg);
  await Promise.all([
    (async () => { for (let i = 10; i <= 14; i++) await fillFrom(dep.page, cCode, `ZZU-E${i}`, cUb, [`D0${(i % 5) + 1}`]); })(),
    (async () => { for (let i = 1; i <= 8; i++) await fillFrom(dg.page, cCode, `ZZU-P0${i}`, cCli, [`DG CLI ${i}`]); })(),
  ]);
  await settle(dep.page); await settle(dg.page);
  const bothOk = (await Promise.all([10, 11, 12, 13, 14].map(async (i) => (await field(`ZZU-E${i}`, "ubicacion")) === `D0${(i % 5) + 1}`))).every(Boolean)
    && (await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(async (i) => (await field(`ZZU-P0${i}`, "cliente")) === `DG CLI ${i}`))).every(Boolean);
  check("Depósito y Depósito General escribiendo a la vez: todo guardado, sin conflictos ni errores 5xx", bothOk && bad.length === 0, bad.join(",") + JSON.stringify(await q("select payload->>'codigo' k, payload->>'ubicacion' u, payload->>'cliente' c from inv_me_materials where payload->>'codigo' ~ '^ZZU-(E1[0-4]|P0[1-8])$' order by 1")));

  // 10) Táctil (tablet): tocar, escribir, pasar de celda.
  const tab = await openAs(E2E_USERS.deposito, "tablet");
  await openInv(tab);
  for (let i = 1; i <= 3; i++) await fillFrom(tab.page, cCode, `ZZU-P1${i}`, cCli, [`TAB ${i}`, `TPROD ${i}`], { tablet: true });
  await settle(tab.page);
  check("Tablet (táctil): 6 celdas tocadas y escritas guardadas", (await Promise.all([1, 2, 3].map(async (i) => (await field(`ZZU-P1${i}`, "cliente")) === `TAB ${i}` && (await field(`ZZU-P1${i}`, "producto")) === `TPROD ${i}`))).every(Boolean));

  // 11) Una pestaña nueva (sesión nueva) ve lo guardado + nada de «Conflicto».
  const fresh = await openAs(E2E_USERS.materiaPrima); await openInv(fresh);
  await fresh.page.getByPlaceholder(/Buscar por cliente/).fill("ZZU-E04");
  check("Una sesión nueva de Depósito General ve el material con 6.500", await waitFor(async () => /6\.?500/.test(await fresh.page.evaluate(() => [...document.querySelectorAll('[data-testid$="-grid"] input')].map((i) => i.value).join(" ") + document.body.innerText)), 30_000));
  check("Nunca apareció un 409 falso ni un 5xx en todo el recorrido", bad.length === 0, bad.join(","));
  const dl = Number((await q("select count(*)::int n from pg_stat_activity where wait_event_type='Lock'"))[0].n);
  check("Sin bloqueos de base de datos pendientes", dl === 0);
} catch (e) {
  console.error(e);
  check("Ejecución sin errores inesperados", false, String(e).slice(0, 400));
} finally {
  await cleanup().catch((e) => console.error("cleanup", e.message));
  await browser.close();
  await pool.end();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} OK`);
  process.exit(failed.length ? 1 : 0);
}
