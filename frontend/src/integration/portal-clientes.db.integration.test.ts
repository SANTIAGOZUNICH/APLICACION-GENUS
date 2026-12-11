/**
 * Portal de Clientes contra un Postgres de PRUEBA real (mismas consultas que Neon): acceso (usuario + contraseña, único método; los antiguos ya no existen),
 * vencimientos, suspensión, intentos repetidos, aislamiento entre clientes, etapas desde datos reales, entregas parciales,
 * pedidos con varios productos, confirmación de recepción (sin tocar stock/estados/entregas), avisos sin duplicados y
 * administración. NO envía correos reales: el transporte se reemplaza. Se SALTA sin base local marcada.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const prod = { email: "it-portal-prod@laboratoriogenus.com.ar", sector: "PRODUCCION", displayName: "IT Producción" };
const RUN = randomUUID().slice(0, 6).toUpperCase();
const NAME_A = `IT PORTAL A ${RUN}`;
const NAME_B = `IT PORTAL B ${RUN}`;
const EMAIL_A = `compras-a-${RUN.toLowerCase()}@cliente-a.test`;
const EMAIL_B = `compras-b-${RUN.toLowerCase()}@cliente-b.test`;
const hdr = (ip = "203.0.113.7") => new Headers({ "x-forwarded-for": ip, "user-agent": "vitest" });
const HOURS = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();

describe.skipIf(Boolean(PROBLEM))(`Portal de Clientes en Postgres real${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];
  let planning: import("@/lib/planning/planning-service").PlanningService;
  let weekId = "";
  const ids: Record<string, string> = {};
  let A = { id: "", code: "" };
  let B = { id: "", code: "" };

  const auth = () => import("@/lib/portal/auth-service");
  const data = () => import("@/lib/portal/data-service");
  const admin = () => import("@/lib/portal/admin-service");
  const notify = () => import("@/lib/portal/notify-service");

  async function mkWork(client: string, product: string, sector: string, over: { status?: string; qty?: string; pedido?: string | null; completedAt?: string | null } = {}) {
    const it = await planning.createItem(weekId, { plannedDate: "2039-02-08", client, product, plannedQuantity: over.qty ?? "5000", unit: "un", sector, ...(sector === "ELABORACION" ? { branchOwner: "Cristian" } : sector === "CODIFICADO" ? {} : { line: "Línea 1" }) } as never, prod as never);
    await q("update work_items set operational_status = $2, production_pedido_id = $3::uuid, completed_at = $4::timestamptz where id = $1", [it.id, over.status ?? "pendiente", over.pedido ?? null, over.completedAt ?? null]);
    return it.id;
  }
  async function mkPedido(op: string, producto: string, cliente: string) {
    const [r] = await q("insert into production_pedidos (op, producto, cliente, estado, created_by, created_by_sector) values ($1, $2, $3, 'EN_PROCESO', 'IT', 'PRODUCCION') returning id::text as id", [op, producto, cliente]);
    return String(r!.id);
  }
  async function event(workId: string, type: string, at: string) {
    await q("insert into operational_events (work_item_id, type, actor_email, actor_sector, created_at) values ($1, $2, 'it', 'PRODUCCION', $3)", [workId, type, at]);
  }
  async function deliver(workId: string, product: string, client: string, qty: number, at: string, final = true) {
    const [wd] = await q(
      `insert into work_item_deliveries (work_item_id, product, client, source_sector, quantity, unit, actual_delivered_at, delivered_by, delivered_by_sector, status)
       values ($1, $2, $3, 'ENVASADO_MASIVO', $4, 'un', $5, 'IT', 'ENVASADO_MASIVO', 'ENTREGADO') returning id::text as id`,
      [workId, product, client, String(qty), at]
    );
    const [l] = await q(
      `insert into work_item_delivery_lines (work_item_id, delivery_id, idempotency_key, sequence, quantity, unit, kind, status, source_sector, delivered_by, delivered_by_sector, actual_delivered_at, cumulative_after)
       values ($1, $2, $3, 1, $4, 'un', $5, 'ACTIVA', 'ENVASADO_MASIVO', 'IT', 'ENVASADO_MASIVO', $6, $4) returning id::text as id`,
      [workId, wd!.id, `it-${randomUUID()}`, qty, final ? "FINAL" : "PARCIAL", at]
    );
    return String(l!.id);
  }
  const PASS = { A: "Cliente-A-Clave-2039", B: "Cliente-B-Clave-2039" } as const;
  const USER = { A: `cliente-a-${RUN.toLowerCase()}`, B: `cliente-b-${RUN.toLowerCase()}` } as const;
  /** Ingreso con usuario + contraseña (el único método). */
  async function login(who: "A" | "B", ip = "203.0.113.7", extra: { password?: string; remember?: boolean } = {}) {
    const { passwordLogin } = await import("@/lib/portal/user-auth-service");
    return passwordLogin({ username: USER[who], password: extra.password ?? PASS[who], remember: extra.remember, headers: hdr(ip) });
  }
  const fingerprint = async () =>
    JSON.stringify(await Promise.all([
      q("select id, status, quantity, actual_delivered_at, deleted_at from work_item_deliveries order by id"),
      q("select id, status, quantity, actual_delivered_at from work_item_delivery_lines order by id"),
      q("select id, operational_status, completed_at, planned_quantity, finished_qty from work_items order by id"),
      q("select count(*)::int n, coalesce(sum(quantity), 0)::float s from mp_stock_movements"),
      q("select codigo, stock_actual from mp_stock_balances order by codigo"),
    ]));

  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.GENUS_E2E_DATABASE_URL!;
    process.env.PORTAL_AUTH_SECRET = "it-portal-secret-".padEnd(40, "x");
    const { Pool, neonConfig } = await import("@neondatabase/serverless");
    neonConfig.webSocketConstructor = (await import("ws")).default as never;
    pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
    await assertMarkedDatabase(q);
    vi.resetModules();
    const { PlanningService } = await import("@/lib/planning/planning-service");
    const { DrizzlePlanningRepository } = await import("@/lib/planning/drizzle-repository");
    planning = new PlanningService(new DrizzlePlanningRepository());
    const weekStart = "2039-02-07";
    const week = (await planning.listWeeks(weekStart))[0] ?? (await planning.createWeek({ weekStart, label: "IT portal" }, prod as never));
    weekId = week.id;
    const adm = await admin();
    A = { id: "", code: "" };
    const a = await adm.createClient(prod, { displayName: `Cliente A ${RUN}`, aliases: [NAME_A] });
    const b = await adm.createClient(prod, { displayName: `Cliente B ${RUN}`, aliases: [NAME_B] });
    A = { id: a.id, code: a.publicCode };
    B = { id: b.id, code: b.publicCode };
    const { createPortalUser } = await import("@/lib/portal/user-admin-service");
    await createPortalUser(prod, { clientId: A.id, username: USER.A, password: PASS.A });
    await createPortalUser(prod, { clientId: B.id, username: USER.B, password: PASS.B });
    await q("update portal_users set must_change_password = false where client_id in ($1::uuid, $2::uuid)", [A.id, B.id]);

    // Cliente A: pedido con DOS productos (cada uno con su estado) + uno cancelado que no debe aparecer.
    const pedA1 = await mkPedido(`OP-A1-${RUN}`, "SHAMPOO A1", NAME_A);
    const pedA2 = await mkPedido(`OP-A2-${RUN}`, "CREMA A2", NAME_A);
    ids.a1elab = await mkWork(NAME_A, "SHAMPOO A1", "ELABORACION", { status: "en_curso", pedido: pedA1, qty: "300" });
    await event(ids.a1elab, "ITEM_ASSIGNED", "2026-10-05T13:00:00Z");
    ids.a2env = await mkWork(NAME_A, "CREMA A2", "ENVASADO_MASIVO", { status: "entregado", pedido: pedA2, qty: "5000", completedAt: HOURS(5) });
    // «Listo para entregar» = el último sector (Envasado, circuito A) registró su ENTREGA FINAL completa; sin ella un trabajo terminado NO es listo.
    ids.lineCrema = await deliver(ids.a2env, "CREMA A2", NAME_A, 5000, HOURS(4));
    ids.cancelado = await mkWork(NAME_A, "PRODUCTO CANCELADO A", "ENVASADO_MASIVO", { status: "pendiente" });
    await q("update work_items set operational_status = 'cancelado', operational_cancelled_at = now() where id = $1", [ids.cancelado]);
    // Cliente B: un producto con una entrega final y datos internos que NO deben filtrarse.
    const pedB = await mkPedido(`OP-B-${RUN}`, "GEL B SECRETO", NAME_B);
    ids.benv = await mkWork(NAME_B, "GEL B SECRETO", "ENVASADO_MASIVO", { status: "entregado", pedido: pedB, qty: "1000" });
    await q("update production_pedidos set estado = 'ENTREGADO' where id = $1::uuid", [pedB]); // entrega EFECTIVA al cliente
    ids.bdelivery = await deliver(ids.benv, "GEL B SECRETO", NAME_B, 1000, "2026-10-14T15:00:00Z");
    // La EVIDENCIA de la entrega al cliente (sin ella el Portal no muestra el pedido como entregado ni lista entregas).
    await q("insert into production_pedido_client_deliveries (production_pedido_id, quantity, delivered_at, registered_by, idempotency_key) values ($1::uuid, 1000, $2, 'IT', $3)", [pedB, "2026-10-14T15:00:00Z", `it-pc-cd-${RUN}`]);
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
  });

  // ───────────────────────── Acceso ─────────────────────────
  it("login con usuario + contraseña → sesión del cliente correcto; en la base solo hay hashes", async () => {
    const { resolvePortalSession } = await auth();
    const v = await login("A", "198.51.100.1");
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    const s = await resolvePortalSession(v.token);
    expect(s?.clientId).toBe(A.id);
    expect(s?.username).toBe(USER.A);
    const dump = JSON.stringify([await q("select * from portal_users where client_id = $1::uuid", [A.id]), await q("select * from portal_sessions"), await q("select * from portal_audit_events")]);
    expect(dump).not.toContain(PASS.A);
    expect(dump).not.toContain(v.token);
  });

  it("errores genéricos: usuario inexistente, contraseña mala, y el código de cliente o el correo NO sirven para ingresar", async () => {
    const { passwordLogin } = await import("@/lib/portal/user-auth-service");
    await q("update portal_rate_limits set hits = 0");
    const results = [
      await login("A", "198.51.100.2", { password: "mala-clave-123" }),
      await passwordLogin({ username: "no-existe-" + RUN, password: PASS.A, headers: hdr("198.51.100.3") }),
      await passwordLogin({ username: A.code, password: PASS.A, headers: hdr("198.51.100.4") }),
      await passwordLogin({ username: EMAIL_A, password: PASS.A, headers: hdr("198.51.100.5") }),
    ];
    for (const r of results) expect(r).toEqual({ ok: false, reason: "invalid" });
  });

  it("mecanismos antiguos eliminados: las funciones ya no existen y no se genera ningún código ni correo", async () => {
    const mod = (await auth()) as Record<string, unknown>;
    for (const f of ["requestLoginCode", "verifyLoginCode", "verifyLoginLink"]) expect(mod[f]).toBeUndefined();
    const before = (await q("select count(*)::int n from portal_login_challenges"))[0]!.n;
    const outbox = (await q("select count(*)::int n from portal_email_outbox"))[0]!.n;
    const adm = (await admin()) as Record<string, unknown>;
    for (const f of ["addClientEmail", "removeClientEmail", "inviteClientEmail"]) expect(adm[f]).toBeUndefined();
    // Las acciones de correo de la API de administración ya no existen (acción desconocida, 400).
    vi.doMock("@/lib/orders/actor", () => ({ resolveOrdersActor: async () => ({ email: prod.email, sector: prod.sector }) }));
    const { POST } = await import("@/app/api/v1/portal-admin/route");
    for (const action of ["add_email", "remove_email", "invite"]) {
      const res = await POST(new Request("http://localhost/api/v1/portal-admin", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, clientId: A.id, email: "x@y.test" }) }));
      expect(res.status).toBe(400);
    }
    vi.doUnmock("@/lib/orders/actor");
    expect((await q("select count(*)::int n from portal_login_challenges"))[0]!.n).toBe(before);
    expect((await q("select count(*)::int n from portal_email_outbox"))[0]!.n).toBe(outbox);
  });

  it("sesión: «mantener sesión» dura 30 días, sin marcar 12 h; vencida o cerrada no sirve; límite de intentos repetidos", async () => {
    const { resolvePortalSession, logoutPortalSession } = await auth();
    await q("update portal_rate_limits set hits = 0");
    const short = await login("A", "198.51.100.20");
    const long = await login("A", "198.51.100.20", { remember: true });
    if (!short.ok || !long.ok) throw new Error("login");
    expect(short.ttlSeconds).toBe(12 * 3600);
    expect(long.ttlSeconds).toBe(30 * 24 * 3600);
    const [d] = await q("select (select extract(epoch from expires_at - now())::int from portal_sessions where user_id is not null and client_id = $1::uuid order by created_at desc limit 1 offset 1) as s, (select extract(epoch from expires_at - now())::int from portal_sessions where client_id = $1::uuid order by created_at desc limit 1) as l", [A.id]);
    expect(Number(d!.s)).toBeLessThanOrEqual(12 * 3600);
    expect(Number(d!.l)).toBeGreaterThan(29 * 24 * 3600);
    await q("update portal_sessions set expires_at = now() - interval '1 second' where client_id = $1::uuid and revoked_at is null", [A.id]);
    expect(await resolvePortalSession(short.token)).toBeNull();
    const v2 = await login("A", "198.51.100.21");
    if (!v2.ok) throw new Error("login2");
    await logoutPortalSession(v2.token);
    expect(await resolvePortalSession(v2.token)).toBeNull();
    // intentos repetidos: tras superar el límite por usuario, se rechaza aunque la contraseña sea correcta
    await q("update portal_rate_limits set hits = 0");
    let limited = false;
    for (let i = 0; i < 20 && !limited; i++) {
      const r = await login("A", `192.0.2.${i + 1}`, { password: "mala-clave-123" });
      if (!r.ok && (r.reason === "rate_limited" || r.reason === "locked")) limited = true;
    }
    expect(limited).toBe(true);
    expect((await login("A", "192.0.2.200")).ok).toBe(false);
    await q("update portal_rate_limits set hits = 0");
    await q("update portal_users set failed_attempts = 0, locked_until = null, last_failed_at = null where client_id = $1::uuid", [A.id]);
  });

  it("cliente suspendido: sesiones cerradas al instante y no puede ingresar; al reactivar vuelve a entrar", async () => {
    const { resolvePortalSession } = await auth();
    const { setClientStatus } = await admin();
    await q("update portal_rate_limits set hits = 0");
    const v = await login("B", "198.51.100.30");
    if (!v.ok) throw new Error("login B");
    await setClientStatus(prod, B.id, "SUSPENDIDO", "Prueba de suspensión");
    expect(await resolvePortalSession(v.token)).toBeNull();
    expect((await login("B", "198.51.100.31")).ok).toBe(false);
    await setClientStatus(prod, B.id, "ACTIVO", null);
    await q("update portal_rate_limits set hits = 0");
    await q("update portal_users set failed_attempts = 0, locked_until = null, last_failed_at = null where client_id = $1::uuid", [B.id]);
    expect((await login("B", "198.51.100.32")).ok).toBe(true);
  });

  // ───────────────────────── Datos, etapas y aislamiento ─────────────────────────
  it("aislamiento: cada cliente ve SOLO lo suyo y nada interno (ids, trabajos cancelados, otros clientes)", async () => {
    const { loadPortalOverview } = await data();
    const { toClientPayload } = await import("@/lib/portal/overview");
    const a = toClientPayload((await loadPortalOverview(A.id)).overview);
    const b = toClientPayload((await loadPortalOverview(B.id)).overview);
    expect(a.products.map((p) => p.product).sort()).toEqual(["CREMA A2", "SHAMPOO A1"]);
    expect(b.products.map((p) => p.product)).toEqual(["GEL B SECRETO"]);
    const ja = JSON.stringify(a);
    const jb = JSON.stringify(b);
    expect(ja).not.toContain("GEL B");
    expect(jb).not.toContain("SHAMPOO A1");
    expect(ja).not.toContain("CANCELADO");
    for (const id of Object.values(ids)) {
      expect(ja).not.toContain(id);
      expect(jb).not.toContain(id);
    }
    for (const forbidden of ["formula", "fórmula", "costo", "margen", "observ", "materia_prima", "created_by", "it-portal-prod"]) {
      expect(ja.toLowerCase()).not.toContain(forbidden);
    }
    // El id opaco de un producto de B no existe para A.
    expect(a.products.some((p) => b.products.some((x) => x.id === p.id))).toBe(false);
  });

  it("etapas reales: Elaboración con su fecha de asignación; entrega final de Envasado = Listo; pedido con varios productos", async () => {
    const { loadPortalOverview } = await data();
    const { overview } = await loadPortalOverview(A.id, new Date());
    const shampoo = overview.products.find((p) => p.product === "SHAMPOO A1")!;
    const crema = overview.products.find((p) => p.product === "CREMA A2")!;
    expect(shampoo.stage).toBe("ELABORACION");
    expect(shampoo.orderRef).toBe(`OP-A1-${RUN}`);
    expect(shampoo.countdown).toMatchObject({ totalDays: 10, startedDate: "2026-10-05" });
    expect(shampoo.countdown!.remainingDays).toBeGreaterThanOrEqual(0);
    expect(crema.stage).toBe("LISTO");
    expect(crema.quantities).toMatchObject({ requested: 5000, delivered: 0, available: 5000 });
    expect(overview.summary).toMatchObject({ elaboracion: 1, listos: 1, inProcess: 2 });
    expect(overview.ready).toHaveLength(1);
    expect(crema.deliveries).toHaveLength(0); // listo ≠ entregado al cliente
  });

  it("pasos: Elaboración→Envasado→Codificado (sigue en finalización, NO entregado)→entrega final de Codificado→Listo→Entregado", async () => {
    const { loadPortalOverview } = await data();
    const ped = await mkPedido(`OP-FLOW-${RUN}`, "LOCION FLUJO", NAME_A);
    const elab = await mkWork(NAME_A, "LOCION FLUJO", "ELABORACION", { status: "completo", pedido: ped, qty: "800" });
    await event(elab, "ITEM_ASSIGNED", "2026-10-01T12:00:00Z");
    const now = new Date(Date.now() + 5_000);
    const stageOf = async () => (await loadPortalOverview(A.id, now)).overview.products.find((p) => p.product === "LOCION FLUJO")!;
    expect((await stageOf()).stage).toBe("ELABORACION"); // terminada en traspaso: todavía no pasó a Envasado
    const env = await mkWork(NAME_A, "LOCION FLUJO", "ENVASADO_PREMIUM", { status: "pendiente", pedido: ped, qty: "800" });
    await event(env, "ITEM_ASSIGNED", "2026-10-08T10:00:00Z");
    // Fecha de Envasado ya alcanzada (el portal no muestra el sector antes de su fecha planificada).
    await q("update work_items set planned_date = '2026-10-09' where id = $1", [env]);
    // Asignado a Envasado, pero Elaboración todavía NO entregó: sigue en Elaboración.
    expect((await stageOf()).stage).toBe("ELABORACION");
    await event(elab, "SENT_TO_ENVASADO", "2026-10-09T10:00:00Z");
    await event(env, "RECEIVED_FROM_ELABORACION", "2026-10-09T10:00:00Z");
    const s1 = await stageOf();
    expect(s1.stage).toBe("ENVASADO");
    expect(s1.countdown).toMatchObject({ totalDays: 5, startedDate: "2026-10-09" });
    // Envasado envía a Codificado: MISMO trabajo, sector CODIFICADO (sin línea), en curso → sigue «en finalización», nunca entregado.
    await q("update work_items set sector = 'CODIFICADO', line = null, via_codificado = true, sent_to_codificado_at = now(), operational_status = 'en_curso' where id = $1", [env]);
    const s2 = await stageOf();
    expect(s2.stage).toBe("ENVASADO");
    expect(s2.substage).toBe("FINALIZACION");
    expect(s2.quantities.delivered).toBe(0);
    // Codificado termina: solo falta entregar → Listo para entregar.
    await q("update work_items set operational_status = 'revision', completed_at = $2::timestamptz where id = $1", [env, HOURS(0.05)]);
    // Codificado terminó, pero sin su entrega final todavía no es «Listo».
    expect(await stageOf()).toMatchObject({ stage: "ENVASADO", substage: "FINALIZACION" });
    await q("update work_items set operational_status = 'entregado' where id = $1", [env]);
    await deliver(env, "LOCION FLUJO", NAME_A, 800, HOURS(0.02));
    expect((await stageOf()).stage).toBe("LISTO");
    // Entrega efectiva al cliente (estado del pedido) → Entregado.
    await q("update production_pedidos set estado = 'ENTREGADO' where id = $1::uuid", [ped]);
    expect((await stageOf()).stage).toBe("ENTREGADO");
    ids.flowEnv = env;
  });

  it("entrega parcial: 5.000 solicitadas, 2.000 entregadas, 3.000 pendientes — no se marca entregado antes de tiempo", async () => {
    const { loadPortalOverview } = await data();
    const ped = await mkPedido(`OP-PARC-${RUN}`, "SERUM PARCIAL", NAME_A);
    const w = await mkWork(NAME_A, "SERUM PARCIAL", "ENVASADO_MASIVO", { status: "en_curso", pedido: ped, qty: "5000" });
    await deliver(w, "SERUM PARCIAL", NAME_A, 2000, "2026-10-15T14:00:00Z", false);
    const p = (await loadPortalOverview(A.id)).overview.products.find((x) => x.product === "SERUM PARCIAL")!;
    expect(p.stage).not.toBe("ENTREGADO");
    expect(p.partialDelivery).toBe(true);
    expect(p.quantities).toMatchObject({ requested: 5000, delivered: 0, available: 2000, pending: 3000 });
    expect(p.deliveries).toHaveLength(0);
  });

  it("una transferencia interna (traspaso entre sectores) NO es una entrega al cliente", async () => {
    const { loadPortalOverview } = await data();
    const before = (await loadPortalOverview(A.id)).overview.deliveries.length;
    await q("insert into operational_events (work_item_id, type, actor_email, actor_sector) values ($1, 'DELIVERED_TO_ENVASADO', 'it', 'ELABORACION')", [ids.a1elab]);
    await q("update work_items set operational_status = 'entregado' where id = $1", [ids.a1elab]);
    const o = (await loadPortalOverview(A.id)).overview;
    expect(o.deliveries.length).toBe(before);
    expect(o.products.find((p) => p.product === "SHAMPOO A1")!.stage).not.toBe("ENTREGADO");
    await q("update work_items set operational_status = 'en_curso' where id = $1", [ids.a1elab]);
  });

  // ───────────────────────── Confirmación de recepción ─────────────────────────
  it("confirmar recepción: constancia con fecha/hora y usuario, auditada, aviso a Producción, sin tocar operación; no duplica y persiste", async () => {
    const { loadPortalOverview, confirmReceipt, getReceiptPreview } = await data();
    const { resolvePortalSession } = await auth();
    await q("update portal_rate_limits set hits = 0");
    const v = await login("B", "198.51.100.40");
    if (!v.ok) throw new Error("login B");
    const session = (await resolvePortalSession(v.token))!;
    const o = (await loadPortalOverview(B.id)).overview;
    const d = o.deliveries[0]!;
    expect(d.canConfirm).toBe(true);
    expect(await getReceiptPreview(session, d.id)).toMatchObject({ product: "GEL B SECRETO", quantity: 1000 });
    const before = await fingerprint();
    const r = await confirmReceipt(session, d.id, "iphash");
    expect(r.ok).toBe(true);
    expect(await fingerprint()).toBe(before); // stock, movimientos, consumos, lotes, cantidades y estados intactos
    const dup = await confirmReceipt(session, d.id, "iphash");
    expect(dup).toEqual({ ok: false, reason: "already_confirmed" });
    expect(await q("select 1 from portal_receipt_confirmations where client_id = $1::uuid", [B.id])).toHaveLength(1);
    const [row] = await q("select confirmed_by_email, quantity, delivered_at from portal_receipt_confirmations where client_id = $1::uuid", [B.id]);
    expect(row).toMatchObject({ confirmed_by_email: `usuario:${USER.B}`, quantity: "1000" });
    expect((await q("select 1 from portal_audit_events where client_id = $1::uuid and event_type = 'RECEPCION_CONFIRMADA'", [B.id])).length).toBe(1);
    expect((await q("select sectors from os_notifications where kind = 'PORTAL_RECEPCION'")).length).toBeGreaterThanOrEqual(1);
    const after = (await loadPortalOverview(B.id)).overview.deliveries[0]!;
    expect(after.canConfirm).toBe(false);
    expect(after.confirmation?.by).toBe(`usuario:${USER.B}`);
    // Un cliente no puede confirmar la entrega de otro (id opaco ajeno → no existe).
    const sessionA = { ...session, clientId: A.id };
    expect(await confirmReceipt(sessionA, d.id, null)).toEqual({ ok: false, reason: "not_found" });
  });

  it("solo hay «Confirmar recepción» donde GENUS OS registró una entrega final física", async () => {
    const { loadPortalOverview } = await data();
    const o = (await loadPortalOverview(A.id)).overview;
    const crema = o.products.find((p) => p.product === "CREMA A2")!; // lista, sin entrega registrada
    expect(crema.deliveries).toHaveLength(0);
    expect(o.deliveries.every((d) => d.canConfirm || d.confirmation)).toBe(true);
  });

  // ───────────────────────── Avisos ─────────────────────────
  it("aviso «producto listo»: una sola vez por entrega final del último sector, sin duplicar al repetir el escaneo y SIN encolar ningún correo", async () => {
    const { scanPortalNotifications } = await notify();
    await q("delete from portal_notifications where client_id = $1::uuid", [A.id]);
    const outbox = (await q("select count(*)::int n from portal_email_outbox"))[0]!.n;
    const first = await scanPortalNotifications(new Date());
    const second = await scanPortalNotifications(new Date());
    expect(second.readyNotified).toBe(0);
    expect(first.readyNotified).toBeGreaterThanOrEqual(1);
    const rows = await q("select dedupe_key, body from portal_notifications where client_id = $1::uuid and kind = 'LISTO_PARA_ENTREGAR'", [A.id]);
    expect(rows.length).toBe(first.readyNotified + first.readySilenced);
    expect(rows.some((r) => String(r.body).includes("CREMA A2") && String(r.body).includes("5.000"))).toBe(true);
    // Ya no existe el envío por correo: el aviso interno sigue, el outbox no crece.
    expect((await q("select count(*)::int n from portal_email_outbox"))[0]!.n).toBe(outbox);
    expect((await q("select count(*)::int n from portal_notifications where client_id = $1::uuid and email_outbox_id is not null", [A.id]))[0]!.n).toBe(0);
    // Aislamiento: B no recibió nada de A.
    expect((await q("select count(*)::int n from portal_notifications where client_id = $1::uuid and body like '%CREMA A2%'", [B.id]))[0]!.n).toBe(0);
  });

  it("producto que ya estaba listo hace días (más de 48 h): queda registrado como leído, sin aviso nuevo", async () => {
    const { scanPortalNotifications } = await notify();
    await q("update work_item_delivery_lines set actual_delivered_at = now() - interval '10 days' where id = $1::uuid", [ids.lineCrema]);
    await q("delete from portal_notifications where client_id = $1::uuid", [A.id]);
    const s = await scanPortalNotifications(new Date());
    expect(s.readySilenced).toBeGreaterThanOrEqual(1);
  });

  // ───────────────────────── Administración ─────────────────────────
  it("administración: solo Producción/Dirección; un nombre pertenece a un solo cliente; el código es único y estable", async () => {
    const adm = await admin();
    await expect(adm.listClients({ email: "x@y.z", sector: "ENVASADO_MASIVO" })).rejects.toMatchObject({ status: 403 });
    await expect(adm.addClientAlias(prod, A.id, NAME_B)).rejects.toMatchObject({ status: 409, code: "ALIAS_TAKEN" });
    const clients = await adm.listClients(prod);
    const codes = clients.map((c) => c.publicCode);
    expect(new Set(codes).size).toBe(codes.length);
    expect(clients.find((c) => c.id === A.id)!.publicCode).toBe(A.code);
    const problems = await adm.linkingProblems(prod);
    expect(Array.isArray(problems.unmappedClients)).toBe(true);
    const prev = await adm.previewClient(prod, A.id);
    expect(prev.products.length).toBeGreaterThan(0);
    await expect(adm.setClientStatus(prod, A.id, "SUSPENDIDO", "")).rejects.toMatchObject({ status: 400 });
  });

  it("desactivar el usuario cierra sus sesiones al instante; reactivar permite volver a entrar", async () => {
    const { resolvePortalSession } = await auth();
    const { setPortalUserStatus } = await import("@/lib/portal/user-admin-service");
    await q("update portal_rate_limits set hits = 0");
    const v = await login("A", "198.51.100.50");
    if (!v.ok) throw new Error("login");
    const [u] = await q("select id::text as id from portal_users where client_id = $1::uuid and removed_at is null", [A.id]);
    await setPortalUserStatus(prod, String(u!.id), false);
    expect(await resolvePortalSession(v.token)).toBeNull();
    expect((await login("A", "198.51.100.51")).ok).toBe(false);
    await setPortalUserStatus(prod, String(u!.id), true);
    expect((await login("A", "198.51.100.52")).ok).toBe(true);
  });
});
