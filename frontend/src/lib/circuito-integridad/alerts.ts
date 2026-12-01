import "server-only";

import { sql } from "drizzle-orm";
import { uuidFromKey } from "@/lib/planning/circuit/movements";
import type { SqlExec } from "@/lib/portal/store";
import { RULE_CATALOG, SEVERITY_ORDER, alertSectorsFor, type RuleCode, type Severity } from "./types";

/**
 * Alertas internas del detector (`os_notifications`, kind `integridad_circuito`) para Producción / Administración / Dirección.
 *
 *  - UNA alerta por hallazgo abierto: id determinístico `uuidFromKey("integridad:<dedupe_key>")` + `on conflict do nothing` (patrón de las
 *    notificaciones de Facturación): una corrida repetida no duplica. Un hallazgo ya alertado no vuelve a alertar (re-alerta opcional, ver runner).
 *  - Sin spam: si en una corrida hay más de `SUMMARY_THRESHOLD` hallazgos nuevos a alertar, sale UN solo resumen en lugar de N avisos.
 *  - BAJA nunca alerta (queda en la tabla). Best-effort: un fallo de alerta jamás rompe la corrida ni la operación.
 */
export const ALERT_KIND = "integridad_circuito";
export const SUMMARY_THRESHOLD = 5;
export const RESOLVED_PREFIX = "RESUELTO — ";

export type AlertableFinding = { id: string; ruleCode: RuleCode; severity: Severity; title: string; dedupeKey: string; subjectType: string; details: Record<string, unknown> };

const SEV_LABEL: Record<Severity, string> = { BAJA: "BAJA", MEDIA: "MEDIA", ALTA: "ALTA", CRITICA: "CRÍTICA" };

/** Determinístico por hallazgo (clave + fila): reintentar la misma corrida no duplica; si el problema reaparece como hallazgo nuevo, alerta de nuevo. */
export function alertIdFor(dedupeKey: string, findingId: string): string {
  return uuidFromKey(`integridad:${dedupeKey}:${findingId}`);
}

/** Texto corto y legible del hallazgo (el detalle completo está en `circuit_integrity_findings.details`). */
export function alertMessage(f: AlertableFinding): string {
  const d = f.details;
  const hint = typeof d.accion === "string" ? ` ${d.accion}` : typeof d.revisar === "string" ? ` ${d.revisar}` : "";
  return `${RULE_CATALOG[f.ruleCode].label} (${f.ruleCode}).${hint}`.trim();
}

async function insertNotification(db: SqlExec, n: { id: string; title: string; message: string; sectors: string[]; href: string | null }): Promise<void> {
  await db.execute(sql`
    insert into os_notifications (id, kind, title, message, sectors, href, read_by, dismissed_by, deleted_by)
    values (${n.id}::uuid, ${ALERT_KIND}, ${n.title}, ${n.message}, ${JSON.stringify(n.sectors)}::jsonb, ${n.href}, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb)
    on conflict (id) do nothing`);
}

const hrefFor = (f: AlertableFinding): string | null => (f.subjectType === "pedido" ? "/produccion" : null);

/**
 * Emite las alertas de los hallazgos recién abiertos y marca `alert_id` / `last_alerted_at`. Devuelve cuántas alertas salieron.
 * Solo recibe hallazgos que todavía NO fueron alertados (lo decide el runner).
 */
export async function emitFindingAlerts(db: SqlExec, findings: readonly AlertableFinding[], runId: string, now: Date): Promise<{ emitted: number; summary: boolean }> {
  const eligible = findings.filter((f) => alertSectorsFor(f.severity).length > 0);
  if (!eligible.length) return { emitted: 0, summary: false };
  const at = now.toISOString();
  try {
    if (eligible.length > SUMMARY_THRESHOLD) {
      const id = uuidFromKey(`integridad:resumen:${runId}`);
      const sectors = Array.from(new Set(eligible.flatMap((f) => alertSectorsFor(f.severity))));
      const worst = eligible.reduce<Severity>((m, f) => (SEVERITY_ORDER[f.severity] > SEVERITY_ORDER[m] ? f.severity : m), "BAJA");
      const byRule = new Map<string, number>();
      for (const f of eligible) byRule.set(f.ruleCode, (byRule.get(f.ruleCode) ?? 0) + 1);
      const parts = [...byRule.entries()].sort().map(([code, n]) => `${code} × ${n}`).join(", ");
      await insertNotification(db, {
        id,
        title: `INTEGRIDAD DEL CIRCUITO (${SEV_LABEL[worst]}) — ${eligible.length} inconsistencias nuevas`,
        message: `Se detectaron ${eligible.length} inconsistencias nuevas: ${parts}. Consultar el detalle en /api/v1/circuito-integridad o en la tabla circuit_integrity_findings.`,
        sectors,
        href: null,
      });
      for (const f of eligible) await db.execute(sql`update circuit_integrity_findings set alert_id = ${id}::uuid, last_alerted_at = ${at}::timestamptz where id = ${f.id}::uuid`);
      return { emitted: 1, summary: true };
    }
    for (const f of eligible) {
      const id = alertIdFor(f.dedupeKey, f.id);
      await insertNotification(db, { id, title: `INCONSISTENCIA ${SEV_LABEL[f.severity]} — ${f.title}`, message: alertMessage(f), sectors: alertSectorsFor(f.severity), href: hrefFor(f) });
      await db.execute(sql`update circuit_integrity_findings set alert_id = ${id}::uuid, last_alerted_at = ${at}::timestamptz where id = ${f.id}::uuid`);
    }
    return { emitted: eligible.length, summary: false };
  } catch (err) {
    console.error("[circuito-integridad] no se pudo registrar la alerta (el hallazgo queda en la tabla y se reintenta en la próxima corrida)", err);
    return { emitted: 0, summary: false };
  }
}

/** Marca como «RESUELTO» las alertas individuales cuyo hallazgo dejó de cumplirse (los resúmenes se dejan: agrupan varios). */
export async function markAlertsResolved(db: SqlExec, alertIds: readonly string[]): Promise<void> {
  for (const id of new Set(alertIds)) {
    try {
      await db.execute(sql`
        update os_notifications set title = ${RESOLVED_PREFIX} || title
         where id = ${id}::uuid and kind = ${ALERT_KIND} and title not like ${RESOLVED_PREFIX + "%"} and title not like 'INTEGRIDAD DEL CIRCUITO%'`);
    } catch (err) {
      console.error("[circuito-integridad] no se pudo marcar la alerta como resuelta", err);
    }
  }
}
