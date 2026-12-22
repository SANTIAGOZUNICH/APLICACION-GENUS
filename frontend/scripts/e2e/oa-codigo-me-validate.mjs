// E2E (Chromium real, base DESCARTABLE): CÓDIGO ME en la OA — sugerencias compactas + descuento sobre el MISMO registro del Inventario ME.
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
const OUT = process.env.OUT ?? "/tmp/oa-codigo-me";
mkdirSync(OUT, { recursive: true });
const results = [];
const check = (name, ok, extra = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${extra ? " — " + extra : ""}`);
};
const pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
const q = async (text, params = []) => (await pool.query(text, params)).rows;
await assertMarkedDatabase(q);
const browser = await chromium.launch({ executablePath: process.env.GENUS_E2E_CHROMIUM_PATH || undefined });
const PRODUCT = "CREMA OA CODIGO ME E2E";
const CLI = "E2E OA CLIENTE";
const MATS = [
  ["ZZOA-ENV-001", "Envase 30 ml", 5000],
  ["ZZOA-ENV-0010", "Envase 50 ml", 300],
  ["ZZOA-ENV-002", "Envase 100 ml", 700],
  ["ZZOA-0045", "Tapa blanca", 900],
];

async function openAs(user, viewport = { width: 1440, height: 900 }) {
  const ctx = await browser.newContext({ baseURL: BASE, viewport });
  const page = await ctx.newPage();
  await page.goto("/login");
  await page.locator('input[type="email"]').fill(user.email);
  await page.locator('input[type="password"]').fill(E2E_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 60_000 });
  return { ctx, page };
}
const nav = (page, label) => page.getByRole("button", { name: new RegExp(`^${label}$`) }).or(page.getByRole("link", { name: new RegExp(`^${label}$`) })).first().click({ timeout: 120_000 });
const waitDb = async (fn, timeout = 20_000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
};
const mats = () => q("select id, payload from inv_me_materials where payload->>'codigo' like 'ZZOA-%' order by payload->>'codigo'");
const matOf = async (code) => (await q("select id, payload from inv_me_materials where payload->>'codigo' = $1", [code]))[0];
const stockOf = async (code) => Number((await matOf(code))?.payload?.stockActual ?? NaN);
const oaRow = async (id) => (await q("select id, order_number, status, version, form_data from operational_orders where id = $1", [id]))[0];
const salidasOa = (id) => q("select payload from inv_me_salidas where payload->>'oaId' = $1 and coalesce((payload->>'reverted')::boolean,false)=false", [id]);

async function cleanup() {
  const prev = await q("select id from operational_orders where product = $1", [PRODUCT]);
  for (const r of prev) {
    await q("delete from inv_me_salidas where payload->>'oaId' = $1", [r.id]);
    await q("delete from order_audit_events where order_id = $1", [r.id]);
    await q("delete from order_versions where order_id = $1", [r.id]);
  }
  await q("delete from operational_orders where product = $1", [PRODUCT]);
  await q("delete from inv_me_ingresos where payload->>'codigo' like 'ZZOA-%'");
  await q("delete from inv_me_materials where payload->>'codigo' like 'ZZOA-%'");
}

async function createOa(page, materials) {
  const res = await page.request.post("/api/v1/orders", { data: { type: "OA", fromScratch: true, product: PRODUCT, code: "PT-OA", client: CLI, lot: "L-OA", assignedSector: "ENVASADO_MASIVO" } });
  if (!res.ok()) throw new Error(`crear OA: ${res.status()} ${await res.text()}`);
  const o = (await res.json()).order;
  const fd = o.formData;
  fd.materials = materials.map((m, i) => ({ id: `ln${i + 1}`, nro: i + 1, codigo: "", nombreInsumo: "", recibidos: "", desechados: "", usados: "", fecha: "", responsable: "", materialId: null, cliente: "", unidad: "u", ...m }));
  const up = await page.request.patch(`/api/v1/orders/${o.id}`, { data: { expectedVersion: o.version, formData: fd } });
  if (!up.ok()) throw new Error(`cargar OA: ${up.status()} ${await up.text()}`);
  return o.id;
}
async function openOaMateriales(page, number) {
  await page.goto("/");
  await nav(page, "Órdenes de Acondicionamiento");
  await page.getByPlaceholder("Número, producto, código, cliente, lote…").fill(number);
  await page.getByText(/^1 resultado$/).waitFor({ timeout: 60_000 });
  await page.waitForTimeout(800);
  await page.getByRole("button", { name: /^Abrir$/ }).first().dispatchEvent("click");
  await page.getByRole("button", { name: /Materiales/ }).first().click({ timeout: 60_000 });
  await page.locator("[data-testid=oa-step-materiales]").waitFor({ timeout: 60_000 });
}

try {
  await cleanup();
  const dep = await openAs(E2E_USERS.deposito);
  for (const [codigo, descripcion, cantidad] of MATS) {
    const r = await dep.page.request.post("/api/v1/inventory", { data: { action: "upsert", resource: "me_ingresos", payload: { id: crypto.randomUUID(), fecha: "2026-11-02", ingresoNro: `ZOA-${codigo}`, proveedor: "Prov", cliente: CLI, remitoNro: `ZOA-R-${codigo}`, codigo, descripcionInsumo: descripcion, bultos: 1, cantidad, ubicacion: "U1" } } });
    if (!r.ok()) throw new Error(`ingreso ${codigo}: ${r.status()} ${await r.text()}`);
  }
  const base = await mats();
  check("Inventario ME sembrado: 4 materiales con su stock", base.length === 4 && (await stockOf("ZZOA-ENV-001")) === 5000, String(base.length));

  const env = await openAs(E2E_USERS.envasado);
  const oaId = await createOa(env.page, [{ usados: "1200" }]);
  const number = (await oaRow(oaId)).order_number;
  await openOaMateriales(env.page, number);
  const input = env.page.locator("[data-testid=oa-codigo-me]").first();
  const box = env.page.locator("[data-testid=oa-codigo-sugerencias]");
  const tbl = env.page.locator("[data-testid=oa-step-materiales] table").first();

  // ===== Sugerencias compactas =====
  const h0 = (await tbl.boundingBox()).height;
  await input.click();
  check("Campo vacío / sin escribir: no hay dropdown", (await box.count()) === 0);
  await input.pressSequentially("ZZOA-ENV-00");
  await box.waitFor({ timeout: 10_000 });
  const opts = await env.page.locator("[data-testid=oa-codigo-sugerencia]").allInnerTexts();
  check("Código incompleto: sugiere materiales existentes (código + descripción breve)", opts.length === 3 && opts.some((t) => /ZZOA-ENV-001/.test(t) && /Envase 30 ml/.test(t)), JSON.stringify(opts));
  check("Compacto: tipografía pequeña, máx. 5 visibles con scroll, no mueve la tabla", (await box.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))) <= 12 && (await box.evaluate((el) => el.getBoundingClientRect().height)) <= 140 && Math.abs((await tbl.boundingBox()).height - h0) < 1);
  check("NO autoselecciona la primera sugerencia", (await input.inputValue()) === "ZZOA-ENV-00" && (await input.getAttribute("data-me-linked")) === "0");
  await env.page.screenshot({ path: `${OUT}/01-sugerencias.png` });
  await input.press("Escape");
  check("Escape / salir del campo cierra el dropdown", (await box.count()) === 0);
  await input.fill("");
  await input.pressSequentially("tapa");
  await box.waitFor({ timeout: 10_000 });
  check("Busca por descripción", (await env.page.locator("[data-testid=oa-codigo-sugerencia]").allInnerTexts()).some((t) => /ZZOA-0045/.test(t)));
  await input.fill("");
  await input.pressSequentially("ZZOA-45");
  await box.waitFor({ timeout: 10_000 }).catch(() => undefined);
  check("Conserva ceros iniciales: «ZZOA-45» no se reconoce como «ZZOA-0045»", (await input.getAttribute("data-me-linked")) === "0");

  // ===== Código exacto (minúsculas y espacios): reconocido, sin dropdown =====
  await input.fill("");
  await input.pressSequentially("  zzoa-env-001 ");
  await env.page.waitForTimeout(400);
  check("Código exacto (mayúsculas/espacios): reconocido directamente, sin dropdown", (await input.getAttribute("data-me-linked")) === "1" && (await box.count()) === 0);
  await input.blur();

  // ===== Elegir una sugerencia =====
  await input.fill("");
  await input.pressSequentially("ZZOA-ENV-00");
  await box.waitFor({ timeout: 10_000 });
  await env.page.locator("[data-testid=oa-codigo-sugerencia]", { hasText: "ZZOA-ENV-002" }).click();
  check("Elegir una sugerencia completa el código, vincula el material y cierra el dropdown", (await input.inputValue()) === "ZZOA-ENV-002" && (await input.getAttribute("data-me-linked")) === "1" && (await box.count()) === 0);
  // vuelve al correcto
  await input.fill("");
  await input.pressSequentially("ZZOA-ENV-001");
  await input.blur();
  await env.page.getByRole("button", { name: /Guardar avance|Guardar/ }).first().click().catch(() => undefined);
  const saved = await waitDb(async () => (await oaRow(oaId)).form_data.materials?.[0]?.codigo === "ZZOA-ENV-001");
  check("El código y el ID real del material quedan guardados en la OA", saved && (await oaRow(oaId)).form_data.materials[0].materialId === (await matOf("ZZOA-ENV-001")).id);

  // ===== Descuento: mismo registro 5000 → 3800, sin filas nuevas =====
  const n0 = (await mats()).length;
  const ing0 = Number((await q("select count(*)::int n from inv_me_ingresos where payload->>'codigo' like 'ZZOA-%'"))[0].n);
  const d1 = await env.page.request.post(`/api/v1/orders/${oaId}/deliver`, { data: { confirm: true, allowIncomplete: true } });
  check("Entregar la OA con consumo real 1.200", d1.ok(), String(d1.status()));
  check("ZZOA-ENV-001: 5.000 → 3.800 en el MISMO registro", await waitDb(async () => (await stockOf("ZZOA-ENV-001")) === 3800));
  check("Sin segunda fila / sin material duplicado / sin ingreso negativo; descripción intacta", (await mats()).length === n0 && Number((await q("select count(*)::int n from inv_me_ingresos where payload->>'codigo' like 'ZZOA-%'"))[0].n) === ing0 && (await matOf("ZZOA-ENV-001")).payload.descripcion === "Envase 30 ml");
  const so = await salidasOa(oaId);
  check("Un único movimiento OA interno, vinculado al ID del material", so.length === 1 && so[0].payload.materialId === (await matOf("ZZOA-ENV-001")).id && Number(so[0].payload.cantidad) === 1200);
  const d2 = await env.page.request.post(`/api/v1/orders/${oaId}/deliver`, { data: { confirm: true, allowIncomplete: true } });
  await env.page.reload();
  check("Reintento / recarga: sin doble descuento", (await stockOf("ZZOA-ENV-001")) === 3800 && (await salidasOa(oaId)).length === 1, String(d2.status()));

  // ===== Guardados simultáneos =====
  const oaC = await createOa(env.page, [{ codigo: "ZZOA-ENV-002", usados: "50" }]);
  const dd = await Promise.all([1, 2, 3].map(() => env.page.request.post(`/api/v1/orders/${oaC}/deliver`, { data: { confirm: true, allowIncomplete: true, allowNegativeMeStock: true } })));
  await waitDb(async () => (await stockOf("ZZOA-ENV-002")) === 650);
  check("Entregas simultáneas de la misma OA: se descuenta una sola vez (700 → 650)", (await stockOf("ZZOA-ENV-002")) === 650 && (await salidasOa(oaC)).length === 1, dd.map((r) => r.status()).join(","));

  // ===== Código inexistente: no se crea material =====
  const oaX = await createOa(env.page, [{ codigo: "ZZOA-NO-EXISTE", usados: "5" }]);
  const dx = await env.page.request.post(`/api/v1/orders/${oaX}/deliver`, { data: { confirm: true, allowIncomplete: true, allowNegativeMeStock: true } });
  check("Código inexistente: error claro (400) y no se crea ningún material", dx.status() === 400 && /no existe en Inventario ME/.test(await dx.text()) && (await mats()).length === n0 && !(await matOf("ZZOA-NO-EXISTE")), `${dx.status()}`);

  // ===== Stock insuficiente: nunca negativo, la OA conserva su contenido y NO queda entregada =====
  const stBefore = await stockOf("ZZOA-ENV-002");
  const oaS = await createOa(env.page, [{ codigo: "ZZOA-ENV-002", usados: String(stBefore + 100) }]);
  const ds = await env.page.request.post(`/api/v1/orders/${oaS}/deliver`, { data: { confirm: true, allowIncomplete: true, allowNegativeMeStock: true, negativeMeStockReason: "forzar" } });
  const dsText = await ds.text();
  const rowS = await oaRow(oaS);
  check("OA con stock insuficiente (aun con «permitir negativo»): rechazada con código, disponible y faltante", !ds.ok() && /ZZOA-ENV-002/.test(dsText) && new RegExp(`disponible ${stBefore}`).test(dsText) && /faltan 100/.test(dsText), `${ds.status()} ${dsText.slice(0, 160)}`);
  check("La OA NO queda entregada, conserva lo cargado y el stock no cambió (nunca negativo)", rowS.status !== "COMPLETA" && rowS.status !== "COMPLETA_CON_PENDIENTES" && rowS.form_data.materials[0].usados === String(stBefore + 100) && (await stockOf("ZZOA-ENV-002")) === stBefore && (await salidasOa(oaS)).length === 0, String(rowS.status));
  // Exacto: consume todo y deja exactamente 0
  const oaE = await createOa(env.page, [{ codigo: "ZZOA-ENV-002", usados: String(stBefore) }]);
  const de = await env.page.request.post(`/api/v1/orders/${oaE}/deliver`, { data: { confirm: true, allowIncomplete: true } });
  check("Consumir todo el stock deja exactamente 0", de.ok() && (await waitDb(async () => (await stockOf("ZZOA-ENV-002")) === 0)), String(de.status()));
  // Con 0 unidades ya no se puede entregar otra
  const oaZ = await createOa(env.page, [{ codigo: "ZZOA-ENV-002", usados: "1" }]);
  const dz = await env.page.request.post(`/api/v1/orders/${oaZ}/deliver`, { data: { confirm: true, allowIncomplete: true } });
  check("Con 0 unidades no hay nuevo egreso", !dz.ok() && (await stockOf("ZZOA-ENV-002")) === 0 && (await salidasOa(oaZ)).length === 0, String(dz.status()));

  // ===== Anular: devuelve =====
  const pr = await openAs(E2E_USERS.produccion);
  const an = await pr.page.request.post(`/api/v1/orders/${oaId}/annul`, { data: { reason: "Anulada por prueba E2E" } });
  check("Anular la OA devuelve el consumo (3.800 → 5.000) con trazabilidad", an.ok() && (await waitDb(async () => (await stockOf("ZZOA-ENV-001")) === 5000)) && (await mats()).length === n0, String(an.status()));
} catch (e) {
  console.error(e);
  check("Ejecución sin errores inesperados", false, String(e).slice(0, 300));
} finally {
  await cleanup().catch(() => undefined);
  await browser.close();
  await pool.end();
}
const bad = results.filter((r) => !r.ok);
console.log(`\n${results.length - bad.length}/${results.length} OK`);
process.exit(bad.length ? 1 : 0);
