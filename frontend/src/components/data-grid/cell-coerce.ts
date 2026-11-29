/**
 * Coerción de lo que se pega a la celda según el TIPO de la columna — lógica PURA.
 *
 *  - number: «1.234,5», «1,234.5», «$ 1.234,50», «12,5», «12.5», «-3» → texto de planilla con coma decimal y sin miles
 *    («1234,5»). Si no es un número se conserva tal cual (la validación de la columna / el servidor lo rechaza con su motivo).
 *  - date: «dd/mm/aaaa», «d/m/aa», «aaaa-mm-dd», con hora («29/11/2026 10:00», «2026-11-29T10:00:00Z») → «dd/mm/aaaa».
 *  - bool: TRUE / FALSE (Sheets) — lo no reconocido se conserva para que la validación lo rechace.
 *  - text: sin saltos de línea (una celda es una sola línea) y sin espacios de más.
 * Nunca inventa un valor: lo que no se reconoce queda como vino.
 */
import { parseFlexibleDate } from "@/features/os/operational/lib/delivery-date";
import { formatSheetNumber } from "./fill-series";

export type CoerceKind = "text" | "number" | "date" | "bool";

const TRUE_RE = /^(true|verdadero|si|sí|1|x|✓|✔)$/i;
const FALSE_RE = /^(false|falso|no|0)?$/i;

/** Número escrito en cualquier convención habitual → número, o null si no es un número. */
export function parseLooseNumber(raw: string): number | null {
  let t = String(raw ?? "")
    .replace(/[ \s]/g, "")
    .replace(/^(ARS|USD|EUR|U\$S|AR\$|\$|€)/i, "")
    .replace(/(ARS|USD|EUR)$/i, "");
  if (!t || t === "-" || t === "—") return null;
  let negative = false;
  if (/^\(.*\)$/.test(t)) {
    negative = true;
    t = t.slice(1, -1);
  }
  if (t.endsWith("%")) t = t.slice(0, -1);
  if (!/^[-+]?[\d.,]+$/.test(t)) return null;
  const sign = t.startsWith("-") ? -1 : 1;
  t = t.replace(/^[-+]/, "");
  const lastDot = t.lastIndexOf(".");
  const lastComma = t.lastIndexOf(",");
  let normalized: string;
  if (lastDot >= 0 && lastComma >= 0) {
    // ambos: el que aparece último es el decimal («1.234,5» es-AR / «1,234.5» en-US)
    const dec = lastDot > lastComma ? "." : ",";
    const thou = dec === "." ? "," : ".";
    if (t.split(thou).slice(1).some((g) => !/^\d{3}(?!\d)/.test(g.split(dec)[0] ?? ""))) return null;
    normalized = t.split(thou).join("").replace(dec, ".");
  } else if (lastDot >= 0 || lastComma >= 0) {
    const sep = lastDot >= 0 ? "." : ",";
    const parts = t.split(sep);
    if (parts.length > 2) {
      // varios separadores iguales: solo valen como miles («1.234.567»)
      if (!parts.slice(1).every((g) => /^\d{3}$/.test(g)) || !/^\d{1,3}$/.test(parts[0]!)) return null;
      normalized = parts.join("");
    } else if (sep === "." && /^\d{1,3}\.\d{3}$/.test(t)) {
      normalized = t.replace(".", ""); // «1.234» = mil doscientos treinta y cuatro (convención es-AR, igual que parseSheetNumber)
    } else normalized = t.replace(",", ".");
  } else normalized = t;
  if (!/^\d*\.?\d+$|^\d+\.$/.test(normalized)) return null;
  const n = Number(normalized);
  if (!Number.isFinite(n)) return null;
  return (negative ? -1 : 1) * sign * n;
}

const DATE_TIME_TAIL = /^(.+?)(?:[T\s]+\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?\s*(?:[ap]\.?m\.?)?\s*(?:Z|[+-]\d{2}:?\d{2})?)$/i;

/** Fecha en cualquier formato habitual → «dd/mm/aaaa», o null si no es una fecha válida. */
export function parseLooseDate(raw: string): string | null {
  let t = String(raw ?? "").trim();
  if (!t) return null;
  const m = DATE_TIME_TAIL.exec(t);
  if (m) t = m[1]!.trim();
  const iso = parseFlexibleDate(t);
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const [y, mo, d] = iso.split("-").map(Number) as [number, number, number];
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) return null; // 31/02
  return `${String(d).padStart(2, "0")}/${String(mo).padStart(2, "0")}/${y}`;
}

export interface Coerced {
  value: string;
  /** El valor se reescribió a la convención de la planilla (para informar al usuario si interesa). */
  changed: boolean;
}

/** Texto crudo del portapapeles → valor para la celda de una columna de ese tipo. */
export function coerceForKind(raw: string, kind: CoerceKind): Coerced {
  const original = String(raw ?? "");
  const oneLine = original.replace(/[\r\n]+/g, " ").trim();
  if (oneLine === "") return { value: "", changed: original !== "" };
  let value = oneLine;
  if (kind === "number") {
    const n = parseLooseNumber(oneLine);
    if (n !== null) value = formatSheetNumber(n);
  } else if (kind === "date") {
    const d = parseLooseDate(oneLine);
    if (d) value = d;
  } else if (kind === "bool") {
    value = TRUE_RE.test(oneLine) ? "TRUE" : FALSE_RE.test(oneLine) ? "FALSE" : oneLine;
  }
  return { value, changed: value !== original };
}
