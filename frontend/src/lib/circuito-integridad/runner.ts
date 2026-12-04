import "server-only";

import { sql } from "drizzle-orm";
import { runPushWorker } from "@/lib/portal/push/push-service";
import { requireDb, type Db, type Row } from "@/lib/portal/store";
import { emitFindingAlerts, markAlertsResolved, type AlertableFinding } from "./alerts";
import { AUTOFIX_ACTOR, applyAutofix, type AutofixDeps } from "./autofix";
import { collectDuplicates, collectPedidoRules, collectPush, collectR08, collectStockIntegrity, collectTargets, collectTruthfulness, collectVinculo, type CollectOptions, type RuleGroupResult } from "./sql";
import type { Autofix, Candidate, RuleCode, Severity } from "./types";

/**
 * Orquestador del detector (`/api/cron/circuito-integridad`, cada 15 min). Pasos de una corrida:
 *  1. candado liviano (otra corrida en curso → no hace nada) + fila en `circuit_integrity_runs`;
 *  2. evaluar los grupos de reglas (cada uno aislado: si uno falla, el resto sigue y la corrida queda `ok=false`);
 *  3. upsert de hallazgos con dedupe (`dedupe_key`; IGNORADO no reabre), resolución automática de los que ya no se cumplen;
 *  4. autocorrección (SOLO con `CIRCUITO_INTEGRIDAD_AUTOFIX=on` y solo las reglas seguras);
 *  5. alertas internas (una por hallazgo abierto; resumen único si hay muchos nuevos).
 * Sin la bandera NO escribe en ninguna tabla operativa: solo en `circuit_integrity_*` y `os_notifications` (alertas).
 */
export type RunMode = "light" | "full";

export type RunOptions = {
  db?: Db;
  now?: Date;
  mode?: RunMode;
  /** Por defecto `process.env.CIRCUITO_INTEGRIDAD_AUTOFIX === "on"`. */
  autofix?: boolean;
  lookbackDays?: number;
  maxPedidos?: number;
  /** R01 variante b: solo cierres posteriores a esta fecha. Por defecto `CIRCUITO_INTEGRIDAD_R01_SINCE` o 2026-11-30 (deploy de 0102). */
  since?: string;
  deadlineMs?: number;
  r08Clients?: number;
  /** Re-alertar un hallazgo abierto cada N horas (0 = nunca: una alerta por hallazgo). */
  realertHours?: number;
  deps?: Partial<AutofixDeps>;
};

export type RunSummary = {
  runId: string | null;
  skipped?: string;
  mode: RunMode;
  ok: boolean;
  candidates: number;
  newFindings: number;
  resolved: number;
  autofix: { enabled: boolean; applied: number; skipped: number; failed: number };
  alerts: { emitted: number; summary: boolean };
  errors: Array<{ group: string; error: string }>;
  truncated: string[];
  durationMs: number;
  [key: string]: unknown;
};

const MAX_AUTOFIX_PER_RUN = 25;
const RUN_LOCK_MS = 5 * 60_000;
const num = (v: unknown, d: number) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);

type OpenFinding = { id: string; ruleCode: RuleCode; dedupeKey: string; subjectId: string; subjectType: string; alertId: string | null; severity: Severity; title: string; details: Record<string, unknown>; lastAlertedAt: string | null };

async function loadOpen(db: Db): Promise<OpenFinding[]> {
  const rows = (await db.execute(sql`
    select id::text as id, rule_code, dedupe_key, subject_id, subject_type, alert_id::text as alert_id, severity, title, details, last_alerted_at
      from circuit_integrity_findings where status = 'ABIERTO' limit 5000`)).rows as Row[];
  return rows.map((r) => ({
    id: String(r.id), ruleCode: String(r.rule_code) as RuleCode, dedupeKey: String(r.dedupe_key), subjectId: String(r.subject_id), subjectType: String(r.subject_type),
    alertId: r.alert_id ? String(r.alert_id) : null, severity: String(r.severity) as Severity, title: String(r.title), details: (r.details as Record<string, unknown>) ?? {}, lastAlertedAt: r.last_alerted_at ? new Date(String(r.last_alerted_at)).toISOString() : null,
  }));
}

/** Upsert por lotes; devuelve id y si es nuevo. Un hallazgo IGNORADO con la misma clave no se reabre (solo se anota que se vio). */
async function upsertCandidates(db: Db, cands: readonly Candidate[], now: Date): Promise<Map<string, { id: string; inserted: boolean; candidate: Candidate }>> {
  const out = new Map<string, { id: string; inserted: boolean; candidate: Candidate }>();
  const unique = new Map<string, Candidate>();
  for (const c of cands) unique.set(c.dedupeKey, c);
  const list = [...unique.values()];
  const at = now.toISOString();
  const CH = 40;
  for (let i = 0; i < list.length; i += CH) {
    const chunk = list.slice(i, i + CH);
    const keys = sql.join(chunk.map((c) => sql`${c.dedupeKey}`), sql`, `);
    const ignored = new Set(((await db.execute(sql`select dedupe_key from circuit_integrity_findings where status = 'IGNORADO' and dedupe_key in (${keys})`)).rows as Row[]).map((r) => String(r.dedupe_key)));
    if (ignored.size) await db.execute(sql`update circuit_integrity_findings set last_seen_at = ${at}::timestamptz, occurrences = occurrences + 1 where status = 'IGNORADO' and dedupe_key in (${sql.join([...ignored].map((k) => sql`${k}`), sql`, `)})`);
    const fresh = chunk.filter((c) => !ignored.has(c.dedupeKey));
    if (!fresh.length) continue;
    const values = sql.join(fresh.map((c) => sql`(${c.ruleCode}, ${c.severity}, ${c.subjectType}, ${c.subjectId}, ${c.clientId ?? null}::uuid, ${c.title}, ${c.dedupeKey}, ${JSON.stringify(c.details)}::jsonb, ${at}::timestamptz)`), sql`, `);
    const rows = (await db.execute(sql`
      insert into circuit_integrity_findings as f (rule_code, severity, subject_type, subject_id, client_id, title, dedupe_key, details, first_seen_at)
      values ${values}
      on conflict (dedupe_key) where status = 'ABIERTO'
      do update set last_seen_at = ${at}::timestamptz, occurrences = f.occurrences + 1, details = excluded.details, severity = excluded.severity, title = excluded.title
      returning id::text as id, dedupe_key, (xmax = 0) as inserted`)).rows as Row[];
    for (const r of rows) out.set(String(r.dedupe_key), { id: String(r.id), inserted: r.inserted === true, candidate: unique.get(String(r.dedupe_key))! });
  }
  return out;
}

async function resolveFindings(db: Db, ids: readonly string[], resolution: string, by: string, now: Date): Promise<void> {
  for (let i = 0; i < ids.length; i += 100) {
    const list = sql.join(ids.slice(i, i + 100).map((x) => sql`${x}::uuid`), sql`, `);
    await db.execute(sql`update circuit_integrity_findings set status = 'RESUELTO', resolved_at = ${now.toISOString()}::timestamptz, resolved_by = ${by}, resolution = ${resolution} where id in (${list}) and status = 'ABIERTO'`);
  }
}

export async function runCircuitoIntegridad(opts: RunOptions = {}): Promise<RunSummary> {
  const db = opts.db ?? requireDb();
  const now = opts.now ?? new Date();
  const mode: RunMode = opts.mode ?? "light";
  const t0 = Date.now();
  const autofixOn = opts.autofix ?? process.env.CIRCUITO_INTEGRIDAD_AUTOFIX === "on";
  const realertMs = (opts.realertHours ?? num(process.env.CIRCUITO_INTEGRIDAD_REALERT_HOURS, 0)) * 3_600_000;
  const summary: RunSummary = { runId: null, mode, ok: true, candidates: 0, newFindings: 0, resolved: 0, autofix: { enabled: autofixOn, applied: 0, skipped: 0, failed: 0 }, alerts: { emitted: 0, summary: false }, errors: [], truncated: [], durationMs: 0 };

  // 1) Candado liviano: una sola corrida a la vez (no bloquea nada: solo mira la tabla de corridas).
  const busy = (await db.execute(sql`select 1 as x from circuit_integrity_runs where finished_at is null and started_at > ${new Date(now.getTime() - RUN_LOCK_MS).toISOString()}::timestamptz limit 1`)).rows;
  if (busy.length) return { ...summary, skipped: "hay otra corrida en curso", durationMs: Date.now() - t0 };
  const runId = String(((await db.execute(sql`insert into circuit_integrity_runs (started_at, mode) values (${now.toISOString()}::timestamptz, ${mode}) returning id::text as id`)).rows as Row[])[0]!.id);
  summary.runId = runId;

  try {
    const open = await loadOpen(db);
    const prevR08 = ((await db.execute(sql`select summary->>'r08Cursor' as c from circuit_integrity_runs where mode = 'full' and ok is true and summary is not null order by started_at desc limit 1`)).rows as Row[])[0];
    const lookbackDefault = num(process.env.CIRCUITO_INTEGRIDAD_LOOKBACK_DAYS, 30);
    const o: CollectOptions = {
      now, mode,
      lookbackDays: opts.lookbackDays ?? (mode === "full" ? Math.max(365, lookbackDefault) : lookbackDefault),
      maxPedidos: opts.maxPedidos ?? (mode === "full" ? 3000 : 500),
      since: opts.since ?? process.env.CIRCUITO_INTEGRIDAD_R01_SINCE ?? "2026-11-30",
      openPedidoSubjects: open.filter((f) => f.subjectType === "pedido").map((f) => f.subjectId).slice(0, 1500),
      r08Cursor: prevR08?.c ? String(prevR08.c) : null,
      r08Clients: opts.r08Clients ?? 8,
      deadline: t0 + (opts.deadlineMs ?? 45_000),
    };

    // 2) Evaluación: cada grupo aislado (una regla que falla no tumba a las demás).
    const results: RuleGroupResult[] = [];
    const run = async (group: string, fn: () => Promise<RuleGroupResult | RuleGroupResult[]>) => {
      try {
        const r = await fn();
        results.push(...(Array.isArray(r) ? r : [r]));
      } catch (err) {
        summary.ok = false;
        summary.errors.push({ group, error: String((err as Error)?.message ?? err).slice(0, 300) });
        console.error(`[circuito-integridad] el grupo ${group} falló (las demás reglas siguen)`, err);
      }
    };
    await run("pedidos", () => collectPedidoRules(db, o));
    await run("duplicados", () => collectDuplicates(db, o));
    await run("push", () => collectPush(db, now));
    await run("vinculo", () => collectVinculo(db));
    await run("objetivos", () => collectTargets(db));
    await run("veracidad", () => collectTruthfulness(db));
    await run("stock", () => collectStockIntegrity(db));
    if (mode === "full") await run("R08", () => collectR08(db, o));
    for (const r of results) {
      if (r.truncated) summary.truncated.push(r.group);
      if (r.extra) Object.assign(summary, r.extra);
    }

    // 3) Upsert + resolución automática (solo de lo que esta corrida pudo evaluar por completo).
    const candidates = results.flatMap((r) => r.candidates);
    summary.candidates = candidates.length;
    const upserted = await upsertCandidates(db, candidates, now);
    summary.newFindings = [...upserted.values()].filter((u) => u.inserted).length;
    const currentKeys = new Set(candidates.map((c) => c.dedupeKey));
    const toResolve: OpenFinding[] = [];
    for (const f of open) {
      if (currentKeys.has(f.dedupeKey)) continue;
      const group = results.find((r) => r.codes.includes(f.ruleCode));
      if (!group || group.truncated) continue; // no se evaluó completo: no se puede afirmar que ya no se cumple
      if (group.scope.all || group.scope.subjects.has(f.subjectId)) toResolve.push(f);
    }
    // Hallazgos de pedidos que se eliminaron: ya no hay nada que corregir.
    const deleted = (await db.execute(sql`
      select f.id::text as id from circuit_integrity_findings f join production_pedidos p on p.id::text = f.subject_id
       where f.status = 'ABIERTO' and f.subject_type = 'pedido' and p.deleted_at is not null limit 500`)).rows as Row[];
    const resolvedIds = new Set(toResolve.map((f) => f.id));
    if (toResolve.length) await resolveFindings(db, toResolve.map((f) => f.id), "auto: ya no se cumple", "cron", now);
    const goneIds = deleted.map((r) => String(r.id)).filter((id) => !resolvedIds.has(id));
    if (goneIds.length) await resolveFindings(db, goneIds, "auto: el pedido fue eliminado", "cron", now);
    summary.resolved = toResolve.length + goneIds.length;
    await markAlertsResolved(db, toResolve.map((f) => f.alertId).filter((x): x is string => x != null));

    // 4) Autocorrección (apagada por defecto: solo detecta).
    const fixed = new Set<string>();
    if (autofixOn) {
      const deps: AutofixDeps = opts.deps?.runPushWorker ? { runPushWorker: opts.deps.runPushWorker } : { runPushWorker: (clientId) => runPushWorker({ trigger: "inmediato", onlyClientId: clientId }) };
      const workerDone = new Map<string, unknown>();
      let n = 0;
      for (const u of upserted.values()) {
        const fix: Autofix | null | undefined = u.candidate.autofix;
        if (!fix) continue;
        if (n >= MAX_AUTOFIX_PER_RUN) break;
        n++;
        try {
          if (fix.kind === "RUN_PUSH_WORKER") {
            // Sin martillar: un hallazgo ya intentado en la última media hora no se reintenta, y un cliente se procesa una sola vez por corrida.
            const recent = (await db.execute(sql`select 1 as x from circuit_integrity_corrections where finding_id = ${u.id}::uuid and applied_at > ${new Date(now.getTime() - 30 * 60_000).toISOString()}::timestamptz limit 1`)).rows;
            if (recent.length) { summary.autofix.skipped++; continue; }
            if (!workerDone.has(fix.clientId)) workerDone.set(fix.clientId, await applyAutofix(db, fix, now, deps));
          }
          const out = fix.kind === "RUN_PUSH_WORKER" ? (workerDone.get(fix.clientId) as Awaited<ReturnType<typeof applyAutofix>>) : await applyAutofix(db, fix, now, deps);
          if (!out.applied) {
            summary.autofix.skipped++;
            if (out.resolved) { await resolveFindings(db, [u.id], `autofix omitido: ${out.skipped ?? "nada que corregir"}`, AUTOFIX_ACTOR, now); fixed.add(u.id); }
            continue;
          }
          await db.execute(sql`
            insert into circuit_integrity_corrections (finding_id, rule_code, action, before, after, applied_at, applied_by)
            values (${u.id}::uuid, ${u.candidate.ruleCode}, ${fix.kind}, ${JSON.stringify(out.before ?? null)}::jsonb, ${JSON.stringify(out.after ?? null)}::jsonb, ${now.toISOString()}::timestamptz, ${AUTOFIX_ACTOR})`);
          summary.autofix.applied++;
          if (out.resolved) { await resolveFindings(db, [u.id], `autofix: ${fix.kind}`, AUTOFIX_ACTOR, now); fixed.add(u.id); }
        } catch (err) {
          summary.autofix.failed++;
          summary.errors.push({ group: `autofix:${u.candidate.ruleCode}`, error: String((err as Error)?.message ?? err).slice(0, 300) });
          console.error(`[circuito-integridad] la autocorrección de ${u.candidate.ruleCode} falló (el hallazgo queda abierto)`, err);
        }
      }
    }

    // 5) Alertas: una por hallazgo abierto que todavía no se alertó (los autocorregidos no alertan).
    const stillOpen = (await loadOpen(db)).filter((f) => !fixed.has(f.id));
    const attempts = new Map<string, number>();
    if (autofixOn && stillOpen.length) {
      const ids = sql.join(stillOpen.map((f) => sql`${f.id}::uuid`), sql`, `);
      for (const r of (await db.execute(sql`select finding_id::text as id, count(*)::int as n from circuit_integrity_corrections where finding_id in (${ids}) group by 1`)).rows as Row[]) attempts.set(String(r.id), Number(r.n));
    }
    const toAlert: AlertableFinding[] = stillOpen
      .filter((f) => {
        const never = f.alertId == null && f.lastAlertedAt == null;
        const again = realertMs > 0 && f.lastAlertedAt != null && now.getTime() - new Date(f.lastAlertedAt).getTime() >= realertMs && (f.severity === "ALTA" || f.severity === "CRITICA");
        if (!never && !again) return false;
        // Con autocorrección encendida, el disparo del worker se da por fallido recién tras 2 intentos sin resolver la condición.
        const fix = upserted.get(f.dedupeKey)?.candidate.autofix;
        if (autofixOn && fix?.kind === "RUN_PUSH_WORKER" && (attempts.get(f.id) ?? 0) < 2) return false;
        return true;
      })
      .map((f) => ({ id: f.id, ruleCode: f.ruleCode, severity: f.severity, title: f.title, dedupeKey: f.dedupeKey, subjectType: f.subjectType, details: f.details }));
    summary.alerts = await emitFindingAlerts(db, toAlert, runId, now);
  } catch (err) {
    summary.ok = false;
    summary.errors.push({ group: "runner", error: String((err as Error)?.message ?? err).slice(0, 300) });
    console.error("[circuito-integridad] la corrida falló", err);
  }

  summary.durationMs = Date.now() - t0;
  try {
    await db.execute(sql`update circuit_integrity_runs set finished_at = now(), ok = ${summary.ok}, error = ${summary.errors.length ? summary.errors.map((e) => `${e.group}: ${e.error}`).join(" | ").slice(0, 500) : null}, summary = ${JSON.stringify(summary)}::jsonb where id = ${runId}::uuid`);
  } catch (err) {
    console.error("[circuito-integridad] no se pudo cerrar la corrida", err);
  }
  return summary;
}

/** Hallazgos abiertos (lectura para Producción / Administración). */
export async function listOpenFindings(db: Db, opts: { status?: string; limit?: number } = {}): Promise<{ findings: Array<Record<string, unknown>>; lastRun: Record<string, unknown> | null }> {
  const status = ["ABIERTO", "RESUELTO", "IGNORADO"].includes(String(opts.status)) ? String(opts.status) : "ABIERTO";
  const limit = Math.min(500, Math.max(1, opts.limit ?? 200));
  const rows = (await db.execute(sql`
    select id::text as id, rule_code, severity, subject_type, subject_id, client_id::text as client_id, title, details, status, first_seen_at, last_seen_at, occurrences, resolved_at, resolved_by, resolution
      from circuit_integrity_findings where status = ${status}
     order by case severity when 'CRITICA' then 3 when 'ALTA' then 2 when 'MEDIA' then 1 else 0 end desc, last_seen_at desc limit ${limit}`)).rows as Row[];
  const lr = ((await db.execute(sql`select started_at, finished_at, mode, ok, error from circuit_integrity_runs order by started_at desc limit 1`)).rows as Row[])[0];
  return { findings: rows, lastRun: lr ?? null };
}

/** Una persona decide dejar de ver un hallazgo (p. ej. merma aceptada). Queda IGNORADO con motivo: el detector no lo reabre. */
export async function ignoreFinding(db: Db, id: string, by: string, reason: string): Promise<boolean> {
  const rows = (await db.execute(sql`
    update circuit_integrity_findings set status = 'IGNORADO', resolved_at = now(), resolved_by = ${by}, resolution = ${reason}
     where id = ${id}::uuid and status = 'ABIERTO' returning id`)).rows;
  return rows.length > 0;
}
