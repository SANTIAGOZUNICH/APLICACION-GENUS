/**
 * Catálogo de reglas del detector de inconsistencias (R01-R18) — PURO, sin E/S ni `server-only`: se prueba con casos ± sin base.
 *
 * Cada regla recibe EVIDENCIA ya cargada (la arma `sql.ts` con las mismas funciones que el Portal y GENUS OS: `loadFacts`,
 * `resolvePedidoEstadosFromFacts`, `pedidoQuantitiesFromFacts`) y devuelve candidatos a hallazgo. No decide nada operativo:
 * solo marca (con `autofix`) las pocas correcciones deterministas y seguras que el runner puede aplicar con la bandera encendida.
 */
import { clientKey } from "@/lib/entregas/rules";
import { findOpClientConflict, type OpOwner } from "@/lib/production-pedidos/op-rules";
import { normalizeClientName } from "@/lib/portal/client-identity-rules";
import { resolveName, type NameIndex } from "@/lib/portal/client-link-rules";
import { buenosAiresToday } from "@/lib/portal/stage-rules";
import { RULE_CATALOG, type Candidate, type RuleCode, type Severity } from "./types";

export const EPS = 1e-6;
const MIN = 60_000;

// ───────────────────────── Utilidades ─────────────────────────

/** Rango del estado de un pedido (INGRESO < … < ENTREGADO). `null` = estado ajeno al circuito (p. ej. legado): no se compara. */
const RANK: Record<string, number> = { INGRESO: 0, EN_ELABORACION: 1, EN_ENVASADO: 2, EN_CODIFICADO: 3, LISTO_PARA_ENTREGAR: 4, ENTREGADO: 5 };
export function statusRank(estado: string | null | undefined): number | null {
  const s = String(estado ?? "").trim().toUpperCase();
  if (!s) return 0;
  return s in RANK ? RANK[s]! : null;
}
const norm = (estado: string | null | undefined) => String(estado ?? "").trim().toUpperCase();
const r3 = (n: number) => String(Math.round(n * 1000) / 1000);

/** Minutos transcurridos desde las 00:00 de Buenos Aires. */
export function baMinutesSinceMidnight(now: Date): number {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: "America/Argentina/Buenos_Aires", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(now);
  const h = Number(parts.find((p) => p.type === "hour")?.value ?? 0) % 24;
  const m = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return h * 60 + m;
}

/** Semana ISO (año-Www) de una fecha: huella semanal de R07d. */
export function isoWeekKey(now: Date): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = Date.UTC(d.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((d.getTime() - yearStart) / 86_400_000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

function cand(ruleCode: RuleCode, p: Omit<Candidate, "ruleCode" | "severity"> & { severity?: Severity }): Candidate {
  return { ...p, ruleCode, severity: p.severity ?? RULE_CATALOG[ruleCode].severity };
}
const pedidoLabel = (ev: { op: string | null; cliente: string | null; producto: string | null }) => [ev.op ? `OP ${ev.op}` : null, ev.cliente, ev.producto].filter(Boolean).join(" · ") || "pedido";

// ───────────────────────── Reglas por pedido (evidencia derivada) ─────────────────────────

/** Evidencia de UN pedido: lo guardado + lo que resuelven las funciones únicas del Portal / GENUS OS. */
export type PedidoEvidence = {
  id: string;
  op: string | null;
  cliente: string | null;
  producto: string | null;
  portalClientId: string | null;
  /** `production_pedidos.estado` tal como está guardado. */
  estadoGuardado: string | null;
  /** Cuándo quedó en ese estado guardado (ISO). */
  estadoAt: string | null;
  q: number | null;
  /** Estado derivado (`resolvePedidoEstadosFromFacts`); `null` = sin trabajos vivos (no hay evidencia). */
  derived: string | null;
  /** Finalizado productivo = entregas finales del último sector + regularizaciones (misma cuenta que el Portal). */
  produced: number;
  /** Regularizaciones vigentes (parte de `produced`). */
  adjustments: number;
  /** Suma de entregas al cliente vigentes (`production_pedido_client_deliveries`). */
  clientDelivered: number;
  finalUnit: string | null;
  /** Lotes de Elaboración: fecha programada vencible más temprana sin avance real, y si algún lote ya tiene avance. */
  elab: { dueDate: string | null; advanced: boolean } | null;
  /** Estado del circuito push de ese pedido (solo se carga para los candidatos a R06). */
  push: { pilotEnabled: boolean; lastRank: number | null; hasElabEvent: boolean } | null;
};

export type PedidoRuleCtx = { now: Date; /** R01 (variante b): solo cierres posteriores a esta fecha (YYYY-MM-DD). */ since: string };

/** R01 — pedido ENTREGADO (cerrado) cuya producción registrada no alcanza lo solicitado (a) o no coincide con lo retirado (b). Nunca se corrige solo. */
export function ruleR01(ev: PedidoEvidence, ctx: PedidoRuleCtx): Candidate | null {
  if (norm(ev.estadoGuardado) !== "ENTREGADO") return null;
  const base = { subjectType: "pedido" as const, subjectId: ev.id, clientId: ev.portalClientId };
  if (ev.q != null && ev.produced < ev.q - EPS) {
    return cand("R01", {
      ...base,
      title: `Pedido cerrado con producción incompleta: ${pedidoLabel(ev)}`,
      dedupeKey: `R01|${ev.id}|a:${r3(ev.q)}:${r3(ev.produced)}`,
      details: { variant: "a", op: ev.op, cliente: ev.cliente, producto: ev.producto, solicitado: ev.q, producido: ev.produced, entregadoAlCliente: ev.clientDelivered, diferencia: ev.q - ev.produced, accion: "Producción decide: merma legítima (ignorar el hallazgo) o reabrir y regularizar." },
    });
  }
  const closedAt = ev.estadoAt ? ev.estadoAt.slice(0, 10) : null;
  if (ev.produced > ev.clientDelivered + EPS && closedAt != null && closedAt >= ctx.since) {
    return cand("R01", {
      ...base,
      title: `Pedido cerrado con producción sin registrar como retirada: ${pedidoLabel(ev)}`,
      dedupeKey: `R01|${ev.id}|b:${r3(ev.produced)}:${r3(ev.clientDelivered)}`,
      details: { variant: "b", op: ev.op, cliente: ev.cliente, producto: ev.producto, solicitado: ev.q, producido: ev.produced, entregadoAlCliente: ev.clientDelivered, cerradoEl: ev.estadoAt, accion: "Reabrir el pedido (reconoce las entregas históricas) o aceptar el cierre." },
    });
  }
  return null;
}

/**
 * R02 — entregado al cliente > PRODUCIDO (unidades que no existen: el disponible negativo lo oculta `max(0,…)`). Entregar más que lo SOLICITADO es
 * un excedente LEGÍTIMO mientras exista producción que lo cubra (el límite de una entrega es lo terminado y disponible): no es un error ni alerta.
 */
export function ruleR02(ev: PedidoEvidence): Candidate | null {
  if (!(ev.clientDelivered > 0)) return null;
  const overProduced = ev.clientDelivered > ev.produced + EPS;
  if (!overProduced) return null;
  return cand("R02", {
    subjectType: "pedido", subjectId: ev.id, clientId: ev.portalClientId,
    title: `Entregado al cliente excede lo producido: ${pedidoLabel(ev)}`,
    dedupeKey: `R02|${ev.id}|${r3(ev.clientDelivered)}:${r3(ev.produced)}:${ev.q == null ? "-" : r3(ev.q)}`,
    details: { op: ev.op, cliente: ev.cliente, producto: ev.producto, entregadoAlCliente: ev.clientDelivered, producido: ev.produced, solicitado: ev.q, excedeProducido: true, accion: "Anular la entrega al cliente o regularizar la producción: no se pueden entregar unidades que no existen." },
  });
}

/** R03 — producido > solicitado (+ tolerancia 0,5 % si la unidad es kg): EXCEDENTE legítimo (#243). Solo queda registrado (BAJA, sin alerta); el error es R02 (entregado > producido). */
export function ruleR03(ev: PedidoEvidence): Candidate | null {
  if (ev.q == null || !(ev.produced > 0)) return null;
  const kg = /^(kg|kgs|kilo|kilos)$/i.test(String(ev.finalUnit ?? "").trim());
  const tol = kg ? ev.q * 0.005 : 0;
  if (ev.produced <= ev.q + tol + EPS) return null;
  return cand("R03", {
    subjectType: "pedido", subjectId: ev.id, clientId: ev.portalClientId,
    severity: "BAJA",
    title: `Producido supera lo solicitado: ${pedidoLabel(ev)}`,
    dedupeKey: `R03|${ev.id}|${r3(ev.produced)}:${r3(ev.q)}`,
    details: { op: ev.op, cliente: ev.cliente, producto: ev.producto, producido: ev.produced, solicitado: ev.q, exceso: ev.produced - ev.q, legitimo: true, entregadoAlCliente: ev.clientDelivered, regularizado: ev.adjustments > 0, tolerancia: tol },
  });
}

/** R04 — estado guardado ≠ estado derivado (ADELANTADO: guardado > derivado; ATRASADO: al revés). INGRESO↔EN_ELABORACION es fecha (R06b). Solo alerta: no hay columna derivada (0105). */
export function ruleR04(ev: PedidoEvidence): Candidate | null {
  if (ev.derived == null) return null;
  const g = norm(ev.estadoGuardado);
  if (g === "ENTREGADO" || g === "LISTO_PARA_ENTREGAR") return null; // R01 / R10
  const rg = statusRank(g);
  const rd = statusRank(ev.derived);
  if (rg == null || rd == null || rg === rd) return null;
  if (rg <= 1 && rd <= 1) return null;
  const adelantado = rg > rd;
  return cand("R04", {
    subjectType: "pedido", subjectId: ev.id, clientId: ev.portalClientId,
    severity: adelantado ? "MEDIA" : "BAJA",
    title: `Estado guardado ${adelantado ? "adelantado" : "atrasado"} respecto de la evidencia: ${pedidoLabel(ev)}`,
    dedupeKey: `R04|${ev.id}|${g || "-"}>${ev.derived}`,
    details: { op: ev.op, cliente: ev.cliente, producto: ev.producto, subtipo: adelantado ? "ADELANTADO" : "ATRASADO", guardado: ev.estadoGuardado, derivado: ev.derived },
  });
}

/** R10 — guardado LISTO_PARA_ENTREGAR cuyo derivado es anterior (cierre por estado, no por cantidad: D1/D4). */
export function ruleR10(ev: PedidoEvidence): Candidate | null {
  if (ev.derived == null || norm(ev.estadoGuardado) !== "LISTO_PARA_ENTREGAR") return null;
  const rd = statusRank(ev.derived);
  if (rd == null || rd >= RANK.LISTO_PARA_ENTREGAR!) return null;
  return cand("R10", {
    subjectType: "pedido", subjectId: ev.id, clientId: ev.portalClientId,
    title: `Pedido guardado como listo sin evidencia de cierre: ${pedidoLabel(ev)}`,
    dedupeKey: `R10|${ev.id}|${ev.derived}`,
    details: { op: ev.op, cliente: ev.cliente, producto: ev.producto, guardado: ev.estadoGuardado, derivado: ev.derived, producido: ev.produced, solicitado: ev.q },
  });
}

function scheduleDue(ev: PedidoEvidence, now: Date): string | null {
  const due = ev.elab?.dueDate;
  if (!due) return null;
  const today = buenosAiresToday(now);
  return due <= today ? due : null;
}

/** R06 — la fecha programada de Elaboración llegó (pasados 10 min del cambio de día), el cliente está en piloto y el aviso «se está elaborando» no salió. Corrige corriendo el worker (idempotente). */
export function ruleR06(ev: PedidoEvidence, now: Date): Candidate | null {
  const due = scheduleDue(ev, now);
  if (!due || ev.elab?.advanced) return null;
  if (!ev.portalClientId || !ev.op?.trim()) return null;
  const rd = statusRank(ev.derived);
  if (rd == null || rd < 1) return null;
  if (due === buenosAiresToday(now) && baMinutesSinceMidnight(now) <= 10) return null;
  if (!ev.push || !ev.push.pilotEnabled) return null;
  if ((ev.push.lastRank ?? 0) >= 3 || ev.push.hasElabEvent) return null;
  return cand("R06", {
    subjectType: "pedido", subjectId: ev.id, clientId: ev.portalClientId,
    title: `Pedido programado vencido sin aviso al cliente: ${pedidoLabel(ev)}`,
    dedupeKey: `R06|${ev.id}|${due}`,
    details: { op: ev.op, cliente: ev.cliente, producto: ev.producto, fechaProgramada: due, ultimoRangoNotificado: ev.push.lastRank, derivado: ev.derived },
    autofix: { kind: "RUN_PUSH_WORKER", clientId: ev.portalClientId },
  });
}

/** R06b — guardado INGRESO con la fecha programada de Elaboración ya vencida (derivado EN_ELABORACION): cosmético. */
export function ruleR06b(ev: PedidoEvidence, now: Date): Candidate | null {
  const due = scheduleDue(ev, now);
  if (!due || statusRank(ev.derived) !== 1) return null;
  if (norm(ev.estadoGuardado) !== "INGRESO" && norm(ev.estadoGuardado) !== "") return null;
  return cand("R06b", {
    subjectType: "pedido", subjectId: ev.id, clientId: ev.portalClientId,
    title: `Guardado como ingreso con fecha programada vencida: ${pedidoLabel(ev)}`,
    dedupeKey: `R06b|${ev.id}|${due}`,
    details: { op: ev.op, cliente: ev.cliente, producto: ev.producto, fechaProgramada: due, guardado: ev.estadoGuardado, derivado: ev.derived },
  });
}

/** Aplica TODAS las reglas por pedido (R01-R04, R06, R06b, R10). */
export function evaluatePedido(ev: PedidoEvidence, ctx: PedidoRuleCtx): Candidate[] {
  return [ruleR01(ev, ctx), ruleR02(ev), ruleR03(ev), ruleR04(ev), ruleR06(ev, ctx.now), ruleR06b(ev, ctx.now), ruleR10(ev)].filter((c): c is Candidate => c != null);
}

// ───────────────────────── R05 — duplicados ─────────────────────────

export type FinalLineDupRow = { workItemId: string; pedidoId: string | null; at: string; quantity: number; count: number; lineIds: string[] };
/** R05a — entregas finales ACTIVAS repetidas (mismo trabajo, instante y cantidad): inflan lo producido (D9). Anular una mueve stock/cajas/remitos: nunca se corrige solo. */
export function ruleR05a(rows: readonly FinalLineDupRow[]): Candidate[] {
  return rows.filter((r) => r.count > 1).map((r) =>
    cand("R05a", {
      subjectType: "work", subjectId: r.workItemId,
      title: `Entregas finales duplicadas (${r.count} × ${r.quantity})`,
      dedupeKey: `R05a|${r.workItemId}|${r.at}:${r3(r.quantity)}`,
      details: { pedidoId: r.pedidoId, instante: r.at, cantidad: r.quantity, repeticiones: r.count, lineIds: r.lineIds },
    })
  );
}

export type ClientDeliveryEntry = { id: string; key: string; registeredBy: string; createdAt: string };
export type ClientDeliveryDupRow = { pedidoId: string; quantity: number; minute: string; entries: ClientDeliveryEntry[] };
/**
 * R05b — entregas al cliente repetidas (doble clic de la API sin clave). Corregible SOLO si todas las repetidas posteriores nacieron sin clave
 * del cliente (`auto:`), del mismo usuario, misma cantidad y minuto: se anulan (borrado lógico) las posteriores y queda la primera.
 */
export function ruleR05b(rows: readonly ClientDeliveryDupRow[]): Candidate[] {
  const out: Candidate[] = [];
  for (const r of rows) {
    if (r.entries.length < 2) continue;
    const sorted = [...r.entries].sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1));
    const first = sorted[0]!;
    const rest = sorted.slice(1);
    const safe = rest.every((e) => e.key.startsWith("auto:") && e.registeredBy === first.registeredBy);
    out.push(cand("R05b", {
      subjectType: "pedido", subjectId: r.pedidoId,
      title: `Entregas al cliente duplicadas (${r.entries.length} × ${r.quantity})`,
      dedupeKey: `R05b|${r.pedidoId}|${r3(r.quantity)}:${r.minute}`,
      details: { cantidad: r.quantity, minuto: r.minute, repeticiones: r.entries.length, conservada: first.id, repetidas: rest.map((e) => e.id), registradoPor: first.registeredBy, corregiblePorCron: safe },
      autofix: safe ? { kind: "VOID_CLIENT_DELIVERIES", pedidoId: r.pedidoId, keepId: first.id, ids: rest.map((e) => e.id) } : null,
    }));
  }
  return out;
}

export type TransitRow = { parentWorkId: string; childWorkId: string; pedidoId: string | null; parentLines: number; childLines: number };
/** R05c — Envasado `entregado` con hijo vivo de Codificado y entregas finales en padre E hijo (D2). */
export function ruleR05c(rows: readonly TransitRow[]): Candidate[] {
  return rows.filter((r) => r.parentLines > 0 && r.childLines > 0).map((r) =>
    cand("R05c", {
      subjectType: "work", subjectId: r.parentWorkId,
      title: "Tránsito Envasado → Codificado con entregas finales en ambos trabajos",
      dedupeKey: `R05c|${r.parentWorkId}`,
      details: { pedidoId: r.pedidoId, trabajoPadre: r.parentWorkId, trabajoHijo: r.childWorkId, entregasPadre: r.parentLines, entregasHijo: r.childLines },
    })
  );
}

// ───────────────────────── R07 — circuito push ─────────────────────────

export type OutboxRow = {
  id: string; clientId: string; orderRef: string | null; eventType: string; status: string;
  nextAttemptAt: string | null; claimedAt: string | null; processedAt: string | null; createdAt: string;
  lastError: string | null; attempts: number;
  /** Último rango ya notificado de ese pedido (si ya consumió esta transición el aviso perdido no se recupera solo). */
  stateRank: number | null;
};

/** R07a — evento PENDIENTE que ya debió intentarse (> 15 min) o PROCESANDO huérfano (> 10 min). Corrige disparando el worker (idempotente). */
export function ruleR07a(rows: readonly OutboxRow[], now: Date): Candidate[] {
  const t = now.getTime();
  const out: Candidate[] = [];
  for (const r of rows) {
    if (r.eventType === "prueba") continue;
    const stuckPending = r.status === "PENDIENTE" && r.nextAttemptAt != null && t - new Date(r.nextAttemptAt).getTime() > 15 * MIN;
    const stuckClaim = r.status === "PROCESANDO" && r.claimedAt != null && t - new Date(r.claimedAt).getTime() > 10 * MIN;
    if (!stuckPending && !stuckClaim) continue;
    out.push(cand("R07a", {
      subjectType: "outbox", subjectId: r.id, clientId: r.clientId,
      title: `Aviso push varado en la cola (${r.eventType}, ${r.status})`,
      dedupeKey: `R07a|${r.id}`,
      details: { evento: r.eventType, estado: r.status, pedido: r.orderRef, intentos: r.attempts, proximoIntento: r.nextAttemptAt, reclamadoEn: r.claimedAt, ultimoError: r.lastError },
      autofix: { kind: "RUN_PUSH_WORKER", clientId: r.clientId },
    }));
  }
  return out;
}

/** R07b — FALLIDA (48 h) o EXPIRADA por «aviso vencido» (7 días): el estado ya quedó notificado y el aviso se perdió. Reenviar uno vencido es peor que ninguno: decide Dirección. */
export function ruleR07b(rows: readonly OutboxRow[], now: Date): Candidate[] {
  const t = now.getTime();
  const out: Candidate[] = [];
  for (const r of rows) {
    if (r.eventType === "prueba") continue;
    const at = new Date(r.processedAt ?? r.createdAt).getTime();
    const failed = r.status === "FALLIDA" && t - at <= 48 * 3_600_000;
    const lost = r.status === "EXPIRADA" && r.lastError === "aviso vencido" && t - at <= 7 * 86_400_000;
    if (!failed && !lost) continue;
    out.push(cand("R07b", {
      subjectType: "outbox", subjectId: r.id, clientId: r.clientId,
      title: failed ? `Aviso push fallido (${r.eventType})` : `Aviso push perdido por vencimiento (${r.eventType})`,
      dedupeKey: `R07b|${r.id}`,
      details: { evento: r.eventType, estado: r.status, pedido: r.orderRef, intentos: r.attempts, ultimoError: r.lastError, procesadoEn: r.processedAt, estadoYaNotificado: r.stateRank != null, accion: "Decidir caso a caso si se avisa al cliente (nunca automático)." },
    }));
  }
  return out;
}

export type HeartbeatRow = { exists: boolean; lastCronAt: string | null; lastCronOk: boolean | null; lastCronError: string | null };
export const CRON_DOWN_MS = 6 * MIN;
/** R07c — el cron de notificaciones no corre (> 6 min) o terminó con error. Una sola alerta por caída (huella = último latido bueno). */
export function ruleR07c(hb: HeartbeatRow, now: Date): Candidate | null {
  if (!hb.exists) return null;
  const stale = hb.lastCronAt != null && now.getTime() - new Date(hb.lastCronAt).getTime() > CRON_DOWN_MS;
  if (!stale && hb.lastCronOk !== false) return null;
  return cand("R07c", {
    subjectType: "cron", subjectId: "portal-push",
    title: stale ? "El cron de notificaciones del Portal dejó de correr" : "El cron de notificaciones del Portal terminó con error",
    dedupeKey: `R07c|portal-push|${hb.lastCronAt ? hb.lastCronAt.slice(0, 16) : "nunca"}${stale ? "" : ":error"}`,
    details: { ultimoLatido: hb.lastCronAt, ultimoResultadoOk: hb.lastCronOk, ultimoError: hb.lastCronError, motivo: stale ? "sin ejecuciones recientes" : "error del cron", revisar: "CRON_SECRET en Vercel y el diagnóstico de notificaciones." },
  });
}

export type SinDispositivosRow = { clientId: string; clientName: string | null; validSubscriptions: number; recentSinDispositivos: number };
/** R07d — cliente con envío real activo, 0 dispositivos válidos y avisos SIN_DISPOSITIVOS recientes. */
export function ruleR07d(rows: readonly SinDispositivosRow[], now: Date): Candidate[] {
  return rows.filter((r) => r.validSubscriptions === 0 && r.recentSinDispositivos > 0).map((r) =>
    cand("R07d", {
      subjectType: "client", subjectId: r.clientId, clientId: r.clientId,
      title: `Cliente con envío real y sin dispositivos: ${r.clientName ?? r.clientId}`,
      dedupeKey: `R07d|${r.clientId}|${isoWeekKey(now)}`,
      details: { cliente: r.clientName, avisosSinDispositivos: r.recentSinDispositivos },
    })
  );
}

// ───────────────────────── R08 — GENUS OS vs Portal ─────────────────────────

export type QuantitiesView = { requested: number | null; delivered: number; available: number; pending: number | null };
export type ResolverView = { statusRank: number; quantities: QuantitiesView };

/** Rango comercial (1-6) que corresponde a un estado de GENUS OS (INGRESO → 1; CODIFICADO se muestra «En envasado»). */
export function commercialRankOfOs(status: string): number | null {
  switch (norm(status)) {
    case "INGRESO": return 1;
    case "EN_ELABORACION": return 3;
    case "EN_ENVASADO": case "EN_CODIFICADO": return 4;
    case "LISTO_PARA_ENTREGAR": return 5;
    case "ENTREGADO": return 6;
    default: return null;
  }
}
/** Rango de aviso del estado comercial del Portal (1 y 2 son «recibido»). */
export const portalRankNormalized = (id: number): number => (id <= 2 ? 1 : id);

const sameQty = (a: number | null, b: number | null) => (a == null || b == null ? a === b : Math.abs(a - b) <= 1e-6);

/** R08 — para un pedido: estado comercial o cantidades distintas entre lo que ve el Portal y lo que resuelve GENUS OS. `undefined` = ausente de ese lado. */
export function ruleR08(input: { pedidoId: string; op: string | null; clientId: string; portal: ResolverView | undefined; os: ResolverView | undefined }): Candidate | null {
  const { portal, os } = input;
  if (!portal && !os) return null;
  const diffs: string[] = [];
  if (!portal) diffs.push("ausente en el Portal");
  else if (!os) diffs.push("ausente en GENUS OS");
  else {
    if (portal.statusRank !== os.statusRank) diffs.push("estado");
    const a = portal.quantities, b = os.quantities;
    if (!sameQty(a.requested, b.requested)) diffs.push("solicitado");
    if (!sameQty(a.delivered, b.delivered)) diffs.push("entregado");
    if (!sameQty(a.available, b.available)) diffs.push("disponible");
    if (!sameQty(a.pending, b.pending)) diffs.push("pendiente");
  }
  if (!diffs.length) return null;
  const sig = (v: ResolverView | undefined) => (v ? `${v.statusRank}/${v.quantities.requested == null ? "-" : r3(v.quantities.requested)}/${r3(v.quantities.delivered)}/${r3(v.quantities.available)}/${v.quantities.pending == null ? "-" : r3(v.quantities.pending)}` : "ausente");
  return cand("R08", {
    subjectType: "pedido", subjectId: input.pedidoId, clientId: input.clientId,
    title: `GENUS OS y el Portal difieren (${diffs.join(", ")})${input.op ? ` · OP ${input.op}` : ""}`,
    dedupeKey: `R08|${input.pedidoId}|${sig(portal)}:${sig(os)}`,
    details: { op: input.op, diferencias: diffs, portal: portal ?? null, genusOs: os ?? null },
  });
}

// ───────────────────────── R09 — vínculo por ID ─────────────────────────

export type PedidoSinIdRow = { id: string; op: string | null; cliente: string | null; producto: string | null };
/** R09a/R09b — pedidos sin `portal_client_id`: nombre inequívoco (corrige `NULL→id`), ambiguo o sin coincidencia (1 hallazgo por nombre; nunca se vincula). */
export function ruleR09(rows: readonly PedidoSinIdRow[], index: NameIndex): Candidate[] {
  const out: Candidate[] = [];
  const groups = new Map<string, { name: string; status: "ambiguous" | "none"; clientIds: string[]; pedidos: number; ops: string[] }>();
  for (const p of rows) {
    const r = resolveName(p.cliente, index);
    if (r.status === "unique") {
      out.push(cand("R09a", {
        subjectType: "pedido", subjectId: p.id, clientId: r.clientId,
        title: `Pedido sin ID de cliente con nombre inequívoco: ${pedidoLabel(p)}`,
        dedupeKey: `R09a|${p.id}`,
        details: { op: p.op, cliente: p.cliente, producto: p.producto, clienteResuelto: r.clientId },
        autofix: { kind: "LINK_PEDIDO", pedidoId: p.id, clientId: r.clientId },
      }));
      continue;
    }
    const n = normalizeClientName(p.cliente);
    const key = n?.key ?? "(sin nombre)";
    const g = groups.get(key) ?? { name: n?.label ?? "(sin nombre)", status: r.status, clientIds: r.status === "ambiguous" ? r.clientIds : [], pedidos: 0, ops: [] };
    g.pedidos++;
    if (p.op && g.ops.length < 8 && !g.ops.includes(p.op)) g.ops.push(p.op);
    groups.set(key, g);
  }
  for (const [key, g] of groups) {
    out.push(cand("R09b", {
      subjectType: "nombre", subjectId: key,
      // Ambiguo (2+ clientes) lo resuelve una persona; sin coincidencia es un cliente fuera del Portal: informativo.
      severity: g.status === "ambiguous" ? "MEDIA" : "BAJA",
      title: g.status === "ambiguous" ? `Nombre ambiguo entre ${g.clientIds.length} clientes del Portal: ${g.name}` : `Nombre sin cliente en el Portal: ${g.name}`,
      dedupeKey: `R09b|${key}|${g.status}`,
      details: { nombre: g.name, tipo: g.status, pedidosSinId: g.pedidos, ops: g.ops, clientes: g.clientIds, accion: "Dirección/Administración resuelve el vínculo (nunca se vincula solo)." },
    }));
  }
  return out;
}

export type WorkDivergentRow = { workId: string; pedidoId: string; workClientId: string; pedidoClientId: string };
/** R09c — el ID del trabajo difiere del de su pedido (prevalece el del pedido). Corrige alineando solo `work_items.portal_client_id`. */
export function ruleR09c(rows: readonly WorkDivergentRow[]): Candidate[] {
  return rows.filter((r) => r.workClientId !== r.pedidoClientId).map((r) =>
    cand("R09c", {
      subjectType: "work", subjectId: r.workId, clientId: r.pedidoClientId,
      title: "ID de cliente del trabajo distinto al de su pedido",
      dedupeKey: `R09c|${r.workId}`,
      details: { pedidoId: r.pedidoId, idTrabajo: r.workClientId, idPedido: r.pedidoClientId },
      autofix: { kind: "ALIGN_WORK_CLIENT", workId: r.workId, pedidoId: r.pedidoId, clientId: r.pedidoClientId },
    })
  );
}

// ───────────────────────── R11 — objetivo divergente ─────────────────────────

export type TargetRow = { workId: string; pedidoId: string | null; packagingTotalUnits: number | null; finishedQty: string | null; sector: string };
/** R11 — `packaging_total_units < finished_qty`: `workTarget` (Portal) y `resolveDeliveryTarget` (circuito) exigen cantidades distintas (D4). */
export function ruleR11(rows: readonly TargetRow[]): Candidate[] {
  const out: Candidate[] = [];
  for (const r of rows) {
    if (r.packagingTotalUnits == null || r.finishedQty == null || !/^\d+(\.\d+)?$/.test(r.finishedQty.trim())) continue;
    const fin = Number(r.finishedQty);
    if (!(r.packagingTotalUnits < fin - EPS)) continue;
    out.push(cand("R11", {
      subjectType: "work", subjectId: r.workId,
      title: `Objetivo divergente: embaladas ${r.packagingTotalUnits} < finalizadas ${fin}`,
      dedupeKey: `R11|${r.workId}`,
      details: { pedidoId: r.pedidoId, sector: r.sector, embaladas: r.packagingTotalUnits, finalizadas: fin },
    }));
  }
  return out;
}

// ───────────────────────── R12 / R13 / R14 — veracidad de lo que ve el cliente ─────────────────────────

export type UnconfirmedClosureRow = { pedidoId: string; op: string | null; cliente: string | null; producto: string | null; q: number | null; autoClosedAt: string | null; clientId: string | null };
/** R12 — pedido ENTREGADO únicamente por el cierre automático histórico: el Portal NO lo muestra como entregado; Producción debe confirmarlo o regularizarlo. */
export function ruleR12(rows: readonly UnconfirmedClosureRow[]): Candidate[] {
  return rows.map((r) =>
    cand("R12", {
      subjectType: "pedido", subjectId: r.pedidoId, clientId: r.clientId,
      title: `${pedidoLabel(r)}: figura ENTREGADO sin entregas al cliente registradas`,
      dedupeKey: `R12|${r.pedidoId}`,
      details: { op: r.op, cliente: r.cliente, producto: r.producto, q: r.q, cierreAutomaticoAt: r.autoClosedAt, revisar: "Si el cliente ya lo retiró, registrá la entrega (o regularizá las unidades históricas); si no, el pedido sigue disponible para retirar. El Portal no lo muestra como entregado." },
    }));
}

export type WorkCrossRow = { workId: string; pedidoId: string; op: string | null; workClient: string | null; pedidoClient: string | null; workProduct: string | null; pedidoProduct: string | null };
const words = (v: string | null): Set<string> => new Set((v ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3));
/** «Distintos»: ambos tienen palabras y no comparten NINGUNA (evita falsos positivos por presentaciones o abreviaturas). */
const unrelated = (a: string | null, b: string | null): boolean => {
  const A = words(a), B = words(b);
  if (!A.size || !B.size) return false;
  for (const w of A) if (B.has(w)) return false;
  return true;
};
/** R13 — un trabajo apunta a un pedido cuyo producto o cliente (nombre) no se parece al del trabajo: posible cruce de pedidos. */
export function ruleR13(rows: readonly WorkCrossRow[]): Candidate[] {
  const out: Candidate[] = [];
  for (const r of rows) {
    if (!unrelated(r.workProduct, r.pedidoProduct) && !unrelated(r.workClient, r.pedidoClient)) continue;
    out.push(cand("R13", {
      subjectType: "work", subjectId: r.workId,
      title: `${r.op ? `OP ${r.op}: ` : ""}trabajo de «${r.workProduct ?? "?"}» (${r.workClient ?? "?"}) asociado al pedido de «${r.pedidoProduct ?? "?"}» (${r.pedidoClient ?? "?"})`,
      dedupeKey: `R13|${r.workId}|${r.pedidoId}`,
      details: { pedidoId: r.pedidoId, op: r.op, trabajoProducto: r.workProduct, pedidoProducto: r.pedidoProduct, trabajoCliente: r.workClient, pedidoCliente: r.pedidoClient, revisar: "Verificá que el trabajo esté asociado al pedido correcto; si es un cruce, el Portal puede mostrar cantidades o estados de otro pedido." },
    }));
  }
  return out;
}

export type DuplicatePedidoRow = { ids: string[]; op: string; cliente: string | null; producto: string | null; q: number | null; estados: (string | null)[]; clientId: string | null };
/** R14 — dos o más pedidos vivos con el mismo cliente, OP, producto y cantidad: el Portal mostraría el mismo pedido más de una vez. */
export function ruleR14(rows: readonly DuplicatePedidoRow[]): Candidate[] {
  return rows.filter((r) => r.ids.length > 1).map((r) => {
    const ids = [...r.ids].sort();
    return cand("R14", {
      subjectType: "pedido", subjectId: ids[0]!, clientId: r.clientId,
      title: `${pedidoLabel({ op: r.op, cliente: r.cliente, producto: r.producto })}: ${ids.length} pedidos idénticos${r.q != null ? ` (${r.q})` : ""}`,
      dedupeKey: `R14|${ids.join(",")}`,
      details: { pedidos: ids, estados: r.estados, q: r.q, revisar: "Confirmá si es un alta repetida; si lo es, anulá el duplicado desde Pedidos (el Portal no deduplica por su cuenta)." },
    });
  });
}

export type OrphanWorkRow = { workId: string; sector: string; client: string | null; product: string | null; status: string; plannedQuantity: string | null; pedidoId: string | null; pedidoDeleted: boolean };
/**
 * R15 — trabajo VIVO sin pedido (se agrupa por nombre en el Portal) o colgado de un pedido ELIMINADO (MEDIA: sus movimientos no pertenecen a ningún pedido real).
 * Sin pedido a secas queda solo registrado (BAJA): puede ser un trabajo manual legítimo. Nunca se vincula ni se borra automáticamente.
 */
export function ruleR15(rows: readonly OrphanWorkRow[]): Candidate[] {
  return rows.map((r) =>
    cand("R15", {
      subjectType: "work", subjectId: r.workId,
      severity: r.pedidoDeleted ? "MEDIA" : "BAJA",
      title: r.pedidoDeleted ? `Trabajo de «${r.product ?? "?"}» (${r.client ?? "?"}) asociado a un pedido eliminado` : `Trabajo de «${r.product ?? "?"}» (${r.client ?? "?"}) sin pedido`,
      dedupeKey: `R15|${r.workId}|${r.pedidoDeleted ? "del" : "none"}`,
      details: { sector: r.sector, estado: r.status, cantidad: r.plannedQuantity, pedidoId: r.pedidoId, pedidoEliminado: r.pedidoDeleted, revisar: r.pedidoDeleted ? "Reasociar el trabajo al pedido correcto o cancelarlo: hoy no pertenece a ningún pedido vigente." : "Si corresponde a un pedido, asociarlo; si es un trabajo manual, ignorar este hallazgo." },
    }));
}

export type SharedOpRow = { op: string; owners: readonly (OpOwner & { producto: string | null; estado: string | null })[] };
/**
 * R16 — un mismo OP en pedidos vivos de CLIENTES DISTINTOS (un OP corresponde a un solo cliente). Es la señal de un pedido cargado con un número ajeno
 * (caso PIELLE · OP 26422 sobre el de THELMA Y LOUISE). Solo alerta: nunca renumera ni anula.
 */
export function ruleR16(rows: readonly SharedOpRow[]): Candidate[] {
  const out: Candidate[] = [];
  for (const r of rows) {
    const ids = new Set<string>();
    for (const a of r.owners) {
      const clash = findOpClientConflict({ cliente: a.cliente, portalClientId: a.portalClientId }, r.owners.filter((b) => b.id !== a.id));
      if (clash) { ids.add(a.id); ids.add(clash.id); }
    }
    if (!ids.size) continue;
    const list = r.owners.filter((o) => ids.has(o.id)).sort((a, b) => a.id.localeCompare(b.id));
    out.push(cand("R16", {
      subjectType: "pedido", subjectId: list[0]!.id,
      title: `OP ${r.op} compartido por clientes distintos: ${[...new Set(list.map((o) => o.cliente ?? "—"))].join(" / ")}`,
      dedupeKey: `R16|${r.op}|${list.map((o) => o.id).join(",")}`,
      details: { op: r.op, pedidos: list.map((o) => ({ id: o.id, cliente: o.cliente, producto: o.producto, estado: o.estado })), revisar: "Un OP corresponde a un solo cliente: confirmá con Producción cuál es el real y regularizá el otro por UUID (nunca por número de OP)." },
    }));
  }
  return out;
}

export type NegativeBalanceRow = { codigo: string; descripcion: string | null; stockActual: number };
/** R17 — saldo de una materia prima por debajo de 0: es una cantidad imposible (no se corrige solo: puede faltar un ingreso o sobrar una salida). */
export function ruleR17(rows: readonly NegativeBalanceRow[]): Candidate[] {
  return rows.filter((r) => r.stockActual < -EPS).map((r) =>
    cand("R17", {
      subjectType: "work", subjectId: r.codigo,
      title: `Saldo negativo de ${r.codigo}${r.descripcion ? ` (${r.descripcion})` : ""}: ${r3(r.stockActual)}`,
      dedupeKey: `R17|${r.codigo}|${r3(r.stockActual)}`,
      details: { codigo: r.codigo, descripcion: r.descripcion, stockActual: r.stockActual, revisar: "Revisá los movimientos del código en el libro mayor: falta un ingreso confirmado o hay una salida/ajuste de más. No se corrige automáticamente." },
    }));
}

export type DuplicateMovementRow = { codigo: string; kind: string; quantity: number; lote: string | null; refId: string | null; ids: string[]; first: string; last: string };
/** R18 — movimientos de stock iguales (código, tipo, cantidad, lote, referencia) creados con claves distintas casi a la vez: posible doble descuento / doble ingreso. */
export function ruleR18(rows: readonly DuplicateMovementRow[]): Candidate[] {
  return rows.filter((r) => r.ids.length > 1).map((r) => {
    const ids = [...r.ids].sort();
    return cand("R18", {
      subjectType: "work", subjectId: ids[0]!,
      title: `${r.ids.length} movimientos iguales de ${r.codigo} (${r.kind} ${r3(r.quantity)}${r.lote ? ` · lote ${r.lote}` : ""})`,
      dedupeKey: `R18|${ids.join(",")}`,
      details: { codigo: r.codigo, tipo: r.kind, cantidad: r.quantity, lote: r.lote, referencia: r.refId, movimientos: ids, primero: r.first, ultimo: r.last, revisar: "Confirmá si el movimiento se registró dos veces (doble clic o reintento). Si es un duplicado, se revierte desde el libro mayor con motivo: no se corrige automáticamente." },
    });
  });
}

/** Clave de orden `op:<clave>` del push (misma que `orderKeyOf` cuando hay OP). */
export const pushOrderKeyOfOp = (op: string | null | undefined): string | null => (op?.trim() ? `op:${clientKey(op)}` : null);
