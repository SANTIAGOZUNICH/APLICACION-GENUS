/**
 * GUARDA ÚNICA de stock negativo de Inventario ME (regla de negocio: el stock nunca queda < 0).
 * Pura: compara el libro mayor ANTES y DESPUÉS de una operación para los códigos afectados. Se rechaza solo si el código queda
 * negativo Y EMPEORA (un negativo histórico que no empeora no bloquea ediciones ajenas: se audita, no se pone en cero).
 * La llaman, dentro de la transacción de Postgres y con los códigos bloqueados, la edición de planillas y la persistencia del servicio.
 */
import { normalizeMeCodigo } from "./me-codigo";
import { computeMeStock } from "./me-stock-calc";
import type { StockAjuste } from "./memory-repo";
import type { MeIngresoRow, MeMaterial, MeSalidaRow } from "./types";

export type MeLedger = { ingresos: MeIngresoRow[]; salidas: MeSalidaRow[]; materials: MeMaterial[]; ajustes: StockAjuste[] };
export type MeShortage = { codigo: string; available: number; after: number; missing: number };

const num = (n: number) => n.toLocaleString("es-AR", { maximumFractionDigits: 3 });

export function ledgerStock(codigo: string, d: MeLedger): number {
  const c = normalizeMeCodigo(codigo);
  const materialIds = new Set(d.materials.filter((m) => normalizeMeCodigo(m.codigo) === c).map((m) => m.id));
  return computeMeStock(c, { ingresos: d.ingresos, salidas: d.salidas, ajustes: d.ajustes, materialIds });
}

export function findNewNegatives(codigos: Iterable<string>, before: MeLedger, after: MeLedger): MeShortage[] {
  const out: MeShortage[] = [];
  for (const c of new Set([...codigos].map(normalizeMeCodigo).filter(Boolean))) {
    const b = ledgerStock(c, before);
    const a = ledgerStock(c, after);
    if (a < -1e-9 && a < b - 1e-9) out.push({ codigo: c, available: Math.max(0, b), after: a, missing: Math.round(-a * 1e6) / 1e6 });
  }
  return out;
}

export const shortageMessage = (s: MeShortage[]): string =>
  s.map((x) => `Stock insuficiente de ${x.codigo}: disponible ${num(x.available)}, faltan ${num(x.missing)}.`).join(" ");

export class MeNegativeStockError extends Error {
  status = 422;
  code = "STOCK_NEGATIVO";
  constructor(readonly shortages: MeShortage[]) {
    super(shortageMessage(shortages));
    this.name = "MeNegativeStockError";
  }
}

export function assertNoNewNegatives(codigos: Iterable<string>, before: MeLedger, after: MeLedger): void {
  const s = findNewNegatives(codigos, before, after);
  if (s.length) throw new MeNegativeStockError(s);
}
