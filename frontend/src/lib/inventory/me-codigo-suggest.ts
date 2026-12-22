/**
 * Reconocimiento y sugerencias de CÓDIGO ME para las OA (compacto, solo sobre materiales EXISTENTES del Inventario ME).
 * Nunca crea ni selecciona por sí solo un material cuando no hay coincidencia exacta y unívoca.
 * Normaliza espacios y mayúsculas; conserva ceros iniciales, guiones y demás caracteres significativos.
 */
import { normalizeMeCodigo } from "@/lib/inventory/me-codigo";

export type MeCodigoOption = {
  id: string;
  codigo: string;
  descripcion: string;
  cliente: string;
  stockActual: number;
  unidad: string;
};

export type MeCodigoMatch = {
  /** Coincidencia exacta y única (único material activo con ese código normalizado). */
  exact: MeCodigoOption | null;
  /** Varios materiales con el mismo código: hay que elegir uno. */
  ambiguous: MeCodigoOption[];
  /** Sugerencias para un código incompleto o incorrecto (vacío si hay exacta única). */
  suggestions: MeCodigoOption[];
};

function fold(s: string): string {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
}

export function matchMeCodigo(
  options: MeCodigoOption[],
  query: string,
  cliente: string,
  limit = 20
): MeCodigoMatch {
  const code = normalizeMeCodigo(query);
  if (!code) return { exact: null, ambiguous: [], suggestions: [] };
  const sameCode = options.filter((o) => normalizeMeCodigo(o.codigo) === code);
  if (sameCode.length === 1) return { exact: sameCode[0], ambiguous: [], suggestions: [] };
  if (sameCode.length > 1) return { exact: null, ambiguous: sameCode, suggestions: [] };

  const q = fold(query);
  const cli = fold(cliente);
  const scored: Array<{ o: MeCodigoOption; score: number }> = [];
  for (const o of options) {
    const c = normalizeMeCodigo(o.codigo);
    const d = fold(o.descripcion);
    const k = fold(o.cliente);
    let score = 0;
    if (c.startsWith(code)) score = 100;
    else if (c.includes(code)) score = 70;
    else if (d.includes(q)) score = 50;
    else if (k && k.includes(q)) score = 30;
    else {
      // Todas las palabras de la búsqueda en código+descripción+cliente.
      const words = q.split(" ").filter(Boolean);
      if (words.length > 1 && words.every((w) => `${c.toLowerCase()} ${d} ${k}`.includes(w))) score = 40;
    }
    if (score === 0) continue;
    if (cli && k && (k === cli || k.includes(cli) || cli.includes(k))) score += 25;
    scored.push({ o, score });
  }
  scored.sort((a, b) => b.score - a.score || a.o.codigo.localeCompare(b.o.codigo));
  return { exact: null, ambiguous: [], suggestions: scored.slice(0, limit).map((s) => s.o) };
}
