// E2E (Chromium; Postgres DESCARTABLE): cuenta MP = «Depósito General». Solo lectura de UI + comprobaciones de menú y acceso a Remitos.
import { mkdirSync } from "node:fs";
import { chromium, request as pwRequest } from "playwright";
import { assertE2eEnvironment } from "./e2e-safety.mjs";
import { E2E_PASSWORD, E2E_USERS } from "./e2e-fixtures.mjs";

assertE2eEnvironment();
const BASE = process.env.GENUS_E2E_BASE_URL ?? "http://localhost:3280";
const OUT = process.env.OUT ?? "/tmp/deposito-general-e2e";
mkdirSync(OUT, { recursive: true });
const results = [];
const check = (n, ok, x = "") => { results.push(Boolean(ok)); console.log(`${ok ? "OK  " : "FAIL"} ${n}${x ? " — " + x : ""}`); };

const browser = await chromium.launch({ executablePath: process.env.GENUS_E2E_CHROMIUM_PATH || undefined });
const menuOf = async (user, shot) => {
  const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  await page.goto("/login");
  await page.locator('input[type="email"]').fill(user.email);
  await page.locator('input[type="password"]').fill(E2E_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 60000 });
  const nav = page.getByRole("navigation", { name: "Menú" }).first();
  await nav.waitFor({ timeout: 60000 });
  const text = await page.locator("aside").first().innerText();
  await page.screenshot({ path: `${OUT}/${shot}.png`, fullPage: true });
  await ctx.close();
  return text;
};

const mp = await menuOf(E2E_USERS.materiaPrima, "mp");
check("MP se muestra como «Depósito General»", /Depósito General/.test(mp));
for (const h of ["Materias Primas", "Materiales de Envase", "Gestión de Depósito"]) check(`sección «${h}»`, new RegExp(h, "i").test(mp));
for (const i of ["Ingresos MP", "Compras MP", "Inventario ME", "Ingresos ME", "Ubicaciones", "Pedidos", "Remitos"]) check(`menú incluye «${i}»`, mp.includes(i));

const dep = await menuOf(E2E_USERS.deposito, "deposito");
check("Depósito original conserva su menú", dep.includes("Ingresos ME") && dep.includes("Depósito Graneles"));
check("Depósito original NO tiene Remitos ni secciones MP", !dep.includes("Remitos") && !/Ingresos MP/.test(dep));

for (const i of ["Expedición", "Entregas Producción", "ME de Envasado", "Control de ME", "Plan semanal"]) check(`menú NO incluye «${i}»`, !mp.includes(i));
check("Depósito original conserva Expedición/Entregas Producción/Control de ME", ["Expedición", "Entregas Producción", "Control de ME"].every((i) => dep.includes(i)));

// API: Depósito General accede a Remitos; Depósito original no.
const apiGet = async (u, path) => { const c = await pwRequest.newContext({ baseURL: BASE }); const l = await c.post("/api/v1/auth/login", { data: { email: u.email, password: E2E_PASSWORD } }); if (l.status() !== 200) throw new Error("login"); return (await c.get(path)).status(); };
const api = async (u) => { const c = await pwRequest.newContext({ baseURL: BASE }); const l = await c.post("/api/v1/auth/login", { data: { email: u.email, password: E2E_PASSWORD } }); if (l.status() !== 200) throw new Error("login " + u.email); return (await c.get("/api/v1/remitos")).status(); };
check("API /remitos: Depósito General 200", (await api(E2E_USERS.materiaPrima)) === 200);
check("API /remitos: Depósito original 403", (await api(E2E_USERS.deposito)) === 403);

check("API /despachos: Depósito General 403", (await apiGet(E2E_USERS.materiaPrima, "/api/v1/deposito-despachos")) === 403);
check("API /despachos: Depósito original 200", (await apiGet(E2E_USERS.deposito, "/api/v1/deposito-despachos")) === 200);

await browser.close();
const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} OK`);
process.exit(failed ? 1 : 0);
