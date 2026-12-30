// Auditoría E2E: Envasado MASIVO y PREMIUM → Codificado (dos sesiones a la vez, unidades y cajas exactas, tablet, sin recargar). Base DESCARTABLE.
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
const OUT = process.env.OUT ?? "/tmp/parciales-auditoria";
mkdirSync(OUT, { recursive: true });
const TODAY = new Date().toISOString().slice(0, 10);
const mondayOf = (iso) => { const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); };
const TAG = "E2E-PAUD";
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
  const weekStart = mondayOf(TODAY);
  await q("update planning_weeks set status = 'DRAFT', published_at = null, version = version + 1 where week_start = $1::date", [weekStart]);
  const list = await (await api.get(`/api/v1/planning/weeks?weekStart=${weekStart}`)).json();
  let weekId = list.weeks?.[0]?.id;
  if (!weekId) weekId = (await (await api.post("/api/v1/planning/weeks", { data: { weekStart, label: "E2E auditoría" } })).json()).week.id;
  const RUN = Date.now().toString().slice(-5);
  const make = async (sector, product) => {
    const r = await api.post(`/api/v1/planning/weeks/${weekId}/items`, { data: { notes: TAG, plannedDate: TODAY, client: `AUDIT ${RUN}`, plannedQuantity: "5000", unit: "un.", product, sector, line: "Línea 1" } });
    if (r.status() !== 201) throw new Error(`crear: ${await r.text()}`);
    return bare((await r.json()).item.id);
  };
  const masivo = await make("ENVASADO_MASIVO", "AUDIT MASIVO");
  const premium = await make("ENVASADO_PREMIUM", "AUDIT PREMIUM");
  const pub = await api.post(`/api/v1/planning/weeks/${weekId}/publish`, { data: {} });
  if (![200, 201, 409].includes(pub.status())) throw new Error(`publicar: ${await pub.text()}`);

  const sm = await login(E2E_USERS.envasado, { width: 1024, height: 768 });
  const sp = await login(E2E_USERS.envasadoPremium);
  const cod = await login(E2E_USERS.codificado, { width: 1500, height: 950 });
  await section(sm.page, masivo).waitFor({ timeout: 180_000 });
  await section(sp.page, premium).waitFor({ timeout: 180_000 });
  const child = async (id) => (await q("select id::text as id from work_items where parent_work_item_id = $1 and deleted_at is null", [id]))[0]?.id;
  const received = async (id) => q("select quantity::float8 as q, status from work_item_codificado_transfers where work_item_id = $1 order by seq", [id]);

  // Primer parcial de cada sector, a la vez: unidades, cajas y sueltas propias de cada uno.
  await addBoxes(sm.page, masivo, [[10, 48]], { loose: 7, destination: "CODIFICADO" });
  await addBoxes(sp.page, premium, [[3, 100], [2, 25]], { destination: "CODIFICADO" });
  await Promise.all([confirmAdd(sm.page, masivo), confirmAdd(sp.page, premium)]);
  check("parcial 1 simultáneo: Masivo 487 y Premium 350, trabajos abiertos", (await waitFig(sm.page, masivo, "delivered", "487")) && (await waitFig(sp.page, premium, "delivered", "350")) && (await section(sm.page, masivo).locator("[data-testid=partials-add]").count()) === 1 && (await section(sp.page, premium).locator("[data-testid=partials-add]").count()) === 1);
  await waitDb(async () => Boolean(await child(masivo)) && Boolean(await child(premium)));
  const [cm, cp] = [await child(masivo), await child(premium)];
  await section(cod.page, cm).waitFor({ timeout: 180_000 });
  const incoming = async (id) => (await section(cod.page, id).locator("[data-testid=partials-incoming] li").allInnerTexts()).map((t) => t.replace(/\s+/g, " "));
  const got = async (id, n, re) => waitDb(async () => { const t = await incoming(id); return t.length === n && re.every((r, i) => r.test(t[i])); }, 45_000);
  check("Codificado recibe de Masivo exactamente 487 (10 × 48 + 7 sueltas), no 5.000", (await got(cm, 1, [/Recibido 487 .*10 × 48.*7 sueltas/])) && (await waitFig(cod.page, cm, "available", "487")), JSON.stringify(await incoming(cm)));
  check("Codificado recibe de Premium exactamente 350 (3 × 100 + 2 × 25)", (await got(cp, 1, [/Recibido 350 .*3 × 100.*2 × 25/])) && (await waitFig(cod.page, cp, "available", "350")), JSON.stringify(await incoming(cp)));

  // Segundo parcial: Codificado lo ve sin recargar y sin duplicar.
  await add(sm.page, masivo, "513", "CODIFICADO");
  await add(sp.page, premium, "150", "CODIFICADO");
  check("parcial 2: Codificado suma 1.000 y 500 sin recargar, dos renglones cada uno", (await waitFig(cod.page, cm, "available", "1.000")) && (await waitFig(cod.page, cp, "available", "500")) && (await incoming(cm)).length === 2 && (await incoming(cp)).length === 2);
  const rm = await received(masivo);
  check("PostgreSQL: dos traspasos por origen, sin extras", JSON.stringify(rm.map((r) => r.q)) === "[487,513]" && JSON.stringify((await received(premium)).map((r) => r.q)) === "[350,150]", JSON.stringify(rm));
  check("cada sector ve solo lo suyo", (await section(sm.page, premium).count()) === 0 && (await section(sp.page, masivo).count()) === 0);
  await shot(cod.page, "codificado-recibido");

  // Corrección y anulación en Envasado llegan a Codificado.
  const e1 = entries(sm.page, masivo).first();
  await e1.locator("[data-testid=partials-edit]").click();
  await e1.locator("[data-testid=partials-correction-value]").fill("400");
  await e1.locator("[data-testid=partials-correction-save]").click();
  check("corrección 487 → 400: Codificado queda con 913 recibidas", (await waitFig(sm.page, masivo, "delivered", "913")) && (await waitFig(cod.page, cm, "available", "913")), await fig(cod.page, cm, "available"));
  const e2 = entries(sp.page, premium).last();
  await e2.locator("[data-testid=partials-cancel]").click();
  await e2.locator("[data-testid=partials-correction-value]").fill("carga errónea");
  await e2.locator("[data-testid=partials-correction-save]").click();
  check("anulación del segundo de Premium: Codificado vuelve a 350", (await waitFig(sp.page, premium, "delivered", "350")) && (await waitFig(cod.page, cp, "available", "350")));
  check("Codificado no puede entregar más de lo recibido", await (async () => { await add(cod.page, cp, "351"); const s = section(cod.page, cp); await sleep(2500); return (await fig(cod.page, cp, "delivered")) === "0" && /recibid/i.test(await s.innerText()); })());
  check("tablet 1024×768 sin desplazamiento horizontal", await sm.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
  await shot(sm.page, "envasado-tablet");
} catch (err) {
  check("sin errores inesperados", false, String(err?.stack ?? err).slice(0, 700));
} finally {
  await browser.close();
  await pool.end();
}
const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} OK`);
process.exit(failed ? 1 : 0);
