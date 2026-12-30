// Caso real JACTANS-DISNEY / DP-57654 en la tarjeta de Codificado y de Envasado: segundo parcial con producción adicional → Remitos → Portal.
// Base DESCARTABLE. Ver run-segundo-parcial-e2e-local.sh.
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
const OUT = process.env.OUT ?? "/tmp/segundo-parcial";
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
const open = async (user, viewport) => {
  const ctx = await browser.newContext({ baseURL: BASE, viewport });
  const page = await ctx.newPage();
  await page.goto("/login");
  await page.locator('input[type="email"]').fill(user.email);
  await page.locator('input[type="password"]').fill(E2E_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 90_000 });
  if (!page.url().includes("/mi-trabajo")) await page.goto("/mi-trabajo");
  return page;
};
const section = (page, id) => page.locator(`[data-testid=partials-section][data-work-id="${id}"]`).first();
const fig = async (page, id, name) => (await section(page, id).locator(`[data-testid=partials-${name}]`).innerText()).trim();
const figures = (page, id, values) => waitFor(async () => (await Promise.all(Object.entries(values).map(async ([k, v]) => (await fig(page, id, k)) === v))).every(Boolean));
const entries = (page, id) => section(page, id).locator("[data-testid=partials-entry]");
async function add(page, id, qty) {
  const s = section(page, id);
  await s.locator("[data-testid=partials-add]").click();
  await s.locator("[data-testid=partials-quantity]").fill(qty);
  await s.locator("[data-testid=partials-confirm]").click();
}

try {
  const direccion = await login(E2E_USERS.direccion);
  const produccion = await login(E2E_USERS.produccion);
  const admin = async (ctx, action, data) => ok(await ctx.post("/api/v1/portal-admin", { data: { action, ...data } }), action);
  const d = new Date();
  const today = d.toISOString().slice(0, 10);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  const weekStart = d.toISOString().slice(0, 10);
  let weekId = (await (await produccion.get(`/api/v1/planning/weeks?weekStart=${weekStart}`)).json()).weeks?.[0]?.id;
  if (!weekId) weekId = (await ok(await produccion.post("/api/v1/planning/weeks", { data: { weekStart, label: "E2E segundo parcial" } }), "semana")).week.id;

  const make = async (label, sector) => {
    const name = `JACTANS-DISNEY ${label} ${RUN}`;
    const client = await admin(produccion, "create_client", { displayName: name, aliases: [name] });
    const user = await admin(produccion, "create_user", { clientId: client.id, username: `sp-${label.toLowerCase()}-${RUN.toLowerCase()}` });
    await q("update portal_users set must_change_password = false where id = $1::uuid", [user.id]);
    const [ped] = await q("insert into production_pedidos (op, producto, cliente, q, estado, created_by, created_by_sector) values ($1,'DP-57654',$2,1500,'EN_PROCESO','E2E','PRODUCCION') returning id::text as id", [`OP-${label}-${RUN}`, name]);
    const work = bare((await ok(await produccion.post(`/api/v1/planning/weeks/${weekId}/items`, { data: { plannedDate: today, client: name, product: "DP-57654", plannedQuantity: "1500", unit: "un.", sector, line: sector === "CODIFICADO" ? null : "Línea 1" } }), "trabajo")).item.id);
    await q("update work_items set production_pedido_id = $2::uuid, portal_client_id = $3::uuid where id = $1", [work, ped.id, client.id]);
    return { name, user, ped: ped.id, work };
  };
  const cases = [await make("COD", "CODIFICADO"), await make("ENV", "ENVASADO_MASIVO")];
  const pub = await produccion.post(`/api/v1/planning/weeks/${weekId}/publish`, { data: {} });
  if (![200, 201, 409].includes(pub.status())) throw new Error(`publicar: ${await pub.text()}`);
  await q("update work_items set finished_qty = '1037' where id = any($1::uuid[])", [cases.map((c) => c.work)]);

  for (const [i, c] of cases.entries()) {
    const sector = i === 0 ? "Codificado" : "Envasado";
    const p = await open(i === 0 ? E2E_USERS.codificado : E2E_USERS.envasado, i === 0 ? { width: 1500, height: 950 } : { width: 1024, height: 768 });
    await section(p, c.work).waitFor({ timeout: 180_000 });
    const toProduction = async () => { const sel = section(p, c.work).locator("[data-testid=partials-destination]"); if (await sel.count()) await sel.selectOption("PRODUCCION"); };
    const addP = async (qty) => { const s = section(p, c.work); await s.locator("[data-testid=partials-add]").click(); await s.locator("[data-testid=partials-quantity]").fill(qty); await toProduction(); await s.locator("[data-testid=partials-confirm]").click(); };
    await addP("266");
    await figures(p, c.work, { delivered: "266" });
    await addP("756");
    await figures(p, c.work, { delivered: "1.022" });
    const first = entries(p, c.work).first();
    await first.locator("[data-testid=partials-cancel]").click();
    await first.locator("[data-testid=partials-correction-value]").fill("Carga errónea");
    await first.locator("[data-testid=partials-correction-save]").click();
    check(`${sector}: situación real — producida 1.037, entregada 756 (266 anuladas), disponible 281`, await figures(p, c.work, { produced: "1.037", delivered: "756", available: "281" }), JSON.stringify([await fig(p, c.work, "produced"), await fig(p, c.work, "delivered")]));

    const s = section(p, c.work);
    await s.locator("[data-testid=partials-add]").click();
    await s.locator("[data-testid=partials-quantity]").fill("495");
    await toProduction();
    await s.locator("[data-testid=partials-confirm]").click();
    await s.locator("[data-testid=partials-confirm-produced]").waitFor({ timeout: 30_000 });
    check(`${sector}: sin confirmar no registra nada y ofrece la casilla`, (await fig(p, c.work, "delivered")) === "756");
    await s.locator("[data-testid=partials-confirm-produced]").check();
    await s.locator("[data-testid=partials-boxes-toggle]").click();
    await s.locator("[data-testid=partials-box-cajas-0]").fill("10");
    await s.locator("[data-testid=partials-box-upc-0]").fill("48");
    await s.locator("[data-testid=partials-loose]").fill("15");
    await s.locator("[data-testid=partials-confirm]").dblclick();
    check(`${sector}: con la casilla se registra en una operación: producida 1.251, entregada 1.251, disponible 0, falta 249`, await figures(p, c.work, { produced: "1.251", delivered: "1.251", available: "0", pending: "249" }), (await s.innerText()).replace(/\s+/g, " ").slice(0, 400));
    check(`${sector}: dos parciales vigentes + 1 anulado, sin duplicar el doble clic, con sus cajas; el trabajo sigue abierto`, (await entries(p, c.work).count()) === 3 && /10 × 48/.test(await s.locator("[data-testid=partials-entry-boxes]").innerText()) && (await s.locator("[data-testid=partials-add]").count()) === 1);
    await p.screenshot({ path: `${OUT}/${i + 1}-${sector}.png` });

    const rem = await ok(await produccion.get("/api/v1/remitos/deliveries"), "remitos");
    const mine = rem.deliveries.filter((x) => x.workItemId === c.work).map((x) => x.quantity).sort((a, b) => a - b);
    check(`${sector}: Remitos ofrece 495 y 756 (no el anulado)`, JSON.stringify(mine) === "[495,756]", JSON.stringify(mine));

    const mobile = await browser.newContext({ baseURL: BASE, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const portal = await mobile.newPage();
    await portal.goto("/entregas");
    await portal.getByLabel("Usuario").fill(c.user.username);
    await portal.getByLabel("Contraseña").fill(c.user.temporaryPassword);
    await portal.getByRole("button", { name: /ingresar|entrar/i }).click();
    const card = portal.locator("[data-testid=product-card]", { hasText: "DP-57654" }).first();
    await card.waitFor({ timeout: 90_000 });
    const text = async (id) => (await card.locator(`[data-testid=${id}] b`).innerText()).replace(/\s*un\.?$/i, "").trim();
    check(`${sector}: el Portal muestra listo 1.251 y en producción 249`, await waitFor(async () => (await text("fact-available")) === "1.251" && (await text("fact-pending")) === "249"));
    await mobile.close();
    await p.context().close();
  }
} catch (err) {
  check("sin errores inesperados", false, String(err?.stack ?? err).slice(0, 700));
} finally {
  await browser.close();
  await pool.end();
}
const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} OK`);
process.exit(failed ? 1 : 0);
