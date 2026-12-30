// E2E (build de producción, base DESCARTABLE): edición libre del Inventario ME (alta directa, ajuste manual = stock final, ubicaciones, filas incompletas,
// pegado masivo, concurrencia con ingresos y OA) en Depósito y Depósito General. Cantidades y movimientos verificados directo en PostgreSQL.
import { createRequire } from "node:module";
import { chromium } from "playwright";
import { assertE2eEnvironment, assertMarkedDatabase } from "./e2e-safety.mjs";
import { E2E_PASSWORD, E2E_USERS } from "./e2e-fixtures.mjs";

const require = createRequire(import.meta.url);
const { Pool, neonConfig } = require("@neondatabase/serverless");
neonConfig.webSocketConstructor = require("ws");
assertE2eEnvironment();
const BASE = process.env.GENUS_E2E_BASE_URL ?? "http://localhost:3280";
const results = [];
const check = (name, ok, extra = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${extra ? " — " + extra : ""}`);
};
const pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
const q = async (t, p = []) => (await pool.query(t, p)).rows;
await assertMarkedDatabase(q);
const browser = await chromium.launch({ executablePath: process.env.GENUS_E2E_CHROMIUM_PATH || undefined });
const CLI = "E2E EDI CLIENTE";
const PRODUCT = "CREMA EDI E2E";

async function openAs(user) {
  const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  await page.goto("/login");
  await page.locator('input[type="email"]').fill(user.email);
  await page.locator('input[type="password"]').fill(E2E_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 60_000 });
  return { ctx, page };
}
const nav = (page, label) => page.getByRole("button", { name: new RegExp(`^${label}$`) }).or(page.getByRole("link", { name: new RegExp(`^${label}$`) })).first().click({ timeout: 120_000 });
const waitFor = async (fn, timeout = 25_000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
};
// Stock = ingresos − salidas que descuentan (OA no revertidas) + ajustes, calculado directo en PostgreSQL.
async function stockDb(code) {
  const ing = Number((await q(`select coalesce(sum((payload->>'total')::numeric),0) s from inv_me_ingresos where payload->>'codigo' = $1 and coalesce((payload->>'anulado')::boolean,false)=false`, [code]))[0].s);
  const aj = Number((await q(`select coalesce(sum((a.payload->>'diferencia')::numeric),0) s from inv_ajustes a join inv_me_materials m on m.id::text = a.payload->>'entityId' where m.payload->>'codigo' = $1`, [code]))[0].s);
  const sal = Number((await q(`select coalesce(sum(coalesce((payload->>'total')::numeric,(payload->>'cantidad')::numeric)),0) s from inv_me_salidas where payload->>'codigo' = $1 and coalesce((payload->>'reverted')::boolean,false)=false and (payload->>'origen' = 'OA' or coalesce((payload->>'descuentaStock')::boolean,false))`, [code]))[0].s);
  return ing + aj - sal;
}
const matOf = async (code) => (await q(`select id, payload from inv_me_materials where payload->>'codigo' = $1 and coalesce((payload->>'archived')::boolean,false)=false`, [code]))[0];
const ajustes = (code) => q(`select a.payload from inv_ajustes a join inv_me_materials m on m.id::text = a.payload->>'entityId' where m.payload->>'codigo' = $1 order by a.created_at`, [code]);
async function cleanup() {
  await q("delete from deposito_ingreso_ubicacion where ingreso_id in (select id::text from inv_me_ingresos where payload->>'codigo' like 'ZZED-%')");
  await q("delete from deposito_ubicacion_items where codigo like 'ZZED-%'");
  for (const r of await q("select id from operational_orders where product = $1", [PRODUCT])) {
    await q("delete from inv_me_salidas where payload->>'oaId' = $1", [r.id]);
    await q("delete from order_audit_events where order_id = $1", [r.id]);
    await q("delete from order_versions where order_id = $1", [r.id]);
  }
  await q("delete from operational_orders where product = $1", [PRODUCT]);
  await q("delete from inv_ajustes where payload->>'entityId' in (select id::text from inv_me_materials where payload->>'codigo' like 'ZZED-%')");
  for (const t of ["inv_me_ingresos", "inv_me_salidas", "inv_me_materials"]) await q(`delete from ${t} where payload->>'codigo' like 'ZZED-%'`);
  await q("delete from inv_sheet_drafts where resource = 'me_inventario' and values::text like '%ZZED-%'");
}

try {
  await cleanup();
  const dep = await openAs(E2E_USERS.deposito);
  const dg = await openAs(E2E_USERS.materiaPrima);
  const env = await openAs(E2E_USERS.envasado);
  const post = (page, resource, action, payload) => page.request.post("/api/v1/inventory", { data: { resource, action, payload } });
  const list = async (page) => (await (await page.request.get("/api/v1/inventory?resource=me_inventario")).json()).data;
  const rowOf = async (page, code) => (await list(page)).find((r) => r.codigo === code);
  const adjust = (page, matId, field, value, version, expected) => page.request.patch("/api/v1/inventory/cells", { data: { resource: "me_inventario", changes: [{ id: matId, field, value, expectedVersion: version, expectedValue: expected ?? "" }] } });
  const cur = async (code) => { const m = await matOf(code); return { id: m.id, ver: m.payload.updatedAt }; };
  const mapAt = async (page, code) => (await (await page.request.get("/api/v1/ubicaciones?view=map")).json()).map.locations.find((l) => l.code === code);

  // 1) Alta directa con stock inicial (Depósito): ajuste auditado, SIN ingreso ficticio.
  const id1 = crypto.randomUUID();
  let r = await post(dep.page, "me_stock", "create", { id: id1, codigo: "ZZED-001", descripcion: "Envase 30 ml", cliente: CLI, ubicacion: " b02 ", stockInicial: 5000 });
  check("Alta directa en Inventario ME con stock 5000", r.ok(), String(r.status()));
  check("Stock 5000 en PostgreSQL, sin ingresos ficticios", (await stockDb("ZZED-001")) === 5000 && Number((await q("select count(*)::int n from inv_me_ingresos where payload->>'codigo' = 'ZZED-001'"))[0].n) === 0);
  const aj1 = await ajustes("ZZED-001");
  check("Ajuste auditado: anterior 0, nueva 5000, diferencia +5000, usuario", aj1.length === 1 && aj1[0].payload.cantidadAnterior === 0 && aj1[0].payload.cantidadNueva === 5000 && aj1[0].payload.diferencia === 5000 && aj1[0].payload.actor === E2E_USERS.deposito.email, JSON.stringify(aj1.map((a) => a.payload)));
  check("Sin salidas ni ingresos ficticios generados", Number((await q("select count(*)::int n from inv_me_salidas where payload->>'codigo' = 'ZZED-001'"))[0].n) === 0);
  check("Ubicación B02 escrita en Inventario ME aparece en el mapa con cantidad 5000", await waitFor(async () => (await mapAt(dep.page, "B02"))?.items?.some((i) => i.codigo === "ZZED-001" && Number(i.quantity) === 5000)));

  // 2) Edición positiva y negativa (final deseado, no suma)
  let c = await cur("ZZED-001");
  r = await adjust(dep.page, c.id, "stockTotal", "7000", c.ver, "5000");
  check("Escribir 7000 deja stock final 7000 (ajuste +2000)", r.ok() && (await stockDb("ZZED-001")) === 7000 && (await ajustes("ZZED-001")).at(-1).payload.diferencia === 2000, String(r.status()));
  check("El mapa refleja 7000 en B02 (única posición), sin duplicar", await waitFor(async () => { const l = await mapAt(dep.page, "B02"); const it = l?.items?.filter((i) => i.codigo === "ZZED-001") ?? []; return it.length === 1 && Number(it[0].quantity) === 7000; }));
  c = await cur("ZZED-001");
  r = await adjust(dep.page, c.id, "stockTotal", "6000", c.ver, "7000");
  check("Escribir 6000 deja stock 6000 (ajuste −1000)", r.ok() && (await stockDb("ZZED-001")) === 6000 && (await ajustes("ZZED-001")).at(-1).payload.diferencia === -1000);
  check("El mapa baja a 6000", await waitFor(async () => Number((await mapAt(dep.page, "B02"))?.items?.find((i) => i.codigo === "ZZED-001")?.quantity) === 6000));
  c = await cur("ZZED-001");
  r = await adjust(dep.page, c.id, "stockTotal", "-5", c.ver, "6000");
  check("Cantidad negativa rechazada y stock intacto", !r.ok() && (await stockDb("ZZED-001")) === 6000, String(r.status()));
  const nAj = (await ajustes("ZZED-001")).length;
  c = await cur("ZZED-001");
  r = await adjust(dep.page, c.id, "stockTotal", "6000", c.ver, "6000");
  check("Reescribir el mismo valor no genera ajuste", r.ok() && (await ajustes("ZZED-001")).length === nAj);

  // 3) Stock cero, filas con datos incompletos y sin duplicar código
  r = await post(dep.page, "me_stock", "create", { id: crypto.randomUUID(), codigo: "ZZED-ZERO", cliente: CLI });
  const z = await matOf("ZZED-ZERO");
  check("Alta con stock 0 y sin descripción (toma el código)", r.ok() && z?.payload.descripcion === "ZZED-ZERO" && (await stockDb("ZZED-ZERO")) === 0 && (await ajustes("ZZED-ZERO")).length === 0);
  r = await post(dep.page, "me_stock", "create", { id: crypto.randomUUID(), codigo: " zzed-001 ", descripcion: "otro", stockInicial: 10 });
  check("No duplica un código existente (mayúsculas/espacios) ni suma stock", !r.ok() && (await stockDb("ZZED-001")) === 6000 && Number((await q("select count(*)::int n from inv_me_materials where upper(payload->>'codigo') = 'ZZED-001' and coalesce((payload->>'archived')::boolean,false)=false"))[0].n) === 1, String(r.status()));
  r = await post(dep.page, "me_stock", "create", { id: crypto.randomUUID(), codigo: "ZZED-NEG", stockInicial: -3 });
  check("Alta con cantidad negativa rechazada", !r.ok() && !(await matOf("ZZED-NEG")));

  // 4) Filas incompletas persistentes (borradores en PostgreSQL) y pegado masivo
  const dId = crypto.randomUUID();
  const sv = await dep.page.request.post("/api/v1/inventory/drafts", { data: { op: "save", resource: "me_inventario", items: [{ id: dId, set: { "INSUMO": "Solo descripción ZZED-" }, expected: {} }] } });
  const lst = async (page) => (await (await page.request.get("/api/v1/inventory/drafts?resource=me_inventario")).json()).drafts ?? [];
  check("Fila incompleta (sin código) se guarda y ambos perfiles la ven", sv.ok() && (await lst(dep.page)).some((d) => d.id === dId) && (await lst(dg.page)).some((d) => d.id === dId));
  const lines = Array.from({ length: 12 }, (_, i) => ({ id: crypto.randomUUID(), values: { "CÓDIGO": `ZZED-P${String(i + 1).padStart(2, "0")}`, "INSUMO": `Pegado ${i + 1}`, "CANTIDAD TOTAL": String((i + 1) * 100) } }));
  const imp = await dep.page.request.post("/api/v1/inventory/drafts", { data: { op: "import", resource: "me_inventario", items: lines } });
  check("Pegado masivo de 12 filas: todas quedan como filas persistentes", imp.ok() && (await lst(dep.page)).filter((d) => /^ZZED-P/.test(d.values["CÓDIGO"] ?? "")).length === 12);
  // cada fila completa se confirma creando el material con su stock (como hace la grilla al completarse)
  let created = 0;
  for (const l of lines) {
    const cl = await dep.page.request.post("/api/v1/inventory/drafts", { data: { op: "claim", resource: "me_inventario", id: l.id } });
    if (!cl.ok()) continue;
    const cr = await post(dep.page, "me_stock", "create", { id: l.id, codigo: l.values["CÓDIGO"], descripcion: l.values["INSUMO"], stockInicial: Number(l.values["CANTIDAD TOTAL"]) });
    if (cr.ok()) { await dep.page.request.post("/api/v1/inventory/drafts", { data: { op: "finish", resource: "me_inventario", id: l.id } }); created++; }
  }
  const sums = await Promise.all(lines.map((l, i) => stockDb(l.values["CÓDIGO"]).then((s) => s === (i + 1) * 100)));
  check("Las 12 filas pegadas crean 12 materiales con su stock exacto", created === 12 && sums.every(Boolean));
  check("La fila incompleta sigue ahí (no desaparece)", (await lst(dep.page)).some((d) => d.id === dId));

  // 5) Ambos perfiles ven y editan lo mismo; persiste tras recargar
  for (const [name, who] of [["Depósito", dep], ["Depósito General", dg]]) {
    const row = await rowOf(who.page, "ZZED-001");
    check(`${name}: ve el material con 6000 en B02`, row?.cantidadTotal === 6000 && row?.ubicacion === "B02", JSON.stringify(row));
  }
  c = await cur("ZZED-001");
  r = await adjust(dg.page, c.id, "stockTotal", "6500", c.ver, "6000");
  check("Depósito General edita el stock a 6500", r.ok() && (await stockDb("ZZED-001")) === 6500);
  const fresh = await openAs(E2E_USERS.deposito);
  check("Tras recargar (sesión nueva) el stock sigue en 6500", (await rowOf(fresh.page, "ZZED-001"))?.cantidadTotal === 6500);
  await fresh.page.goto("/");
  await nav(fresh.page, "Inventario ME");
  const seeIn = async (pg) => { await pg.getByPlaceholder(/Buscar por cliente/).fill("ZZED-001"); const txt = () => pg.evaluate(() => document.body.innerText + " " + [...document.querySelectorAll("input")].map((i) => i.value).join(" ")); return waitFor(async () => { const t = await txt(); return /ZZED-001/.test(t) && /6\.?500/.test(t); }, 60_000); };
  check("La pantalla Inventario ME de Depósito muestra el material con 6.500", await seeIn(fresh.page));
  const dgPage = await openAs(E2E_USERS.materiaPrima);
  await dgPage.page.goto("/");
  await nav(dgPage.page, "Inventario ME");
  check("Depósito General ve la misma pantalla con el material y 6.500", await seeIn(dgPage.page));

  // 6) Compatibilidad con la automatización: ingreso, egreso manual y OA sobre el mismo material; el ajuste manual no se pisa
  const ing = await post(dep.page, "me_ingresos", "upsert", { id: crypto.randomUUID(), fecha: "2026-11-06", proveedor: "Prov", cliente: CLI, remitoNro: "ZED-R1", codigo: "ZZED-001", descripcionInsumo: "Envase 30 ml", bultos: 1, cantidad: 500 });
  check("Ingreso automático suma sobre el ajuste manual (6500 + 500 = 7000)", ing.ok() && (await stockDb("ZZED-001")) === 7000 && (await rowOf(dep.page, "ZZED-001")).cantidadTotal === 7000);
  const eg = await post(dep.page, "me_salidas", "upsert", { codigo: "ZZED-001", cantidad: 1000, bultos: 1, cliente: CLI, descripcion: "Envase 30 ml", descuentaStock: true, motivoSalida: "DESCARTE" });
  check("Egreso manual descuenta (7000 − 1000 = 6000)", eg.ok() && (await stockDb("ZZED-001")) === 6000);
  const oaRes = await env.page.request.post("/api/v1/orders", { data: { type: "OA", fromScratch: true, product: PRODUCT, code: "PT-ED", client: CLI, lot: "L-ED", assignedSector: "ENVASADO_MASIVO" } });
  const oa = (await oaRes.json()).order;
  const fd = oa.formData;
  fd.materials = [{ id: "ln1", nro: 1, codigo: "ZZED-001", nombreInsumo: "Envase 30 ml", recibidos: "", desechados: "", usados: "1200", fecha: "", responsable: "", materialId: id1, cliente: CLI, unidad: "u" }];
  await env.page.request.patch(`/api/v1/orders/${oa.id}`, { data: { expectedVersion: oa.version, formData: fd } });
  const dv = await env.page.request.post(`/api/v1/orders/${oa.id}/deliver`, { data: { confirm: true, allowIncomplete: true } });
  check("Consumo de OA descuenta (6000 − 1200 = 4800) sobre el mismo material", dv.ok() && (await waitFor(async () => (await stockDb("ZZED-001")) === 4800)), String(dv.status()));
  check("El ajuste manual sigue registrado y la fila sigue única", (await ajustes("ZZED-001")).some((a) => a.payload.cantidadNueva === 6500) && Number((await q("select count(*)::int n from inv_me_materials where payload->>'codigo' = 'ZZED-001'"))[0].n) === 1);
  check("El mapa quedó consistente con el stock real (nunca más que 4800)", await waitFor(async () => { const l = await mapAt(dep.page, "B02"); const it = l?.items?.filter((i) => i.codigo === "ZZED-001") ?? []; return it.length === 1 && Number(it[0].quantity) <= 4800; }));

  // 7) Concurrencia: dos ajustes manuales simultáneos + un ingreso + un egreso; nada negativo, nada duplicado
  const base = await stockDb("ZZED-001");
  c = await cur("ZZED-001");
  const ops = await Promise.all([
    adjust(dep.page, c.id, "stockTotal", "9000", c.ver, String(base)),
    adjust(dg.page, c.id, "stockTotal", "2000", c.ver, String(base)),
    post(dep.page, "me_ingresos", "upsert", { id: crypto.randomUUID(), fecha: "2026-11-07", proveedor: "Prov", cliente: CLI, remitoNro: "ZED-R2", codigo: "ZZED-001", descripcionInsumo: "Envase 30 ml", bultos: 1, cantidad: 100 }),
    post(dg.page, "me_salidas", "upsert", { codigo: "ZZED-001", cantidad: 50, bultos: 1, cliente: CLI, descripcion: "Envase 30 ml", descuentaStock: true, motivoSalida: "DESCARTE" }),
  ]);
  const st = await stockDb("ZZED-001");
  check("Operaciones simultáneas: stock final coherente con el libro mayor y nunca negativo", st >= 0 && ops.filter((o) => o.ok()).length >= 2, `stock=${st} estados=${ops.map((o) => o.status())}`);
  check("Ninguna operación simultánea termina en error 500 (sin interbloqueos)", ops.every((o) => o.status() < 500) && ops.every((o) => [200, 409, 422].includes(o.status())), ops.map((o) => o.status()).join(","));
  const rowsC = Number((await q("select count(*)::int n from inv_me_materials where payload->>'codigo' = 'ZZED-001' and coalesce((payload->>'archived')::boolean,false)=false"))[0].n);
  check("Sin duplicar el material tras la concurrencia", rowsC === 1);
  // Un ingreso que la pantalla todavía no mostraba no se pisa en silencio; con el número actual a la vista, gana lo que se escribe.
  await post(dg.page, "me_ingresos", "upsert", { id: crypto.randomUUID(), fecha: "2026-11-08", proveedor: "Prov", cliente: CLI, remitoNro: "ZED-R3", codigo: "ZZED-001", descripcionInsumo: "Envase 30 ml", bultos: 1, cantidad: 70 });
  const antes = await stockDb("ZZED-001");
  const viejo = await adjust(dep.page, (await cur("ZZED-001")).id, "stockTotal", "1000", c.ver, String(antes - 70));
  check("Escribir sobre un número anterior a un ingreso nuevo no lo borra (409, stock intacto)", viejo.status() === 409 && (await stockDb("ZZED-001")) === antes, String(viejo.status()));
  const dis = await adjust(dep.page, (await cur("ZZED-001")).id, "stockTotal", "1000", c.ver, String(antes));
  check("Con el número actual a la vista se guarda el stock final escrito", dis.ok() && (await stockDb("ZZED-001")) === 1000, String(dis.status()));
  const otra = await adjust(dep.page, (await cur("ZZED-001")).id, "stockTotal", "900", c.ver, String(antes));
  check("Escribir dos veces seguidas no da un conflicto falso (entre ajustes gana el último)", otra.ok() && (await stockDb("ZZED-001")) === 900, String(otra.status()));

  // 8) Ubicaciones directas en Inventario: crear, mover, y borrar fila conserva movimientos
  const id2 = crypto.randomUUID();
  await post(dep.page, "me_stock", "create", { id: id2, codigo: "ZZED-LOC", descripcion: "Tapa", cliente: CLI, ubicacion: "C03", stockInicial: 300 });
  check("Material nuevo con C03 aparece en C03 del mapa (300)", await waitFor(async () => (await mapAt(dep.page, "C03"))?.items?.some((i) => i.codigo === "ZZED-LOC" && Number(i.quantity) === 300)));
  c = await cur("ZZED-LOC");
  const mv = await adjust(dep.page, c.id, "ubicacion", "C04", c.ver, "C03"); // la UI real envía el valor previo (C03): la guarda de celda desactualizada rechaza expectedValue vacío sobre una celda con valor
  check("Mover de C03 a C04 con el valor previo correcto se acepta (sin falso conflicto)", mv.ok(), String(mv.status()));
  check("Cambiar la ubicación a C04 lo mueve sin duplicar", await waitFor(async () => !(await mapAt(dep.page, "C03"))?.items?.some((i) => i.codigo === "ZZED-LOC") && (await mapAt(dep.page, "C04"))?.items?.some((i) => i.codigo === "ZZED-LOC" && Number(i.quantity) === 300)));
  const delRes = await dep.page.request.post("/api/v1/inventory", { data: { resource: "me_stock", action: "delete", id: id2, reason: "prueba" } });
  const ajAfter = await ajustes("ZZED-LOC");
  check("Eliminar la fila archiva el material y conserva sus ajustes", delRes.ok() && ajAfter.length >= 1 && (await q("select 1 from inv_me_materials where id = $1", [id2])).length === 1);
  check("Eliminada la fila, el mapa no conserva cantidades ficticias", await waitFor(async () => !(await mapAt(dep.page, "C04"))?.items?.some((i) => i.codigo === "ZZED-LOC")));
} catch (e) {
  console.error(e);
  check("Ejecución sin errores inesperados", false, String(e).slice(0, 300));
} finally {
  await cleanup().catch((e) => console.error("cleanup", e.message));
  await browser.close();
  await pool.end();
  const bad = results.filter((r) => !r.ok);
  console.log(`\n${results.length - bad.length}/${results.length} OK`);
  process.exit(bad.length ? 1 : 0);
}
