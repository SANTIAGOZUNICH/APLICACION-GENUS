/**
 * Auditoría de SOLO LECTURA de integridad Inventario ME ↔ ingresos ↔ egresos ↔ mapa de ubicaciones.
 * Función pura: recibe los datos y devuelve hallazgos + una PROPUESTA de regularización por categoría. Nunca modifica nada: toda corrección
 * real requiere trazabilidad y autorización explícita de Dirección.
 */
import { normalizeMeCodigo } from "@/lib/inventory/me-codigo";
import { computeMeStock } from "@/lib/inventory/me-stock-calc";
import type { StockAjuste } from "@/lib/inventory/memory-repo";
import type { MeIngresoRow, MeMaterial, MeSalidaRow } from "@/lib/inventory/types";

export type MeIntegridadTipo =
  | "INGRESO_SIN_MATERIAL"
  | "INGRESO_SIN_IMPACTO_VISIBLE"
  | "INGRESO_DUPLICADO"
  | "EGRESO_DUPLICADO"
  | "STOCK_NEGATIVO"
  | "MATERIAL_DUPLICADO"
  | "STOCK_GUARDADO_DISTINTO"
  | "CONSUMO_OA_SIN_MATERIAL"
  | "UBICACION_PLANILLA_AUSENTE_EN_MAPA"
  | "MATERIAL_DUPLICADO_EN_MAPA"
  | "UBICADO_DISTINTO_DE_STOCK";

export type MeIntegridadHallazgo = { tipo: MeIntegridadTipo; codigo: string; detalle: string; ids: string[]; propuesta: string };
export type MapaItemLite = { id: string; locationCode: string; codigo: string | null; meMaterialId: string | null; quantity: number | null; clientKey: string };

export const PROPUESTAS: Record<MeIntegridadTipo, string> = {
  INGRESO_SIN_MATERIAL: "Vincular el ingreso al material activo de su código (o crear el material una vez con autorización). No cambia cantidades.",
  INGRESO_SIN_IMPACTO_VISIBLE: "El ingreso está en el libro mayor pero su material está archivado o falta: reactivar/crear el material del código. El stock calculado ya lo incluye.",
  INGRESO_DUPLICADO: "Revisar el remito físico; si se cargó dos veces, anular UNO (queda auditado y revierte su impacto). Nunca borrar.",
  EGRESO_DUPLICADO: "Revisar el consumo real; si está repetido, revertir UNO con motivo (queda auditado). Nunca borrar.",
  STOCK_NEGATIVO: "Identificar el ingreso omitido o el consumo erróneo. Corregir el movimiento de origen o registrar un ajuste con motivo y autorización. No se pone en cero ni se compensa automáticamente.",
  MATERIAL_DUPLICADO: "Unificar en un único material por código (la base ya impide duplicados activos nuevos). Archivar el sobrante tras verificar que no tiene movimientos propios.",
  STOCK_GUARDADO_DISTINTO: "El stock guardado en la ficha es derivado: se recalcula solo en la próxima operación; no requiere corrección manual.",
  CONSUMO_OA_SIN_MATERIAL: "Vincular la salida al material existente del código (por ID). Si el código no existe en Inventario ME, cargarlo con su ingreso real primero.",
  UBICACION_PLANILLA_AUSENTE_EN_MAPA: "Corregir el texto de la columna UBICACIÓN a una posición existente del mapa (no se crean posiciones por tipeo). El texto histórico de recepción no se pisa.",
  MATERIAL_DUPLICADO_EN_MAPA: "Fusionar los renglones del mismo material y cliente en la posición (misma identidad) sumando cantidades, con traslado auditado.",
  UBICADO_DISTINTO_DE_STOCK: "Si lo ubicado supera el stock, el sistema lo descuenta solo en la próxima operación del código. Si falta ubicar, declarar la posición desde Inventario ME o el mapa.",
};

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

export function auditMeIntegridad(input: {
  materials: MeMaterial[];
  ingresos: MeIngresoRow[];
  salidas: MeSalidaRow[];
  ajustes: StockAjuste[];
  mapItems: MapaItemLite[];
  mapLocationCodes: string[];
}): MeIntegridadHallazgo[] {
  const out: MeIntegridadHallazgo[] = [];
  const add = (tipo: MeIntegridadTipo, codigo: string, detalle: string, ids: string[]) => out.push({ tipo, codigo, detalle, ids, propuesta: PROPUESTAS[tipo] });
  const ingresos = input.ingresos.filter((i) => !i.anulado && !i.preReinicio); // el historial anterior al reinicio no es una inconsistencia
  const matsByCode = new Map<string, MeMaterial[]>();
  for (const m of input.materials) {
    const c = normalizeMeCodigo(m.codigo);
    if (c) matsByCode.set(c, [...(matsByCode.get(c) ?? []), m]);
  }
  // Ingresos válidos (código + total) sin material activo visible.
  for (const i of ingresos) {
    const c = normalizeMeCodigo(i.codigo);
    if (!c || !(num(i.total) > 0)) continue;
    const mats = matsByCode.get(c) ?? [];
    if (!mats.length) add("INGRESO_SIN_MATERIAL", c, `Ingreso ${i.ingresoNro || i.id} de ${i.total} sin ningún material con ese código.`, [i.id]);
    else if (!mats.some((m) => !m.archived)) add("INGRESO_SIN_IMPACTO_VISIBLE", c, `Ingreso ${i.ingresoNro || i.id} de ${i.total}: el único material del código está archivado (no aparece en Inventario ME).`, [i.id]);
  }
  // Ingresos contados más de una vez (mismo remito + código + total + fecha).
  const seenIng = new Map<string, string[]>();
  for (const i of ingresos) {
    const c = normalizeMeCodigo(i.codigo);
    if (!c || !i.remitoNro || !(num(i.total) > 0)) continue;
    const k = `${c}|${String(i.remitoNro).trim().toUpperCase()}|${i.total}|${i.fecha}`;
    seenIng.set(k, [...(seenIng.get(k) ?? []), i.id]);
  }
  for (const [k, ids] of seenIng) if (ids.length > 1) add("INGRESO_DUPLICADO", k.split("|")[0]!, `${ids.length} ingresos idénticos (mismo remito, código, cantidad y fecha).`, ids);
  // Egresos duplicados: misma clave de idempotencia activa, o misma OA/línea/versión activa más de una vez.
  const seenSal = new Map<string, string[]>();
  for (const s of input.salidas.filter((x) => !x.preReinicio)) {
    if (s.reverted) continue;
    const key = s.idempotencyKey || (s.origen === "OA" && s.oaId && s.materialLineId ? `${s.oaId}|${s.materialLineId}|${s.oaVersion ?? ""}` : "");
    if (key) seenSal.set(key, [...(seenSal.get(key) ?? []), s.id]);
  }
  for (const [k, ids] of seenSal) if (ids.length > 1) add("EGRESO_DUPLICADO", "", `${ids.length} egresos activos con la misma clave (${k}).`, ids);
  // Stock por código desde el libro mayor: negativos y diferencia contra el valor guardado en la ficha.
  for (const [c, mats] of matsByCode) {
    const stock = computeMeStock(c, { ingresos: input.ingresos, salidas: input.salidas, ajustes: input.ajustes, materialIds: new Set(mats.map((m) => m.id)) });
    if (stock < -1e-9) add("STOCK_NEGATIVO", c, `Stock calculado ${stock}.`, mats.map((m) => m.id));
    const active = mats.filter((m) => !m.archived);
    if (active.length > 1) add("MATERIAL_DUPLICADO", c, `${active.length} materiales activos con el mismo código.`, active.map((m) => m.id));
    for (const m of active) if (Math.abs(num(m.stockActual) - stock) > 1e-9) add("STOCK_GUARDADO_DISTINTO", c, `La ficha guarda ${m.stockActual} y el libro mayor da ${stock}.`, [m.id]);
    // Ubicación de planilla ausente del mapa
    for (const m of active) {
      const t = String(m.ubicacion ?? "").trim();
      if (!t) continue;
      for (const part of t.split(/[,;/]/).map((x) => x.replace(/\s+/g, "").toUpperCase()).filter(Boolean)) {
        if (!input.mapLocationCodes.map((x) => x.toUpperCase()).includes(part)) add("UBICACION_PLANILLA_AUSENTE_EN_MAPA", c, `Inventario ME indica «${part}», posición que no existe en el mapa.`, [m.id]);
      }
    }
  }
  for (const s of input.salidas.filter((x) => !x.preReinicio)) {
    if (s.origen === "OA" && !s.reverted && (!s.materialId || !normalizeMeCodigo(s.codigo ?? ""))) add("CONSUMO_OA_SIN_MATERIAL", normalizeMeCodigo(s.codigo ?? ""), `Consumo de ${s.oaNumber ?? s.oaId} sin material vinculado.`, [s.id]);
  }
  for (const i of ingresos) {
    const t = String(i.ubicacion ?? "").trim();
    if (!t || /[,;/]/.test(t)) continue;
    const p = t.replace(/\s+/g, "").toUpperCase();
    if (!input.mapLocationCodes.map((x) => x.toUpperCase()).includes(p)) add("UBICACION_PLANILLA_AUSENTE_EN_MAPA", normalizeMeCodigo(i.codigo), `Ingreso ${i.ingresoNro || i.id} indica «${p}», posición que no existe en el mapa (texto de recepción: se conserva).`, [i.id]);
  }
  // Mapa: mismo material + cliente repetido en una posición, y cantidades ubicadas vs stock.
  const slots = new Map<string, string[]>();
  const located = new Map<string, number>();
  for (const it of input.mapItems) {
    if (!it.meMaterialId || !it.codigo) continue;
    const k = `${it.locationCode}|${it.meMaterialId}|${it.clientKey}`;
    slots.set(k, [...(slots.get(k) ?? []), it.id]);
    located.set(it.codigo, (located.get(it.codigo) ?? 0) + num(it.quantity));
  }
  for (const [k, ids] of slots) if (ids.length > 1) add("MATERIAL_DUPLICADO_EN_MAPA", "", `Material repetido ${ids.length} veces en ${k.split("|")[0]}.`, ids);
  for (const [c, q] of located) {
    const mats = matsByCode.get(c) ?? [];
    const stock = computeMeStock(c, { ingresos: input.ingresos, salidas: input.salidas, ajustes: input.ajustes, materialIds: new Set(mats.map((m) => m.id)) });
    if (q > Math.max(0, stock) + 1e-9) add("UBICADO_DISTINTO_DE_STOCK", c, `En el mapa hay ${q} y el stock real es ${Math.max(0, stock)} (sobran ${q - Math.max(0, stock)} ubicados).`, []);
  }
  return out;
}

export function resumenIntegridad(h: MeIntegridadHallazgo[]): Record<string, number> {
  const r: Record<string, number> = {};
  for (const x of h) r[x.tipo] = (r[x.tipo] ?? 0) + 1;
  return r;
}
