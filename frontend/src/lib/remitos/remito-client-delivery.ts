import "server-only";

import { isDatabaseConfigured } from "@/lib/db/client";
import type { RemitoActor } from "./remito-service";
import type { RemitoRecord } from "./types";

/**
 * Remito generado / corregido / anulado → entregas al cliente y aviso del Portal. El documento ya está guardado: una falla acá
 * no lo deshace, pero se informa en `deliveryNotice` para registrarla desde Pedidos.
 */
export async function withClientDelivery(actor: RemitoActor, remito: RemitoRecord, opts: { onlyExisting?: boolean } = {}): Promise<RemitoRecord> {
  if (!isDatabaseConfigured()) return remito;
  try {
    const { syncRemitoClientDeliveries } = await import("@/lib/production-pedidos/client-deliveries");
    const out = await syncRemitoClientDeliveries({ email: actor.email, sector: actor.sector } as never, remito, opts);
    const { schedulePortalPush } = await import("@/lib/portal/push/push-trigger");
    for (const pedidoId of out.pedidoIds) schedulePortalPush({ pedidoId });
    return out.notice ? { ...remito, deliveryNotice: out.notice } : remito;
  } catch (error) {
    console.error("[remitos] no se pudo registrar la entrega al cliente", error);
    return { ...remito, deliveryNotice: "El remito se guardó, pero no se pudo registrar la entrega al cliente: registrala desde Pedidos." };
  }
}
