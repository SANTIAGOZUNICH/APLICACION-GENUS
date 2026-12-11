// E2E (Chromium; Postgres DESCARTABLE): Producción → Elaboración → «Cruce de pools (CSV)». Solo lectura: no modifica datos.
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { chromium, request as pwRequest } from "playwright";
import { assertE2eEnvironment, assertMarkedDatabase } from "./e2e-safety.mjs";
import { E2E_PASSWORD, E2E_USERS } from "./e2e-fixtures.mjs";

const require = createRequire(import.meta.url);
const { Pool, neonConfig } = require("@neondatabase/serverless");
neonConfig.webSocketConstructor = require("ws");
assertE2eEnvironment();
const BASE = process.env.GENUS_E2E_BASE_URL ?? "http://localhost:3280";
const OUT = process.env.OUT ?? "/tmp/elaboracion-pools-e2e";
mkdirSync(OUT, { recursive: true });
const results = [];
const check = (n, ok, x = "") => { results.push(Boolean(ok)); console.log(`${ok ? "OK  " : "FAIL"} ${n}${x ? " — " + x : ""}`); };
const pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
const q = async (t, p = []) => (await pool.query(t, p)).rows;
await assertMarkedDatabase(q);
const mondayOf = (iso) => { const x = new Date(`${iso}T12:00:00Z`); x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7)); return x.toISOString().slice(0, 10); };
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires" }).format(new Date());

const admin = await pwRequest.newContext({ baseURL: BASE });
if ((await admin.post("/api/v1/auth/login", { data: { email: E2E_USERS.produccion.email, password: E2E_PASSWORD } })).status() !== 200) throw new Error("login");
const weekStart = mondayOf(today);
let weekId = (await (await admin.get(`/api/v1/planning/weeks?weekStart=${weekStart}`)).json()).weeks?.[0]?.id;
if (!weekId) weekId = (await (await admin.post("/api/v1/planning/weeks", { data: { weekStart, label: "E2E pools" } })).json()).week.id;
const mk = async (client, product, plannedDate) => {
  const r = await admin.post(`/api/v1/planning/weeks/${weekId}/items`, { data: { plannedDate, client, product, plannedQuantity: "100", unit: "un", sector: "ELABORACION", branchOwner: "Cristian" } });
  if (r.status() !== 201) throw new Error(await r.text());
};
await mk("NIZA", "Probiotonic Hydra", weekStart);
await mk("NIZA", "PROBIOTONIC BALANCE", weekStart);
await admin.post(`/api/v1/planning/weeks/${weekId}/publish`, { data: {} });
const before = JSON.stringify(await q("select count(*)::int n from work_items"));

const browser = await chromium.launch({ executablePath: process.env.GENUS_E2E_CHROMIUM_PATH || undefined });
const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 1440, height: 900 }, acceptDownloads: true });
const page = await ctx.newPage();
await page.goto("/login");
await page.locator('input[type="email"]').fill(E2E_USERS.produccion.email);
await page.locator('input[type="password"]').fill(E2E_PASSWORD);
await page.locator('button[type="submit"]').click();
await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 60000 });
await page.getByRole("button", { name: "Elaboración", exact: true }).first().click({ timeout: 60000 });
await page.getByTestId("pools-cruce-toggle").click();
await page.getByTestId("pools-cruce-resumen").waitFor({ timeout: 60000 });
const txt = await page.getByTestId("pools-cruce").innerText();
check("tabla con los 71 productos", (await page.getByTestId("pools-cruce").locator("tbody tr").count()) === 71);
check("Probiotonic Hydra (NIZA) figura ASIGNADO y el resto NO ENCONTRADO/SIN ASIGNAR", /D26010[\s\S]*ASIGNADO/.test(txt) && /NO ENCONTRADO/.test(txt));
await page.screenshot({ path: `${OUT}/01-panel.png`, fullPage: true });
const [dl] = await Promise.all([page.waitForEvent("download"), page.getByTestId("pools-cruce-csv").click()]);
const csv = readFileSync(await dl.path(), "utf8");
check("CSV con cabecera y 71 filas", csv.split("
").length === 72 && csv.includes("Pool;Lote;Cliente;Producto;Fecha asignada;Estado;Observación") && csv.includes("1;D26010;NIZA;PROBIOTONIC HYDRA;"));
check("solo lectura: no se modificó ningún trabajo", JSON.stringify(await q("select count(*)::int n from work_items")) === before);
await browser.close();
await pool.end();
const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} OK`);
process.exit(failed ? 1 : 0);
