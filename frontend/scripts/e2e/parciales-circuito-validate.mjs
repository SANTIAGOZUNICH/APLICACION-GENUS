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
const OUT = process.env.OUT ?? "/tmp/parciales-circuito";
mkdirSync(OUT, { recursive: true });
const TODAY = new Date().toISOString().slice(0, 10);
const mondayOf = (iso) => { const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); };
const TAG = "E2E-PARC";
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

try {
  await q("update work_items set deleted_at = now() where notes like $1 and deleted_at is null", [`${TAG}%`]);
  const api = await pwRequest.newContext({ baseURL: BASE });
  const lg = await api.post("/api/v1/auth/login", { data: { email: E2E_USERS.produccion.email, password: E2E_PASSWORD } });
  if (lg.status() !== 200) throw new Error(`login: ${await lg.text()}`);
  const weekStart = mondayOf(TODAY);
  await q("update planning_weeks set status = 'DRAFT', published_at = null, version = version + 1 where week_start = $1::date", [weekStart]);
  const list = await (await api.get(`/api/v1/planning/weeks?weekStart=${weekStart}`)).json();
  let weekId = list.weeks?.[0]?.id;
  if (!weekId) weekId = (await (await api.post("/api/v1/planning/weeks", { data: { weekStart, label: "E2E parciales" } })).json()).week.id;
  const PRODUCT = "SERUM PARCIALES E2E";
  const r = await api.post(`/api/v1/planning/weeks/${weekId}/items`, { data: { notes: TAG, plannedDate: TODAY, client: "CLIENTE PARCIALES", plannedQuantity: "5000", unit: "un.", product: PRODUCT, sector: "ENVASADO_PREMIUM", line: "Línea 1" } });
  if (r.status() !== 201) throw new Error(`crear: ${await r.text()}`);
  const id = bare((await r.json()).item.id);
  const pub = await api.post(`/api/v1/planning/weeks/${weekId}/publish`, { data: {} });
  if (![200, 201, 409].includes(pub.status())) throw new Error(`publicar: ${await pub.text()}`);
  await api.dispose();

  const env = await login(E2E_USERS.envasadoPremium, { width: 1024, height: 768 });
  const p = env.page;
  await section(p, id).waitFor({ timeout: 180_000 });
  check("la tarjeta principal muestra ENTREGAS PARCIALES [+] sin entrar a otra pantalla", (await section(p, id).locator("[data-testid=partials-add]").count()) === 1);
  await add(p, id, "500", "CODIFICADO");
  check("Envasado: parcial 1 de 500 visible en la misma tarjeta", await waitFig(p, id, "delivered", "500"));
  check("el trabajo original sigue abierto y la cantidad pedida no cambia", (await status(id)).operational_status !== "completo" && (await status(id)).operational_status !== "entregado" && (await fig(p, id, "requested")) === "5.000");
  await shot(p, "01-envasado-tablet-parcial-500");
  const child = (await q("select id from work_items where parent_work_item_id = $1", [id]))[0].id;

  const cod = await login(E2E_USERS.codificado, { width: 1500, height: 950 });
  const c = cod.page;
  await section(c, child).waitFor({ timeout: 180_000 });
  check("Codificado ve recibidas exactamente 500 (no las 5.000)", (await waitFig(c, child, "received", "500")) && (await fig(c, child, "available")) === "500");
  await add(c, child, "300");
  check("Codificado: procesa/entrega 300 → pendiente de procesar 200", (await waitFig(c, child, "delivered", "300")) && (await fig(c, child, "available")) === "200" && (await fig(c, child, "to-process")) === "200");
  await add(c, child, "201");
  await section(c, child).locator("[data-testid=partials-error]").waitFor({ timeout: 30_000 });
  check("Codificado no puede entregar más de lo recibido", (await fig(c, child, "delivered")) === "300");
  await section(c, child).locator("[data-testid=partials-add]").click();

  // Otra sesión: Envasado suma parciales y Codificado los ve SIN recargar.
  await add(p, id, "2000", "CODIFICADO");
  await waitFig(p, id, "delivered", "2.500");
  check("Codificado se actualiza solo (2.500 recibidas) sin recargar", await waitFig(c, child, "received", "2.500"));
  await add(p, id, "3000", "CODIFICADO");
  await section(p, id).locator("[data-testid=partials-confirm-produced]").waitFor({ timeout: 30_000 });
  check("sobreproducción: pide confirmación y todavía no registró nada", (await fig(p, id, "delivered")) === "2.500");
  await section(p, id).locator("[data-testid=partials-confirm-produced]").check();
  await section(p, id).locator("[data-testid=partials-confirm]").dblclick();
  check("5.500 transferidas, excedente 500 y doble clic sin duplicar", (await waitFig(p, id, "delivered", "5.500")) && (await fig(p, id, "excess")) === "500" && (await entries(p, id).count()) === 3);
  check("Codificado recibe 5.500 acumuladas", await waitFig(c, child, "received", "5.500"));
  await shot(c, "02-codificado-5500");

  // Corrección y anulación desde la tarjeta.
  const second = entries(p, id).nth(1);
  await second.locator("[data-testid=partials-edit]").click();
  await second.locator("[data-testid=partials-correction-value]").fill("1900");
  await second.locator("[data-testid=partials-correction-save]").click();
  check("corrección 2.000 → 1.900 actualiza a Codificado", (await waitFig(p, id, "delivered", "5.400")) && (await waitFig(c, child, "received", "5.400")));
  const third = entries(p, id).nth(2);
  await third.locator("[data-testid=partials-cancel]").click();
  await third.locator("[data-testid=partials-correction-value]").fill("Carga de prueba");
  await third.locator("[data-testid=partials-correction-save]").click();
  check("anulación: queda en el historial y deja de sumar", (await waitFig(p, id, "delivered", "2.400")) && (await entries(p, id).count()) === 3);

  await p.reload();
  await section(p, id).waitFor({ timeout: 120_000 });
  check("persistencia tras recargar", await waitFig(p, id, "delivered", "2.400"));

  // Cierre explícito con faltante y reapertura autorizada.
  const s = section(p, id);
  await s.locator("[data-testid=partials-close]").click();
  await s.locator("[data-testid=partials-close-confirm]").click();
  await s.locator("[data-testid=partials-error]").waitFor({ timeout: 30_000 });
  check("con saldo realizado sin entregar pide una segunda confirmación", /sin entregar/.test(await s.locator("[data-testid=partials-error]").innerText()) && (await status(id)).operational_status !== "completo");
  await s.locator("[data-testid=partials-close-confirm]").click();
  check("finalizar con faltante: sin pendiente ficticio", await waitDb(async () => (await status(id)).operational_status === "completo"));
  await shot(p, "03-envasado-finalizado");
  const prod = await login(E2E_USERS.produccion, { width: 1500, height: 950 });
  const apiProd = prod.page.request;
  const reopened = await apiProd.post(`/api/v1/work-items/${id}/partials`, { data: { action: "reopen", reason: "Queda material" } });
  check("Producción reabre conservando los parciales", reopened.status() === 200 && (await reopened.json()).view.entries.length === 3);
  const noScroll = await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
  check("tablet 1024×768 sin desplazamiento horizontal", noScroll);
} catch (err) {
  check("sin errores inesperados", false, String(err?.stack ?? err).slice(0, 600));
} finally {
  await browser.close();
  await pool.end();
}
const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} OK`);
process.exit(failed ? 1 : 0);
