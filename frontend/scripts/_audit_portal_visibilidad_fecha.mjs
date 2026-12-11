/**
 * READ-ONLY. Auditoría del estado visible del Portal por fecha planificada: lista los pedidos donde Elaboración ya derivó a
 * Envasado (evento RECEIVED_FROM_ELABORACION / SENT_TO_ENVASADO) pero el trabajo de Envasado/Codificado no tiene fecha o es futura
 * (hoy, Argentina). Esos pedidos DEJAN de mostrarse «En envasado» al cliente hasta su fecha. No escribe nada.
 *
 * Uso: node scripts/_audit_portal_visibilidad_fecha.mjs      Env: DATABASE_URL / DATABASE_URL_UNPOOLED / POSTGRES_URL.
 */
import { neon } from "@neondatabase/serverless";

const url = process.env.DATABASE_URL_UNPOOLED?.trim() || process.env.DATABASE_URL?.trim() || process.env.POSTGRES_URL?.trim();
if (!url) { console.error("[audit-portal-visibilidad] No DATABASE_URL en env — abortando."); process.exit(1); }
const sql = neon(url);
const rows = await sql`
  select p.op, p.cliente, p.producto, w.sector, w.planned_date::text as fecha_envasado,
         case when w.planned_date is null then 'SIN_FECHA' else 'FECHA_FUTURA' end as motivo
    from work_items w
    join production_pedidos p on p.id = w.production_pedido_id and p.deleted_at is null
   where w.deleted_at is null and w.sector in ('ENVASADO_MASIVO','ENVASADO_PREMIUM')
     and p.estado not in ('ENTREGADO','CANCELADO')
     and (w.planned_date is null or w.planned_date > (now() at time zone 'America/Argentina/Buenos_Aires')::date)
     and exists (select 1 from operational_events e where e.work_item_id = w.id and e.type = 'RECEIVED_FROM_ELABORACION')
   order by p.op`;
console.log(`${rows.length} trabajo(s) derivados a Envasado sin fecha alcanzada (el portal los muestra en Elaboración hasta su fecha):`);
for (const r of rows) console.log(`- OP ${r.op} · ${r.cliente} · ${r.producto} · ${r.sector} · ${r.motivo} ${r.fecha_envasado ?? ""}`);
