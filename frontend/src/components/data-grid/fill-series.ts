/**
 * Relleno tipo Excel (controlador de relleno) — lógica PURA, sin React ni DOM.
 *
 * Dada la selección origen (los valores en el orden en que están en la planilla a lo largo del eje de arrastre) y
 * cuántas celdas hay que completar, devuelve los valores a escribir. Dos modos, como «Opciones de autorrelleno» de Excel:
 *  - "series": continúa la serie (1 → 2, 3…; 10 y 20 → 30, 40…; fechas día a día o con el paso que marquen las celdas).
 *  - "copy":   repite las celdas origen en ciclo.
 * El tipo de dato lo manda la columna (`kind`): una columna de texto nunca se convierte en número por el relleno.
 *
 * Criterio por defecto «como Google Sheets» (`defaultFillMode`):
 *  - UN solo número → se copia (5, 5, 5…); DOS o más números → continúa la serie (26582, 26583 → 26584…);
 *  - una fecha → día a día; dos o más fechas → con el mismo paso (días, o MESES si las fechas caen el mismo día del mes);
 *  - texto con número final («Lote 1», «MP-007») → numeración; días de la semana y meses (lunes, ene…) → en ciclo;
 *  - cualquier otro texto → copia en ciclo (patrón A, B → A, B, A…).
 * Mantener Ctrl/⌘ al soltar (o el selector «Rellenar igual / en orden numérico») invierte la elección.
 */
import { parseFlexibleDate } from "@/features/os/operational/lib/delivery-date";

export type FillMode = "copy" | "series";
export type FillKind = "text" | "number" | "date";
/** 1 = hacia abajo/derecha (continúa después del último origen); -1 = hacia arriba/izquierda (antes del primero). */
export type FillDirection = 1 | -1;

/** Número escrito como lo muestra la planilla («1.234,5», «-10», «12,5») → número, o null si no es un número. */
export function parseSheetNumber(text: string): number | null {
  const t = String(text ?? "").trim().replace(/\s/g, "");
  if (!t || t === "—") return null;
  if (/^[-+]?\d{1,3}(\.\d{3})+(,\d+)?$/.test(t)) return Number(t.replace(/\./g, "").replace(",", "."));
  if (/^[-+]?\d+([.,]\d+)?$/.test(t)) return Number(t.replace(",", "."));
  return null;
}

/** Número → texto de planilla (coma decimal, sin separador de miles, sin ruido de coma flotante). */
export function formatSheetNumber(n: number): string {
  const rounded = Math.round(n * 1e9) / 1e9;
  return String(rounded).replace(".", ",");
}

const MS_DAY = 86_400_000;
const isoToDays = (iso: string): number => {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  return Math.round(Date.UTC(y, m - 1, d) / MS_DAY);
};
const daysToDisplay = (days: number): string => {
  const d = new Date(days * MS_DAY);
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  return `${dd}/${mm}/${d.getUTCFullYear()}`;
};

const isoToYmd = (iso: string): [number, number, number] => iso.split("-").map(Number) as [number, number, number];
const daysInMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
/** Suma `months` meses a un día (mismo día del mes; si no existe, el último del mes — como Sheets). */
function addMonths(days: number, months: number): number {
  const d = new Date(days * MS_DAY);
  const total = d.getUTCFullYear() * 12 + d.getUTCMonth() + months;
  const y = Math.floor(total / 12);
  const m = ((total % 12) + 12) % 12;
  return Math.round(Date.UTC(y, m, Math.min(d.getUTCDate(), daysInMonth(y, m + 1))) / MS_DAY);
}
/** ¿Las fechas avanzan un número CONSTANTE de meses con el mismo día del mes? (devuelve el paso en meses, o null) */
function monthStep(isos: string[]): number | null {
  if (isos.length < 2) return null;
  const ymd = isos.map(isoToYmd);
  const step = (ymd[1]![0] - ymd[0]![0]) * 12 + (ymd[1]![1] - ymd[0]![1]);
  if (step === 0) return null;
  for (let i = 1; i < ymd.length; i += 1) {
    const diff = (ymd[i]![0] - ymd[i - 1]![0]) * 12 + (ymd[i]![1] - ymd[i - 1]![1]);
    if (diff !== step || ymd[i]![2] !== ymd[0]![2]) return null;
  }
  return step;
}

/** Listas cíclicas reconocidas (español). Se comparan sin tildes ni mayúsculas. */
const CYCLES: string[][] = [
  ["lunes", "martes", "miercoles", "jueves", "viernes", "sabado", "domingo"],
  ["lun", "mar", "mie", "jue", "vie", "sab", "dom"],
  ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"],
  ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"],
];
const DISPLAY: string[][] = [
  ["lunes", "martes", "miércoles", "jueves", "viernes", "sábado", "domingo"],
  ["lun", "mar", "mié", "jue", "vie", "sáb", "dom"],
  ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"],
  ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"],
];
const fold = (t: string) => t.trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
/** Lista cíclica y posición de cada celda origen, si TODAS pertenecen a la misma lista. */
function cycleOf(source: string[]): { list: number; idx: number[] } | null {
  for (let l = 0; l < CYCLES.length; l += 1) {
    const idx = source.map((s) => CYCLES[l]!.indexOf(fold(s)));
    // «mar» existe en días y en meses: se prefiere la primera lista que contiene a todas
    if (idx.every((i) => i >= 0)) return { list: l, idx };
  }
  return null;
}
function cycleStep(c: { list: number; idx: number[] }): number | null {
  const n = CYCLES[c.list]!.length;
  if (c.idx.length === 1) return 1;
  const step = (((c.idx[1]! - c.idx[0]!) % n) + n) % n;
  if (step === 0) return null;
  for (let i = 1; i < c.idx.length; i += 1) if ((((c.idx[i]! - c.idx[i - 1]!) % n) + n) % n !== step) return null;
  return step;
}
function matchCase(template: string, word: string): string {
  const t = template.trim();
  if (t.length > 1 && t === t.toUpperCase()) return word.toUpperCase();
  if (t[0] === t[0]!.toUpperCase() && t[0] !== t[0]!.toLowerCase()) return word.charAt(0).toUpperCase() + word.slice(1);
  return word;
}

/** Tendencia lineal por mínimos cuadrados (con ≥ 2 puntos equiespaciados da exactamente el paso aritmético). */
function trend(values: number[]): { at: (index: number) => number } {
  const n = values.length;
  if (n === 1) return { at: (i) => values[0]! + i };
  const meanX = (n - 1) / 2;
  const meanY = values.reduce((s, v) => s + v, 0) / n;
  let num = 0;
  let den = 0;
  values.forEach((y, x) => {
    num += (x - meanX) * (y - meanY);
    den += (x - meanX) ** 2;
  });
  const slope = den === 0 ? 0 : num / den;
  const intercept = meanY - slope * meanX;
  return { at: (i) => intercept + slope * i };
}

const TRAILING = /^(.*?)(\d+)$/;

/** ¿Se puede continuar una serie con estas celdas origen (según el tipo de la columna)? */
export function canSeries(source: string[], kind: FillKind): boolean {
  const filled = source.map((s) => s.trim());
  if (filled.length === 0 || filled.some((s) => s === "")) return false;
  if (kind === "number") return filled.every((s) => parseSheetNumber(s) !== null);
  if (kind === "date") return filled.every((s) => parseFlexibleDate(s) !== null);
  if (cycleOf(filled) && cycleStep(cycleOf(filled)!) !== null) return true;
  // Texto con número final («Lote 1», «A-07»): misma raíz en todas las celdas y la raíz con letras (una fecha escrita
  // como texto, «01/03/2026», NO es «Lote»: no se le suma un año).
  const parts = filled.map((s) => TRAILING.exec(s));
  if (parts.some((p) => !p)) return false;
  return parts.every((p) => p![1] === parts[0]![1]) && /\p{L}/u.test(parts[0]![1]!);
}

/** Modo por defecto: serie si los datos la permiten (1 → 2, 3…), copia en caso contrario. */
export function defaultFillMode(source: string[], kind: FillKind): FillMode {
  if (!canSeries(source, kind)) return "copy";
  // Como Google Sheets: un solo número se copia; la serie numérica necesita al menos dos.
  if (kind === "number" && source.length < 2) return "copy";
  return "series";
}

/**
 * Valores para las `count` celdas siguientes. `source` va en orden de planilla (de arriba hacia abajo / de izquierda a
 * derecha). Con direction -1 el primer valor devuelto es el de la celda que está justo antes del primer origen, el
 * segundo la anterior, etc. (el orden de «alejándose de la selección»).
 */
export function fillValues(
  source: string[],
  count: number,
  direction: FillDirection,
  mode: FillMode,
  kind: FillKind
): string[] {
  if (count <= 0 || source.length === 0) return [];
  const n = source.length;
  const copyAt = (k: number): string => {
    // k-ésima celda alejándose de la selección: continúa el ciclo del origen.
    const idx = direction === 1 ? k % n : (n - 1 - (k % n) + n) % n;
    return source[idx]!;
  };
  if (mode === "copy" || !canSeries(source, kind)) return Array.from({ length: count }, (_, k) => copyAt(k));

  const at = (k: number): number => {
    // posición en la serie: hacia adelante n + k; hacia atrás -1 - k.
    return direction === 1 ? n + k : -1 - k;
  };
  if (kind === "number") {
    const t = trend(source.map((s) => parseSheetNumber(s)!));
    return Array.from({ length: count }, (_, k) => formatSheetNumber(t.at(at(k))));
  }
  if (kind === "date") {
    const isos = source.map((s) => parseFlexibleDate(s)!);
    const months = monthStep(isos);
    if (months !== null) {
      const base = isoToDays(isos[0]!);
      return Array.from({ length: count }, (_, k) => daysToDisplay(addMonths(base, months * at(k))));
    }
    const t = trend(isos.map(isoToDays));
    return Array.from({ length: count }, (_, k) => daysToDisplay(Math.round(t.at(at(k)))));
  }
  const cyc = kind === "text" ? cycleOf(source.map((x) => x.trim())) : null;
  const cycStep = cyc ? cycleStep(cyc) : null;
  if (cyc && cycStep !== null) {
    const n = CYCLES[cyc.list]!.length;
    const lastIdx = direction === 1 ? cyc.idx[cyc.idx.length - 1]! : cyc.idx[0]!;
    return Array.from({ length: count }, (_, k) => {
      const idx = (((lastIdx + (direction === 1 ? 1 : -1) * cycStep * (k + 1)) % n) + n) % n;
      return matchCase(source[0]!, DISPLAY[cyc.list]![idx]!);
    });
  }
  // Texto con número final: se conserva la raíz y el relleno con ceros.
  const parts = source.map((s) => TRAILING.exec(s.trim())!);
  const prefix = parts[0]![1]!;
  const width = parts[0]![2]!.length;
  const padded = parts.every((p) => p[2]!.length === width && p[2]!.startsWith("0"));
  const t = trend(parts.map((p) => Number(p[2])));
  return Array.from({ length: count }, (_, k) => {
    const v = Math.max(0, Math.round(t.at(at(k))));
    return `${prefix}${padded ? String(v).padStart(width, "0") : String(v)}`;
  });
}
