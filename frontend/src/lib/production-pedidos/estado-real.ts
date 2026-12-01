import "server-only";

import type { ProductionPedidoStatus } from "./types";
import { findPedidoWorkIds, loadFacts } from "@/lib/portal/data-service";
import type { SqlExec } from "@/lib/portal/store";
import { resolvePedidoEstadosFromFacts } from "./estado-real-rules";

const CHUNK = 150;

/**
 * RESOLVER ÚNICO del estado de pedidos en GENUS OS (Producción, Asignar, indicadores). Lee las MISMAS tablas y usa el MISMO cálculo
 * que el Portal (`resolveProductGroup`). SOLO LECTURA: no escribe ni avisa; el valor guardado en `production_pedidos.estado` se ignora
 * (queda tal cual en la base) salvo para pedidos sin trabajos vivos. Los ENTREGADO guardados se conservan (entrega efectiva).
 */
export async function resolvePedidoEstados(db: SqlExec, pedidos: ReadonlyArray<{ id: string; estado: string | null }>, now: Date = new Date()): Promise<Map<string, ProductionPedidoStatus>> {
  const out = new Map<string, ProductionPedidoStatus>();
  const ids = pedidos.filter((p) => String(p.estado ?? "").toUpperCase() !== "ENTREGADO").map((p) => p.id);
  for (let i = 0; i < ids.length; i += CHUNK) {
    const workIds = await findPedidoWorkIds(db, ids.slice(i, i + CHUNK));
    if (!workIds.length) continue;
    const facts = await loadFacts(db, workIds);
    for (const [id, st] of resolvePedidoEstadosFromFacts(facts, now)) out.set(id, st);
  }
  return out;
}
