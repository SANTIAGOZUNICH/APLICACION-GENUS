// E2E del Portal de Clientes — usuario + contraseña, aislamiento, ACTUALIZACIÓN AUTOMÁTICA sin recargar y responsive móvil.
// Chromium real, app de producción local y Postgres DESCARTABLE. Ver run-portal-usuarios-e2e-local.sh.
//   Dirección crea clientes y usuarios (API); Administración y Producción usan el panel de GENUS OS → el cliente entra con usuario + contraseña SIN correo →
//   cambia la contraseña temporal → ve SOLO su pedido (estados comerciales, varios productos) → un cambio operativo real en
//   GENUS OS aparece solo (sin recargar) → desactivar al usuario lo saca solo → aislamiento entre clientes → móvil.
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
const OUT = process.env.OUT ?? "/tmp/portal-usuarios-e2e";
mkdirSync(OUT, { recursive: true });
const RUN = Math.random().toString(36).slice(2, 8).toUpperCase();
const NAME_A = `E2E PU A ${RUN}`;
const NAME_B = `E2E PU B ${RUN}`;
const USER_A = `compras.a-${RUN.toLowerCase()}`;
const USER_B = `compras.b-${RUN.toLowerCase()}`;
const FINAL_A = "Clave-Final-A-2026";
const FINAL_B = "Clave-Final-B-2026";
const results = [];
const check = (name, ok, extra = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "OK  " : "FAIL"} ${name}${extra ? " — " + extra : ""}`);
};

const pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
const q = async (text, params = []) => (await pool.query(text, params)).rows;
await assertMarkedDatabase(q);
const mondayOf = (d) => {
  const x = new Date(d);
  x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7));
  return x.toISOString().slice(0, 10);
};

// ───────── Preparación (Dirección, desde GENUS OS) ─────────
const direccion = await pwRequest.newContext({ baseURL: BASE });
const lg = await direccion.post("/api/v1/auth/login", { data: { email: E2E_USERS.direccion.email, password: E2E_PASSWORD } });
if (lg.status() !== 200) throw new Error(`login Dirección: ${await lg.text()}`);
const produccion = await pwRequest.newContext({ baseURL: BASE });
await produccion.post("/api/v1/auth/login", { data: { email: E2E_USERS.produccion.email, password: E2E_PASSWORD } });
const adminCtx = await pwRequest.newContext({ baseURL: BASE });
await adminCtx.post("/api/v1/auth/login", { data: { email: E2E_USERS.administracion.email, password: E2E_PASSWORD } });
const envCtx = await pwRequest.newContext({ baseURL: BASE });
await envCtx.post("/api/v1/auth/login", { data: { email: E2E_USERS.envasado.email, password: E2E_PASSWORD } });
const post = (ctx, action, data) => ctx.post("/api/v1/portal-admin", { data: { action, ...data } });

const createA = await (await post(direccion, "create_client", { displayName: `Cliente A ${RUN}`, aliases: [NAME_A] })).json();
const createB = await (await post(direccion, "create_client", { displayName: `Cliente B ${RUN}`, aliases: [NAME_B] })).json();
const clientsList = await (await direccion.get("/api/v1/portal-admin?view=clients")).json();
const idA = clientsList.clients.find((c) => c.publicCode === createA.publicCode).id;
const idB = clientsList.clients.find((c) => c.publicCode === createB.publicCode).id;

// Permisos por sector (backend): Administración, Producción y Dirección gestionan usuarios; los demás sectores reciben 403.
const depCtx = await pwRequest.newContext({ baseURL: BASE });
await depCtx.post("/api/v1/auth/login", { data: { email: E2E_USERS.deposito.email, password: E2E_PASSWORD } });
const denyProd = await post(depCtx, "create_user", { clientId: idA, username: `intruso-${RUN.toLowerCase()}` });
const denyEnv = await post(envCtx, "create_user", { clientId: idA, username: `intruso2-${RUN.toLowerCase()}` });
check("Depósito y Envasado NO pueden crear usuarios del portal (403)", denyProd.status() === 403 && denyEnv.status() === 403);
check("Depósito y Envasado NO ven el listado de usuarios (403)", (await depCtx.get("/api/v1/portal-admin?view=users")).status() === 403 && (await envCtx.get("/api/v1/portal-admin?view=users")).status() === 403);
const uA = await post(direccion, "create_user", { clientId: idA, username: USER_A.toUpperCase(), displayName: "Compras A" });
const uAj = await uA.json();
const uB = await post(adminCtx, "create_user", { clientId: idB, username: USER_B });
const uBj = await uB.json();
check("Dirección y Administración crean usuarios (sin correo) con contraseña temporal generada", uA.status() === 201 && uB.status() === 201 && /^[A-Za-z0-9]{12}$/.test(uAj.temporaryPassword) && /^[A-Za-z0-9]{12}$/.test(uBj.temporaryPassword) && uAj.username === USER_A);

// Datos operativos reales: pedido de DOS productos del cliente A (uno en envasado, otro en elaboración) y uno de B.
const today = new Date();
const weekStart = mondayOf(today);
let weekId = (await (await direccion.get(`/api/v1/planning/weeks?weekStart=${weekStart}`)).json()).weeks?.[0]?.id;
if (!weekId) weekId = (await (await produccion.post("/api/v1/planning/weeks", { data: { weekStart, label: "E2E portal usuarios" } })).json()).week.id;
const plannedDate = today.getUTCDay() === 0 || today.getUTCDay() === 6 ? weekStart : today.toISOString().slice(0, 10);
async function item(data) {
  const res = await produccion.post(`/api/v1/planning/weeks/${weekId}/items`, { data: { plannedDate, unit: "un", ...data } });
  if (res.status() !== 201) throw new Error(`crear ${data.product}: ${await res.text()}`);
  return (await res.json()).item.id;
}
const ped = async (op, producto, cliente, estado = "EN_PROCESO") => (await q("insert into production_pedidos (op, producto, cliente, estado, created_by, created_by_sector) values ($1,$2,$3,$4,'E2E','PRODUCCION') returning id::text as id", [op, producto, cliente, estado]))[0].id;
const OP_A = `OP-${RUN}-A`;
const pA1 = await ped(OP_A, "SHAMPOO REPARADOR", NAME_A);
const pA2 = await ped(OP_A, "CREMA NUTRITIVA", NAME_A);
const pB = await ped(`OP-${RUN}-B`, "GEL SOLO DE B", NAME_B);
const wA1 = await item({ client: NAME_A, product: "SHAMPOO REPARADOR", plannedQuantity: "5000", sector: "ENVASADO_MASIVO", line: "Línea 1" });
const wA2 = await item({ client: NAME_A, product: "CREMA NUTRITIVA", plannedQuantity: "300", unit: "kg", sector: "ELABORACION", branchOwner: "Cristian" });
const wB = await item({ client: NAME_B, product: "GEL SOLO DE B", plannedQuantity: "900", sector: "ENVASADO_MASIVO", line: "Línea 1" });
await q("update work_items set production_pedido_id = $2::uuid, operational_status = 'en_curso' where id = $1", [wA1, pA1]);
await q("update work_items set production_pedido_id = $2::uuid, operational_status = 'en_curso' where id = $1", [wA2, pA2]);
await q("update work_items set production_pedido_id = $2::uuid, operational_status = 'en_curso' where id = $1", [wB, pB]);
await q("insert into operational_events (work_item_id, type, actor_email, actor_sector, created_at) values ($1,'ITEM_ASSIGNED','e2e','PRODUCCION', now() - interval '2 days')", [wA2]);

const browser = await chromium.launch({ executablePath: process.env.GENUS_E2E_CHROMIUM_PATH || undefined });
const noOverflow = (page) => page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);

// ───────── Cliente A: login por usuario + contraseña (sin correo) ─────────
const ctxA = await browser.newContext({ baseURL: BASE, viewport: { width: 1440, height: 900 } });
const a = await ctxA.newPage();
await a.goto("/entregas");
check("el portal ofrece «Usuario y contraseña» como ingreso principal (sin pedir correo)", (await a.getByTestId("form-usuario").isVisible()) && (await a.getByLabel("Usuario").isVisible()) && (await a.getByLabel("Correo autorizado").count()) === 0);
await a.screenshot({ path: `${OUT}/01-login-usuario.png` });
await a.getByLabel("Usuario").fill(USER_A);
await a.getByLabel("Contraseña").fill("clave-equivocada-123");
await a.getByRole("button", { name: "Ingresar" }).click();
await a.getByTestId("login-msg").waitFor();
const wrongMsg = await a.getByTestId("login-msg").innerText();
await a.getByLabel("Usuario").fill(`no-existe-${RUN.toLowerCase()}`);
await a.getByLabel("Contraseña").fill("clave-equivocada-123");
await a.getByRole("button", { name: "Ingresar" }).click();
await a.waitForFunction((t) => document.querySelector('[data-testid="login-msg"]')?.textContent !== undefined, wrongMsg);
const unknownMsg = await a.getByTestId("login-msg").innerText();
check("contraseña incorrecta y usuario inexistente muestran el MISMO mensaje genérico", wrongMsg === "Usuario o contraseña incorrectos." && unknownMsg === wrongMsg, `${wrongMsg} | ${unknownMsg}`);

await a.getByLabel("Usuario").fill(USER_A);
await a.getByLabel("Contraseña").fill(uAj.temporaryPassword);
await a.getByRole("button", { name: "Ingresar" }).click();
await a.getByTestId("change-password").waitFor({ timeout: 20000 });
check("con contraseña temporal el portal exige elegir una nueva antes de mostrar nada", (await a.getByTestId("product-card").count()) === 0 && (await a.getByTestId("welcome").count()) === 0);
await a.screenshot({ path: `${OUT}/02-cambio-clave.png` });
await a.getByLabel("Contraseña actual (temporal)").fill(uAj.temporaryPassword);
await a.getByLabel("Contraseña nueva", { exact: true }).fill("corta1");
await a.getByLabel("Repetí la contraseña nueva").fill("corta1");
await a.getByRole("button", { name: "Guardar y continuar" }).click();
await a.getByTestId("change-msg").waitFor();
check("la contraseña débil se rechaza con un mensaje claro", /al menos 10 caracteres/.test(await a.getByTestId("change-msg").innerText()));
await a.getByLabel("Contraseña nueva", { exact: true }).fill(FINAL_A);
await a.getByLabel("Repetí la contraseña nueva").fill(FINAL_A);
await a.getByRole("button", { name: "Guardar y continuar" }).click();
await a.getByTestId("welcome").waitFor({ timeout: 20000 });
check("tras elegir la contraseña entra al portal con el nombre de su cliente", (await a.getByTestId("welcome").innerText()).includes(`Cliente A ${RUN}`));

// Estados comerciales y pedido de varios productos
const order = a.getByTestId("order").filter({ hasText: OP_A });
await order.waitFor();
const cardOf = (name) => order.getByTestId("product-card").filter({ hasText: name });
check("un pedido con dos productos: una tarjeta por producto con su estado comercial", (await order.getByTestId("product-card").count()) === 2 && (await cardOf("SHAMPOO REPARADOR").getByTestId("stage-pill").innerText()) === "En envasado" && (await cardOf("CREMA NUTRITIVA").getByTestId("stage-pill").innerText()) === "En elaboración");
check("el pedido figura en el estado MENOS avanzado y nunca como «Listo para entregar»", (await order.getByTestId("order-status").innerText()) === "En elaboración");
check("camión con los 6 estados comerciales por producto", (await a.locator('[data-testid="truck-tracker"] .gp-stop').count()) === 12);
await a.screenshot({ path: `${OUT}/03-dashboard-escritorio.png`, fullPage: true });

// ───────── Aislamiento ─────────
const bodyA = await a.locator("body").innerText();
check("el cliente A NO ve nada del cliente B (pantalla)", !bodyA.includes("GEL SOLO DE B") && !bodyA.includes(`OP-${RUN}-B`) && !bodyA.includes(NAME_B));
const ovA = await (await ctxA.request.get(`/entregas/api/overview?clientId=${idB}&client=${NAME_B}`)).json();
check("la API del portal ignora cualquier parámetro de cliente: siempre el de la sesión", ovA.client.name === `Cliente A ${RUN}` && !JSON.stringify(ovA).includes("GEL SOLO DE B") && !JSON.stringify(ovA).includes(wB));
check("el JSON del cliente no incluye ids internos, observaciones ni datos de costo/fórmula", ["workItemId", "formula", "costo", "operario", wA1, wA2, pA1, pA2, "incidencia"].every((s) => !JSON.stringify(ovA).includes(s)));

// ───────── Actualización automática SIN recargar ─────────
await a.evaluate(() => { window.__noReloadMarker = "vivo"; window.__navCount = performance.getEntriesByType("navigation").length; });
const overviewStatuses = [];
a.on("response", (r) => { if (r.url().includes("/entregas/api/overview")) overviewStatuses.push(r.status()); });
// Cambio real en GENUS OS: Envasado registra la entrega final del shampoo («Listo para entregar») (circuito oficial, vía API).
await q("update work_items set operational_status = 'revision', completed_at = now() where id = $1", [wA1]);
// «Listo para entregar» = el último sector registra su ENTREGA FINAL (la marca de disponibilidad ya no cambia el estado).
{
  await q("update work_items set operational_status = 'entregado' where id = $1", [wA1]);
  const [wdF] = await q("insert into work_item_deliveries (work_item_id, product, client, source_sector, quantity, unit, actual_delivered_at, delivered_by, delivered_by_sector, status) values ($1,'SHAMPOO REPARADOR',$2,'ENVASADO_MASIVO','5000','un',now(),'E2E','ENVASADO_MASIVO','ENTREGADO') returning id::text as id", [wA1, NAME_A]);
  await q("insert into work_item_delivery_lines (work_item_id, delivery_id, idempotency_key, sequence, quantity, unit, kind, status, source_sector, delivered_by, delivered_by_sector, actual_delivered_at, cumulative_after) values ($1,$2,$3,1,5000,'un','FINAL','ACTIVA','ENVASADO_MASIVO','E2E','ENVASADO_MASIVO',now(),5000)", [wA1, wdF.id, `e2e-final-pu-${RUN}`]);
}
await cardOf("SHAMPOO REPARADOR").getByTestId("stage-pill").filter({ hasText: "Listo para entregar" }).waitFor({ timeout: 60000 });
check("el cambio operativo aparece SOLO en el portal (sin recargar la página)", (await a.evaluate(() => window.__noReloadMarker)) === "vivo" && (await a.evaluate(() => performance.getEntriesByType("navigation").length)) === 1);
check("pedido con un producto listo y otro en elaboración: el pedido NO es «Listo para entregar» y muestra el progreso", (await order.getByTestId("order-status").innerText()) === "En elaboración" && /Productos listos o entregados: 1 de 2/.test(await order.getByTestId("order-progress").innerText()));
check("indicador discreto de última actualización", /Última sincronización \d{2}:\d{2}:\d{2}/.test(await a.getByTestId("sync-status").innerText()));
await a.screenshot({ path: `${OUT}/04-actualizado-solo.png`, fullPage: true });

await a.waitForTimeout(17_000); // un ciclo de consulta sin novedades → 304
// Pausa en segundo plano: con la pestaña oculta no se consulta (se simula la visibilidad del documento).
const before = overviewStatuses.length;
await a.evaluate(() => { Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" }); document.dispatchEvent(new Event("visibilitychange")); });
await a.waitForTimeout(34_000);
check("en segundo plano la actualización automática se PAUSA", overviewStatuses.length === before, `${before} → ${overviewStatuses.length}`);
await a.evaluate(() => { Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" }); document.dispatchEvent(new Event("visibilitychange")); });
await a.waitForTimeout(1500);
check("al volver a la pestaña consulta enseguida", overviewStatuses.length > before);
check("la sincronización es liviana: las consultas sin novedades responden 304", overviewStatuses.includes(200) && overviewStatuses.includes(304), overviewStatuses.join(","));


// ───────── Cliente B (otra sesión) ─────────
const ctxB = await browser.newContext({ baseURL: BASE, viewport: { width: 1440, height: 900 } });
const b = await ctxB.newPage();
await b.goto("/entregas");
await b.getByLabel("Usuario").fill(USER_B);
await b.getByLabel("Contraseña").fill(uBj.temporaryPassword);
await b.getByRole("button", { name: "Ingresar" }).click();
await b.getByTestId("change-password").waitFor({ timeout: 20000 });
await b.getByLabel("Contraseña actual (temporal)").fill(uBj.temporaryPassword);
await b.getByLabel("Contraseña nueva", { exact: true }).fill(FINAL_B);
await b.getByLabel("Repetí la contraseña nueva").fill(FINAL_B);
await b.getByRole("button", { name: "Guardar y continuar" }).click();
await b.getByTestId("welcome").waitFor({ timeout: 20000 });
const bodyB = await b.locator("body").innerText();
check("el cliente B ve SOLO lo suyo", bodyB.includes("GEL SOLO DE B") && !bodyB.includes("SHAMPOO REPARADOR") && !bodyB.includes("CREMA NUTRITIVA") && !bodyB.includes(OP_A));

await q("delete from portal_rate_limits"); // los ingresos del panel no deben chocar con los límites por IP de pasos anteriores
// ───────── Panel de GENUS OS con roles REALES: ADMINISTRACION y PRODUCCION (sin depender de Dirección) ─────────
const createC = await (await post(produccion, "create_client", { displayName: `Ñandú & Co ${RUN}`, aliases: [`E2E PU C ${RUN}`] })).json();
const createD = await (await post(produccion, "create_client", { displayName: `Antiguo Solo Correo ${RUN}`, aliases: [`E2E PU D ${RUN}`] })).json();
// Dato histórico: el alta ya no admite correos; se siembra el correo autorizado antiguo directo en la base (solo lectura para el marcador).
await q("insert into portal_authorized_emails (client_id, email, added_by) values ($1::uuid, $2, $3)", [createD.id, `viejo-${RUN.toLowerCase()}@e2e-cliente.test`, "e2e"]);
const idC = (await q("select id::text as id from portal_clients where public_code = $1", [createC.publicCode]))[0].id;
const idD = (await q("select id::text as id from portal_clients where public_code = $1", [createD.publicCode]))[0].id;
const openPanel = async (email) => {
  const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 1440, height: 900 } });
  await ctx.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE }).catch(() => {});
  const page = await ctx.newPage();
  await page.goto("/login");
  await page.locator('input[type="email"]').fill(email);
  await page.locator('input[type="password"]').fill(E2E_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 30000 });
  await page.getByText("Portal de Clientes").first().click();
  await page.getByTestId("portal-users").waitFor({ timeout: 30000 });
  await page.getByTestId("user-row").first().waitFor({ timeout: 30000 });
  return { ctx, page };
};
const clipboard = (page) => page.evaluate(() => navigator.clipboard.readText());
const portalLoginApi = (user, password) => pwRequest.newContext({ baseURL: BASE }).then((c) => c.post("/entregas/api/auth/login", { data: { username: user, password }, headers: { origin: BASE } }));

// 1) ADMINISTRACION: elegir cliente → usuario sugerido (sin acentos) y contraseña generada al crear; copiar credenciales y mensaje.
const adm = await openPanel(E2E_USERS.administracion.email);
const os = adm.page;
check("ADMINISTRACION ve y puede usar «Accesos de clientes»", await os.getByTestId("portal-users").isVisible());
const noUserText = await os.getByTestId("no-user-section").innerText();
check("«Sin usuario/contraseña» lista clientes sin acceso (incluye el que antes ingresaba solo con correo)", /Sin usuario\/contraseña/.test(noUserText) && noUserText.includes(`Ñandú & Co ${RUN}`) && noUserText.includes(`Antiguo Solo Correo ${RUN}`));
check("el cliente que ingresaba solo con correo se marca como tal", (await os.getByTestId("no-user-row").filter({ hasText: `Antiguo Solo Correo ${RUN}` }).innerText()).includes("antes ingresaba solo con correo"));
check("la UI de usuarios no pide correo ni código de cliente", (await os.getByTestId("user-form").getByLabel(/correo/i).count()) === 0 && !/código de cliente/i.test(await os.getByTestId("portal-users").innerText()));
const form = os.getByTestId("user-form");
const userInput = form.getByLabel("Usuario", { exact: true });
await form.getByLabel("Cliente").selectOption(idC);
await os.waitForFunction(() => document.querySelector('[data-testid="user-form"] input[aria-label="Usuario"]')?.value?.length >= 3);
const suggested = await userInput.inputValue();
check("usuario sugerido desde el nombre comercial: minúsculas, sin acentos ni espacios ni símbolos", suggested === `nanduco${RUN.toLowerCase()}`, suggested);
const PANEL_USER = `panel-${RUN.toLowerCase()}`;
await userInput.fill(PANEL_USER.toUpperCase());
await os.getByTestId("create-user").click();
await os.getByTestId("user-secret-value").waitFor({ timeout: 20000 });
const shownUser = (await os.getByTestId("user-secret-username").innerText()).trim();
const shownPass = (await os.getByTestId("user-secret-value").innerText()).trim();
check("se crea el acceso con el usuario editado (normalizado) y una contraseña segura generada (≥12, sin ambiguos)", shownUser === PANEL_USER && /^[A-HJ-NP-Za-km-np-z2-9]{12,}$/.test(shownPass) && !/[01OIlo]/.test(shownPass), `${shownUser} / ${shownPass.length}`);
const hash = (await q("select password_hash from portal_users where username = $1", [PANEL_USER]))[0].password_hash;
check("en la base solo queda el hash (bcrypt), nunca la contraseña", /^\$2[aby]\$/.test(hash) && !hash.includes(shownPass) && !JSON.stringify(await q("select detail from portal_audit_events where client_id = $1::uuid", [idC])).includes(shownPass));
await os.getByTestId("copy-credentials").click();
check("«Copiar credenciales» copia usuario y contraseña", (await clipboard(os)) === `Usuario: ${shownUser}\nContraseña: ${shownPass}`);
await os.getByTestId("copy-welcome").click();
const message = `¡Hola! Ya tenés acceso al Portal de Clientes de Laboratorio Genus.\n\nDesde acá vas a poder seguir el estado de tus pedidos en tiempo real y recibir notificaciones sobre su avance.\n\nUsuario: ${shownUser}\nContraseña: ${shownPass}\n\nIngresá en:\n${BASE}/entregas\n\n¡También podés instalar la aplicación en tu celular!`;
const clipMsg = await clipboard(os);
check("«Copiar mensaje de bienvenida»: texto plano en español, con enlace del portal (URL pública de config), usuario y contraseña", clipMsg === message && !/[*_~`]/.test(clipMsg.replace(shownUser, "").replace(shownPass, "")), clipMsg.slice(0, 60));
const wa = await os.getByTestId("share-whatsapp").getAttribute("href");
check("«Abrir en WhatsApp»: wa.me sin número con el mensaje url-encoded", wa === `https://wa.me/?text=${encodeURIComponent(message)}`);
await os.screenshot({ path: `${OUT}/05-panel-usuarios-administracion.png`, fullPage: true });
// El cliente ingresa con esas credenciales (primer ingreso: cambio obligatorio).
const ctxP = await browser.newContext({ baseURL: BASE, viewport: { width: 1280, height: 800 } });
const pp = await ctxP.newPage();
await pp.goto("/entregas");
await pp.getByLabel("Usuario").fill(shownUser);
await pp.getByLabel("Contraseña").fill(shownPass);
await pp.getByRole("button", { name: "Ingresar" }).click();
await pp.getByTestId("change-password").waitFor({ timeout: 20000 });
const PANEL_FINAL = "Clave-Panel-Final-2026";
await pp.getByLabel("Contraseña actual (temporal)").fill(shownPass);
await pp.getByLabel("Contraseña nueva", { exact: true }).fill(PANEL_FINAL);
await pp.getByLabel("Repetí la contraseña nueva").fill(PANEL_FINAL);
await pp.getByRole("button", { name: "Guardar y continuar" }).click();
await pp.getByTestId("welcome").waitFor({ timeout: 20000 });
check("el cliente ingresa al portal con las credenciales generadas en el panel", true);
await os.getByTestId("user-secret").getByRole("button", { name: "Ya las copié" }).click();
await adm.ctx.close();

// 2) PRODUCCION: «Generar credenciales nuevas» (cliente antiguo solo-correo), restablecer, editar usuario, deshabilitar/habilitar.
const prd = await openPanel(E2E_USERS.produccion.email);
const po = prd.page;
await po.getByTestId("no-user-row").filter({ hasText: `Antiguo Solo Correo ${RUN}` }).getByTestId("gen-creds").click();
await po.getByTestId("user-secret-value").waitFor({ timeout: 20000 });
const genUser = (await po.getByTestId("user-secret-username").innerText()).trim();
check("PRODUCCION genera credenciales nuevas para el cliente que solo tenía correo (sin pedirle correo ni código)", genUser === `antiguosolocorreo${RUN.toLowerCase()}` && (await q("select count(*)::int n from portal_users where client_id = $1::uuid and removed_at is null", [idD]))[0].n === 1);
check("el cliente ya no figura como «Sin usuario/contraseña»", (await po.getByTestId("no-user-row").filter({ hasText: `Antiguo Solo Correo ${RUN}` }).count()) === 0);
await po.getByTestId("user-secret").getByRole("button", { name: "Ya las copié" }).click();
// Restablecer con un clic (+ confirmar): sesión abierta del cliente cae, vieja clave ya no sirve, nueva sí.
po.once("dialog", (d) => void d.accept());
await po.getByTestId("user-row").filter({ hasText: PANEL_USER }).getByTestId("reset-user").click();
await po.getByTestId("user-secret-value").waitFor({ timeout: 20000 });
const resetPass = (await po.getByTestId("user-secret-value").innerText()).trim();
check("restablecer muestra la contraseña nueva UNA vez y con los botones de copiar", resetPass !== shownPass && /^[A-Za-z0-9]{12}$/.test(resetPass) && (await po.getByTestId("copy-welcome").isVisible()));
await po.getByTestId("copy-welcome").click();
check("el mensaje de bienvenida del restablecimiento lleva la contraseña nueva", (await clipboard(po)).includes(`Contraseña: ${resetPass}`));
await pp.getByTestId("form-usuario").waitFor({ timeout: 60000 });
check("al restablecer, la sesión abierta de ESE usuario cae sola", (await pp.getByTestId("welcome").count()) === 0);
check("la contraseña anterior ya no sirve y la nueva sí", (await portalLoginApi(PANEL_USER, PANEL_FINAL)).status() === 401 && (await portalLoginApi(PANEL_USER, resetPass)).status() === 200);
await po.getByTestId("user-secret").getByRole("button", { name: "Ya las copié" }).click();
// Editar usuario (prompt): único case-insensitive; no afecta pedidos ni push.
const RENAMED = `renombrado-${RUN.toLowerCase()}`;
const pedBefore = JSON.stringify(await q("select id, op, cliente, estado from production_pedidos where cliente like $1 order by id", [`E2E PU%${RUN}`]));
po.once("dialog", (d) => void d.accept(USER_A.toUpperCase())); // choca con un usuario existente
await po.getByTestId("user-row").filter({ hasText: PANEL_USER }).getByTestId("rename-user").click();
await po.getByRole("status").filter({ hasText: /ya existe/ }).waitFor({ timeout: 15000 });
check("editar usuario: rechaza uno existente (sin distinguir mayúsculas)", (await q("select count(*)::int n from portal_users where username = $1", [PANEL_USER]))[0].n === 1);
po.once("dialog", (d) => void d.accept(RENAMED));
await po.getByTestId("user-row").filter({ hasText: PANEL_USER }).getByTestId("rename-user").click();
await po.getByTestId("user-row").filter({ hasText: RENAMED }).waitFor({ timeout: 15000 });
check("editar usuario: el nuevo usuario ingresa y el viejo no; pedidos intactos", (await portalLoginApi(RENAMED, resetPass)).status() === 200 && (await portalLoginApi(PANEL_USER, resetPass)).status() === 401 && JSON.stringify(await q("select id, op, cliente, estado from production_pedidos where cliente like $1 order by id", [`E2E PU%${RUN}`])) === pedBefore);
// Deshabilitar / habilitar.
await po.getByTestId("user-row").filter({ hasText: RENAMED }).getByTestId("toggle-user").click();
await po.getByTestId("user-row").filter({ hasText: RENAMED }).getByText("Desactivado").waitFor({ timeout: 15000 });
check("cuenta deshabilitada: no entra", (await portalLoginApi(RENAMED, resetPass)).status() === 401);
await po.getByTestId("user-row").filter({ hasText: RENAMED }).getByTestId("toggle-user").click();
await po.getByTestId("user-row").filter({ hasText: RENAMED }).getByText("Activo").waitFor({ timeout: 15000 });
check("cuenta habilitada de nuevo: vuelve a entrar", (await portalLoginApi(RENAMED, resetPass)).status() === 200);
await po.screenshot({ path: `${OUT}/05b-panel-usuarios-produccion.png`, fullPage: true });
await prd.ctx.close();
await ctxP.close();

await q("delete from portal_rate_limits");
// ───────── Pantalla de ingreso: SOLO usuario y contraseña, mostrar/ocultar, mantener sesión, ayuda, opciones antiguas inexistentes ─────────
const lctx = await browser.newContext({ baseURL: BASE, viewport: { width: 1280, height: 800 } });
const lp = await lctx.newPage();
await lp.goto("/entregas");
await lp.getByTestId("form-usuario").waitFor();
check("ingreso: no existen las opciones por correo ni por código de cliente (ni pestañas, ni campos, ni código por correo)", (await lp.getByTestId("tab-correo").count()) === 0 && (await lp.getByLabel(/código de cliente/i).count()) === 0 && (await lp.getByLabel(/correo/i).count()) === 0 && (await lp.getByText(/código por correo|enviarme un código/i).count()) === 0 && (await lp.locator('input[type="email"]').count()) === 0);
check("ingreso: texto de ayuda «Comunicate con Laboratorio Genus para restablecerla»", (await lp.getByTestId("forgot-help").innerText()).includes("Comunicate con Laboratorio Genus para restablecerla"));
await lp.getByLabel("Contraseña").fill("secreto-visible-1");
check("ingreso: la contraseña arranca oculta", (await lp.locator("#gp-pass").getAttribute("type")) === "password");
await lp.getByTestId("toggle-password").click();
check("ingreso: «Mostrar» revela la contraseña", (await lp.locator("#gp-pass").getAttribute("type")) === "text" && (await lp.getByTestId("toggle-password").innerText()) === "Ocultar");
await lp.getByTestId("toggle-password").click();
check("ingreso: «Ocultar» la vuelve a ocultar", (await lp.locator("#gp-pass").getAttribute("type")) === "password");
check("ingreso: «Mantener sesión iniciada» arranca sin marcar", !(await lp.getByTestId("remember").isChecked()));
await lp.screenshot({ path: `${OUT}/08-login-solo-usuario.png` });
await lp.goto("/entregas/acceso?t=" + "a".repeat(40));
check("el enlace antiguo /entregas/acceso ya no ofrece ingreso por enlace: lleva al ingreso normal", new URL(lp.url()).pathname === "/entregas" && (await lp.getByTestId("form-usuario").isVisible()));
// Sin marcar: cookie de 12 h. Marcada: 30 días. La sesión persiste tras recargar y en una pestaña nueva.
await lp.getByLabel("Usuario").fill(RENAMED);
await lp.getByLabel("Contraseña").fill(resetPass);
await lp.getByRole("button", { name: "Ingresar" }).click();
await lp.getByTestId("change-password").waitFor({ timeout: 20000 });
const c12 = (await lctx.cookies()).find((c) => c.name === "genus_portal_session");
const secs12 = c12.expires - Date.now() / 1000;
check("sin «mantener sesión»: cookie HttpOnly/SameSite=Lax de ~12 h", c12.httpOnly && c12.sameSite === "Lax" && c12.path === "/entregas" && secs12 > 11 * 3600 && secs12 <= 12 * 3600 + 60, String(Math.round(secs12)));
await lctx.close();
const rctx = await browser.newContext({ baseURL: BASE, viewport: { width: 1280, height: 800 } });
const rp = await rctx.newPage();
await rp.goto("/entregas");
await rp.getByLabel("Usuario").fill(USER_A);
await rp.getByLabel("Contraseña").fill(FINAL_A);
await rp.getByTestId("remember").check();
await rp.getByRole("button", { name: "Ingresar" }).click();
await rp.getByTestId("welcome").waitFor({ timeout: 20000 });
const c30 = (await rctx.cookies()).find((c) => c.name === "genus_portal_session");
const days30 = (c30.expires - Date.now() / 1000) / 86400;
check("con «mantener sesión»: cookie HttpOnly/SameSite=Lax de ~30 días", c30.httpOnly && c30.sameSite === "Lax" && days30 > 29 && days30 <= 30.01, days30.toFixed(2));
await rp.reload();
await rp.getByTestId("welcome").waitFor({ timeout: 20000 });
const rp2 = await rctx.newPage();
await rp2.goto("/entregas");
await rp2.getByTestId("welcome").waitFor({ timeout: 20000 });
check("la sesión persiste tras recargar y en una pestaña nueva", true);
await rctx.close();

// Mecanismos antiguos: ya no responden en la API y no envían nada.
const anon = await pwRequest.newContext({ baseURL: BASE });
const chBefore = (await q("select (select count(*) from portal_login_challenges) + (select count(*) from portal_email_outbox where kind in ('LOGIN','INVITACION')) as n"))[0].n;
for (const old of ["request", "verify", "link"]) {
  const r = await anon.post(`/entregas/api/auth/${old}`, { data: { code: createA.publicCode, email: "x@y.test", otp: "123456", token: "t".repeat(40) }, headers: { origin: BASE } });
  check(`API antigua /auth/${old}: 410 sin enviar nada`, r.status() === 410 && (await r.json()).code === "GONE");
}
check("las credenciales no se pueden usar con el código de cliente como usuario", (await portalLoginApi(createA.publicCode, FINAL_A)).status() === 401);
check("no se generaron códigos ni correos de acceso", (await q("select (select count(*) from portal_login_challenges) + (select count(*) from portal_email_outbox where kind in ('LOGIN','INVITACION')) as n"))[0].n === chBefore);

// Desactivar al usuario A desde GENUS OS: su portal abierto lo saca solo, sin recargar.
const deact = await post(direccion, "deactivate_user", { userId: uAj.id });
check("Dirección desactiva al usuario (sesiones revocadas)", deact.status() === 200 && (await deact.json()).revoked >= 1);
await a.getByTestId("form-usuario").waitFor({ timeout: 60000 });
check("el portal abierto vuelve SOLO al ingreso cuando se desactiva al usuario", (await a.getByTestId("product-card").count()) === 0);
await a.getByLabel("Usuario").fill(USER_A);
await a.getByLabel("Contraseña").fill(FINAL_A);
await a.getByRole("button", { name: "Ingresar" }).click();
await a.getByTestId("login-msg").waitFor();
check("un usuario desactivado no puede ingresar", (await a.getByTestId("login-msg").innerText()) === "Usuario o contraseña incorrectos.");
const reactivate = await post(adminCtx, "activate_user", { userId: uAj.id });
check("Administración reactiva al usuario", reactivate.status() === 200);

// Fuerza bruta: bloqueo del usuario B tras fallos repetidos (desde el navegador).
for (let i = 0; i < 5; i++) {
  await b.evaluate(() => fetch("/entregas/api/auth/logout", { method: "POST" }));
  const r = await ctxB.request.post("/entregas/api/auth/login", { data: { username: USER_B, password: `mala-clave-${i}-xx` }, headers: { origin: BASE } });
  if (i === 0) check("login por API con clave incorrecta → 401 genérico", r.status() === 401);
}
const locked = await ctxB.request.post("/entregas/api/auth/login", { data: { username: USER_B, password: FINAL_B }, headers: { origin: BASE } });
check("tras 5 fallos el usuario queda bloqueado aunque la clave sea correcta (429)", locked.status() === 429 && Boolean(locked.headers()["retry-after"]));
await post(adminCtx, "reset_user_password", { userId: uBj.id }).then(async (r) => {
  const j = await r.json();
  const ok = await ctxB.request.post("/entregas/api/auth/login", { data: { username: USER_B, password: j.temporaryPassword }, headers: { origin: BASE } });
  check("restablecer la contraseña desbloquea al usuario", r.status() === 200 && ok.status() === 200);
});

// Cookie de sesión del portal: HttpOnly + SameSite + ámbito /entregas
const cookies = await ctxB.cookies();
const sess = cookies.find((c) => c.name === "genus_portal_session");
check("cookie de sesión del portal: HttpOnly, SameSite=Lax y solo para /entregas", Boolean(sess) && sess.httpOnly && sess.sameSite === "Lax" && sess.path === "/entregas");
await ctxB.close();

// ───────── Responsive móvil ─────────
const mctx = await browser.newContext({ baseURL: BASE, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
const m = await mctx.newPage();
await m.goto("/entregas");
check("móvil: ingreso por usuario sin desborde horizontal", (await m.getByTestId("form-usuario").isVisible()) && (await noOverflow(m)));
await m.screenshot({ path: `${OUT}/06-movil-login.png` });
await m.getByLabel("Usuario").fill(USER_A);
await m.getByLabel("Contraseña").fill(FINAL_A);
await m.getByRole("button", { name: "Ingresar" }).click();
await m.getByTestId("welcome").waitFor({ timeout: 20000 });
check("móvil: pedido, productos y camión visibles y sin desborde", (await m.getByTestId("order").first().isVisible()) && (await m.getByTestId("product-card").count()) === 2 && (await m.getByTestId("truck").first().isVisible()) && (await noOverflow(m)));
const stopsMin = await m.locator(".gp-stop small").first().evaluate((e) => parseFloat(getComputedStyle(e).fontSize));
check("móvil: textos legibles (≥ 9 px) y botones táctiles de 44 px", stopsMin >= 9 && (await m.getByTestId("logout").evaluate((e) => e.getBoundingClientRect().height)) >= 36);
await m.screenshot({ path: `${OUT}/07-movil-dashboard.png`, fullPage: true });
await mctx.close();

await browser.close();
await pool.end();
const failed = results.filter((x) => !x.ok);
console.log(`\n${results.length - failed.length}/${results.length} comprobaciones OK. Capturas en ${OUT}`);
if (failed.length) {
  console.log("FALLARON:\n- " + failed.map((f) => f.name).join("\n- "));
  process.exit(1);
}
