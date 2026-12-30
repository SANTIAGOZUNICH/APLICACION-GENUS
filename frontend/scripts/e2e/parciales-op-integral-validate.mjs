// E2E integral de UNA OP (5.000): Envasado → Codificado → Remitos → PEDIDOS → Portal del cliente abierto en otra sesión, sin recargar. Base DESCARTABLE.
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { chromium, request as pwRequest } from "playwright";
import { assertE2eEnvironment, assertMarkedDatabase } from "./e2e-safety.mjs";
import { E2E_PASSWORD, E2E_USERS } from "./e2e-fixtures.mjs";

const require = createRequire(import.meta.url);
const { Pool, neonConfig } = require("@neondatabase/serverless");
neonConfig.webSocketConstructor = require("ws");
assertE2eEnvironment();
const BASE = process.env.GENUS_E2E_BASE_URL ?? "http://localhost:3280";
const OUT = process.env.OUT ?? "/tmp/parciales-op";
mkdirSync(OUT, { recursive: true });
const TODAY = new Date().toISOString().slice(0, 10);
const mondayOf = (iso) => { const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); };
const TAG = "E2E-POP";
const results = [];
const check = (name, ok, extra = "") => { results.push({ name, ok }); console.log(`${ok ? "OK  " : "FAIL"} ${name}${extra ? " — " + extra : ""}`); };
const pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
const q = async (t, p = []) => (await pool.query(t, p)).rows;
await assertMarkedDatabase(q);
const bare = (id) => String(id).replace(/^native:/, "");
const browser = await chromium.launch({ executablePath: process.env.GENUS_E2E_CHROMIUM_PATH || undefined });
const waitDb = async (fn, timeout = 30_000) => { const end = Date.now() + timeout; while (Date.now() < end) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 300)); } return false; };
const lines = (id) => q("select id, quantity, kind, status, cumulative_after, pending_after, delivered_by, delivered_by_sector from work_item_delivery_lines where work_item_id = $1 order by sequence", [id]);
const status = async (id) => (await q("select operational_status, planned_quantity from work_items where id = $1", [id]))[0];
const ids = {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function login(user, viewport = { width: 1400, height: 900 }) {
  const ctx = await browser.newContext({ baseURL: BASE, viewport });
  const page = await ctx.newPage();
  await page.goto("/login");
  await page.locator('input[type="email"]').fill(user.email);
  await page.locator('input[type="password"]').fill(E2E_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 60_000 });
  if (!page.url().includes("/mi-trabajo")) await page.goto("/mi-trabajo");
  return { ctx, page };
}
const section = (page, id) => page.locator(`[data-testid=partials-section][data-work-id="${id}"]`).first();
const fig = async (page, id, name) => (await section(page, id).locator(`[data-testid=partials-${name}]`).innerText()).trim();
const waitFig = (page, id, name, value) => waitDb(async () => (await section(page, id).count()) > 0 && (await fig(page, id, name).catch(() => "")) === value, 45_000);
async function add(page, id, qty, destination) {
  const s = section(page, id);
  await s.locator("[data-testid=partials-add]").click();
  await s.locator("[data-testid=partials-quantity]").fill(qty);
  if (destination) await s.locator("[data-testid=partials-destination]").selectOption(destination);
  await s.locator("[data-testid=partials-confirm]").click();
}
const entries = (page, id) => section(page, id).locator("[data-testid=partials-entry]");
const shot = (page, name) => page.screenshot({ path: `${OUT}/${name}.png`, fullPage: false });

async function addBoxes(page, id, groups, { loose, destination } = {}) {
  const s = section(page, id);
  await s.locator("[data-testid=partials-add]").click();
  await s.locator("[data-testid=partials-boxes-toggle]").click();
  for (let i = 0; i < groups.length; i++) {
    await s.locator(`[data-testid=partials-box-cajas-${i}]`).fill(String(groups[i][0]));
    await s.locator(`[data-testid=partials-box-upc-${i}]`).fill(String(groups[i][1]));
  }
  if (loose) await s.locator("[data-testid=partials-loose]").fill(String(loose));
  if (destination) await s.locator("[data-testid=partials-destination]").selectOption(destination);
}
const confirmAdd = (page, id) => section(page, id).locator("[data-testid=partials-confirm]").click();
async function openRemitos(page, client) {
  await page.getByRole("button", { name: /^Remitos$/ }).or(page.getByRole("link", { name: /^Remitos$/ })).first().click({ timeout: 120_000 });
  await page.locator("[data-testid=remitos-tab-generar]").click({ timeout: 90_000 });
  const select = page.locator("[data-testid=remito-cons-client]");
  await select.waitFor({ timeout: 60_000 });
  await waitDb(async () => (await select.locator("option", { hasText: client }).count()) > 0, 60_000);
  await select.selectOption({ label: (await select.locator("option", { hasText: client }).first().innerText()).trim() });
}
const rows = (page) => page.locator("[data-testid=remito-cons-row]");
const rowTexts = async (page) => (await rows(page).allInnerTexts()).map((t) => t.replace(/\s+/g, " "));

try {
  const api = await pwRequest.newContext({ baseURL: BASE });
  const lg = await api.post("/api/v1/auth/login", { data: { email: E2E_USERS.produccion.email, password: E2E_PASSWORD } });
  if (lg.status() !== 200) throw new Error(`login: ${await lg.text()}`);
  const dir = await pwRequest.newContext({ baseURL: BASE });
  await dir.post("/api/v1/auth/login", { data: { email: E2E_USERS.direccion.email, password: E2E_PASSWORD } });
  const must = async (res, what) => { if (!res.ok()) throw new Error(`${what}: ${res.status()} ${(await res.text()).slice(0, 300)}`); return res.json(); };
  const admin = async (ctx, action, data) => must(await ctx.post("/api/v1/portal-admin", { data: { action, ...data } }), action);

  const RUN = Date.now().toString().slice(-5);
  const CLIENT = `CLIENTE OPINT ${RUN}`;
  const PRODUCT = "SERUM OP INTEGRAL";
  const LOTE = `L-OPI-${RUN}`;
  const client = await admin(api, "create_client", { displayName: CLIENT, aliases: [CLIENT] });
  const user = await admin(api, "create_user", { clientId: client.id, username: `opi-${RUN}` });
  await q("update portal_users set must_change_password = false where id = $1::uuid", [user.id]);
  const weekStart = mondayOf(TODAY);
  await q("update planning_weeks set status = 'DRAFT', published_at = null, version = version + 1 where week_start = $1::date", [weekStart]);
  const list = await (await api.get(`/api/v1/planning/weeks?weekStart=${weekStart}`)).json();
  let weekId = list.weeks?.[0]?.id;
  if (!weekId) weekId = (await must(await api.post("/api/v1/planning/weeks", { data: { weekStart, label: "E2E OP integral" } }), "semana")).week.id;
  const [ped] = await q("insert into production_pedidos (op, producto, cliente, q, estado, created_by, created_by_sector) values ($1,$2,$3,5000,'EN_PROCESO','E2E','PRODUCCION') returning id::text as id", [`OP-INT-${RUN}`, PRODUCT, CLIENT]);
  const id = bare((await must(await api.post(`/api/v1/planning/weeks/${weekId}/items`, { data: { notes: TAG, plannedDate: TODAY, client: CLIENT, plannedQuantity: "5000", unit: "un.", product: PRODUCT, sector: "ENVASADO_PREMIUM", line: "Línea 1" } }), "trabajo")).item.id);
  await q("update work_items set production_pedido_id = $2::uuid, portal_client_id = $3::uuid, packaging_lote = $4 where id = $1", [id, ped.id, client.id, LOTE]);
  const pub = await api.post(`/api/v1/planning/weeks/${weekId}/publish`, { data: {} });
  if (![200, 201, 409].includes(pub.status())) throw new Error(`publicar: ${await pub.text()}`);
  await admin(dir, "push_pilot", { clientId: client.id, enabled: true });

  // Las pantallas quedan ABIERTAS todo el recorrido: nada se recarga a mano.
  const env = await login(E2E_USERS.envasadoPremium);
  const cod = await login(E2E_USERS.codificado, { width: 1500, height: 950 });
  const pr = await login(E2E_USERS.produccion);
  const mobile = await browser.newContext({ baseURL: BASE, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const portal = await mobile.newPage();
  await portal.goto("/entregas");
  await portal.getByLabel("Usuario").fill(user.username);
  await portal.getByLabel("Contraseña").fill(user.temporaryPassword);
  await portal.getByRole("button", { name: /ingresar|entrar/i }).click();
  let loads = 0;
  const card = portal.locator("[data-testid=product-card]", { hasText: PRODUCT }).first();
  await card.waitFor({ timeout: 90_000 });
  portal.on("framenavigated", (f) => { if (f === portal.mainFrame()) loads += 1; });
  const pt = async (k) => ((await card.locator(`[data-testid=${k}]`).count()) ? (await card.locator(`[data-testid=${k}] b`).innerText()).replace(/\s*un\.?$/i, "").trim() : "0").replace(/^—$/, "0");
  const portalShows = async (want) => {
    let now = {};
    const ok = await waitDb(async () => { now = Object.fromEntries(await Promise.all(Object.keys(want).map(async (k) => [k, await pt(`fact-${k}`)]))); return Object.entries(want).every(([k, v]) => now[k] === v); }, 60_000);
    return [ok, JSON.stringify(now)];
  };
  const history = async (kind) => card.locator(`[data-testid=history-${kind}]`).count();
  const outbox = async () => (await q("select body from portal_push_outbox where client_id = $1::uuid and event_type = 'LISTO_PARCIAL' order by created_at", [client.id])).map((r) => r.body);
  const pedidoEntregado = async () => (await q("select coalesce(sum(quantity),0)::float8 as s from production_pedido_client_deliveries where production_pedido_id = $1::uuid and voided_at is null", [ped.id]))[0].s;
  const pedidoApi = async () => ((await (await api.get("/api/v1/production-pedidos")).json()).items ?? (await (await api.get("/api/v1/production-pedidos")).json()).pedidos ?? []).find((x) => x.id === ped.id);

  const envio = async (groups, total) => { await addBoxes(env.page, id, groups, { destination: "CODIFICADO" }); await confirmAdd(env.page, id); return waitFig(env.page, id, "delivered", total); };
  let child;
  const recibeYTermina = async (qty, groups, receivedTotal) => {
    child ??= (await q("select id::text as id from work_items where parent_work_item_id = $1 and deleted_at is null", [id]))[0].id;
    await section(cod.page, child).waitFor({ timeout: 180_000 });
    const gotIt = await waitFig(cod.page, child, "available", qty);
    const inc = (await section(cod.page, child).locator("[data-testid=partials-incoming] li").allInnerTexts()).map((t) => t.replace(/\s+/g, " "));
    await addBoxes(cod.page, child, groups);
    await confirmAdd(cod.page, child);
    const done = await waitFig(cod.page, child, "available", "0");
    return [gotIt && done, `${receivedTotal} | ${inc.join(" / ")}`];
  };

  // ── Parcial 1: 500
  await section(env.page, id).waitFor({ timeout: 180_000 });
  check("1) Envasado entrega 500 (5 × 100) y el trabajo sigue abierto", (await envio([[5, 100]], "500")) && (await section(env.page, id).locator("[data-testid=partials-add]").count()) === 1);
  let [ok, info] = await portalShows({ available: "0" });
  check("   en tránsito entre sectores el Portal todavía no lo da como listo", ok, info);
  [ok, info] = await recibeYTermina("500", [[5, 100]], "500");
  check("2) Codificado recibe exactamente 500 con sus cajas y termina 500", ok && /Recibido 500 .*5 × 100/.test(info), info);
  [ok, info] = await portalShows({ available: "500", pending: "4.500", delivered: "0" });
  check("3) Portal: 500 listas, 4.500 pendientes (sin recargar)", ok, info);
  await openRemitos(pr.page, CLIENT);
  const texts1 = await rowTexts(pr.page);
  check("4) Remitos muestra 500 disponibles, con lote y cajas", texts1.length === 1 && /500/.test(texts1[0]) && texts1[0].includes(LOTE) && /5/.test(texts1[0]), JSON.stringify(texts1));
  check("   aviso push por 500, una sola vez", await waitDb(async () => { const o = await outbox(); return o.length === 1 && /\b500 unidades/.test(o[0]); }, 45_000), JSON.stringify(await outbox()));

  // ── Parciales 2 y 3: 2.000 y 3.000
  check("5) Envasado entrega 2.000 (20 × 100)", await envio([[20, 100]], "2.500"));
  [ok, info] = await recibeYTermina("2.000", [[20, 100]], "2000");
  check("   Codificado recibe 2.000 reales y las termina", ok && /Recibido 2\.000 .*20 × 100/.test(info), info);
  [ok, info] = await portalShows({ available: "2.500", pending: "2.500" });
  check("   Portal: 2.500 listas, 2.500 pendientes", ok, info);
  await addBoxes(env.page, id, [[30, 100]], { destination: "CODIFICADO" });
  await confirmAdd(env.page, id);
  await section(env.page, id).locator("[data-testid=partials-confirm-produced]").check({ timeout: 30_000 }).catch(() => undefined);
  await confirmAdd(env.page, id);
  check("6) Envasado entrega 3.000 confirmando la producción por encima de lo pedido", await waitFig(env.page, id, "delivered", "5.500"));
  [ok, info] = await recibeYTermina("3.000", [[30, 100]], "3000");
  check("   Codificado recibe 3.000 reales y las termina", ok && /Recibido 3\.000 .*30 × 100/.test(info), info);
  check("7) total terminado 5.500; el pedido sigue en 5.000", (await waitFig(cod.page, child, "delivered", "5.500")) && Number((await q("select q from production_pedidos where id = $1::uuid", [ped.id]))[0].q) === 5000);
  [ok, info] = await portalShows({ available: "5.500", pending: "0", excess: "500" });
  check("   Portal: 5.500 listas, 0 en producción, 500 de excedente", ok, info);
  // Con lo terminado cubriendo TODO el pedido, el último aviso es «tu pedido está listo» (no otro parcial: no se duplica).
  const listo = async () => q("select event_type, title from portal_push_outbox where client_id = $1::uuid and event_type <> 'LISTO_PARCIAL' and title like '%LISTO%'", [client.id]);
  check("   avisos push: parciales de 500 y 2.000, y al completarse un único «TU PEDIDO ESTÁ LISTO»", await waitDb(async () => { const o = await outbox(); return o.length === 2 && /2\.000 unidades/.test(o[1]) && (await listo()).length === 1; }, 60_000), JSON.stringify([await outbox(), await listo()]));
  check("   Remitos suma solo los tres parciales, sin recargar", await waitDb(async () => (await rows(pr.page).count()) === 3, 45_000), JSON.stringify(await rowTexts(pr.page)));

  // ── Remito 1: 2.500 (500 + 2.000)
  const remitir = async (match) => {
    for (const m of match) await rows(pr.page).filter({ hasText: m }).locator("[data-testid=remito-cons-check]").check();
    const before = (await q("select id::text as id from remitos")).map((r) => r.id);
    // Los avisos emergentes tapan la esquina inferior derecha: se cierran como lo haría la persona.
    const cerrar = pr.page.locator("[data-testid=notif-toaster] button[aria-label=Cerrar]");
    while ((await cerrar.count()) > 0) await cerrar.first().click();
    await pr.page.locator("[data-testid=remito-cons-preview]").click();
    await pr.page.getByRole("button", { name: /Crear borrador|Confirmar/ }).first().click();
    await waitDb(async () => (await q("select 1 from remitos where not (id::text = any($1::text[]))", [before])).length === 1, 60_000);
    const [r] = await q("select id::text as id, total_units::float8 as total, remito_number from remitos where not (id::text = any($1::text[]))", [before]);
    return r;
  };
  const r1 = await remitir([/Parcial 1/, /Parcial 2/]);
  check("8) borrador de 2.500: todavía no cuenta como entrega", r1.total === 2500 && (await pedidoEntregado()) === 0, JSON.stringify(r1));
  const g1 = await api.patch(`/api/v1/remitos/${r1.id}`, { data: { action: "generate", displayName: "E2E OP" } });
  if (g1.status() !== 200) console.log("[info] generar:", (await g1.text()).slice(0, 400));
  check("   generado: PEDIDOS registra 2.500 entregadas", g1.status() === 200 && (await waitDb(async () => (await pedidoEntregado()) === 2500)), `${g1.status()} ${await pedidoEntregado()}`);
  [ok, info] = await portalShows({ delivered: "2.500", available: "3.000", pending: "0", excess: "500" });
  check("9) Portal en la otra sesión: 2.500 entregadas, 3.000 listas, 0 en producción, 500 de excedente", ok, info);
  check("   en Remitos queda solo el saldo de 3.000", await waitDb(async () => { const x = await rowTexts(pr.page); return x.length === 1 && /3\.000/.test(x[0]) && x[0].includes(LOTE); }, 45_000), JSON.stringify(await rowTexts(pr.page)));

  // ── Remito 2: 3.000 restantes
  const r2 = await remitir([/Parcial 3/]);
  const g2 = await api.patch(`/api/v1/remitos/${r2.id}`, { data: { action: "generate", displayName: "E2E OP" } });
  check("10) segundo remito de 3.000 generado: PEDIDOS 5.500 entregadas", r2.total === 3000 && g2.status() === 200 && (await waitDb(async () => (await pedidoEntregado()) === 5500)), `${g2.status()} ${await pedidoEntregado()}`);
  // Entregado todo, el pedido pasa solo de «En proceso» a «Entregados».
  check("    el pedido sale de «En proceso» sin recargar", await waitDb(async () => (await card.count()) === 0, 60_000));
  await portal.getByRole("button", { name: /^Entregados/ }).or(portal.getByRole("link", { name: /^Entregados/ })).or(portal.getByRole("tab", { name: /^Entregados/ })).first().click();
  await card.waitFor({ timeout: 30_000 });
  const final = (await card.innerText()).replace(/\s+/g, " ");
  console.log("[info] tarjeta entregada:", final, "|", JSON.stringify(await card.locator("[data-testid^=fact-]").evaluateAll((els) => els.map((e) => `${e.dataset.testid}=${e.textContent}`))));
  [ok, info] = await portalShows({ delivered: "5.500", available: "0" });
  check("    Portal: 5.500 entregadas y 0 disponibles", ok || (/5\.500/.test(final) && /Entregado/i.test(final)), `${info} | ${final}`);
  if ((await card.locator("[data-testid=partial-history]").count()) === 0) await card.locator("[data-testid=ver-detalles]").click();
  await portal.locator("[data-testid=partial-history] summary").first().click();
  const h = async (kind) => portal.locator(`[data-testid=history-${kind}]`).count();
  check("    historial del Portal: 3 parciales listos y 2 retiros", (await h("ready")) === 3 && (await h("delivered")) === 2, `${await h("ready")}/${await h("delivered")}`);
  check("    los dos remitos descargan su planilla", (await api.get(`/api/v1/remitos/${r1.id}/download`)).status() === 200 && (await api.get(`/api/v1/remitos/${r2.id}/download`)).status() === 200);
  const hist = (s) => entries(s, id).count();
  check("    historial de Envasado: 3 parciales con sus cajas; Codificado: 3", (await hist(env.page)) === 3 && (await entries(cod.page, child).count()) === 3);
  check("    Remitos ya no ofrece nada de esta OP", await waitDb(async () => (await rows(pr.page).count()) === 0, 45_000));
  check("    el Portal se actualizó solo, sin recargar la página", loads === 0, String(loads));
  const p = await pedidoApi().catch(() => null);
  console.log("[info] PEDIDOS por API:", JSON.stringify(p && Object.fromEntries(Object.entries(p).filter(([k]) => /entreg|deliver|q$|estado|pend/i.test(k)))));
  await portal.screenshot({ path: `${OUT}/portal-final.png`, fullPage: true });
} catch (err) {
  check("sin errores inesperados", false, String(err?.stack ?? err).slice(0, 900));
} finally {
  await browser.close();
  await pool.end();
}
const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} OK`);
process.exit(failed ? 1 : 0);
