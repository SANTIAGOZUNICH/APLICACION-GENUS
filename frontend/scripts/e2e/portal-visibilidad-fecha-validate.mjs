// E2E (Chromium real; build de producción local; Postgres DESCARTABLE): el Portal de Clientes respeta la FECHA planificada del
// sector siguiente. Elaboración terminada y derivada a Envasado: con fecha futura o sin fecha el cliente ve «En elaboración»;
// el día de la fecha (zona Argentina) ve «En envasado»; reprogramar cambia el estado solo; GENUS OS (estado interno) no cambia.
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
const OUT = process.env.OUT ?? "/tmp/portal-visibilidad-fecha-e2e";
mkdirSync(OUT, { recursive: true });
const RUN = Math.random().toString(36).slice(2, 8).toUpperCase();
const NAME = `E2E VF ${RUN}`;
const results = [];
const check = (name, ok, extra = "") => {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${extra ? " — " + extra : ""}`);
};
const pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
const q = async (text, params = []) => (await pool.query(text, params)).rows;
await assertMarkedDatabase(q);
const todayBA = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires" }).format(new Date());
const addDays = (iso, d) => new Date(Date.parse(`${iso}T12:00:00Z`) + d * 86_400_000).toISOString().slice(0, 10);
const mondayOf = (iso) => { const x = new Date(`${iso}T12:00:00Z`); x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7)); return x.toISOString().slice(0, 10); };

const admin = await pwRequest.newContext({ baseURL: BASE });
if ((await admin.post("/api/v1/auth/login", { data: { email: E2E_USERS.produccion.email, password: E2E_PASSWORD } })).status() !== 200) throw new Error("login Producción");
const client = await (await admin.post("/api/v1/portal-admin", { data: { action: "create_client", displayName: `Cliente ${RUN}`, aliases: [NAME] } })).json();
const weekStart = mondayOf(todayBA);
let weekId = (await (await admin.get(`/api/v1/planning/weeks?weekStart=${weekStart}`)).json()).weeks?.[0]?.id;
if (!weekId) weekId = (await (await admin.post("/api/v1/planning/weeks", { data: { weekStart, label: "E2E visibilidad" } })).json()).week.id;

async function mk(label, envDate) {
  const product = `PIELLE ${label} ${RUN}`;
  const [ped] = await q("insert into production_pedidos (op, producto, cliente, estado, created_by, created_by_sector) values ($1,$2,$3,'EN_PROCESO','E2E','PRODUCCION') returning id::text as id", [`OP-VF-${label}-${RUN}`, product, NAME]);
  const item = async (sector, plannedDate) => {
    const r = await admin.post(`/api/v1/planning/weeks/${weekId}/items`, { data: { plannedDate, client: NAME, product, plannedQuantity: "1000", unit: "un", sector, ...(sector === "ELABORACION" ? { branchOwner: "Cristian" } : { line: "Línea 1" }) } });
    if (r.status() !== 201) throw new Error(`crear trabajo: ${await r.text()}`);
    return (await r.json()).item.id;
  };
  const elab = await item("ELABORACION", weekStart);
  const env = await item("ENVASADO_MASIVO", weekStart);
  await q("update work_items set production_pedido_id = $2::uuid where id = any($1::uuid[])", [[elab, env], ped.id]);
  await q("update work_items set operational_status = 'completo', completed_at = now() - interval '1 day' where id = $1::uuid", [elab]);
  await q("update work_items set planned_date = $2::date where id = $1::uuid", [env, envDate]);
  await q("insert into operational_events (work_item_id, type, actor_email, actor_sector) values ($1::uuid,'SENT_TO_ENVASADO','e2e','ELABORACION'), ($2::uuid,'RECEIVED_FROM_ELABORACION','e2e','ENVASADO_MASIVO')", [elab, env]);
  return { product, env, elab };
}
const fut = await mk("FUT", addDays(todayBA, 5));
const sin = await mk("SIN", null);
const hoy = await mk("HOY", todayBA);
const pas = await mk("PAS", addDays(todayBA, -3));

const browser = await chromium.launch({ executablePath: process.env.GENUS_E2E_CHROMIUM_PATH || undefined });
const cred = await (await admin.post("/api/v1/portal-admin", { data: { action: "create_user", clientId: client.id, username: `cliente-${RUN.toLowerCase()}` } })).json();
await q("update portal_users set must_change_password = false where id = $1::uuid", [cred.id]);
const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 1280, height: 900 } });
const pp = await ctx.newPage();
await pp.goto("/entregas");
await pp.getByLabel("Usuario").fill(cred.username);
await pp.getByLabel("Contraseña").fill(cred.temporaryPassword);
await pp.getByRole("button", { name: "Ingresar" }).click();
await pp.getByTestId("welcome").waitFor({ timeout: 15000 });
const statusOf = async (m) => (await pp.getByTestId("product-card").filter({ hasText: m.product }).locator("xpath=ancestor::*[@data-testid='order'][1]").getByTestId("order-status").innerText()).trim();

check("fecha de Envasado FUTURA: el cliente ve «En elaboración» (no «En envasado»)", (await statusOf(fut)) === "En elaboración");
check("SIN fecha de Envasado: el cliente ve «En elaboración»", (await statusOf(sin)) === "En elaboración");
check("fecha de Envasado HOY (Argentina): «En envasado»", (await statusOf(hoy)) === "En envasado");
check("fecha de Envasado vencida y Elaboración terminada: «En envasado»", (await statusOf(pas)) === "En envasado");
await pp.screenshot({ path: `${OUT}/01-portal.png`, fullPage: true });

// Reprogramar: adelantar a hoy → «En envasado»; postergar el que estaba hoy → vuelve a «En elaboración».
await q("update work_items set planned_date = $2::date where id = $1::uuid", [fut.env, todayBA]);
await q("update work_items set planned_date = $2::date where id = $1::uuid", [hoy.env, addDays(todayBA, 7)]);
await pp.reload();
await pp.getByTestId("welcome").waitFor({ timeout: 15000 });
check("reprogramado a hoy: pasa a «En envasado» sin intervención", (await statusOf(fut)) === "En envasado");
check("reprogramado a futuro: vuelve a «En elaboración»", (await statusOf(hoy)) === "En elaboración");
await pp.screenshot({ path: `${OUT}/02-portal-reprogramado.png`, fullPage: true });

// El estado interno NO se modificó: Envasado conserva su sector, fecha y los eventos de derivación.
const internal = await q("select sector, operational_status from work_items where id = $1::uuid", [sin.env]);
check("GENUS OS: el trabajo de Envasado sigue recibido por Envasado Masivo (sin cambios internos)", internal[0].sector === "ENVASADO_MASIVO" && (await q("select 1 from operational_events where work_item_id = $1::uuid and type = 'RECEIVED_FROM_ELABORACION'", [sin.env])).length === 1);

// Móvil sin desborde.
const mctx = await browser.newContext({ baseURL: BASE, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
const mp = await mctx.newPage();
await mp.goto("/entregas");
await mp.getByLabel("Usuario").fill(cred.username);
await mp.getByLabel("Contraseña").fill(cred.temporaryPassword);
await mp.getByRole("button", { name: "Ingresar" }).click();
await mp.getByTestId("welcome").waitFor({ timeout: 15000 });
check("móvil: sin desborde horizontal", await mp.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1));
await mp.screenshot({ path: `${OUT}/03-portal-movil.png`, fullPage: true });

await browser.close();
await pool.end();
const failed = results.filter((x) => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} comprobaciones OK. Capturas en ${OUT}`);
if (failed.length) { console.log("FALLARON:\n- " + failed.map((f) => f.name).join("\n- ")); process.exit(1); }
