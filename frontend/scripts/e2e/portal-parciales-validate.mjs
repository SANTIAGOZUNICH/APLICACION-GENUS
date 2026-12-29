// E2E de punta a punta: tarjetas de operarios (Envasado → Codificado) → Portal del cliente en celular, sin recargas, + aviso push de parcial.
// Base DESCARTABLE. Ver run-portal-parciales-e2e-local.sh.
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
const OUT = process.env.OUT ?? "/tmp/portal-parciales";
mkdirSync(OUT, { recursive: true });
const RUN = Date.now().toString(36).slice(-5).toUpperCase();
const NAME = `E2E PARCIALES ${RUN}`;
const PRODUCT = `SERUM PORTAL ${RUN}`;
const results = [];
const check = (name, ok, extra = "") => { results.push({ name, ok }); console.log(`${ok ? "OK  " : "FAIL"} ${name}${extra ? " — " + extra : ""}`); };
const pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
const q = async (t, p = []) => (await pool.query(t, p)).rows;
await assertMarkedDatabase(q);
const bare = (id) => String(id).replace(/^native:/, "");
const waitFor = async (fn, timeout = 45_000) => { const end = Date.now() + timeout; while (Date.now() < end) { if (await fn().catch(() => false)) return true; await new Promise((r) => setTimeout(r, 400)); } return false; };

const login = async (user) => {
  const c = await pwRequest.newContext({ baseURL: BASE });
  const r = await c.post("/api/v1/auth/login", { data: { email: user.email, password: E2E_PASSWORD } });
  if (r.status() !== 200) throw new Error(`login ${user.email}: ${await r.text()}`);
  return c;
};
const ok = async (res, label) => { if (res.status() >= 300) throw new Error(`${label}: ${res.status()} ${await res.text()}`); return res.json(); };

const browser = await chromium.launch({ executablePath: process.env.GENUS_E2E_CHROMIUM_PATH || undefined });
try {
  const direccion = await login(E2E_USERS.direccion);
  const produccion = await login(E2E_USERS.produccion);
  const premium = await login(E2E_USERS.envasadoPremium);
  const codificado = await login(E2E_USERS.codificado);
  const admin = async (ctx, action, data) => ok(await ctx.post("/api/v1/portal-admin", { data: { action, ...data } }), action);

  const client = await admin(produccion, "create_client", { displayName: `Cliente ${RUN}`, aliases: [NAME] });
  const user = await admin(produccion, "create_user", { clientId: client.id, username: `parc-${RUN.toLowerCase()}` });
  await q("update portal_users set must_change_password = false where id = $1::uuid", [user.id]);

  const d = new Date();
  const today = d.toISOString().slice(0, 10);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  const weekStart = d.toISOString().slice(0, 10);
  let weekId = (await (await produccion.get(`/api/v1/planning/weeks?weekStart=${weekStart}`)).json()).weeks?.[0]?.id;
  if (!weekId) weekId = (await ok(await produccion.post("/api/v1/planning/weeks", { data: { weekStart, label: "E2E portal parciales" } }), "semana")).week.id;
  const [ped] = await q("insert into production_pedidos (op, producto, cliente, q, estado, created_by, created_by_sector) values ($1,$2,$3,5000,'EN_PROCESO','E2E','PRODUCCION') returning id::text as id", [`OP-${RUN}`, PRODUCT, NAME]);
  const work = bare((await ok(await produccion.post(`/api/v1/planning/weeks/${weekId}/items`, { data: { plannedDate: today, client: NAME, product: PRODUCT, plannedQuantity: "5000", unit: "un.", sector: "ENVASADO_PREMIUM", line: "Línea 1" } }), "trabajo")).item.id);
  await q("update work_items set production_pedido_id = $2::uuid, portal_client_id = $3::uuid where id = $1", [work, ped.id, client.id]);
  const pub = await produccion.post(`/api/v1/planning/weeks/${weekId}/publish`, { data: {} });
  if (![200, 201, 409].includes(pub.status())) throw new Error(`publicar: ${await pub.text()}`);
  // Piloto de avisos (baseline ANTES de producir: nada retroactivo). El envío real queda apagado.
  await admin(direccion, "push_pilot", { clientId: client.id, enabled: true });

  const mobile = await browser.newContext({ baseURL: BASE, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await mobile.newPage();
  await page.goto("/entregas");
  await page.getByLabel("Usuario").fill(user.username);
  await page.getByLabel("Contraseña").fill(user.temporaryPassword);
  await page.getByRole("button", { name: /ingresar|entrar/i }).click();
  const card = page.locator("[data-testid=product-card]", { hasText: PRODUCT });
  await card.first().waitFor({ timeout: 90_000 });
  const text = async (id) => (await card.first().locator(`[data-testid=${id}] b`).innerText()).replace(/\s*un\.?$/i, "").trim();
  const shows = (values) => waitFor(async () => (await Promise.all(Object.entries(values).map(async ([k, v]) => (await text(k)) === v))).every(Boolean));

  const act = async (ctx, id, body) => ok(await ctx.post(`/api/v1/work-items/${id}/partials`, { data: body }), body.action);
  const reg = (ctx, id, quantity, destination) => act(ctx, id, { action: "register", quantity, destination, idempotencyKey: randomUUID() });
  await reg(premium, work, 2500, "CODIFICADO");
  const child = (await q("select id from work_items where parent_work_item_id = $1", [work]))[0].id;
  await new Promise((r) => setTimeout(r, 7000)); // una vuelta de actualización del Portal
  check("en traspaso entre sectores NO figura como listo", (await text("fact-available")).replace(/^—$/, "0") === "0", await text("fact-available"));

  await reg(codificado, child, 2500, "PRODUCCION");
  check("2.500 terminadas: Listo 2.500 · En producción 2.500 · Entregado 0 (sin recargar)", await shows({ "fact-available": "2.500", "fact-pending": "2.500", "fact-delivered": "0" }));
  check("una sola tarjeta del producto", (await card.count()) === 1);
  const outbox = () => q("select body from portal_push_outbox where client_id = $1::uuid and event_type = 'LISTO_PARCIAL' order by created_at", [client.id]);
  check("aviso push encolado: 2.500 listas", await waitFor(async () => (await outbox()).some((r) => /2\.500 unidades/.test(r.body))), JSON.stringify(await outbox()));

  await reg(premium, work, 1500, "CODIFICADO");
  await reg(codificado, child, 1500, "PRODUCCION");
  check("otras 1.500: Listo 4.000 · En producción 1.000", await shows({ "fact-available": "4.000", "fact-pending": "1.000", "fact-delivered": "0" }));
  check("aviso solo por la cantidad nueva (1.500), sin duplicados", await waitFor(async () => { const r = await outbox(); return r.length === 2 && /1\.500 unidades/.test(r[1].body); }), JSON.stringify(await outbox()));

  await ok(await produccion.post(`/api/v1/production-pedidos/${ped.id}/client-deliveries`, { data: { quantity: 2000, deliveredAt: new Date().toISOString(), idempotencyKey: randomUUID() } }), "entrega al cliente");
  check("el cliente retira 2.000: Listo 2.000 · En producción 1.000 · Entregado 2.000", await shows({ "fact-available": "2.000", "fact-pending": "1.000", "fact-delivered": "2.000" }));
  check("un retiro parcial no marca la OP como entregada", (await card.first().getAttribute("data-status")) !== "ENTREGADO");
  check("barra segmentada con entregado, listo y en producción", (await card.first().locator("[data-testid=seg-delivered], [data-testid=seg-ready], [data-testid=seg-making]").count()) === 3);
  await card.first().locator("[data-testid=partial-history] summary").click();
  check("historial desplegable con parciales listos y retiro", (await card.first().locator("[data-testid=history-ready]").count()) === 2 && (await card.first().locator("[data-testid=history-delivered]").count()) === 1);
  await page.screenshot({ path: `${OUT}/01-portal-parcial.png`, fullPage: true });

  // Cierre con faltante: deja de figurar como pendiente y aparece el faltante definitivo.
  await act(premium, work, { action: "close", confirmShortfall: true });
  await act(codificado, child, { action: "close" });
  check("finalizado con 4.000 de 5.000: En producción 0 y Faltante definitivo 1.000", await waitFor(async () => (await text("fact-pending")) === "0" && (await text("fact-shortfall")) === "1.000"));
  check("celular sin desplazamiento horizontal", await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  await page.screenshot({ path: `${OUT}/02-portal-faltante.png`, fullPage: true });
} catch (err) {
  check("sin errores inesperados", false, String(err?.stack ?? err).slice(0, 700));
} finally {
  await browser.close();
  await pool.end();
}
const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} OK`);
process.exit(failed ? 1 : 0);
