import "server-only";

import { eq, sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { invAudit, invMeIngresos, invMeSalidas } from "@/lib/db/schema";
import { triggerMeControlSync } from "@/lib/me-control/trigger";
import { syncMeAfterWrite } from "@/lib/ubicaciones/me-sync-hooks";
import { InventoryForbiddenError, InventoryValidationError, type InventoryActor } from "./inventory-service";
import { auditRow, loadLedgerInputs, lockCodigos } from "./me-planilla-db";
import { planReparacionMe, type MeReparacionPlan } from "./me-reparacion";
import type { InventoryAudit } from "./types";

type Db = ReturnType<typeof getDb>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

async function plan(tx: Tx | Db): Promise<MeReparacionPlan> {
  const data = await loadLedgerInputs(tx);
  const rows = await tx
    .select({ payload: invAudit.payload })
    .from(invAudit)
    .where(sql`${invAudit.payload}->>'module' in ('me_ingresos','me_salidas') and ${invAudit.createdAt} > coalesce((select created_at from inv_me_reinicios order by created_at limit 1), 'infinity'::timestamptz)`)
    .orderBy(invAudit.createdAt);
  return planReparacionMe({ ...data, auditoria: rows.map((r) => r.payload as InventoryAudit) });
}

/** Modo diagnóstico por defecto: la recuperación solo se habilita con GENUS_ME_REPARACION_HABILITADA=1 (autorización posterior de Dirección). */
export const reparacionHabilitada = () => process.env.GENUS_ME_REPARACION_HABILITADA === "1";

/** Solo lectura. */
export const diagnosticarMeStock = () => plan(getDb());

/**
 * Repara SOLO los códigos pedidos que sigan siendo demostrables en este instante (el plan se recalcula dentro de la transacción).
 * Idempotente: lo ya reparado deja de figurar en el plan. No crea movimientos ni suma nada dos veces: habilita filas que ya existen.
 */
export async function repararMeStock(actor: InventoryActor, codigos: string[]): Promise<{ reparados: Array<{ codigo: string; antes: number; despues: number }> }> {
  if (!reparacionHabilitada()) throw new InventoryForbiddenError("La recuperación está deshabilitada: el sistema está en modo solo diagnóstico hasta que Dirección la autorice.");
  if (!codigos.length) throw new InventoryValidationError("Indicá qué códigos reparar.");
  const done = await getDb().transaction(async (tx) => {
    await lockCodigos(tx, codigos);
    const want = new Set(codigos);
    const items = (await plan(tx)).reparables.filter((i) => want.has(i.codigo));
    for (const item of items) {
      for (const f of item.filas) {
        const table = f.recurso === "me_ingresos" ? invMeIngresos : invMeSalidas;
        const [row] = await tx.select({ payload: table.payload }).from(table).where(eq(table.id, f.id)).for("update");
        const before = row!.payload as Record<string, unknown>;
        const next = { ...before, total: before.total ?? f.cantidad, updatedBy: actor.email, updatedAt: new Date().toISOString() } as Record<string, unknown>;
        delete next.preReinicio;
        await tx.update(table).set({ payload: next as never, updatedAt: new Date() }).where(eq(table.id, f.id));
        const a = auditRow(actor, f.recurso, f.id, "reparacion_stock", { preReinicio: before.preReinicio ?? null, total: before.total ?? null }, { total: next.total as number, stockAntes: item.antes, stockDespues: item.despues }, `Reparación autorizada: ${f.causa}`);
        await tx.insert(invAudit).values({ id: a.id, payload: a, createdAt: new Date(a.createdAt) });
      }
    }
    return items.map(({ codigo, antes, despues, filas }) => ({
      codigo,
      antes,
      despues,
      ids: { me_ingresos: filas.filter((f) => f.recurso === "me_ingresos").map((f) => f.id), me_salidas: filas.filter((f) => f.recurso === "me_salidas").map((f) => f.id) },
    }));
  });
  if (done.length) {
    triggerMeControlSync();
    // El mapa toma la ubicación que ya tenía escrita cada ingreso recuperado (misma sincronización que una carga normal).
    for (const recurso of ["me_ingresos", "me_salidas"] as const) {
      const ids = done.flatMap((i) => i.ids[recurso]);
      if (ids.length) await syncMeAfterWrite(actor, { resource: recurso, ids });
    }
  }
  return { reparados: done.map(({ codigo, antes, despues }) => ({ codigo, antes, despues })) };
}
