// E2E (Chromium real + API autenticada, base DESCARTABLE): ESTADOS PRODUCTIVOS — «asignar NO es entregar».
// El estado de GENUS OS y del Portal de Clientes sale SOLO de entregas reales entre sectores:
//   Elaboración → Envasado (EN ENVASADO) · último sector entrega final (LISTO PARA ENTREGAR) · entrega efectiva al cliente (ENTREGADO).
// Cubre las pruebas 1-11 del pedido, con usuarios ADMINISTRACION y PRODUCCION para las validaciones administrativas, y la vista del cliente en
// Chromium (escritorio y móvil). Ver run-estados-productivos-e2e-local.sh y docs/estados-productivos-auditoria.md.
import { mkdirSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { chromium } from "playwright";
import { assertE2eEnvironment, assertMarkedDatabase } from "./e2e-safety.mjs";
import { E2E_PASSWORD, E2E_USERS } from "./e2e-fixtures.mjs";

const require = createRequire(import.meta.url);
const { Pool, neonConfig } = require("@neondatabase/serverless");
neonConfig.webSocketConstructor = require("ws");

assertE2eEnvironment();
const BASE = process.env.GENUS_E2E_BASE_URL ?? "http://localhost:3280";
const OUT = process.env.OUT ?? "/tmp/estados-productivos-e2e";
mkdirSync(OUT, { recursive: true });
const RUN = Math.random().toString(36).slice(2, 7).toUpperCase();
const NAME = `E2E ESTADOS ${RUN}`;
const results = [];
const check = (name, ok, extra = "") => {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${extra ? " — " + extra : ""}`);
};
const pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
const q = async (text, params = []) => (await pool.query(text, params)).rows;
await assertMarkedDatabase(q);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launch({ executablePath: process.env.GENUS_E2E_CHROMIUM_PATH || undefined });
const json = async (res) => res.json().catch(() => ({}));
// El PATCH de pedidos exige la versión (control optimista): se lee del listado de Producción.
const versionOf = async (page, id) => (await json(await page.request.get("/api/v1/production-pedidos"))).items?.find((i) => i.id === id)?.updatedAt;

async function openAs(user, viewport = { width: 1440, height: 900 }) {
  const ctx = await browser.newContext({ baseURL: BASE, viewport });
  const page = await ctx.newPage();
  await page.goto("/login");
  await page.locator('input[type="email"]').fill(user.email);
  await page.locator('input[type="password"]').fill(E2E_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 60_000 });
  return { ctx, page, user };
}
const post = (u, url, data) => u.page.request.post(url, { data });
const live = (u, data) => post(u, "/api/v1/live-sync/operations", data);
// Desde #279 «en elaboración» exige que llegó la fecha programada: las asignaciones de Elaboración usan una fecha PASADA.
const DAY = "2020-06-06";
const FUTURE_DAY = "2039-06-06";

try {
  const produccion = await openAs(E2E_USERS.produccion);
  const administracion = await openAs(E2E_USERS.administracion);
  const elab = await openAs(E2E_USERS.elaboracion);
  const masivo = await openAs(E2E_USERS.envasado);
  const cod = await openAs(E2E_USERS.codificado);

  // ───────── Cliente del portal + usuario + piloto de avisos (lo habilita ADMINISTRACION) ─────────
  const padmin = async (u, action, data) => json(await post(u, "/api/v1/portal-admin", { action, ...data }));
  const created = await padmin(produccion, "create_client", { displayName: NAME, aliases: [NAME] });
  const user = await padmin(produccion, "create_user", { clientId: created.id, username: `cli-${RUN.toLowerCase()}` });
  await q("update portal_users set must_change_password = false where id = $1::uuid", [user.id]);
  const pilot = await post(administracion, "/api/v1/portal-admin", { action: "push_pilot", clientId: created.id, enabled: true });
  check("ADMINISTRACION habilita el piloto de avisos del cliente (validación administrativa)", pilot.ok());
  const noPerm = await post(masivo, "/api/v1/portal-admin", { action: "push_pilot", clientId: created.id, enabled: true });
  check("Envasado NO puede administrar el piloto (403)", noPerm.status() === 403);

  // ───────── Helpers de dominio ─────────
  const newPedido = async (op, producto, qty = 500) => String((await q("insert into production_pedidos (op, cliente, producto, q, portal_client_id, created_by, created_by_sector) values ($1,$2,$3,$4,$5::uuid,'E2E','PRODUCCION') returning id::text as id", [op, NAME, producto, qty, created.id]))[0].id);
  const assign = async (u, data) => {
    const res = await post(u, "/api/v1/work-assignments", { unit: "un.", plannedDate: DAY, plannedDateTo: DAY, idempotencyKey: randomUUID(), client: NAME, ...data });
    const body = await json(res);
    if (!res.ok()) throw new Error(`asignar ${data.sector}: ${res.status()} ${JSON.stringify(body)}`);
    return body.item ?? body.workItem;
  };
  const estado = async (pedidoId) => (await q("select estado from production_pedidos where id = $1::uuid", [pedidoId]))[0].estado ?? "∅";
  const events = async (op) => (await q("select event_type, title, body from portal_push_outbox where client_id = $1::uuid and order_ref = $2 order by created_at", [created.id, op]));
  const types = async (op) => (await events(op)).map((e) => e.event_type);
  /** Espera (hasta 25 s) a que el aviso inmediato o el cron registre el evento esperado. */
  async function waitTypes(op, expected) {
    for (let i = 0; i < 50; i++) {
      await runCron();
      if (JSON.stringify(await types(op)) === JSON.stringify(expected)) return true;
      await sleep(500);
    }
    return false;
  }
  /** Comprueba que NO se agregó ningún aviso (espera unos segundos con el cron corriendo). */
  async function stillTypes(op, expected, ms = 4000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      await runCron();
      await sleep(700);
    }
    return JSON.stringify(await types(op)) === JSON.stringify(expected);
  }
  const cronReq = await (await import("playwright")).request.newContext({ baseURL: BASE });
  const runCron = () => cronReq.get("/api/cron/portal-push", { headers: { authorization: "Bearer e2e-cron-secret" } }).catch(() => undefined);

  // ───────── Vista del cliente en Chromium ─────────
  const dctx = await browser.newContext({ baseURL: BASE, viewport: { width: 1440, height: 900 } });
  const d = await dctx.newPage();
  await d.goto("/entregas");
  await d.getByLabel("Usuario").fill(user.username);
  await d.getByLabel("Contraseña").fill(user.temporaryPassword);
  await d.getByRole("button", { name: "Ingresar" }).click();
  await d.getByTestId("welcome").waitFor({ timeout: 20000 });
  const pill = async (producto) => {
    await d.reload();
    await d.getByTestId("welcome").waitFor({ timeout: 20000 });
    let card = d.getByTestId("product-card").filter({ hasText: producto });
    // Un pedido ENTREGADO vive en su pestaña «Entregados».
    if ((await card.count()) === 0 && (await d.getByTestId("tab-entregados").count()) > 0) await d.getByTestId("tab-entregados").click();
    card = d.getByTestId("product-card").filter({ hasText: producto });
    if ((await card.count()) === 0) return null;
    return (await card.first().locator("xpath=ancestor::*[@data-testid='order'][1]").getByTestId("order-status").innerText()).trim();
  };

  // ═════════════ CIRCUITO A (sin Codificado) ═════════════
  const OP_A = `OP-EP-${RUN}-A`;
  const PROD_A = `SHAMPOO EP ${RUN}`;
  const pedA = await newPedido(OP_A, PROD_A, 500);
  const elabA = await assign(produccion, { sector: "ELABORACION", branchOwner: "Cristian", product: PROD_A, plannedQuantity: "500", unit: "kg", productionPedidoId: pedA });
  check("asignar a Elaboración: GENUS OS EN_ELABORACION y Portal «En elaboración»", (await estado(pedA)) === "EN_ELABORACION" && (await pill(PROD_A)) === "En elaboración");
  // #279: con fecha FUTURA el mismo trabajo queda «Pedido programado» (no «En elaboración»); recién al llegar la fecha pasa.
  const OP_F = `OP-EP-${RUN}-F`;
  const PROD_F = `CREMA EP ${RUN}`;
  const pedF = await newPedido(OP_F, PROD_F, 300);
  await assign(produccion, { sector: "ELABORACION", branchOwner: "Cristian", product: PROD_F, plannedQuantity: "300", unit: "kg", productionPedidoId: pedF, plannedDate: FUTURE_DAY, plannedDateTo: FUTURE_DAY });
  check("fecha futura: Elaboración asignada queda «Pedido programado» en el Portal", (await pill(PROD_F)) === "Pedido programado");
  await q("update work_items set planned_date = '2020-06-06' where production_pedido_id = $1::uuid", [pedF]);
  check("… y al llegar la fecha programada pasa a «En elaboración»", (await pill(PROD_F)) === "En elaboración");
  await waitTypes(OP_A, ["RECIBIDO", "ELABORACION"]).catch(() => undefined);
  const base = await types(OP_A);

  // 1) Asignar (y reprogramar) a Envasado SIN la entrega de Elaboración → no cambia nada
  const envA = await assign(produccion, { sector: "ENVASADO_MASIVO", line: "Línea 1", product: PROD_A, plannedQuantity: "500", productionPedidoId: pedA });
  await q("update work_items set planned_date = '2020-07-01' where production_pedido_id = $1::uuid", [pedA]);
  check("1 · asignar/reprogramar Envasado SIN entrega de Elaboración: GENUS OS no avanza", (await estado(pedA)) === "EN_ELABORACION");
  check("1 · … y el Portal sigue «En elaboración»", (await pill(PROD_A)) === "En elaboración");
  check("1 · … sin ninguna notificación nueva (asignar/reprogramar no avisa)", await stillTypes(OP_A, base));
  check("1 · … y el trabajo asignado sigue en la tabla de planificación de Envasado", (await q("select 1 from work_items where id = $1::uuid and sector = 'ENVASADO_MASIVO' and deleted_at is null", [envA.id])).length === 1);
  await d.screenshot({ path: `${OUT}/01-asignado-sin-entrega.png`, fullPage: true });

  // 2) Elaboración ENTREGA a Envasado
  const h1 = await post(elab, `/api/v1/work-items/${elabA.id}/envasado`, { destination: "ENVASADO_MASIVO", producedQuantity: "500", idempotencyKey: randomUUID() });
  check("2 · Elaboración registra la entrega a Envasado", h1.ok(), String(h1.status()));
  check("2 · GENUS OS pasa a EN_ENVASADO", (await estado(pedA)) === "EN_ENVASADO");
  check("2 · el Portal pasa a «En envasado»", (await pill(PROD_A)) === "En envasado");
  check("2 · se genera UNA notificación con el texto exacto (3 días hábiles)", await waitTypes(OP_A, [...base, "ENVASADO"]));
  const evEnv = (await events(OP_A)).find((e) => e.event_type === "ENVASADO");
  check("2 · «¡Tu pedido está en envasado!» · «…aproximadamente 3 días hábiles.»", evEnv?.title === "¡Tu pedido está en envasado!" && evEnv?.body === "Estimamos que estará listo para entregar en aproximadamente 3 días hábiles.");
  await d.screenshot({ path: `${OUT}/02-en-envasado.png`, fullPage: true });
  const envAId = String((await q("select id::text as id from work_items where production_pedido_id = $1::uuid and sector = 'ENVASADO_MASIVO' and deleted_at is null", [pedA]))[0].id);

  // 7) Entrega PARCIAL del último sector
  const completion = { finishedQty: "500", packingGroups: [{ cajas: 5, unidadesPorCaja: 100 }], packagingTotalUnits: 500 };
  const deliver = (qty) => live(masivo, { action: "deliver_work", workItemId: `native:${envAId}`, actorSectorId: "ENVASADO_MASIVO", idempotencyKey: randomUUID(), ...(qty ? { deliverQuantity: qty } : {}), sourceSector: "ENVASADO_MASIVO", actualDeliveredAt: new Date().toISOString(), completion });
  const p1 = await deliver(200);
  check("7 · entrega parcial del último sector (200 de 500)", p1.ok(), String(p1.status()) + JSON.stringify(await json(p1)).slice(0, 120));
  check("7 · el pedido NO está listo: GENUS OS sigue EN_ENVASADO y el Portal «En envasado» con 200 disponibles y 300 pendientes de fabricación (solicitado - finalizado)", (await estado(pedA)) === "EN_ENVASADO" && (await pill(PROD_A)) === "En envasado");
  const ov = await json(await dctx.request.get("/entregas/api/overview"));
  const pa = ov.products?.find((p) => p.product === PROD_A);
  check("7 · cantidades conservadas (disponible 200, pendiente de fabricación 300)", pa?.quantities?.available === 200 && pa?.quantities?.pending === 300 && ov.orders?.find((o) => o.orderRef === OP_A)?.todoListo === false);
  check("7 · sin aviso de «listo» por la parcial", await stillTypes(OP_A, [...base, "ENVASADO"], 3000));

  // 6) Envasado registra la ENTREGA FINAL (sin Codificado) → LISTO
  const p2 = await deliver(null);
  check("6 · Envasado registra la entrega final del saldo", p2.ok(), String(p2.status()));
  check("6 · GENUS OS pasa a LISTO_PARA_ENTREGAR", (await estado(pedA)) === "LISTO_PARA_ENTREGAR");
  check("6 · el Portal pasa a «Listo para entregar» (NO entregado)", (await pill(PROD_A)) === "Listo para entregar");
  check("6 · notificación exacta «¡TU PEDIDO ESTÁ LISTO! 🎉»", await waitTypes(OP_A, [...base, "ENVASADO", "LISTO"]));
  const evListo = (await events(OP_A)).find((e) => e.event_type === "LISTO");
  check("6 · … «Finalizamos la producción de tu pedido. Ya podemos coordinar su entrega.»", evListo?.title === "¡TU PEDIDO ESTÁ LISTO! 🎉" && evListo?.body === "Finalizamos la producción de tu pedido. Ya podemos coordinar su entrega.");
  await d.screenshot({ path: `${OUT}/03-listo.png`, fullPage: true });
  check("6 · el cliente todavía no tiene «entregas» para confirmar", (await d.getByTestId("delivery-row").count()) === 0);

  // 9) Entrega efectiva al cliente (la registra PRODUCCION)
  const ent = await json(await produccion.page.request.patch(`/api/v1/production-pedidos/${pedA}`, { data: { expectedVersion: await versionOf(produccion.page, pedA), op: OP_A, cliente: NAME, producto: PROD_A, q: 500, estado: "ENTREGADO", portalClientId: created.id } }));
  check("9 · Producción registra la entrega efectiva al cliente (ENTREGADO)", (await estado(pedA)) === "ENTREGADO", JSON.stringify(ent).slice(0, 100));
  check("9 · el Portal pasa a «Entregado» y GENUS OS coincide", (await pill(PROD_A)) === "Entregado");
  check("9 · notificación «¡Tu pedido fue entregado!»", await waitTypes(OP_A, [...base, "ENVASADO", "LISTO", "ENTREGADO"]));
  const evEnt = (await events(OP_A)).find((e) => e.event_type === "ENTREGADO");
  check("9 · … «Gracias por confiar en Laboratorio Genus.»", evEnt?.title === "¡Tu pedido fue entregado!" && evEnt?.body === "Gracias por confiar en Laboratorio Genus.");
  await d.screenshot({ path: `${OUT}/04-entregado.png`, fullPage: true });

  // 11) recargar / reprogramar / cron repetido NO duplica
  const typesA = await types(OP_A);
  for (let i = 0; i < 3; i++) await d.reload();
  await q("update work_items set planned_date = '2020-08-01' where production_pedido_id = $1::uuid", [pedA]);
  await Promise.all([runCron(), runCron(), runCron()]);
  check("11 · recargar, reprogramar y repetir el cron no duplican ni generan avisos", await stillTypes(OP_A, typesA, 3000));
  check("11 · sin duplicados en el outbox", Number((await q("select count(*)::int n from (select 1 from portal_push_outbox group by client_id, order_key, event_type, product_key having count(*) > 1) d"))[0].n) === 0);

  // ═════════════ CIRCUITO B (con Codificado) ═════════════
  const OP_B = `OP-EP-${RUN}-B`;
  const PROD_B = `LOCION EP ${RUN}`;
  const pedB = await newPedido(OP_B, PROD_B, 1000);
  const elabB = await assign(produccion, { sector: "ELABORACION", branchOwner: "Cristian", product: PROD_B, plannedQuantity: "1000", unit: "kg", productionPedidoId: pedB });
  await post(elab, `/api/v1/work-items/${elabB.id}/envasado`, { destination: "ENVASADO_MASIVO", producedQuantity: "1000", idempotencyKey: randomUUID() });
  const envBId = String((await q("select id::text as id from work_items where production_pedido_id = $1::uuid and sector = 'ENVASADO_MASIVO' and deleted_at is null", [pedB]))[0].id);
  check("B · Elaboración entrega a Envasado → «En envasado»", (await pill(PROD_B)) === "En envasado" && (await estado(pedB)) === "EN_ENVASADO");
  await waitTypes(OP_B, ["RECIBIDO", "ENVASADO"]).catch(() => undefined);
  const baseB = await types(OP_B);
  // 3) asignar a Codificado: no avanza nada
  await assign(produccion, { sector: "CODIFICADO", product: PROD_B, plannedQuantity: "1000", productionPedidoId: pedB });
  check("3 · asignar a Codificado NO avanza ni lista el pedido", (await estado(pedB)) === "EN_ENVASADO" && (await pill(PROD_B)) === "En envasado" && (await stillTypes(OP_B, baseB, 3000)));
  // 4) Envasado ENTREGA a Codificado → NO listo
  const toCod = await post(masivo, `/api/v1/work-items/${envBId}/codificado`, { action: "send", totalUnits: 1000, idempotencyKey: randomUUID() });
  check("4 · Envasado entrega a Codificado", toCod.ok(), String(toCod.status()) + JSON.stringify(await json(toCod)).slice(0, 120));
  check("4 · interno EN_CODIFICADO; el Portal se mantiene «En envasado» (NO listo)", (await estado(pedB)) === "EN_CODIFICADO" && (await pill(PROD_B)) === "En envasado");
  check("4 · … sin aviso de «listo»", await stillTypes(OP_B, baseB, 3000));
  await d.screenshot({ path: `${OUT}/05-en-codificado-portal-envasado.png`, fullPage: true });
  // 5) Codificado registra su entrega final → LISTO
  const dc = await post(cod, `/api/v1/work-items/${envBId}/codificado`, { action: "deliver", idempotencyKey: randomUUID() });
  check("5 · Codificado registra su entrega final", dc.ok(), String(dc.status()) + JSON.stringify(await json(dc)).slice(0, 120));
  check("5 · GENUS OS LISTO_PARA_ENTREGAR y Portal «Listo para entregar»", (await estado(pedB)) === "LISTO_PARA_ENTREGAR" && (await pill(PROD_B)) === "Listo para entregar");
  check("5 · aviso de «listo» (uno solo)", await waitTypes(OP_B, [...baseB, "LISTO"]));

  // ═════════════ REHACER ═════════════
  const OP_R = `OP-EP-${RUN}-R`;
  const PROD_R = `GEL EP ${RUN}`;
  const pedR = await newPedido(OP_R, PROD_R, 200);
  const elabR = await assign(produccion, { sector: "ELABORACION", branchOwner: "Cristian", product: PROD_R, plannedQuantity: "200", unit: "kg", productionPedidoId: pedR });
  await post(elab, `/api/v1/work-items/${elabR.id}/envasado`, { destination: "ENVASADO_MASIVO", producedQuantity: "200", idempotencyKey: randomUUID() });
  check("8 · antes de Rehacer: «En envasado»", (await pill(PROD_R)) === "En envasado");
  await waitTypes(OP_R, ["RECIBIDO", "ENVASADO"]).catch(() => undefined);
  const baseR = await types(OP_R);
  const rw = await live(produccion, { action: "rework_work", itemId: `native:${elabR.id}`, actorSectorId: "PRODUCCION", requestedBy: "E2E Producción", reason: "rehacer" });
  check("8 · Producción usa «Rehacer» sobre Elaboración", rw.ok(), String(rw.status()) + JSON.stringify(await json(rw)).slice(0, 120));
  check("8 · Rehacer retrocede el estado: GENUS OS EN_ELABORACION y Portal «En elaboración»", (await estado(pedR)) === "EN_ELABORACION" && (await pill(PROD_R)) === "En elaboración");
  check("8 · … sin aviso (el cliente nunca ve el motivo)", await stillTypes(OP_R, baseR, 3000));
  await post(elab, `/api/v1/work-items/${elabR.id}/envasado`, { destination: "ENVASADO_MASIVO", producedQuantity: "200", idempotencyKey: randomUUID() });
  check("8 · al volver a entregar: «En envasado» y NO se repite el aviso", (await pill(PROD_R)) === "En envasado" && (await stillTypes(OP_R, baseR, 3000)));

  // ═════════════ CASO REAL PIELLE: estado guardado ADELANTADO (dato heredado) — GENUS OS lo muestra derivado, sin SQL manual ═════════════
  const premium = await openAs(E2E_USERS.envasadoPremium);
  const OP_P = `OP-EP-${RUN}-PIELLE`;
  const PROD_P = "SERUM AH+NIA+PDRN";
  const pedP = await newPedido(OP_P, PROD_P, 6000);
  const elabP = await assign(produccion, { sector: "ELABORACION", branchOwner: "Cristian", product: PROD_P, plannedQuantity: "6000", unit: "un.", productionPedidoId: pedP });
  await assign(produccion, { sector: "ENVASADO_PREMIUM", line: "Línea 1", product: PROD_P, plannedQuantity: "6000", productionPedidoId: pedP });
  await q("update production_pedidos set estado = 'EN_ENVASADO' where id = $1::uuid", [pedP]); // simula el dato que dejaba la asignación
  await waitTypes(OP_P, ["RECIBIDO", "ELABORACION"]).catch(() => undefined);
  const baseP = await types(OP_P);
  const countsP = async () => JSON.stringify(await q("select (select count(*) from portal_push_outbox) a, (select count(*) from portal_notifications) b, (select count(*) from os_notifications) c"));
  const pedidoApi = async (op) => (await json(await produccion.page.request.get(`/api/v1/production-pedidos?op=${encodeURIComponent(op)}`))).items?.find((i) => i.id === pedP);
  const cBefore = await countsP();
  check("PIELLE · 1 · guardado EN_ENVASADO sin entrega de Elaboración: Producción (API) muestra EN_ELABORACION", (await pedidoApi(OP_P))?.estado === "EN_ELABORACION" && (await estado(pedP)) === "EN_ENVASADO");
  check("PIELLE · 1 · el Portal dice «En elaboración» (mismo cálculo)", (await pill(PROD_P)) === "En elaboración");
  check("PIELLE · 1 · mostrar/recargar NO escribe ni avisa", (await stillTypes(OP_P, baseP, 3000)) && (await countsP()) === cBefore && (await estado(pedP)) === "EN_ENVASADO");
  const hp = await post(elab, `/api/v1/work-items/${elabP.id}/envasado`, { destination: "ENVASADO_PREMIUM", producedQuantity: "6000", idempotencyKey: randomUUID() });
  check("PIELLE · 2 · Elaboración entrega: Producción EN_ENVASADO y Portal «En envasado»", hp.ok() && (await pedidoApi(OP_P))?.estado === "EN_ENVASADO" && (await pill(PROD_P)) === "En envasado");
  const envPId = String((await q("select id::text as id from work_items where production_pedido_id = $1::uuid and sector = 'ENVASADO_PREMIUM' and deleted_at is null", [pedP]))[0].id);
  const tp = await post(premium, `/api/v1/work-items/${envPId}/codificado`, { action: "send", totalUnits: 6000, idempotencyKey: randomUUID() });
  check("PIELLE · 3 · Envasado entrega a Codificado: Producción EN_CODIFICADO; Portal «En envasado»", tp.ok() && (await pedidoApi(OP_P))?.estado === "EN_CODIFICADO" && (await pill(PROD_P)) === "En envasado", String(tp.status()));
  const dp = await post(cod, `/api/v1/work-items/${envPId}/codificado`, { action: "deliver", idempotencyKey: randomUUID() });
  check("PIELLE · 4 · último sector entrega: Producción y Portal «Listo para entregar»", dp.ok() && (await pedidoApi(OP_P))?.estado === "LISTO_PARA_ENTREGAR" && (await pill(PROD_P)) === "Listo para entregar", String(dp.status()));
  await produccion.page.request.patch(`/api/v1/production-pedidos/${pedP}`, { data: { expectedVersion: await versionOf(produccion.page, pedP), op: OP_P, cliente: NAME, producto: PROD_P, q: 6000, estado: "ENTREGADO", portalClientId: created.id } });
  check("PIELLE · 5 · entrega al cliente: Producción ENTREGADO y Portal «Entregado»", (await pedidoApi(OP_P))?.estado === "ENTREGADO" && (await pill(PROD_P)) === "Entregado");
  check("PIELLE · avisos solo en transiciones reales (sin retroactivos)", await waitTypes(OP_P, [...baseP, "ENVASADO", "LISTO", "ENTREGADO"]));

  // ═════════════ Móvil + coherencia ═════════════
  const mctx = await browser.newContext({ baseURL: BASE, viewport: { width: 390, height: 844 } });
  const m = await mctx.newPage();
  await m.goto("/entregas");
  await m.getByLabel("Usuario").fill(user.username);
  await m.getByLabel("Contraseña").fill(user.temporaryPassword);
  await m.getByRole("button", { name: "Ingresar" }).click();
  await m.getByTestId("welcome").waitFor({ timeout: 20000 });
  check("móvil: sin desborde horizontal", await m.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1));
  await m.screenshot({ path: `${OUT}/06-movil.png`, fullPage: true });
  const ov2 = await json(await dctx.request.get("/entregas/api/overview"));
  const byName = Object.fromEntries(ov2.products.map((p) => [p.product, p.commercial.label]));
  check("10 · GENUS OS y Portal coherentes en los tres pedidos", byName[PROD_A] === "Entregado" && byName[PROD_B] === "Listo para entregar" && byName[PROD_R] === "En envasado" && (await estado(pedA)) === "ENTREGADO" && (await estado(pedB)) === "LISTO_PARA_ENTREGAR" && (await estado(pedR)) === "EN_ENVASADO", JSON.stringify(byName));
  const html = JSON.stringify(ov2).toLowerCase();
  check("el cliente no ve datos internos (Codificado, rehacer, ids)", !/codificad|rehacer|rework|work_item/.test(html));
} finally {
  await browser.close();
  await pool.end();
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} comprobaciones OK`);
if (failed.length) {
  console.log("FALLARON:\n" + failed.map((f) => " - " + f.name).join("\n"));
  process.exit(1);
}
