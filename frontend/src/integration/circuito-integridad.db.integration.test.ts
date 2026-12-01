/**
 * Detector periódico de inconsistencias del circuito (migración 0104) contra un Postgres de PRUEBA real.
 *
 * Siembra cada inconsistencia (caso «26492» cerrado con 2.640 de 5.000, entregado al cliente > producido, entregas finales y de cliente
 * duplicadas, programado vencido sin aviso, outbox varado / fallido / expirado, cron caído, pedido sin ID, ID divergente, objetivo divergente,
 * tránsito doble) y verifica: hallazgo, dedupe (2 corridas = 1 hallazgo y 1 alerta), resolución automática, IGNORADO que no se reabre,
 * autofix APAGADO = 0 escrituras operativas, autofix ENCENDIDO = solo lo seguro (con bitácora) y 0 notificaciones retroactivas.
 * El sender de web-push es SIEMPRE un mock. Se SALTA sin base local marcada.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const direccion = { email: "it-ci-direccion@laboratoriogenus.com.ar", sector: "DIRECCION", displayName: "IT Dirección" };
const produccion = { email: "it-ci-prod@laboratoriogenus.com.ar", sector: "PRODUCCION", displayName: "IT Producción" };
const RUN = randomUUID().slice(0, 6).toUpperCase();
const NAME_X = `IT CI X ${RUN}`;
const NAME_Y = `IT CI Y ${RUN}`;
const NAME_NONE = `IT CI NADIE ${RUN}`;
const VAPID = { publicKey: "k", privateKey: "k", subject: "mailto:x@y.z" };
const HOURS = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
/** Fecha de Buenos Aires (YYYY-MM-DD) de hace `h` horas. */
const baDate = (h: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires" }).format(new Date(Date.now() - h * 3_600_000));

describe.skipIf(Boolean(PROBLEM))(`Circuito: detector de integridad en Postgres real${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];
  let planning: import("@/lib/planning/planning-service").PlanningService;
  let weekId = "";
  let X = { id: "", code: "" };
  let Y = { id: "", code: "" };
  const ids: Record<string, string> = {};
  const push = () => import("@/lib/portal/push/push-service");
  const detector = () => import("@/lib/circuito-integridad/runner");

  async function mkPedido(op: string, producto: string, cliente: string, o: { q?: number | null; estado?: string; cid?: string | null } = {}) {
    const [r] = await q(
      "insert into production_pedidos (op, producto, cliente, estado, q, portal_client_id, created_by, created_by_sector) values ($1, $2, $3, $4, $5, $6::uuid, 'IT', 'PRODUCCION') returning id::text as id",
      [op, producto, cliente, o.estado ?? "EN_ENVASADO", o.q === undefined ? 1000 : o.q, o.cid === undefined ? X.id : o.cid]
    );
    return String(r!.id);
  }
  async function mkWork(client: string, product: string, sector: string, o: { status?: string; qty?: string; pedido?: string | null; cid?: string | null } = {}) {
    const it = await planning.createItem(weekId, { plannedDate: "2039-04-04", client, product, plannedQuantity: o.qty ?? "1000", unit: "un", sector, ...(sector === "ELABORACION" ? { branchOwner: "Cristian" } : sector === "CODIFICADO" ? {} : { line: "Línea 1" }) } as never, produccion as never);
    await q("update work_items set operational_status = $2, production_pedido_id = $3::uuid, portal_client_id = $4::uuid where id = $1", [it.id, o.status ?? "pendiente", o.pedido ?? null, o.cid ?? null]);
    return it.id;
  }
  /** Entrega final real (línea ACTIVA) sembrada por SQL: permite sembrar duplicados que el circuito jamás generaría. */
  const mkLine = (workId: string, quantity: number, at: string, key: string) =>
    q(
      "insert into work_item_delivery_lines (work_item_id, idempotency_key, quantity, unit, source_sector, delivered_by, delivered_by_sector, actual_delivered_at) values ($1::uuid, $2, $3, 'un', 'ENVASADO_MASIVO', 'it', 'PRODUCCION', $4::timestamptz)",
      [workId, key, quantity, at]
    );
  const mkClientDelivery = (pedidoId: string, quantity: number, at: string, key: string, by = "it@x") =>
    q("insert into production_pedido_client_deliveries (production_pedido_id, quantity, delivered_at, registered_by, idempotency_key) values ($1::uuid, $2, $3::timestamptz, $4, $5)", [pedidoId, quantity, at, by, key]);
  const mkOutbox = async (clientId: string, tag: string, o: { status: string; nextAttemptAt?: string; processedAt?: string | null; lastError?: string | null; eventType?: string }) => {
    const [r] = await q(
      `insert into portal_push_outbox (client_id, order_key, order_ref, order_opaque_id, product_key, event_type, title, body, url, status, next_attempt_at, processed_at, last_error, created_at)
       values ($1::uuid, $2, $3, $4, '', $5, 't', 'b', '/entregas', $6, $7::timestamptz, $8::timestamptz, $9, $10::timestamptz) returning id::text as id`,
      [clientId, `op:${tag}`, tag, `opaque-${tag}`, o.eventType ?? "ENVASADO", o.status, o.nextAttemptAt ?? HOURS(0), o.processedAt ?? null, o.lastError ?? null, HOURS(3)]
    );
    return String(r!.id);
  };

  const findings = (rule: string, status = "ABIERTO") => q("select id::text as id, rule_code, severity, subject_id, status, occurrences, details, dedupe_key, resolution, resolved_by, alert_id::text as alert_id from circuit_integrity_findings where rule_code = $1 and status = $2 order by first_seen_at", [rule, status]);
  const openFor = async (rule: string, subject: string) => (await findings(rule)).filter((f) => f.subject_id === subject);
  const alerts = () => q("select id::text as id, title, message, sectors from os_notifications where kind = 'integridad_circuito' order by created_at");
  const corrections = (rule: string) => q("select action, before, after, applied_by from circuit_integrity_corrections where rule_code = $1", [rule]);
  /** Huella de TODO lo operativo que el detector con autofix apagado no puede tocar. */
  const operational = async () =>
    (await q(`select
      (select md5(coalesce(string_agg(id::text || coalesce(portal_client_id::text, '') || coalesce(estado, '') || coalesce(q::text, '') || coalesce(updated_at::text, ''), ',' order by id), '')) from production_pedidos) as pedidos,
      (select md5(coalesce(string_agg(id::text || coalesce(portal_client_id::text, '') || operational_status || coalesce(finished_qty, '') || planned_quantity || coalesce(updated_at::text, ''), ',' order by id), '')) from work_items) as works,
      (select md5(coalesce(string_agg(id::text || status || quantity::text, ',' order by id), '')) from work_item_delivery_lines) as lines,
      (select md5(coalesce(string_agg(id::text || coalesce(voided_at::text, ''), ',' order by id), '')) from production_pedido_client_deliveries) as client_deliveries,
      (select md5(coalesce(string_agg(id::text || status, ',' order by id), '')) from portal_push_outbox) as outbox,
      (select md5(coalesce(string_agg(client_id::text || order_key || last_rank::text, ',' order by client_id, order_key), '')) from portal_push_order_state) as push_state,
      (select count(*)::int from portal_notifications) as portal_notifications,
      (select count(*)::int from os_notifications where kind <> 'integridad_circuito') as os_notifications_other`))[0]!;
  const sendMock = () => vi.fn(async () => undefined);
  const workerDeps = () => {
    const sender = sendMock();
    return { sender, runPushWorker: async (clientId: string) => (await push()).runPushWorker({ trigger: "inmediato", onlyClientId: clientId, sender, vapid: VAPID }) };
  };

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
    const weekStart = "2039-04-04";
    const week = (await planning.listWeeks(weekStart))[0] ?? (await planning.createWeek({ weekStart, label: "IT circuito integridad" }, produccion as never));
    weekId = week.id;
    const adm = await import("@/lib/portal/admin-service");
    const a = await adm.createClient(produccion, { displayName: `Cliente X ${RUN}`, aliases: [NAME_X], emails: [] });
    const b = await adm.createClient(produccion, { displayName: `Cliente Y ${RUN}`, aliases: [NAME_Y], emails: [] });
    X = { id: a.id, code: a.publicCode };
    Y = { id: b.id, code: b.publicCode };
    await (await push()).setClientPilot(direccion, X.id, true); // piloto de X (baseline sin pedidos)
  }, 180_000);

  afterAll(async () => {
    await pool?.end();
  });

  // ───────────────────────── Caso 26492: hallazgo, dedupe, alerta única, resolución automática ─────────────────────────
  it("caso «26492» (cerrado 2.640/5.000): 1 hallazgo ALTA con detalle, 2 corridas = 1 hallazgo y 1 alerta; resuelve solo y marca la alerta", async () => {
    const { runCircuitoIntegridad } = await detector();
    ids.p1 = await mkPedido(`26492-${RUN}`, "SERUM AH+NIA+PDRN", NAME_X, { q: 5000, estado: "ENTREGADO" });
    ids.w1 = await mkWork(NAME_X, "SERUM AH+NIA+PDRN", "ENVASADO_MASIVO", { pedido: ids.p1, status: "entregado", qty: "5000", cid: X.id });
    await mkLine(ids.w1, 2640, HOURS(30), `it-1-${RUN}`);

    const r1 = await runCircuitoIntegridad({ mode: "light" });
    expect(r1.ok).toBe(true);
    expect(r1.skipped).toBeUndefined();
    expect(r1.errors).toEqual([]);
    const f1 = await openFor("R01", ids.p1);
    expect(f1).toHaveLength(1);
    expect(f1[0]).toMatchObject({ severity: "ALTA", occurrences: 1 });
    expect(f1[0]!.details).toMatchObject({ variant: "a", solicitado: 5000, producido: 2640, diferencia: 2360 });
    expect((await alerts()).filter((a) => a.title.includes("26492"))).toHaveLength(1);
    const alertCountAfter1 = (await alerts()).length;

    const r2 = await runCircuitoIntegridad({ mode: "light" });
    expect(r2.newFindings).toBe(0);
    const f2 = await openFor("R01", ids.p1);
    expect(f2).toHaveLength(1);
    expect(f2[0]).toMatchObject({ id: f1[0]!.id, occurrences: 2 }); // el MISMO hallazgo
    expect((await alerts()).length).toBe(alertCountAfter1); // sin alerta nueva
    const sectors = (await alerts()).find((a) => a.title.includes("26492"))!.sectors as string[];
    expect(sectors.sort()).toEqual(["ADMINISTRACION", "DIRECCION", "PRODUCCION"]);
    // Latido de corridas
    expect((await q("select count(*)::int as n from circuit_integrity_runs where finished_at is not null and ok is true"))[0]!.n).toBeGreaterThanOrEqual(2);

    // Resolución automática: Producción reabre (la condición desaparece).
    await q("update production_pedidos set estado = 'EN_ENVASADO' where id = $1::uuid", [ids.p1]);
    const r3 = await runCircuitoIntegridad({ mode: "light" });
    expect(r3.resolved).toBeGreaterThanOrEqual(1);
    expect(await openFor("R01", ids.p1)).toEqual([]);
    const resolved = (await findings("R01", "RESUELTO")).filter((f) => f.subject_id === ids.p1);
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({ resolution: "auto: ya no se cumple", resolved_by: "cron" });
    expect((await alerts()).find((a) => a.id === f1[0]!.alert_id)!.title).toMatch(/^RESUELTO — /);
  });

  it("un hallazgo IGNORADO (merma aceptada) no se reabre aunque la condición persista", async () => {
    const { runCircuitoIntegridad, ignoreFinding } = await detector();
    const { getDb } = await import("@/lib/db/client");
    await q("update production_pedidos set estado = 'ENTREGADO' where id = $1::uuid", [ids.p1]);
    await runCircuitoIntegridad({ mode: "light" });
    const [f] = await openFor("R01", ids.p1);
    expect(f).toBeDefined(); // reapareció como hallazgo NUEVO
    expect(await ignoreFinding(getDb() as never, String(f!.id), "produccion@x", "merma aceptada por Producción")).toBe(true);
    const before = (await alerts()).length;
    await runCircuitoIntegridad({ mode: "light" });
    expect(await openFor("R01", ids.p1)).toEqual([]);
    expect((await findings("R01", "IGNORADO")).filter((x) => x.subject_id === ids.p1)).toHaveLength(1);
    expect((await alerts()).length).toBe(before);
    await q("update production_pedidos set estado = 'EN_ENVASADO' where id = $1::uuid", [ids.p1]);
    await runCircuitoIntegridad({ mode: "light" });
  });

  // ───────────────────────── Siembra completa ─────────────────────────
  it("siembra todas las inconsistencias (el estado push de los pedidos se asienta ANTES de sembrar el programado vencido)", async () => {
    // R02: entregado al cliente (700) > producido (500).
    ids.p2 = await mkPedido(`R02-${RUN}`, "GEL R02", NAME_X, { q: 1000 });
    ids.w2 = await mkWork(NAME_X, "GEL R02", "ENVASADO_MASIVO", { pedido: ids.p2, status: "en_curso", cid: X.id });
    await mkLine(ids.w2, 500, HOURS(5), `it-2-${RUN}`);
    await mkClientDelivery(ids.p2, 700, HOURS(2), `k-r02-${RUN}`);
    // R05a: dos entregas finales ACTIVAS idénticas (mismo trabajo, instante y cantidad).
    ids.p3 = await mkPedido(`R05A-${RUN}`, "GEL R05A", NAME_X, { q: 5000 });
    ids.w3 = await mkWork(NAME_X, "GEL R05A", "ENVASADO_MASIVO", { pedido: ids.p3, status: "en_curso", qty: "5000", cid: X.id });
    const at3 = HOURS(6);
    await mkLine(ids.w3, 1000, at3, `it-3a-${RUN}`);
    await mkLine(ids.w3, 1000, at3, `it-3b-${RUN}`);
    // R05b: dos entregas al cliente repetidas sin clave (corregible) y otras dos con clave del cliente (no corregible).
    ids.p4 = await mkPedido(`R05B1-${RUN}`, "GEL R05B1", NAME_X, { q: 1000 });
    ids.w4 = await mkWork(NAME_X, "GEL R05B1", "ENVASADO_MASIVO", { pedido: ids.p4, status: "en_curso", cid: X.id });
    await mkLine(ids.w4, 1000, HOURS(8), `it-4-${RUN}`);
    const at4 = HOURS(1);
    await mkClientDelivery(ids.p4, 100, at4, `auto:${randomUUID()}`);
    await mkClientDelivery(ids.p4, 100, at4, `auto:${randomUUID()}`);
    ids.p4b = await mkPedido(`R05B2-${RUN}`, "GEL R05B2", NAME_X, { q: 1000 });
    ids.w4b = await mkWork(NAME_X, "GEL R05B2", "ENVASADO_MASIVO", { pedido: ids.p4b, status: "en_curso", cid: X.id });
    await mkLine(ids.w4b, 1000, HOURS(8), `it-4b-${RUN}`);
    await mkClientDelivery(ids.p4b, 100, at4, `auto:${randomUUID()}`);
    await mkClientDelivery(ids.p4b, 100, at4, `ui-${randomUUID()}`);
    // R05c: Envasado entregado con hijo de Codificado, entregas finales en ambos.
    ids.p5c = await mkPedido(`R05C-${RUN}`, "GEL R05C", NAME_X, { q: 1000 });
    ids.w5p = await mkWork(NAME_X, "GEL R05C", "ENVASADO_MASIVO", { pedido: ids.p5c, status: "entregado", cid: X.id });
    ids.w5c = await mkWork(NAME_X, "GEL R05C", "CODIFICADO", { pedido: ids.p5c, status: "entregado", cid: X.id });
    await q("update work_items set parent_work_item_id = $1::uuid where id = $2::uuid", [ids.w5p, ids.w5c]);
    await mkLine(ids.w5p, 600, HOURS(9), `it-5p-${RUN}`);
    await mkLine(ids.w5c, 400, HOURS(8), `it-5c-${RUN}`);
    // R11: embaladas (4800) < finalizadas (5000).
    ids.p11 = await mkPedido(`R11-${RUN}`, "GEL R11", NAME_X, { q: 5000 });
    ids.w11 = await mkWork(NAME_X, "GEL R11", "ENVASADO_MASIVO", { pedido: ids.p11, status: "en_curso", qty: "5000", cid: X.id });
    await q("update work_items set packaging_total_units = 4800, finished_qty = '5000' where id = $1::uuid", [ids.w11]);
    // R09a / R09b / R09c: pedido sin ID con nombre único, pedido sin ID con nombre desconocido, trabajo con ID de otro cliente.
    ids.p9a = await mkPedido(`R09A-${RUN}`, "GEL R09A", NAME_X, { q: 1000, estado: "INGRESO", cid: null });
    ids.p9b = await mkPedido(`R09B-${RUN}`, "GEL R09B", NAME_NONE, { q: 1000, estado: "INGRESO", cid: null });
    ids.p9c = await mkPedido(`R09C-${RUN}`, "GEL R09C", NAME_X, { q: 1000, estado: "INGRESO" });
    ids.w9c = await mkWork(NAME_X, "GEL R09C", "ENVASADO_MASIVO", { pedido: ids.p9c, status: "pendiente", cid: Y.id });
    // Asentar el estado push (baseline/transiciones simuladas) de todo lo anterior: lo que sigue no mezcla avisos viejos con los de esta prueba.
    const settle = workerDeps();
    await (await push()).runPushWorker({ sender: settle.sender, vapid: VAPID });
    expect(settle.sender).not.toHaveBeenCalled();

    // R06: fecha programada de Elaboración vencida (ayer), sin avance, cliente en piloto, sin aviso ni estado push.
    ids.p6 = await mkPedido(`R06-${RUN}`, "GEL R06", NAME_X, { q: 1000, estado: "INGRESO" });
    ids.w6 = await mkWork(NAME_X, "GEL R06", "ELABORACION", { pedido: ids.p6, status: "pendiente", cid: X.id });
    await q("update work_items set planned_date = $2::date where id = $1::uuid", [ids.w6, baDate(30)]);
    // R07a/b: outbox varado, fallido y expirado «aviso vencido» (el estado ya notificado consumió la transición).
    ids.o7a = await mkOutbox(X.id, `stuck-${RUN}`, { status: "PENDIENTE", nextAttemptAt: HOURS(1) });
    ids.o7b = await mkOutbox(X.id, `failed-${RUN}`, { status: "FALLIDA", processedAt: HOURS(1), lastError: "410 Gone" });
    ids.o7e = await mkOutbox(X.id, `expired-${RUN}`, { status: "EXPIRADA", processedAt: HOURS(2), lastError: "aviso vencido", eventType: "LISTO" });
    await q("insert into portal_push_order_state (client_id, order_key, order_ref, last_rank, baseline) values ($1::uuid, $2, $3, 5, false) on conflict do nothing", [X.id, `op:expired-${RUN}`, `expired-${RUN}`]);
    // R07c: el cron dejó de correr hace 1 hora.
    await q(
      `insert into portal_push_worker_runs (id, last_cron_at, last_cron_ok, runs_total) values (1, $1::timestamptz, true, 5)
       on conflict (id) do update set last_cron_at = excluded.last_cron_at, last_cron_ok = true`,
      [HOURS(1)]
    );
    expect((await q("select count(*)::int as n from production_pedidos where op like $1", [`%${RUN}`]))[0]!.n).toBeGreaterThan(8);
  }, 120_000);

  // ───────────────────────── Autofix APAGADO: solo detecta ─────────────────────────
  it("autofix APAGADO (por defecto): detecta TODAS las inconsistencias y no escribe NADA en tablas operativas", async () => {
    const { runCircuitoIntegridad } = await detector();
    const before = await operational();
    const alertsBefore = (await alerts()).length;
    const r = await runCircuitoIntegridad({ mode: "full", autofix: false, since: "2000-01-01", r08Clients: 5 });
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.autofix).toMatchObject({ enabled: false, applied: 0, failed: 0 });
    expect(await operational()).toEqual(before); // 0 escrituras operativas, 0 notificaciones nuevas del circuito

    const one = async (rule: string, subject: string) => {
      const f = await openFor(rule, subject);
      expect(f, `${rule} ${subject}`).toHaveLength(1);
      return f[0]!;
    };
    expect(await one("R02", ids.p2!)).toMatchObject({ severity: "ALTA" });
    expect((await one("R05a", ids.w3!)).details).toMatchObject({ repeticiones: 2, cantidad: 1000 });
    expect((await one("R05b", ids.p4!)).details).toMatchObject({ corregiblePorCron: true, repeticiones: 2 });
    expect((await one("R05b", ids.p4b!)).details).toMatchObject({ corregiblePorCron: false });
    expect((await one("R05c", ids.w5p!)).details).toMatchObject({ trabajoHijo: ids.w5c });
    expect(await one("R11", ids.w11!)).toMatchObject({ severity: "BAJA" });
    expect(await one("R09a", ids.p9a!)).toMatchObject({ severity: "MEDIA" });
    expect(await one("R09c", ids.w9c!)).toMatchObject({ severity: "BAJA" });
    expect((await findings("R09b")).find((f) => (f.details as { nombre?: string }).nombre?.includes(RUN))).toMatchObject({ severity: "BAJA" }); // sin coincidencia = informativo
    expect(await one("R06", ids.p6!)).toMatchObject({ severity: "MEDIA" });
    expect((await one("R07a", ids.o7a!)).details).toMatchObject({ estado: "PENDIENTE" });
    expect(await one("R07b", ids.o7b!)).toMatchObject({ severity: "ALTA" });
    expect((await one("R07b", ids.o7e!)).details).toMatchObject({ estadoYaNotificado: true }); // pérdida silenciosa visible
    expect((await findings("R07c"))[0]).toMatchObject({ severity: "CRITICA" });
    // R08: el Portal y GENUS OS resuelven igual (mismo resolvedor): sin diferencias para este cliente.
    expect(await findings("R08")).toEqual([]);
    expect(r.r08Clientes).toBeGreaterThanOrEqual(1);

    // Alertas: muchos hallazgos nuevos ⇒ UN resumen (no una alerta por hallazgo) y ninguna correspondiente a BAJA.
    const alertsNow = await alerts();
    expect(alertsNow.length - alertsBefore).toBe(1);
    expect(r.alerts).toMatchObject({ emitted: 1, summary: true });
    expect(alertsNow.at(-1)!.title).toMatch(/^INTEGRIDAD DEL CIRCUITO .* inconsistencias nuevas$/);

    // Dedupe: otra corrida no duplica hallazgos ni alertas.
    const open1 = Number((await q("select count(*)::int as n from circuit_integrity_findings where status = 'ABIERTO'"))[0]!.n);
    const r2 = await runCircuitoIntegridad({ mode: "full", autofix: false, since: "2000-01-01", r08Clients: 5 });
    expect(r2.newFindings).toBe(0);
    expect(Number((await q("select count(*)::int as n from circuit_integrity_findings where status = 'ABIERTO'"))[0]!.n)).toBe(open1);
    expect((await alerts()).length).toBe(alertsNow.length);
    expect(await operational()).toEqual(before);
    expect((await q("select count(*)::int as n from circuit_integrity_corrections"))[0]!.n).toBe(0);
    const dup = await q("select dedupe_key from circuit_integrity_findings where status = 'ABIERTO' group by dedupe_key having count(*) > 1");
    expect(dup).toEqual([]);
  }, 180_000);

  // ───────────────────────── Autofix ENCENDIDO: solo lo seguro ─────────────────────────
  it("autofix ENCENDIDO: corrige SOLO lo determinista y seguro, deja bitácora y no genera avisos retroactivos", async () => {
    const { runCircuitoIntegridad } = await detector();
    const before = await operational();
    const qeSql = "select md5(coalesce(string_agg(id::text || coalesce(q::text, '') || coalesce(estado, ''), ',' order by id), '')) as m from production_pedidos";
    const qeBefore = (await q(qeSql))[0]!.m;
    const outboxBefore = await q("select id::text as id from portal_push_outbox");
    const deps = workerDeps();
    const r = await runCircuitoIntegridad({ mode: "light", autofix: true, since: "2000-01-01", deps: { runPushWorker: deps.runPushWorker } });
    expect(r.errors).toEqual([]);
    expect(r.autofix.enabled).toBe(true);
    expect(r.autofix.applied).toBeGreaterThanOrEqual(5);
    expect(r.autofix.failed).toBe(0);
    expect(deps.sender).not.toHaveBeenCalled(); // envío general apagado: nunca se llama a web-push

    // R05b corregible: se anuló UNA de las dos (la posterior), queda la primera; la no corregible (clave del cliente) NO se toca.
    const cd4 = await q("select idempotency_key, voided_at, voided_by from production_pedido_client_deliveries where production_pedido_id = $1::uuid order by created_at, id", [ids.p4]);
    expect(cd4.map((c) => c.voided_at != null)).toEqual([false, true]);
    expect(cd4[1]!.voided_by).toBe("cron:circuito-integridad");
    const cd4b = await q("select voided_at from production_pedido_client_deliveries where production_pedido_id = $1::uuid", [ids.p4b]);
    expect(cd4b.every((c) => c.voided_at == null)).toBe(true);
    expect(await openFor("R05b", ids.p4!)).toEqual([]); // quedó resuelto por la corrección
    expect(await openFor("R05b", ids.p4b!)).toHaveLength(1);
    // R09a: vinculado (NULL → id) y sus trabajos; R09b (nombre sin coincidencia) NO se vincula; R09c alineado al pedido.
    expect((await q("select portal_client_id::text as id from production_pedidos where id = $1::uuid", [ids.p9a]))[0]!.id).toBe(X.id);
    expect((await q("select portal_client_id::text as id from production_pedidos where id = $1::uuid", [ids.p9b]))[0]!.id).toBeNull();
    expect((await q("select portal_client_id::text as id from work_items where id = $1::uuid", [ids.w9c]))[0]!.id).toBe(X.id);
    expect((await q("select count(*)::int as n from portal_audit_events where event_type = 'PEDIDO_VINCULADO' and actor = 'cron:circuito-integridad'"))[0]!.n).toBe(1);
    // R06 / R07a: el worker idempotente corrió. El aviso de ELABORACIÓN del programado vencido sale UNA vez (transición real, no retroactiva).
    const added = (await q("select id::text as id, order_ref, event_type, status from portal_push_outbox")).filter((o) => !outboxBefore.some((b) => b.id === o.id));
    expect(added.map((o) => `${o.order_ref}:${o.event_type}`)).toEqual([`R06-${RUN}:ELABORACION`]);
    expect((await q("select status from portal_push_outbox where id = $1::uuid", [ids.o7a]))[0]!.status).toBe("SIMULADA"); // el varado se procesó
    // Lo que NO es seguro NO se corrigió: R01/R02/R05a/R05c/R07b/R11 intactos (ni stock, ni q, ni entregas entre sectores).
    expect(await openFor("R02", ids.p2!)).toHaveLength(1);
    expect(await openFor("R05a", ids.w3!)).toHaveLength(1);
    expect(await openFor("R05c", ids.w5p!)).toHaveLength(1);
    expect(await openFor("R07b", ids.o7b!)).toHaveLength(1);
    const after = await operational();
    expect(after.lines).toBe(before.lines);
    expect(after.portal_notifications).toBe(before.portal_notifications);
    expect(after.os_notifications_other).toBe(before.os_notifications_other);
    expect((await q(qeSql))[0]!.m).toBe(qeBefore); // ni la cantidad pedida (q) ni el estado guardado cambian
    // Bitácora completa de cada corrección.
    expect(await corrections("R05b")).toEqual([expect.objectContaining({ action: "VOID_CLIENT_DELIVERIES", applied_by: "cron:circuito-integridad" })]);
    expect(await corrections("R09a")).toEqual([expect.objectContaining({ action: "LINK_PEDIDO", before: { portalClientId: null } })]);
    expect(await corrections("R09c")).toEqual([expect.objectContaining({ action: "ALIGN_WORK_CLIENT" })]);
    expect((await corrections("R06")).length).toBe(1);
    expect((await corrections("R07a")).length).toBe(1);
    // El estado ya notificado nunca baja.
    const st = await q("select client_id::text as c, order_key, last_rank from portal_push_order_state where client_id = $1::uuid", [X.id]);
    for (const row of st) expect(Number(row.last_rank)).toBeGreaterThanOrEqual(1);
  }, 180_000);

  it("una corrida idempotente más: nada se corrige dos veces y no aparecen avisos nuevos", async () => {
    const { runCircuitoIntegridad } = await detector();
    const outbox = Number((await q("select count(*)::int as n from portal_push_outbox"))[0]!.n);
    const deps = workerDeps();
    const r = await runCircuitoIntegridad({ mode: "light", autofix: true, since: "2000-01-01", deps: { runPushWorker: deps.runPushWorker } });
    expect(r.errors).toEqual([]);
    expect(r.autofix.failed).toBe(0);
    expect((await q("select count(*)::int as n from production_pedido_client_deliveries where voided_at is not null"))[0]!.n).toBe(1);
    expect((await corrections("R05b")).length).toBe(1);
    expect((await corrections("R09a")).length).toBe(1);
    expect(Number((await q("select count(*)::int as n from portal_push_outbox"))[0]!.n)).toBe(outbox);
  }, 120_000);

  it("un pedido eliminado cierra sus hallazgos abiertos", async () => {
    const { runCircuitoIntegridad } = await detector();
    expect(await openFor("R02", ids.p2!)).toHaveLength(1);
    await q("update production_pedidos set deleted_at = now() where id = $1::uuid", [ids.p2]);
    await runCircuitoIntegridad({ mode: "light", autofix: false, since: "2000-01-01" });
    expect(await openFor("R02", ids.p2!)).toEqual([]);
  });

  it("el cron exige CRON_SECRET y solo acepta el Bearer correcto", async () => {
    const { GET } = await import("@/app/api/cron/circuito-integridad/route");
    delete process.env.CRON_SECRET;
    expect((await GET(new Request("http://localhost/api/cron/circuito-integridad"))).status).toBe(500);
    process.env.CRON_SECRET = "it-cron-secret";
    expect((await GET(new Request("http://localhost/api/cron/circuito-integridad"))).status).toBe(401);
    expect((await GET(new Request("http://localhost/api/cron/circuito-integridad", { headers: { authorization: "Bearer otro" } }))).status).toBe(401);
    const ok = await GET(new Request("http://localhost/api/cron/circuito-integridad?mode=light", { headers: { authorization: "Bearer it-cron-secret" } }));
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { summary: { mode: string } }).summary.mode).toBe("light");
    delete process.env.CRON_SECRET;
  }, 120_000);
});
