/**
 * FECHA DE CORTE del Portal de Clientes (PURO, sin E/S). El Portal muestra únicamente pedidos cuya fecha ORIGINAL (`production_pedidos.fecha`) es
 * IGUAL O POSTERIOR al corte (inclusive). Un pedido sin fecha, o cuyo trabajo no tiene pedido (no hay fecha que lo respalde), NO se muestra.
 * La fecha del pedido es la única que cuenta: una entrega, un cierre o un parcial posteriores al corte NO hacen reaparecer un pedido anterior.
 * Solo filtra lo que ve el cliente: no modifica ni anula ningún registro, y las vistas internas (GENUS OS) no la usan.
 */
import type { ClientFacts } from "./data-service";

export const PORTAL_CUTOFF_DEFAULT = "2026-11-01";
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Corte vigente: variable de entorno `PORTAL_CUTOFF_DATE` (YYYY-MM-DD) si es válida; si no, el valor por defecto. El valor `off` desactiva el corte
 * (SOLO para entornos de prueba descartables: los fixtures de las pruebas crean pedidos sin fecha).
 */
export function resolveCutoff(env: string | undefined | null = process.env.PORTAL_CUTOFF_DATE): string {
  const v = (env ?? "").trim();
  if (v.toLowerCase() === "off") return "0000-00-00";
  if (ISO_DAY.test(v) && !Number.isNaN(Date.parse(`${v}T12:00:00Z`))) return v;
  return PORTAL_CUTOFF_DEFAULT;
}

/** ¿El pedido con esa fecha original es visible? (igual o posterior al corte; sin fecha → no). */
export function isVisibleAfterCutoff(fecha: string | null | undefined, cutoff: string = resolveCutoff()): boolean {
  if (cutoff === "0000-00-00") return true; // corte desactivado (solo pruebas)
  const d = String(fecha ?? "").slice(0, 10);
  return ISO_DAY.test(d) && d >= cutoff;
}

/** Aplica el corte a los hechos cargados del cliente (trabajos, entregas, eventos, marcas, pedidos sin trabajos, entregas al cliente, regularizaciones). */
export function applyPortalCutoff(facts: ClientFacts, cutoff: string = resolveCutoff()): ClientFacts {
  if (cutoff === "0000-00-00") return facts; // corte desactivado (solo pruebas): incluye trabajos manuales sin pedido
  const visiblePedidos = new Set<string>();
  for (const w of facts.works) if (w.productionPedidoId && isVisibleAfterCutoff(w.pedidoFecha, cutoff)) visiblePedidos.add(w.productionPedidoId);
  const keep = new Set<string>();
  for (const w of facts.works) if (w.productionPedidoId && visiblePedidos.has(w.productionPedidoId)) keep.add(w.id);
  // Trabajos sin pedido propio que cuelgan de uno visible (Codificado por traspaso) siguen a su padre.
  for (const w of facts.works) if (!w.productionPedidoId && w.parentWorkItemId && keep.has(w.parentWorkItemId)) keep.add(w.id);
  return {
    ...facts,
    works: facts.works.filter((w) => keep.has(w.id)),
    deliveries: facts.deliveries.filter((d) => keep.has(d.workItemId)),
    events: facts.events.filter((e) => keep.has(e.workItemId)),
    marks: facts.marks.filter((m) => keep.has(m.workItemId)),
    pedidos: facts.pedidos.filter((p) => isVisibleAfterCutoff(p.fecha, cutoff)),
    clientDeliveries: facts.clientDeliveries.filter((c) => visiblePedidos.has(c.pedidoId)),
    productionAdjustments: facts.productionAdjustments.filter((a) => visiblePedidos.has(a.pedidoId)),
  };
}
