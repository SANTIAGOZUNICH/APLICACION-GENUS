/**
 * Diagnóstico y plan de reparación de ingresos / egresos ME que NUNCA impactaron el stock. Función PURA (solo lectura).
 *
 * Dos causas demostradas:
 *  - FILA_EN_BLANCO_DEL_REINICIO: el reinicio marcó como historial también las filas vacías; lo que se escribió después en ellas no cuenta.
 *  - INGRESO_SIN_TOTAL: cantidad cargada sin bultos, guardada sin total.
 * Solo se propone reparar lo DEMOSTRABLE. Si el código además tiene ajustes manuales posteriores con efecto neto, alguien pudo haber
 * compensado a mano: se informa para revisar y NO se repara solo. Una fila histórica con datos a la que se le cambió el código, igual.
 */
import { meIngresoTotal, meRowSinMovimiento } from "./calcs";
import { normalizeMeCodigo } from "./me-codigo";
import { computeMeStock } from "./me-stock-calc";
import type { StockAjuste } from "./memory-repo";
import type { InventoryAudit, MeIngresoRow, MeMaterial, MeSalidaRow } from "./types";

export type MeReparacionCausa = "FILA_EN_BLANCO_DEL_REINICIO" | "INGRESO_SIN_TOTAL";
export type MeReparacionFila = { id: string; recurso: "me_ingresos" | "me_salidas"; codigo: string; cantidad: number; causa: MeReparacionCausa };
/** Códigos que NUNCA se recuperan automáticamente (decisión de Dirección): quedan siempre en «revisar». */
export const ME_REPARACION_EXCLUIDOS: ReadonlySet<string> = new Set(["146-ME-GO-0410"]);

export type MeReparacionCodigo = { codigo: string; antes: number; despues: number; filas: MeReparacionFila[]; revisar: string | null };
export type MeReparacionPlan = { reparables: MeReparacionCodigo[]; revisar: MeReparacionCodigo[] };

export type MeReparacionInput = {
  ingresos: MeIngresoRow[];
  salidas: MeSalidaRow[];
  materials: MeMaterial[];
  ajustes: StockAjuste[];
  /** Auditoría de ingresos y egresos ME posterior al reinicio, en orden cronológico. */
  auditoria: InventoryAudit[];
};

type Row = Record<string, unknown> & { id: string; codigo?: string; preReinicio?: string | null };
const CAMPOS = ["codigo", "bultos", "cantidad", "total"] as const;

/** Estado de la fila al momento del reinicio: el «antes» de la primera edición posterior de cada campo (o el valor actual). */
export function alReinicio(row: Record<string, unknown>, audits: InventoryAudit[]): Record<string, unknown> {
  const state: Record<string, unknown> = Object.fromEntries(CAMPOS.map((f) => [f, row[f] ?? null]));
  const seen = new Set<string>();
  for (const a of audits) {
    const before = (a.before ?? {}) as Record<string, unknown>;
    for (const f of CAMPOS) {
      if (f in before && !seen.has(f)) {
        state[f] = before[f];
        seen.add(f);
      }
    }
  }
  return state;
}

export function planReparacionMe(input: MeReparacionInput): MeReparacionPlan {
  const byEntity = new Map<string, InventoryAudit[]>();
  for (const a of input.auditoria) byEntity.set(a.entityId, [...(byEntity.get(a.entityId) ?? []), a]);
  const filas: MeReparacionFila[] = [];
  const dudosas = new Map<string, string>();
  /** Desde cuándo tiene cantidad cada fila reparable: un ajuste manual posterior pudo haberla compensado. */
  const cargadaEl = new Map<string, string>();
  const cantidadDe = (r: Row) => Number((r.total ?? r.cantidad ?? 0) as number);
  const scan = (recurso: MeReparacionFila["recurso"], rows: Row[]) => {
    for (const r of rows) {
      const codigo = normalizeMeCodigo(r.codigo ?? "");
      const anulada = Boolean(r.anulado) || Boolean(r.reverted);
      const bultos = (r.bultos ?? null) as number | null;
      const cantidad = (r.cantidad ?? null) as number | null;
      const total = (r.total ?? (recurso === "me_ingresos" ? meIngresoTotal(bultos, cantidad) : cantidad)) as number | null;
      if (!codigo || anulada || !(Number(total) > 0)) continue;
      if (r.preReinicio) {
        const then = alReinicio(r, byEntity.get(r.id) ?? []);
        if (meRowSinMovimiento(then)) cargadaEl.set(r.id, (byEntity.get(r.id) ?? []).find((a) => "cantidad" in ((a.before ?? {}) as object) || "total" in ((a.before ?? {}) as object))?.createdAt ?? String(r.updatedAt ?? ""));
        if (meRowSinMovimiento(then)) filas.push({ id: r.id, recurso, codigo, cantidad: Number(total), causa: "FILA_EN_BLANCO_DEL_REINICIO" });
        else if (normalizeMeCodigo(String(then.codigo ?? "")) !== codigo) dudosas.set(codigo, "Se reutilizó una fila histórica (anterior al reinicio) cambiándole el código: confirmá si es un ingreso nuevo.");
      } else if (recurso === "me_ingresos" && r.total == null) {
        filas.push({ id: r.id, recurso, codigo, cantidad: Number(total), causa: "INGRESO_SIN_TOTAL" });
      }
    }
  };
  scan("me_ingresos", input.ingresos as unknown as Row[]);
  scan("me_salidas", input.salidas as unknown as Row[]);
  // Lo mismo ya cargado otra vez (una fila que sí cuenta, u otra fila sin impacto idéntica): recuperar sumaría dos veces.
  const porId = new Map([...input.ingresos, ...input.salidas].map((r) => [r.id, r as unknown as Row]));
  const clave = (r: Row, recurso: string) => [recurso, normalizeMeCodigo(r.codigo ?? ""), cantidadDe(r), String(r.remitoNro ?? "").trim().toUpperCase()].join("|");
  for (const f of filas) {
    const mismas = (rows: Row[]) => rows.some((o) => o.id !== f.id && !o.preReinicio && !o.anulado && !o.reverted && normalizeMeCodigo(o.codigo ?? "") === f.codigo && cantidadDe(o) === f.cantidad);
    if (mismas((f.recurso === "me_ingresos" ? input.ingresos : input.salidas) as unknown as Row[])) dudosas.set(f.codigo, "Ya hay otro registro vigente del mismo código y cantidad: puede haberse vuelto a cargar.");
    if (filas.some((o) => o.id !== f.id && clave(porId.get(o.id)!, o.recurso) === clave(porId.get(f.id)!, f.recurso))) dudosas.set(f.codigo, "Hay dos registros idénticos sin impacto: confirmá si son dos recepciones distintas.");
  }

  const fix = new Map(filas.map((f) => [f.id, f]));
  const repaired = <T extends { id: string }>(rows: T[]): T[] => rows.map((r) => (fix.has(r.id) ? { ...r, preReinicio: null, total: fix.get(r.id)!.cantidad } : r));
  const after = { ingresos: repaired(input.ingresos), salidas: repaired(input.salidas), ajustes: input.ajustes };
  const codigos = [...new Set([...filas.map((f) => f.codigo), ...dudosas.keys()])].sort((a, b) => a.localeCompare(b, "es", { numeric: true }));
  const plan: MeReparacionPlan = { reparables: [], revisar: [] };
  for (const codigo of codigos) {
    const materialIds = new Set(input.materials.filter((m) => normalizeMeCodigo(m.codigo) === codigo).map((m) => m.id));
    const antes = computeMeStock(codigo, { ...input, materialIds });
    const despues = computeMeStock(codigo, { ...after, materialIds });
    const neto = input.ajustes.filter((a) => a.module === "ME" && !a.preReinicio && materialIds.has(a.entityId)).reduce((s, a) => s + a.diferencia, 0);
    const mine = filas.filter((f) => f.codigo === codigo);
    let revisar = dudosas.get(codigo) ?? null;
    if (ME_REPARACION_EXCLUIDOS.has(codigo)) revisar = "Excluido de la recuperación automática por decisión de Dirección: se revisa a mano.";
    const despuesDeCargar = mine.some((f) => input.ajustes.some((a) => a.module === "ME" && !a.preReinicio && materialIds.has(a.entityId) && a.createdAt > (cargadaEl.get(f.id) ?? "9999")));
    if (mine.length && (despuesDeCargar || Math.abs(neto) > 1e-9)) revisar = `Tiene ajustes manuales (neto ${neto.toLocaleString("es-AR")}) que pueden haber compensado el ingreso: revisalo antes de recuperar.`;
    if (mine.length && despues < 0) revisar = "Repararlo dejaría el stock negativo.";
    const item = { codigo, antes, despues, filas: mine, revisar };
    if (revisar) plan.revisar.push(item);
    else if (mine.length) plan.reparables.push(item);
  }
  return plan;
}
