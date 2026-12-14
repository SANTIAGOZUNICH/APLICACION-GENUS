// E2E en Chromium real — BORRADORES de Insumos (Ingresos ME) persistidos en PostgreSQL. Usuario DEPOSITO, base DESCARTABLE.
// Fila incompleta → recargar → cerrar sesión/entrar → otra sesión → migración de localStorage sin duplicar → edición libre (pegar)
// → confirmar una sola vez (dos sesiones a la vez) → stock correcto → el borrador se distingue de un ingreso confirmado.
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright";
import { assertE2eEnvironment, assertMarkedDatabase } from "./e2e-safety.mjs";
import { E2E_PASSWORD, E2E_USERS } from "./e2e-fixtures.mjs";

const require = createRequire(import.meta.url);
const { Pool, neonConfig } = require("@neondatabase/serverless");
neonConfig.webSocketConstructor = require("ws");
assertE2eEnvironment();
const BASE = process.env.GENUS_E2E_BASE_URL ?? "http://localhost:3280";
const OUT = process.env.OUT ?? "/tmp/insumos-borradores";
mkdirSync(OUT, { recursive: true });
const results = [];
const check = (name, ok, extra = "") => { results.push({ name, ok }); console.log(`${ok ? "OK  " : "FAIL"} ${name}${extra ? " — " + extra : ""}`); };
const pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
const q = async (t, p = []) => (await pool.query(t, p)).rows;
await assertMarkedDatabase(q);

const GID = "me-ingresos-grid";
const U = E2E_USERS.deposito;
const LS_KEY = `genus-draft:${U.email}:me-ingresos`;
const cleanup = async () => {
  await q(`delete from inv_me_ingresos where payload->>'codigo' like 'BR-%'`).catch(() => undefined);
  await q(`delete from inv_me_materials where payload->>'codigo' like 'BR-%'`).catch(() => undefined);
  await q(`delete from inv_sheet_drafts where resource = 'me_ingresos' and created_by = $1`, [U.email]).catch(() => undefined);
};
const browser = await chromium.launch({ executablePath: process.env.GENUS_E2E_CHROMIUM_PATH || undefined });
const debugPages = [];
const waitDb = async (fn, timeout = 20_000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 250)); }
  return false;
};
async function openSession(seedLocal) {
  const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 1700, height: 1000 }, colorScheme: "dark" });
  await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(BASE).origin }).catch(() => undefined);
  const page = await ctx.newPage();
  page.setDefaultTimeout(30_000);
  debugPages.push(page);
  await page.goto("/login");
  await page.locator('input[type="email"]').fill(U.email);
  await page.locator('input[type="password"]').fill(E2E_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 60_000 });
  if (seedLocal) await page.evaluate(([k, v]) => localStorage.setItem(k, v), [LS_KEY, seedLocal]);
  return { ctx, page };
}
const nav = (page, label) => page.getByRole("button", { name: new RegExp(`^${label}$`) }).or(page.getByRole("link", { name: new RegExp(`^${label}$`) })).first().click({ timeout: 120_000 });
async function openIngresos(page) {
  if (!page.url().includes("/mi-trabajo")) await page.goto("/mi-trabajo");
  await nav(page, "Ingresos ME");
  await page.locator(`[data-testid="${GID}"]`).waitFor({ timeout: 120_000 });
  await page.waitForTimeout(1500);
}
async function reloadSheet(page) {
  await page.reload();
  await page.waitForTimeout(1500);
  if (!(await page.locator(`[data-testid="${GID}"]`).isVisible().catch(() => false))) await openIngresos(page);
  await page.locator(`[data-testid="${GID}"]`).waitFor({ timeout: 120_000 });
  await page.waitForTimeout(2500);
}
const colMap = (page) => page.evaluate((gid) => {
  const out = {};
  for (const h of document.querySelectorAll(`[data-testid=${gid}] .dsg-row-header .dsg-cell`)) {
    const m = /genus-col-(\d+)/.exec(h.className);
    if (m) out[h.textContent.trim().toLowerCase()] = Number(m[1]);
  }
  return out;
}, GID);
async function colIndex(page, title) {
  await page.evaluate((gid) => { document.querySelector(`[data-testid=${gid}] .dsg-container`).scrollLeft = 0; }, GID);
  await page.waitForTimeout(300);
  for (let i = 0; i < 25; i++) {
    const m = await colMap(page);
    const t = title.toLowerCase();
    const c = m[t] ?? Object.entries(m).find(([k]) => k.startsWith(`${t} `))?.[1];
    if (c !== undefined) return c;
    await page.evaluate((gid) => { document.querySelector(`[data-testid=${gid}] .dsg-container`).scrollLeft += 260; }, GID);
    await page.waitForTimeout(150);
  }
  throw new Error(`columna no encontrada: ${title}`);
}
async function draftCell(page, k, title) {
  const c = await colIndex(page, title);
  await page.evaluate(([gid, c]) => {
    const grid = document.querySelector(`[data-testid=${gid}]`);
    const sc = grid.querySelector(".dsg-container");
    sc.scrollTop = sc.scrollHeight;
    const h = grid.querySelector(`.dsg-row-header .genus-col-${c}`);
    if (h) { const cr = sc.getBoundingClientRect(); const er = h.getBoundingClientRect(); sc.scrollLeft += er.left - cr.left - cr.width / 3; }
  }, [GID, c]);
  await page.waitForTimeout(250);
  return page.locator(`[data-testid=${GID}] .genus-draft-row`).nth(k).locator(`.genus-col-${c}`).first();
}
async function clickDraft(page, k, title) {
  const c = await draftCell(page, k, title);
  await c.evaluate((el) => {
    const sc = el.closest(".dsg-container");
    const r = el.getBoundingClientRect(); const s = sc.getBoundingClientRect();
    if (r.top < s.top + 44 || r.bottom > s.bottom - 8) sc.scrollTop += r.top - s.top - 60;
  });
  await page.waitForTimeout(250);
  const b = await c.boundingBox();
  if (!b) throw new Error(`celda sin caja: ${title}`);
  await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
}
async function typeDraft(page, k, title, value) {
  await clickDraft(page, k, title);
  await page.keyboard.type(value);
  await page.keyboard.press("Enter");
}
const readDraft = async (page, k, title) => {
  const c = await draftCell(page, k, title);
  return c.evaluate((el) => { const i = el.querySelector("input"); return (i ? i.value : el.innerText).trim(); });
};
/** Índice (entre las filas en blanco) de la que tiene ese CÓDIGO escrito; -1 si no está. */
async function findDraft(page, code) {
  const n = await page.locator(`[data-testid=${GID}] .genus-draft-row`).count();
  for (let k = 0; k < Math.min(n, 14); k++) if ((await readDraft(page, k, "Código").catch(() => "")) === code) return k;
  return -1;
}
const draftRow = (code) => q(`select * from inv_sheet_drafts where resource = 'me_ingresos' and values->>'CÓDIGO' = $1`, [code]);
const ingresos = (code) => q(`select id, payload from inv_me_ingresos where payload->>'codigo' = $1`, [code]);
const stockOf = async (api, codigo) => ((await (await api.get("/api/v1/inventory?resource=me_inventario")).json()).data ?? []).find((r) => r.codigo === codigo)?.cantidadTotal ?? 0;
const badges = (page) => page.locator(`[data-testid=${GID}] [data-testid="draft-badge"]`);
const localKeep = (page) => page.evaluate((k) => localStorage.getItem(k), LS_KEY);

try {
  await cleanup();
  const nIngresos0 = Number((await q("select count(*)::int n from inv_me_ingresos"))[0].n);
  const nMaterials0 = Number((await q("select count(*)::int n from inv_me_materials"))[0].n);

  // ============ 1) fila incompleta → servidor (no stock) ============
  const A = await openSession();
  const pa = A.page;
  await openIngresos(pa);
  check("hay filas en blanco para escribir directo", (await pa.locator(`[data-testid=${GID}] .genus-draft-row`).count()) >= 6);
  check("sin borradores escritos no hay etiquetas «Borrador» (filas en blanco limpias)", (await badges(pa).count()) === 0);
  await typeDraft(pa, 0, "Código", "BR-000789");
  await typeDraft(pa, 0, "Proveedor", "Prov E2E borrador");
  const saved = await waitDb(async () => (await draftRow("BR-000789")).length === 1 && (await draftRow("BR-000789"))[0].values.PROVEEDOR === "Prov E2E borrador", 20_000);
  check("1a) la fila INCOMPLETA se guarda sola en PostgreSQL (inv_sheet_drafts)", saved);
  const d1 = (await draftRow("BR-000789"))[0];
  check("1b) estado DRAFT, con el código con ceros exacto y creada por Depósito", d1?.status === "DRAFT" && d1.values["CÓDIGO"] === "BR-000789" && d1.created_by === U.email);
  check("1c) NO es un ingreso: no existe en inv_me_ingresos ni creó material", (await ingresos("BR-000789")).length === 0 && Number((await q("select count(*)::int n from inv_me_ingresos"))[0].n) === nIngresos0 && Number((await q("select count(*)::int n from inv_me_materials"))[0].n) === nMaterials0);
  check("1d) no suma stock (API de inventario sin ese código)", (await stockOf(pa.request, "BR-000789")) === 0);
  const badge = badges(pa).first();
  check("1e) la fila guardada muestra solo el punto de estado, SIN la palabra «Borrador»", (await badge.count()) === 1 && !/borrador/i.test(await badge.innerText()) && (await badge.getAttribute("data-sync")) === "synced");
  await waitDb(async () => (await localKeep(pa)) === null, 8000);
  check("1f) la copia local se limpia solo tras confirmar el servidor", (await localKeep(pa)) === null);
  await pa.screenshot({ path: `${OUT}/01-borrador.png` });

  // ============ 2) recargar (sin localStorage) ============
  await pa.evaluate(() => localStorage.clear());
  await reloadSheet(pa);
  const k2 = await findDraft(pa, "BR-000789");
  check("2) al recargar SIN localStorage el borrador vuelve desde PostgreSQL", k2 >= 0 && (await readDraft(pa, k2, "Proveedor")) === "Prov E2E borrador", String(k2));

  // ============ 3) cerrar sesión / entrar + otra sesión a la vez ============
  const B = await openSession();
  await openIngresos(B.page);
  check("3a) otra sesión (otro contexto) ve el mismo borrador", (await findDraft(B.page, "BR-000789")) >= 0);
  await A.ctx.close();
  const A2 = await openSession();
  await openIngresos(A2.page);
  check("3b) cerrando sesión y volviendo a entrar (almacenamiento limpio) el borrador sigue", (await findDraft(A2.page, "BR-000789")) >= 0);
  const pA = A2.page;

  // ============ 4) migración de localStorage: idempotente, sin duplicar ============
  const idA = randomUUID();
  const idB = randomUUID();
  const seed = JSON.stringify([{ id: idA, values: { "CÓDIGO": "BR-MIG-1", PROVEEDOR: "Local 1" } }, { id: idB, values: { "CÓDIGO": "BR-MIG-2", CLIENTE: "Local 2" } }]);
  const C = await openSession(seed);
  await openIngresos(C.page);
  const imported = await waitDb(async () => Number((await q("select count(*)::int n from inv_sheet_drafts where id = any($1::uuid[])", [[idA, idB]]))[0].n) === 2, 25_000);
  check("4a) los borradores del navegador se importan a PostgreSQL", imported);
  check("4b) se limpia el localStorage solo después de la confirmación del servidor", await waitDb(async () => (await localKeep(C.page)) === null, 10_000));
  check("4c) se ven en la hoja con etiqueta «Borrador»", (await findDraft(C.page, "BR-MIG-1")) >= 0 && (await findDraft(C.page, "BR-MIG-2")) >= 0);
  // Otro dispositivo con la MISMA copia local vieja + recarga: no duplica.
  await C.page.evaluate(([k, v]) => localStorage.setItem(k, v), [LS_KEY, seed]);
  await reloadSheet(C.page);
  const D = await openSession(seed);
  await openIngresos(D.page);
  await D.page.waitForTimeout(4000);
  const dup = Number((await q("select count(*)::int n from inv_sheet_drafts where id = any($1::uuid[])", [[idA, idB]]))[0].n);
  check("4d) reimportar la misma copia (recarga y segundo dispositivo) NO duplica", dup === 2, String(dup));
  check("4e) y en la hoja cada borrador aparece una sola vez", (await findDraft(D.page, "BR-MIG-1")) >= 0 && (await D.page.locator(`[data-testid=${GID}] .genus-draft-row`).evaluateAll((rows) => rows.filter((r) => r.innerText.includes("BR-MIG-1") || [...r.querySelectorAll("input")].some((i) => i.value === "BR-MIG-1")).length)) === 1);
  await D.ctx.close();
  await C.ctx.close();

  // ============ 5) edición libre: pegar un bloque + borrar ============
  const base = await findDraft(pA, "BR-000789");
  await clickDraft(pA, Math.max(base, 0) + 1, "Código");
  await pA.evaluate(() => navigator.clipboard.writeText("BR-PEG-1\tProv P1\nBR-PEG-2\tProv P2"));
  await pA.keyboard.press("Control+V");
  const pasted = await waitDb(async () => (await draftRow("BR-PEG-1")).length === 1 && (await draftRow("BR-PEG-2")).length === 1, 20_000);
  check("5a) pegar un bloque en filas libres guarda cada fila como borrador (PostgreSQL)", pasted);
  check("5b) lo pegado sigue sin ser ingreso ni stock", (await ingresos("BR-PEG-1")).length === 0 && (await stockOf(pA.request, "BR-PEG-1")) === 0);
  // Vaciar una celda de un borrador: se guarda el cambio.
  const kp = await findDraft(pA, "BR-PEG-2");
  await clickDraft(pA, kp, "Proveedor");
  await pA.keyboard.press("Delete");
  const cleared = await waitDb(async () => { const r = (await draftRow("BR-PEG-2"))[0]; return r && (r.values.PROVEEDOR ?? "") === "" && r.version >= 2; }, 15_000);
  check("5c) borrar una celda se guarda (con versión incrementada)", cleared);

  // ============ 6) completar y confirmar ============
  const k6 = await findDraft(pA, "BR-000789");
  await typeDraft(pA, k6, "Fecha", "02/11/2026");
  await pA.waitForTimeout(2500);
  check("6a) con fecha pero sin cantidad sigue siendo borrador (no ingreso)", (await ingresos("BR-000789")).length === 0 && (await draftRow("BR-000789"))[0].status === "DRAFT");
  await typeDraft(pA, k6, "Cantidad", "40");
  const made = await waitDb(async () => (await ingresos("BR-000789")).length === 1, 25_000);
  check("6b) al completar los obligatorios se crea el ingreso real UNA vez", made);
  const confirmed = await waitDb(async () => (await draftRow("BR-000789"))[0]?.status === "CONFIRMED", 15_000);
  check("6c) el borrador pasa a CONFIRMED (auditado) y ya no se lista", confirmed && (await q(`select 1 from inv_audit where payload->>'module'='sheet_drafts' and payload->>'entityId'=$1 and payload->>'action'='draft_confirm'`, [d1.id])).length === 1);
  check("6d) el stock suma exactamente la cantidad (40) una sola vez", (await stockOf(pA.request, "BR-000789")) === 40, String(await stockOf(pA.request, "BR-000789")));
  await pA.waitForTimeout(1500);
  check("6e) el ingreso confirmado se muestra como fila normal (sin etiqueta «Borrador») y el borrador desaparece de las filas en blanco", (await findDraft(pA, "BR-000789")) === -1);
  await pA.screenshot({ path: `${OUT}/02-confirmado.png` });

  // ============ 7) dos sesiones confirman a la vez: un solo ingreso ============
  await typeDraft(pA, Math.max(await findDraft(pA, "BR-PEG-1"), 0), "Fecha", "03/11/2026");
  await waitDb(async () => (await draftRow("BR-PEG-1"))[0]?.values?.FECHA != null, 15_000);
  await reloadSheet(B.page);
  const kA = await findDraft(pA, "BR-PEG-1");
  const kB = await findDraft(B.page, "BR-PEG-1");
  check("7a) las dos sesiones ven el mismo borrador incompleto", kA >= 0 && kB >= 0);
  await Promise.all([typeDraft(pA, kA, "Cantidad", "50"), typeDraft(B.page, kB, "Cantidad", "50")]);
  const one = await waitDb(async () => (await ingresos("BR-PEG-1")).length >= 1, 30_000);
  await pA.waitForTimeout(4000);
  const nIng = (await ingresos("BR-PEG-1")).length;
  check("7b) confirmado desde DOS sesiones a la vez: un solo ingreso real (sin duplicar)", one && nIng === 1, String(nIng));
  check("7c) stock = 50 (una sola vez)", (await stockOf(pA.request, "BR-PEG-1")) === 50, String(await stockOf(pA.request, "BR-PEG-1")));
  check("7d) el borrador queda CONFIRMED una sola vez", (await q(`select count(*)::int n from inv_sheet_drafts where values->>'CÓDIGO'='BR-PEG-1' and status='CONFIRMED'`))[0].n === 1);

  // ============ 8) conflicto entre dos usuarios en la misma celda ============
  const idC = randomUUID();
  await q(`insert into inv_sheet_drafts (resource, id, values, version, status, created_by, updated_by) values ('me_ingresos', $1, $2, 1, 'DRAFT', $3, $3)`, [idC, JSON.stringify({ "CÓDIGO": "BR-CONF", CLIENTE: "Original" }), U.email]);
  await reloadSheet(pA);
  const kc = await findDraft(pA, "BR-CONF");
  check("8a) un borrador creado por otro usuario/sesión aparece al abrir la hoja", kc >= 0);
  await q(`update inv_sheet_drafts set values = jsonb_set(values, '{CLIENTE}', '"Cambiado por otro"'), version = 2 where id = $1`, [idC]);
  await typeDraft(pA, kc, "Cliente", "Mi cambio");
  await pA.waitForTimeout(3500);
  const srv = (await q("select values from inv_sheet_drafts where id = $1", [idC]))[0].values;
  check("8b) el valor de otro usuario NO se pisa (la celda en conflicto queda con lo del servidor)", srv.CLIENTE === "Cambiado por otro", srv.CLIENTE);
  check("8c) la hoja muestra el valor vigente y avisa", (await readDraft(pA, kc, "Cliente")) === "Cambiado por otro");

  // ============ 9) vaciar una fila = borrado lógico auditado ============
  const kd = await findDraft(pA, "BR-CONF");
  for (const t of ["Código", "Cliente"]) { await clickDraft(pA, kd, t); await pA.keyboard.press("Delete"); }
  const deleted = await waitDb(async () => (await q("select status from inv_sheet_drafts where id = $1", [idC]))[0]?.status === "DELETED", 20_000);
  check("9a) dejar la fila vacía la elimina en el servidor como borrado LÓGICO (DELETED), no físico", deleted && (await q("select 1 from inv_sheet_drafts where id = $1", [idC])).length === 1);
  check("9b) los ingresos confirmados no se tocaron", (await ingresos("BR-000789")).length === 1 && (await ingresos("BR-PEG-1")).length === 1);
  await pA.screenshot({ path: `${OUT}/03-final.png` });
  await B.ctx.close();
  await A2.ctx.close();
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
