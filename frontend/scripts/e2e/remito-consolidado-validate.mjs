// E2E (Chromium, TABLET, build de producción): Remito CONSOLIDADO por cliente. Base DESCARTABLE; login real.
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { chromium, request as pwRequest } from "playwright";
import { assertE2eEnvironment, assertMarkedDatabase } from "./e2e-safety.mjs";
import { E2E_PASSWORD, E2E_USERS } from "./e2e-fixtures.mjs";

const require = createRequire(import.meta.url);
const { Pool, neonConfig } = require("@neondatabase/serverless");
neonConfig.webSocketConstructor = require("ws");
assertE2eEnvironment();
const BASE = process.env.GENUS_E2E_BASE_URL ?? "http://localhost:3280";
const OUT = process.env.OUT ?? "/tmp/remito-consolidado";
mkdirSync(OUT, { recursive: true });
const TODAY = new Date().toISOString().slice(0, 10);
const mondayOf = (iso) => { const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); };
const TAG = "E2E-RC";
const A = "CLIENTE RC CONSOLIDADO SA";
const B = "CLIENTE RC OTRO SA";
const results = [];
const check = (name, ok, extra = "") => { results.push({ name, ok }); console.log(`${ok ? "OK  " : "FAIL"} ${name}${extra ? " — " + extra : ""}`); };
const pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
const q = async (t, p = []) => (await pool.query(t, p)).rows;
await assertMarkedDatabase(q);
const browser = await chromium.launch({ executablePath: process.env.GENUS_E2E_CHROMIUM_PATH || undefined });
const bare = (id) => String(id).replace(/^native:/, "");

async function login(ctxOpts, user) {
  const ctx = await browser.newContext({ baseURL: BASE, ...ctxOpts });
  const page = await ctx.newPage();
  await page.goto("/login");
  await page.locator('input[type="email"]').fill(user.email);
  await page.locator('input[type="password"]').fill(E2E_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 60_000 });
  return { ctx, page };
}
const tablet = { viewport: { width: 1180, height: 820 }, hasTouch: true, deviceScaleFactor: 1.5 };

async function cleanup() {
  await q("delete from remitos where client_display in ($1,$2)", [A, B]).catch(() => undefined);
  await q("delete from delivery_remito_mark_events where delivery_line_id in (select l.id from work_item_delivery_lines l join work_items w on w.id = l.work_item_id where w.notes like $1)", [`${TAG}%`]).catch(() => undefined);
  await q("delete from delivery_remito_marks where delivery_line_id in (select l.id from work_item_delivery_lines l join work_items w on w.id = l.work_item_id where w.notes like $1)", [`${TAG}%`]).catch(() => undefined);
  await q("delete from os_notifications where message like '%CLIENTE REM%'").catch(() => undefined);
  await q("update work_items set deleted_at = now() where notes like $1 and deleted_at is null", [`${TAG}%`]);
}

try {
  await cleanup();
  const api = await pwRequest.newContext({ baseURL: BASE });
  const lg = await api.post("/api/v1/auth/login", { data: { email: E2E_USERS.produccion.email, password: E2E_PASSWORD } });
  if (lg.status() !== 200) throw new Error(`login: ${await lg.text()}`);
  const weekStart = mondayOf(TODAY);
  await q("update planning_weeks set status = 'DRAFT', published_at = null, version = version + 1 where week_start = $1::date", [weekStart]);
  const list = await (await api.get(`/api/v1/planning/weeks?weekStart=${weekStart}`)).json();
  let weekId = list.weeks?.[0]?.id;
  if (!weekId) weekId = (await (await api.post("/api/v1/planning/weeks", { data: { weekStart, label: "E2E remito consolidado" } })).json()).week.id;
  const ids = {};
  const create = async (key, client, product, qty) => {
    const res = await api.post(`/api/v1/planning/weeks/${weekId}/items`, { data: { notes: TAG, plannedDate: TODAY, client, plannedQuantity: qty, unit: "un", product, sector: "ENVASADO_MASIVO", line: "Línea 1" } });
    if (res.status() !== 201) throw new Error(`crear ${key}: ${await res.text()}`);
    ids[key] = bare((await res.json()).item.id);
  };
  await create("serum", A, "SERUM RC", "500");
  await create("crema", A, "CREMA RC", "1000");
  await create("gel", A, "GEL RC", "300");
  await create("viejo", A, "TONICO VIEJO RC", "100");
  await create("otro", B, "OTRO CLIENTE RC", "200");
  const pub = await api.post(`/api/v1/planning/weeks/${weekId}/publish`, { data: {} });
  if (![200, 201, 409].includes(pub.status())) throw new Error(`publicar: ${await pub.text()}`);
  for (const id of Object.values(ids)) await q("update work_items set operational_status = 'revision', completed_at = now(), finished_qty = planned_quantity where id = $1", [id]);
  const deliver = async (key, qty, boxes) => {
    const res = await api.post("/api/v1/live-sync/operations", { data: { action: "deliver_work", workItemId: `native:${ids[key]}`, actorSectorId: "PRODUCCION", deliverQuantity: qty, idempotencyKey: `rc-${randomUUID()}`, deliveryPackingGroups: boxes } });
    if (!res.ok()) throw new Error(`entregar ${key}: ${res.status()} ${await res.text()}`);
  };
  await deliver("serum", null, [{ cajas: 5, unidadesPorCaja: 100 }]);
  await deliver("crema", null, [{ cajas: 10, unidadesPorCaja: 100 }]);
  await deliver("gel", null, [{ cajas: 3, unidadesPorCaja: 100 }]);
  await deliver("viejo", null, [{ cajas: 1, unidadesPorCaja: 100 }]);
  await deliver("otro", null, [{ cajas: 2, unidadesPorCaja: 100 }]);
  // El tónico quedó disponible hace 40 días: queda fuera del período por defecto (25 días).
  await q("update work_item_delivery_lines set actual_delivered_at = now() - interval '40 days' where work_item_id = $1", [ids.viejo]);

  const { ctx, page } = await login(tablet, E2E_USERS.produccion);
  if (!page.url().includes("/mi-trabajo")) await page.goto("/mi-trabajo");
  await page.getByRole("button", { name: /^Remitos$/ }).or(page.getByRole("link", { name: /^Remitos$/ })).first().click({ timeout: 120_000 });
  await page.locator("[data-testid=remitos-tab-generar]").click({ timeout: 60_000 });
  await page.locator("[data-testid=remito-cons-client]").waitFor({ timeout: 60_000 });
  check("«Generar remitos» abre por defecto «Por cliente»: se elige primero el cliente", await page.locator("[data-testid=remito-cons-client]").isVisible() && (await page.locator("[data-testid=remito-cons-row]").count()) === 0);
  await page.locator("[data-testid=remito-cons-client]").selectOption(A);
  await page.locator("[data-testid=remito-cons-row]").first().waitFor({ timeout: 30_000 });
  check("trae todos los productos entregables del cliente (3 pedidos/OP distintos) y no los de otro cliente", (await page.locator("[data-testid=remito-cons-row]").count()) === 3 && !/OTRO CLIENTE RC/.test(await page.locator("[data-testid=remito-cons-table]").innerText()));
  check("el período por defecto es 25 días y avisa de la entrega más antigua", (await page.locator("[data-testid=remito-cons-period]").inputValue()) === "25" && /1 entrega pendiente más antigua/.test(await page.locator("[data-testid=remito-cons-older]").innerText()));
  await page.screenshot({ path: `${OUT}/tablet-consolidado.png` });
  await page.locator("[data-testid=remito-cons-all]").tap();
  check("«Seleccionar todo» marca los 3 productos y suma 1.800 u.", (await page.locator("[data-testid=remito-cons-check]:checked").count()) === 3 && /3 productos · 1\.800 u\./.test(await page.locator("[data-testid=remito-cons-total]").innerText()));
  const crema = page.locator("[data-testid=remito-cons-row]").filter({ hasText: "CREMA RC" });
  await crema.locator("[data-testid=remito-cons-qty]").fill("600");
  check("editar la cantidad (entrega parcial) actualiza el total: 1.400 u.", /1\.400 u\./.test(await page.locator("[data-testid=remito-cons-total]").innerText()));
  await crema.locator("[data-testid=remito-cons-qty]").fill("1500");
  check("una cantidad mayor a lo disponible bloquea la vista previa", await page.locator("[data-testid=remito-cons-preview]").isDisabled());
  await crema.locator("[data-testid=remito-cons-qty]").fill("600");
  const mov0 = (await q("select count(*)::int n from mp_stock_movements"))[0].n;
  const lines0 = JSON.stringify(await q("select id, quantity, status from work_item_delivery_lines where work_item_id = any($1::uuid[]) order by id", [Object.values(ids)]));
  await page.locator("[data-testid=remito-cons-preview]").tap();
  await page.locator("[data-testid=remito-cons-preview-box]").waitFor();
  await page.locator("[data-testid=remito-cons-confirm]").dblclick();
  await page.locator("[data-testid=remito-cons-notice]").waitFor({ timeout: 30_000 });
  const rem = await q("select id, status, total_units from remitos where client_display = $1", [A]);
  const rl = rem[0] ? await q("select count(*)::int n from remito_lines where remito_id = $1", [rem[0].id]) : [{ n: 0 }];
  check("un solo borrador (aun con doble clic) con 3 renglones de 3 pedidos y 1.400 u.", rem.length === 1 && rem[0].status === "BORRADOR" && Number(rem[0].total_units) === 1400 && rl[0].n === 3);
  check("el borrador no registra entregas ni mueve stock", (await q("select count(*)::int n from mp_stock_movements"))[0].n === mov0 && JSON.stringify(await q("select id, quantity, status from work_item_delivery_lines where work_item_id = any($1::uuid[]) order by id", [Object.values(ids)])) === lines0);
  await page.waitForTimeout(1200);
  const cremaRow = page.locator("[data-testid=remito-cons-row]").filter({ hasText: "CREMA RC" });
  check("el saldo de la crema (400 u.) sigue disponible; lo ya remitido no se ofrece", (await page.locator("[data-testid=remito-cons-row]").count()) === 1 && /400/.test(await cremaRow.innerText()));
  await page.locator("[data-testid=remito-cons-ver-todas]").or(page.locator("[data-testid=remito-cons-period]")).first().waitFor({ timeout: 10_000 }).catch(() => undefined);
  await page.locator("[data-testid=remito-cons-period]").selectOption("all");
  check("«Todas las pendientes» incluye también la entrega de hace 40 días", (await page.locator("[data-testid=remito-cons-row]").count()) === 2);
  await ctx.close();

  // Depósito General usa el mismo módulo y el mismo saldo (sin duplicar).
  const dg = await login(tablet, E2E_USERS.materiaPrima);
  await dg.page.getByRole("button", { name: /^Remitos$/ }).or(dg.page.getByRole("link", { name: /^Remitos$/ })).first().click({ timeout: 120_000 });
  await dg.page.locator("[data-testid=remitos-tab-generar]").click({ timeout: 60_000 });
  await dg.page.locator("[data-testid=remito-cons-client]").selectOption(A);
  await dg.page.locator("[data-testid=remito-cons-row]").first().waitFor({ timeout: 30_000 });
  check("Depósito General ve el mismo saldo (400 u. de crema, sin lo ya remitido)", (await dg.page.locator("[data-testid=remito-cons-row]").count()) === 1 && /400/.test(await dg.page.locator("[data-testid=remito-cons-row]").first().innerText()));
  await dg.page.locator("[data-testid=remito-cons-check]").first().tap();
  await dg.page.locator("[data-testid=remito-cons-preview]").tap();
  await dg.page.locator("[data-testid=remito-cons-confirm]").tap();
  await dg.page.locator("[data-testid=remito-cons-notice]").waitFor({ timeout: 30_000 });
  check("Depósito General genera su remito adicional con el saldo; el total remitido de la crema es 1.000 u. (sin duplicar)", (await q("select count(*)::int n from remitos where client_display = $1", [A]))[0].n === 2 && Number((await q("select coalesce(sum(rl.total_units),0)::float8 n from remito_lines rl join remitos r on r.id = rl.remito_id where r.client_display = $1 and rl.work_item_id like 'dl:%' and rl.product = 'CREMA RC'", [A]))[0].n) === 1000);
  await dg.ctx.close();
  await cleanup();
} catch (e) {
  console.error(e);
  check("ejecución sin excepciones", false, String(e?.message ?? e));
} finally {
  await pool.end().catch(() => undefined);
  await browser.close().catch(() => undefined);
  const fails = results.filter((r) => !r.ok);
  console.log(`\n${results.length - fails.length}/${results.length} OK`);
  process.exit(fails.length ? 1 : 0);
}
