// E2E en Chromium real (PC y tablet): pestaña «Entregados» de Envasado Masivo y Premium + «Quitar del listado» (soft-hide). Base DESCARTABLE.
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
const OUT = process.env.OUT ?? "/tmp/parciales-remitos";
mkdirSync(OUT, { recursive: true });
const TODAY = new Date().toISOString().slice(0, 10);
const mondayOf = (iso) => { const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); };
const TAG = "E2E-PCAJ";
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
  await q("update work_items set deleted_at = now() where notes like $1 and deleted_at is null", [`${TAG}%`]);
  const api = await pwRequest.newContext({ baseURL: BASE });
  const lg = await api.post("/api/v1/auth/login", { data: { email: E2E_USERS.produccion.email, password: E2E_PASSWORD } });
  if (lg.status() !== 200) throw new Error(`login: ${await lg.text()}`);
  const weekStart = mondayOf(TODAY);
  await q("update planning_weeks set status = 'DRAFT', published_at = null, version = version + 1 where week_start = $1::date", [weekStart]);
  const list = await (await api.get(`/api/v1/planning/weeks?weekStart=${weekStart}`)).json();
  let weekId = list.weeks?.[0]?.id;
  if (!weekId) weekId = (await (await api.post("/api/v1/planning/weeks", { data: { weekStart, label: "E2E cajas" } })).json()).week.id;
  const CLIENT = `CLIENTE CAJAS ${Date.now().toString().slice(-5)}`;
  const PRODUCT = "SERUM CAJAS E2E";
  const [ped] = await q("insert into production_pedidos (op, producto, cliente, q, estado, created_by, created_by_sector) values ($1,$2,$3,5000,'EN_PROCESO','E2E','PRODUCCION') returning id::text as id", [`OP-CAJ-${Date.now().toString().slice(-5)}`, PRODUCT, CLIENT]);
  const r = await api.post(`/api/v1/planning/weeks/${weekId}/items`, { data: { notes: TAG, plannedDate: TODAY, client: CLIENT, plannedQuantity: "5000", unit: "un.", product: PRODUCT, sector: "ENVASADO_PREMIUM", line: "Línea 1" } });
  if (r.status() !== 201) throw new Error(`crear: ${await r.text()}`);
  const id = bare((await r.json()).item.id);
  await q("update work_items set production_pedido_id = $2::uuid where id = $1", [id, ped.id]);
  const pub = await api.post(`/api/v1/planning/weeks/${weekId}/publish`, { data: {} });
  if (![200, 201, 409].includes(pub.status())) throw new Error(`publicar: ${await pub.text()}`);

  const env = await login(E2E_USERS.envasadoPremium, { width: 1024, height: 768 });
  const p = env.page;
  await section(p, id).waitFor({ timeout: 180_000 });
  check("la tarjeta ya no tiene el botón viejo «Entregar parcial»", (await p.getByRole("button", { name: /^Entregar parcial$/ }).count()) === 0);
  await addBoxes(p, id, [[10, 48], [1, 20]], { destination: "CODIFICADO" });
  check("10 × 48 + 1 × 20 calcula 500 u. y 11 cajas", (await section(p, id).locator("[data-testid=partials-quantity]").inputValue()) === "500" && /11 cajas/.test(await section(p, id).locator("[data-testid=partials-boxes-total]").innerText()));
  await shot(p, "01-tablet-cajas");
  await confirmAdd(p, id);
  check("el parcial queda con su detalle de cajas", await waitDb(async () => (await section(p, id).locator("[data-testid=partials-entry-boxes]").count()) === 1));
  const child = (await q("select id from work_items where parent_work_item_id = $1", [id]))[0].id;

  const cod = await login(E2E_USERS.codificado, { width: 1500, height: 950 });
  const c = cod.page;
  await section(c, child).waitFor({ timeout: 180_000 });
  check("Codificado recibe unidades y cajas", await waitDb(async () => /10 × 48 \+ 1 × 20 · 11 cajas/.test(await section(c, child).locator("[data-testid=partials-incoming]").innerText())));

  const pr = await login(E2E_USERS.produccion, { width: 1500, height: 950 });
  await openRemitos(pr.page, CLIENT).catch(() => undefined);
  check("una transferencia interna NO aparece en Remitos", (await pr.page.locator("[data-testid=remito-cons-client] option", { hasText: CLIENT }).count()) === 0);

  await addBoxes(c, child, [[4, 48]], { loose: 3 });
  await confirmAdd(c, child);
  check("Codificado entrega 4 × 48 + 3 sueltas = 195", await waitFig(c, child, "delivered", "195"));
  check("aparece solo en Remitos de Producción, sin recargar", await waitDb(async () => (await pr.page.locator("[data-testid=remito-cons-client] option", { hasText: CLIENT }).count()) === 1, 45_000));
  const sel = pr.page.locator("[data-testid=remito-cons-client]");
  await sel.selectOption({ label: (await sel.locator("option", { hasText: CLIENT }).innerText()).trim() });
  await addBoxes(p, id, [[20, 100]], { destination: "PRODUCCION" });
  await confirmAdd(p, id);
  check("el segundo parcial terminado se suma solo (2 renglones)", await waitDb(async () => (await rows(pr.page).count()) === 2, 45_000));
  const t = await rowTexts(pr.page);
  check("cada renglón muestra OP, parcial, cajas, sueltas y disponible", t.some((x) => /OP-CAJ/.test(x) && /4 × 48 \(4 cajas \+ 3 sueltas\)/.test(x) && /195/.test(x)) && t.some((x) => /20 × 100 \(20 cajas\)/.test(x) && /2\.000/.test(x)) && t.every((x) => /Parcial \d/.test(x)), JSON.stringify(t));
  await shot(pr.page, "02-remitos-produccion");

  const dg = await login(E2E_USERS.materiaPrima, { width: 1024, height: 768 });
  await openRemitos(dg.page, CLIENT);
  check("Depósito General (tablet) ve los mismos parciales", (await rows(dg.page).count()) === 2);
  await shot(dg.page, "03-remitos-deposito-tablet");

  // Remito agrupado: el parcial de 195 completo + una PARTE (1.200) del de 2.000.
  await pr.page.locator("[data-testid=remito-cons-all]").check();
  const big = rows(pr.page).filter({ hasText: "2.000" });
  await big.locator("[data-testid=remito-cons-qty]").fill("1200");
  await pr.page.locator("[data-testid=remito-cons-preview]").click();
  await pr.page.getByRole("button", { name: /Crear borrador|Confirmar/ }).first().click();
  await pr.page.locator("[data-testid=remito-cons-notice]").waitFor({ timeout: 60_000 });
  const clientDelivered = async () => (await q("select coalesce(sum(quantity),0)::float8 as s from production_pedido_client_deliveries where production_pedido_id = $1::uuid and voided_at is null", [ped.id]))[0].s;
  check("el borrador no cuenta como entrega", (await clientDelivered()) === 0);
  check("queda ofrecido solo el saldo (800), sin duplicar lo remitido", await waitDb(async () => { const x = await rowTexts(pr.page); return x.length === 1 && /800/.test(x[0]); }, 45_000));
  const remito = (await q("select r.id::text as id, r.total_units::float8 as total from remitos r join remito_lines l on l.remito_id = r.id join work_item_delivery_lines d on l.work_item_id like 'dl:' || d.id::text || '%' where d.work_item_id = any($1::uuid[]) limit 1", [[id, child]]))[0];
  check("el borrador suma 1.395 (incluye las 3 sueltas)", remito.total === 1395, String(remito.total));
  const gen = await api.patch(`/api/v1/remitos/${remito.id}`, { data: { action: "generate", displayName: "E2E cajas" } });
  check("generar el remito registra 1.395 entregadas", gen.status() === 200 && (await waitDb(async () => (await clientDelivered()) === 1395)), `${gen.status()} ${await clientDelivered()}`);
  const xlsx = await api.get(`/api/v1/remitos/${remito.id}/download`);
  check("la planilla del remito se descarga", xlsx.status() === 200, String(xlsx.status()));
  const annul = await api.patch(`/api/v1/remitos/${remito.id}`, { data: { action: "annul", motivo: "prueba" } });
  check("anular devuelve el saldo y revierte la entrega", annul.status() === 200 && (await clientDelivered()) === 0 && (await waitDb(async () => (await rows(pr.page).count()) === 2, 45_000)));
  check("tablet sin desplazamiento horizontal en la tarjeta", await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
} catch (err) {
  check("sin errores inesperados", false, String(err?.stack ?? err).slice(0, 700));
} finally {
  await browser.close();
  await pool.end();
}
const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} OK`);
process.exit(failed ? 1 : 0);
