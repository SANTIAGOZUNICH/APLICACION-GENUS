import "server-only";

import { sql } from "drizzle-orm";
import { loadNameIndex } from "@/lib/portal/client-link";
import { resolveName } from "@/lib/portal/client-link-rules";
import { silencePushStateForPedido } from "@/lib/portal/push/push-service";
import { audit, type Db, type Row, type SqlExec } from "@/lib/portal/store";
import type { Autofix } from "./types";

/**
 * Autocorrecciones deterministas y SEGURAS. Solo corren con `CIRCUITO_INTEGRIDAD_AUTOFIX=on` y solo estas cuatro:
 *  - VOID_CLIENT_DELIVERIES (R05b): anula (borrado lógico) las entregas al cliente repetidas por doble clic sin clave.
 *  - LINK_PEDIDO (R09a): `portal_client_id NULL → id` cuando el nombre es inequívoco (idempotente; nunca pisa un ID).
 *  - ALIGN_WORK_CLIENT (R09c): alinea `work_items.portal_client_id` al del pedido.
 *  - RUN_PUSH_WORKER (R06 / R07a): dispara el worker de push (idempotente por el índice único del outbox).
 * Reglas de oro: cada una re-verifica su condición DENTRO de la transacción, nunca toca stock, `q`, entregas entre sectores ni estados guardados,
 * y todo lo que pueda cambiar el estado visible pasa por `silencePushStateForPedido` (el estado ya notificado solo sube: 0 avisos retroactivos).
 */
export const AUTOFIX_ACTOR = "cron:circuito-integridad";

export type AutofixOutcome = { applied: boolean; /** El hallazgo queda resuelto por la corrección (el resto se resuelve cuando la condición desaparece). */ resolved: boolean; before?: unknown; after?: unknown; skipped?: string };
export type AutofixDeps = { runPushWorker: (clientId: string) => Promise<unknown> };

const tx = <T>(db: Db, fn: (t: SqlExec) => Promise<T>): Promise<T> => db.transaction((t) => fn(t as unknown as SqlExec));

export async function applyAutofix(db: Db, fix: Autofix, now: Date, deps: AutofixDeps): Promise<AutofixOutcome> {
  switch (fix.kind) {
    case "RUN_PUSH_WORKER": {
      const summary = await deps.runPushWorker(fix.clientId);
      return { applied: true, resolved: false, before: { clientId: fix.clientId }, after: { worker: summary ?? null } };
    }
    case "VOID_CLIENT_DELIVERIES":
      return tx(db, async (t) => {
        await t.execute(sql`select id from production_pedidos where id = ${fix.pedidoId}::uuid for update`);
        const ids = sql.join(fix.ids.map((i) => sql`${i}::uuid`), sql`, `);
        const rows = (await t.execute(sql`
          select id::text as id, quantity::float8 as quantity, registered_by, idempotency_key from production_pedido_client_deliveries
           where id in (${ids}) and production_pedido_id = ${fix.pedidoId}::uuid and voided_at is null and origin = 'registro' and idempotency_key like 'auto:%'`)).rows as Row[];
        if (!rows.length) return { applied: false, resolved: true, skipped: "ya no hay repetidas vigentes" };
        // La entrega que se conserva debe seguir vigente: nunca se anulan todas.
        const keep = (await t.execute(sql`select id from production_pedido_client_deliveries where id = ${fix.keepId}::uuid and voided_at is null`)).rows as Row[];
        if (!keep.length) return { applied: false, resolved: false, skipped: "la entrega conservada ya no está vigente" };
        await t.execute(sql`
          update production_pedido_client_deliveries
             set voided_at = ${now.toISOString()}::timestamptz, voided_by = ${AUTOFIX_ACTOR}, void_reason = 'Entrega duplicada (doble envío sin clave): anulada automáticamente por el detector de integridad'
           where id in (${ids}) and voided_at is null`);
        await silencePushStateForPedido(t, fix.pedidoId, now);
        return { applied: true, resolved: true, before: { anuladas: rows.map((r) => ({ id: r.id, cantidad: r.quantity, registradoPor: r.registered_by })) }, after: { conservada: fix.keepId } };
      });
    case "LINK_PEDIDO":
      return tx(db, async (t) => {
        const cur = ((await t.execute(sql`select portal_client_id::text as cid, cliente from production_pedidos where id = ${fix.pedidoId}::uuid and deleted_at is null for update`)).rows as Row[])[0];
        if (!cur) return { applied: false, resolved: true, skipped: "el pedido ya no existe" };
        if (cur.cid) return { applied: false, resolved: true, skipped: "el pedido ya tiene ID de cliente" };
        // Se vuelve a resolver el nombre acá adentro: solo se vincula si SIGUE siendo inequívoco y apunta al mismo cliente.
        const r = resolveName(cur.cliente, await loadNameIndex(t));
        if (r.status !== "unique" || r.clientId !== fix.clientId) return { applied: false, resolved: false, skipped: "el nombre ya no es inequívoco" };
        await t.execute(sql`update production_pedidos set portal_client_id = ${fix.clientId}::uuid where id = ${fix.pedidoId}::uuid and portal_client_id is null`);
        const works = (await t.execute(sql`update work_items set portal_client_id = ${fix.clientId}::uuid where production_pedido_id = ${fix.pedidoId}::uuid and portal_client_id is null returning id`)).rows;
        await audit(t, { clientId: fix.clientId, type: "PEDIDO_VINCULADO", kind: "SISTEMA", actor: AUTOFIX_ACTOR, detail: { pedidoId: fix.pedidoId, via: "integridad", before: null, after: fix.clientId } });
        await silencePushStateForPedido(t, fix.pedidoId, now);
        return { applied: true, resolved: true, before: { portalClientId: null }, after: { portalClientId: fix.clientId, trabajosVinculados: works.length } };
      });
    case "ALIGN_WORK_CLIENT":
      return tx(db, async (t) => {
        const prev = ((await t.execute(sql`select portal_client_id::text as cid from work_items where id = ${fix.workId}::uuid`)).rows as Row[])[0];
        const rows = (await t.execute(sql`
          update work_items w set portal_client_id = ${fix.clientId}::uuid
           where w.id = ${fix.workId}::uuid and w.portal_client_id is distinct from ${fix.clientId}::uuid
             and exists (select 1 from production_pedidos p where p.id = ${fix.pedidoId}::uuid and p.portal_client_id = ${fix.clientId}::uuid)
           returning w.id`)).rows;
        if (!rows.length) return { applied: false, resolved: true, skipped: "ya está alineado" };
        await silencePushStateForPedido(t, fix.pedidoId, now);
        return { applied: true, resolved: true, before: { workId: fix.workId, portalClientId: prev?.cid ?? null }, after: { portalClientId: fix.clientId } };
      });
  }
}
