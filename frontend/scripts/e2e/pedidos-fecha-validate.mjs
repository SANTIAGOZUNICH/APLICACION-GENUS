// E2E Chromium real: columna FECHA (fecha original del pedido) justo después de OP en Pedidos de otros sectores y en Producción.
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
mkdirSync(process.env.OUT ?? "/tmp/pedidos-fecha", { recursive: true });
const results = [];
const check = (name, ok, extra = "") => { results.push({ name, ok }); console.log(`${ok ? "OK  " : "FAIL"} ${name}${extra ? " — " + extra : ""}`); };
const pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
const q = async (t, p = []) => (await pool.query(t, p)).rows;
await assertMarkedDatabase(q);
const browser = await chromium.launch({ executablePath: process.env.GENUS_E2E_CHROMIUM_PATH || undefined });
const CLI = "CLIENTE PFEC E2E";
const cleanup = async () => { await q("delete from production_pedidos where cliente like $1", [`${CLI}%`]).catch(() => undefined); };
async function openAs(user) {
  const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 1400, height: 900 }, acceptDownloads: true });
  const page = await ctx.newPage();
  await page.goto("/login");
  await page.locator('input[type="email"]').fill(user.email);
  await page.locator('input[type="password"]').fill(E2E_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 60_000 });
  return { ctx, page };
}
const nav = (page, label) => page.getByRole("button", { name: new RegExp(`^${label}$`) }).or(page.getByRole("link", { name: new RegExp(`^${label}$`) })).first().click({ timeout: 120_000 });
const mine = async (page) => (await page.locator("[data-testid=pedidos-ro-row]").allInnerTexts()).map((t) => t.replace(/\s+/g, " ").trim()).filter((t) => t.includes("PFEC"));
try {
  await cleanup();
  const pr = await openAs(E2E_USERS.produccion);
  const mk = async (data) => { const r = await pr.page.request.post("/api/v1/production-pedidos", { data }); if (r.status() !== 201) throw new Error(`${r.status()} ${await r.text()}`); };
  await mk({ op: "PFEC-1", cliente: CLI, producto: "PROD A PFEC", q: 10, ml: 50, estado: "INGRESO", fecha: "2026-03-05" });
  await mk({ op: "PFEC-2", cliente: CLI, producto: "PROD B PFEC", q: 20, ml: 50, estado: "INGRESO", fecha: "2026-09-20" });
  await mk({ op: "PFEC-3", cliente: CLI, producto: "PROD C PFEC", q: 30, ml: 50, estado: "INGRESO", fecha: "2026-06-11" });
  const dates = Object.fromEntries((await q("select op, to_char(fecha,'YYYY-MM-DD') f from production_pedidos where cliente=$1", [CLI])).map((r) => [r.op, r.f]));

  const dp = await openAs(E2E_USERS.deposito);
  const p = dp.page;
  await p.goto("/mi-trabajo");
  await nav(p, "Pedidos");
  await p.locator("[data-testid=pedidos-ro-row]").first().waitFor({ timeout: 120_000 });
  const heads = (await p.locator("[data-testid=pedidos-ro-table] thead th").allInnerTexts()).map((t) => t.trim().toLowerCase().replace(/\s*[↑↓]/, ""));
  check("FECHA está justo después de OP", heads[0] === "op" && heads[1] === "fecha", heads.join(","));
  let rows = await mine(p);
  check("formato DD/MM/AAAA con la fecha original del pedido", rows.some((r) => /PFEC-1 05\/03\/2026/.test(r)) && rows.some((r) => /PFEC-2 20\/09\/2026/.test(r)) && rows.some((r) => /PFEC-3 11\/06\/2026/.test(r)), `${rows.join(" | ")} db=${JSON.stringify(dates)}`);
  await p.locator("[data-testid=pedidos-ro-search]").fill("PFEC");
  await p.locator("[data-testid=pedidos-ro-sort-fecha]").click(); // desc
  rows = await mine(p);
  check("ordenar por fecha descendente", /PFEC-2/.test(rows[0]) && /PFEC-1/.test(rows[2]), rows.join(" | "));
  await p.locator("[data-testid=pedidos-ro-sort-fecha]").click(); // asc
  rows = await mine(p);
  check("ordenar por fecha ascendente", /PFEC-1/.test(rows[0]) && /PFEC-2/.test(rows[2]), rows.join(" | "));
  await p.locator("[data-testid=pedidos-ro-desde]").fill("2026-06-01");
  await p.locator("[data-testid=pedidos-ro-hasta]").fill("2026-06-30");
  rows = await mine(p);
  check("filtrar por rango de fechas", rows.length === 1 && /PFEC-3/.test(rows[0]), rows.join(" | "));
  await p.locator("[data-testid=pedidos-ro-desde]").fill("");
  await p.locator("[data-testid=pedidos-ro-hasta]").fill("");
  await p.locator("[data-testid=pedidos-ro-search]").fill("20/09/2026");
  rows = await mine(p);
  check("la búsqueda incluye la fecha", rows.length === 1 && /PFEC-2/.test(rows[0]), rows.join(" | "));
  await p.locator("[data-testid=pedidos-ro-search]").fill("PFEC");
  const [dl] = await Promise.all([p.waitForEvent("download", { timeout: 30_000 }), p.locator("[data-testid=pedidos-ro-export]").click()]);
  check("la exportación a Excel se descarga", /\.xlsx$/.test(dl.suggestedFilename()), dl.suggestedFilename());
  check("no hay controles de edición", (await p.locator("[data-testid=pedidos-ro-table] input").count()) === 0);

  await pr.page.goto("/mi-trabajo");
  await nav(pr.page, "Pedidos");
  await pr.page.locator(".dsg-container").first().waitFor({ timeout: 120_000 });
  const gh = (await pr.page.locator(".dsg-container [role=columnheader], .dsg-container .dsg-cell-header").allInnerTexts()).map((t) => t.trim().toLowerCase());
  const iop = gh.findIndex((t) => t === "op"), ifec = gh.findIndex((t) => t.startsWith("fecha"));
  check("Producción mantiene FECHA después de OP", iop >= 0 && ifec === iop + 1, gh.slice(0, 6).join(","));
  await dp.ctx.close(); await pr.ctx.close();
} catch (err) {
  console.error(err);
  results.push({ name: "excepción", ok: false });
} finally {
  await cleanup().catch(() => undefined);
  await browser.close();
  await pool.end();
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} OK`);
process.exit(failed.length ? 1 : 0);
