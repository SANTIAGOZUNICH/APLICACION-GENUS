/** Ancho de columna — lógica PURA (redimensionar arrastrando y autoajustar con doble clic). */
export const MIN_COL_WIDTH = 48;
export const MAX_COL_WIDTH = 640;

export const clampWidth = (w: number): number => Math.round(Math.min(MAX_COL_WIDTH, Math.max(MIN_COL_WIDTH, Number.isFinite(w) ? w : MIN_COL_WIDTH)));

/** Autoajuste: el texto más ancho (encabezado incluido) más el relleno de la celda. `measure` mide un texto en px. */
export function autofitWidth(header: string, values: string[], measure: (text: string) => number, padding = 28, headerExtra = 44): number {
  let widest = measure(header) + headerExtra;
  for (const v of values) {
    if (!v) continue;
    const w = measure(v) + padding;
    if (w > widest) widest = w;
  }
  return clampWidth(widest);
}

/** Anchos guardados (JSON) → mapa válido; ignora basura. */
export function parseWidths(raw: string | null): Record<string, number> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) if (typeof v === "number" && Number.isFinite(v)) out[k] = clampWidth(v);
    return out;
  } catch {
    return {};
  }
}
