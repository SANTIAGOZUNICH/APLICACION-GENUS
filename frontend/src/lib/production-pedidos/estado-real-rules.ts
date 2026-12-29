/**
 * Estado REAL de un pedido para GENUS OS (PURO, sin E/S). Es EL MISMO cálculo que el Portal de Clientes
 * (`resolveProductGroup` → `deriveProductStage` / `deriveClientProductStatus`): una sola fuente.
 *
 * ASIGNAR NO ES ENTREGAR: el valor guardado en `production_pedidos.estado` (que antes escribía la asignación) se IGNORA al mostrar.
 * Solo cuentan las entregas reales entre sectores, el traspaso a Codificado, la entrega final del último sector y la entrega al
 * cliente (ENTREGADO registrado por Producción). No escribe nada ni genera avisos.
 */
import type { ProductionPedidoStatus } from "./types";
import { buenosAiresToday } from "@/lib/portal/stage-rules";
import { codificadoChildren, resolveProductGroup, toWorkFact, type RawClientDeliveryRow, type RawDeliveryRow, type RawEventRow, type RawProductionAdjustmentRow, type RawWorkRow } from "@/lib/portal/overview";

const BY_INTERNAL: Record<string, ProductionPedidoStatus> = {
  ELABORACION: "EN_ELABORACION",
  ENVASADO: "EN_ENVASADO",
  CODIFICADO: "EN_CODIFICADO",
  LISTO: "LISTO_PARA_ENTREGAR",
  ENTREGADO: "ENTREGADO",
};

/**
 * Estado real por pedido (id → estado) a partir de los trabajos vivos y su evidencia. Un pedido SIN trabajos vivos no aparece en el
 * resultado (no hay evidencia que contradiga lo que Producción cargó: se conserva su estado guardado).
 */
export function resolvePedidoEstadosFromFacts(input: { works: readonly RawWorkRow[]; deliveries: readonly RawDeliveryRow[]; events: readonly RawEventRow[]; clientDeliveries?: readonly RawClientDeliveryRow[]; productionAdjustments?: readonly RawProductionAdjustmentRow[] }, now: Date = new Date()): Map<string, ProductionPedidoStatus> {
  const children = codificadoChildren(input.works, input.deliveries);
  const del = new Map<string, RawDeliveryRow[]>();
  for (const d of input.deliveries) del.set(d.workItemId, [...(del.get(d.workItemId) ?? []), d]);
  const ev = new Map<string, RawEventRow[]>();
  for (const e of input.events) ev.set(e.workItemId, [...(ev.get(e.workItemId) ?? []), e]);
  const groups = new Map<string, RawWorkRow[]>();
  for (const w of input.works) if (w.productionPedidoId) groups.set(w.productionPedidoId, [...(groups.get(w.productionPedidoId) ?? []), w]);
  const today = buenosAiresToday(now);
  const out = new Map<string, ProductionPedidoStatus>();
  for (const [pedidoId, rows] of groups) {
    const facts = rows.map((w) => toWorkFact(w, { events: ev.get(w.id), deliveries: del.get(w.id), hasCodificadoChild: children.has(w.id) }));
    const r = resolveProductGroup(rows, facts, today, (input.clientDeliveries ?? []).filter((c) => c.pedidoId === pedidoId), (input.productionAdjustments ?? []).filter((c) => c.pedidoId === pedidoId));
    if (!r) continue;
    // Recibido / programado (todavía nadie arrancó ni Producción lo envió a Elaboración): sigue INGRESO.
    out.set(pedidoId, r.cs.id <= 2 ? "INGRESO" : (BY_INTERNAL[r.stage.internalStage] ?? "EN_ELABORACION"));
  }
  return out;
}

/** Cantidades vigentes (solicitado/entregado/disponible/pendiente) de UN pedido: mismo cálculo que el Portal. null sin trabajos vivos. */
export function pedidoQuantitiesFromFacts(input: { works: readonly RawWorkRow[]; deliveries: readonly RawDeliveryRow[]; events: readonly RawEventRow[]; clientDeliveries?: readonly RawClientDeliveryRow[]; productionAdjustments?: readonly RawProductionAdjustmentRow[] }, pedidoId: string, now: Date = new Date()) {
  const rows = input.works.filter((w) => w.productionPedidoId === pedidoId);
  if (!rows.length) return null;
  const children = codificadoChildren(input.works, input.deliveries);
  const facts = rows.map((w) =>
    toWorkFact(w, { events: input.events.filter((e) => e.workItemId === w.id), deliveries: input.deliveries.filter((d) => d.workItemId === w.id), hasCodificadoChild: children.has(w.id) })
  );
  const r = resolveProductGroup(rows, facts, buenosAiresToday(now), (input.clientDeliveries ?? []).filter((c) => c.pedidoId === pedidoId), (input.productionAdjustments ?? []).filter((c) => c.pedidoId === pedidoId));
  return r ? r.stage.quantities : null;
}
