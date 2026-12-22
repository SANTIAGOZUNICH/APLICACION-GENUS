/**
 * Auditoría de SOLO LECTURA: posibles registros duplicados / huérfanos generados históricamente por consumos de OA en Inventario ME.
 * No corrige ni elimina nada: devuelve hallazgos para que Dirección decida.
 */
import { normalizeMeCodigo } from "@/lib/inventory/me-codigo";
import type { MeIngresoRow, MeMaterial, MeSalidaRow } from "@/lib/inventory/types";

export type MeOaAuditFinding = {
  tipo:
    | "CODIGO_DUPLICADO"
    | "MATERIAL_SIN_INGRESOS"
    | "STOCK_NEGATIVO"
    | "SALIDA_OA_SIN_MATERIAL"
    | "SALIDA_OA_CODIGO_DISTINTO"
    | "SALIDA_OA_DUPLICADA";
  codigo: string;
  detalle: string;
  materialIds: string[];
  salidaIds: string[];
};

export function auditOaMeDuplicates(input: { materials: MeMaterial[]; ingresos: MeIngresoRow[]; salidas: MeSalidaRow[] }): MeOaAuditFinding[] {
  const out: MeOaAuditFinding[] = [];
  const active = input.materials.filter((m) => !m.archived);
  const byCode = new Map<string, MeMaterial[]>();
  for (const m of active) {
    const c = normalizeMeCodigo(m.codigo);
    byCode.set(c, [...(byCode.get(c) ?? []), m]);
  }
  for (const [codigo, list] of byCode) {
    if (list.length > 1) out.push({ tipo: "CODIGO_DUPLICADO", codigo, detalle: `${list.length} materiales activos con el mismo código`, materialIds: list.map((m) => m.id), salidaIds: [] });
  }
  const ingresoMat = new Set(input.ingresos.filter((r) => !r.anulado).map((r) => r.materialId).filter(Boolean) as string[]);
  const ingresoCodes = new Set(input.ingresos.filter((r) => !r.anulado).map((r) => normalizeMeCodigo(r.codigo)));
  const oaSalidas = input.salidas.filter((s) => s.origen === "OA" && !s.reverted);
  for (const m of active) {
    const c = normalizeMeCodigo(m.codigo);
    const hasIngreso = ingresoMat.has(m.id) || ingresoCodes.has(c);
    const hasOa = oaSalidas.some((s) => s.materialId === m.id || normalizeMeCodigo(s.codigo ?? "") === c);
    if (!hasIngreso && hasOa) {
      out.push({ tipo: "MATERIAL_SIN_INGRESOS", codigo: c, detalle: "Material con consumos de OA pero sin ningún ingreso activo (posible fila creada desde una OA)", materialIds: [m.id], salidaIds: oaSalidas.filter((s) => s.materialId === m.id).map((s) => s.id) });
    }
    if (m.stockActual < 0) out.push({ tipo: "STOCK_NEGATIVO", codigo: c, detalle: `Stock calculado ${m.stockActual}`, materialIds: [m.id], salidaIds: [] });
  }
  const matById = new Map(input.materials.map((m) => [m.id, m]));
  const lineSeen = new Map<string, string[]>();
  for (const s of oaSalidas) {
    const mat = s.materialId ? matById.get(s.materialId) : undefined;
    if (!mat) out.push({ tipo: "SALIDA_OA_SIN_MATERIAL", codigo: normalizeMeCodigo(s.codigo ?? ""), detalle: "Consumo de OA sin material vinculado en el Inventario ME", materialIds: [], salidaIds: [s.id] });
    else if (normalizeMeCodigo(s.codigo ?? "") !== normalizeMeCodigo(mat.codigo)) out.push({ tipo: "SALIDA_OA_CODIGO_DISTINTO", codigo: normalizeMeCodigo(s.codigo ?? ""), detalle: `El consumo apunta al material ${mat.codigo}`, materialIds: [mat.id], salidaIds: [s.id] });
    if (s.oaId && s.materialLineId) {
      const k = `${s.oaId}:${s.materialLineId}`;
      lineSeen.set(k, [...(lineSeen.get(k) ?? []), s.id]);
    }
  }
  for (const [k, ids] of lineSeen) {
    if (ids.length > 1) out.push({ tipo: "SALIDA_OA_DUPLICADA", codigo: k, detalle: `${ids.length} consumos activos para la misma línea de la OA`, materialIds: [], salidaIds: ids });
  }
  return out;
}
