/**
 * Avisos del portal: «producto listo» y entregas registradas (solo notificaciones internas del portal; el aviso al cliente es push).
 *
 * El ÚNICO disparador del aviso «listo» es la confirmación explícita de disponibilidad («Marcar listo para entregar») de un
 * usuario autorizado del último sector: un aviso por MARCA (cantidad realmente disponible de esa confirmación). El simple
 * cierre de Envasado o Codificado no avisa nada. Una nueva disponibilidad posterior es otra marca y genera su propio aviso.
 *
 * Sin duplicados: cada aviso tiene una clave de deduplicación única en base (cliente + clave). Un aviso viejo (producto que
 * ya estaba listo antes de habilitar el portal, o más viejo que READY_NOTICE_MAX_AGE_HOURS) se registra como leído.
 * Ya NO se envía ningún correo (los correos autorizados y el outbox quedan solo como datos históricos).
 */
import "server-only";

import { sql } from "drizzle-orm";
import { loadPortalOverview } from "./data-service";
import { audit, requireDb, type Row, type SqlExec } from "./store";

/** Un aviso «listo» más viejo que esto se registra como leído (no es una novedad para el cliente). */
const READY_NOTICE_MAX_AGE_HOURS = 48;

const fmtQty = (n: number | null, unit: string | null) =>
  n == null ? null : `${new Intl.NumberFormat("es-AR").format(n)}${unit ? ` ${unit}` : ""}`;

export type ScanSummary = { clients: number; readyNotified: number; readySilenced: number; deliveryNotices: number };

/** Recorre los clientes activos y genera los avisos pendientes. Idempotente: se puede ejecutar tantas veces como se quiera. */
export async function scanPortalNotifications(now: Date = new Date(), db: SqlExec = requireDb()): Promise<ScanSummary> {
  const summary: ScanSummary = { clients: 0, readyNotified: 0, readySilenced: 0, deliveryNotices: 0 };
  const clients = (await db.execute(sql`select id::text as id from portal_clients where status = 'ACTIVO' and access_enabled`)).rows as Row[];
  const maxAgeMs = READY_NOTICE_MAX_AGE_HOURS * 3_600_000;
  for (const c of clients) {
    const clientId = String(c.id);
    summary.clients++;
    const { overview } = await loadPortalOverview(clientId, now, db);

    for (const r of overview.ready) {
      const qty = fmtQty(r.available, r.unit);
      const key = `ready:${r.markId}`;
      const fresh = r.readySince != null && now.getTime() - new Date(r.readySince).getTime() <= maxAgeMs;
      const ins = (await db.execute(sql`
        insert into portal_notifications (client_id, kind, dedupe_key, title, body, payload, read_at)
        values (${clientId}::uuid, 'LISTO_PARA_ENTREGAR', ${key}, ${"Tu producto está listo"},
                ${`${r.product}${qty ? ` · ${qty} disponibles` : ""}. Podés coordinar la entrega con nuestro equipo.`},
                ${JSON.stringify({ productId: r.productId })}::jsonb, ${fresh ? null : now.toISOString()}::timestamptz)
        on conflict (client_id, dedupe_key) do nothing
        returning id::text as id`)).rows as Row[];
      if (!ins.length) continue; // ya avisado
      if (!fresh) {
        summary.readySilenced++;
        continue;
      }
      summary.readyNotified++;
      await audit(db, { clientId, type: "AVISO_LISTO_GENERADO", kind: "SISTEMA", detail: { productId: r.productId } });
    }

    // Entregas físicas registradas recientemente (solo aviso en el portal; la confirmación es del cliente).
    // Solo de productos ya «Entregados»: una entrega PARCIAL al cliente (el resto sigue listo para retirar) no genera aviso.
    const closedDeliveries = new Set(overview.products.filter((p) => p.commercial.id === 6).flatMap((p) => p.deliveries.map((d) => d.id)));
    for (const d of overview.deliveries) {
      if (!closedDeliveries.has(d.id) || d.confirmation || now.getTime() - new Date(d.deliveredAt).getTime() > 14 * 86_400_000) continue;
      const qty = fmtQty(d.quantity, d.unit);
      const ins = (await db.execute(sql`
        insert into portal_notifications (client_id, kind, dedupe_key, title, body, payload)
        values (${clientId}::uuid, 'ENTREGA_REGISTRADA', ${`delivery:${d.id}`}, ${"Registramos una entrega"},
                ${`${d.product}${qty ? ` · ${qty}` : ""}. Cuando lo recibas, confirmá la recepción desde el portal.`}, '{}'::jsonb)
        on conflict (client_id, dedupe_key) do nothing returning id`)).rows;
      if (ins.length) summary.deliveryNotices++;
    }
  }
  return summary;
}
