/**
 * Vista de la grilla (ordenar y filtrar por columna) — lógica PURA. Solo cambia lo que se MUESTRA: nunca los datos.
 * Los números y las fechas se ordenan por valor (no por texto); el resto, con orden natural en español.
 */
export type SortDir = "asc" | "desc";
export interface GridViewState {
  sort: { key: string; dir: SortDir } | null;
  /** columna → texto que debe contener (sin distinguir mayúsculas). */
  filters: Record<string, string>;
}
export const EMPTY_VIEW: GridViewState = { sort: null, filters: {} };
export const isViewActive = (v: GridViewState): boolean => v.sort !== null || Object.values(v.filters).some((f) => f.trim() !== "");

const collator = new Intl.Collator("es", { numeric: true, sensitivity: "base" });

function toNumber(text: string): number | null {
  const t = text.trim().replace(/\s/g, "");
  if (!/^[-+]?[\d.,]+%?$/.test(t)) return null;
  const clean = t.replace(/%$/, "");
  const lastComma = clean.lastIndexOf(",");
  const lastDot = clean.lastIndexOf(".");
  const norm = lastComma > lastDot ? clean.replace(/\./g, "").replace(",", ".") : clean.replace(/,/g, "");
  const n = Number(norm);
  return Number.isFinite(n) ? n : null;
}

function toDate(text: string): number | null {
  const t = text.trim();
  const dmy = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/.exec(t);
  if (dmy) {
    const y = dmy[3]!.length === 2 ? 2000 + Number(dmy[3]) : Number(dmy[3]);
    return Date.UTC(y, Number(dmy[2]) - 1, Number(dmy[1]));
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(t);
  return iso ? Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3])) : null;
}

export function compareCells(a: string, b: string, kind: "text" | "number" | "date" | "bool"): number {
  const ea = a.trim() === "";
  const eb = b.trim() === "";
  if (ea || eb) return ea === eb ? 0 : ea ? 1 : -1; // vacíos siempre al final (antes de aplicar el sentido)
  if (kind === "number") {
    const x = toNumber(a);
    const y = toNumber(b);
    if (x !== null && y !== null) return x - y;
  } else if (kind === "date") {
    const x = toDate(a);
    const y = toDate(b);
    if (x !== null && y !== null) return x - y;
  }
  return collator.compare(a, b);
}

/** Índices de las filas a mostrar, ya filtrados y ordenados (orden estable). */
/** Sin tildes ni mayúsculas: el mismo criterio que el filtro de la barra de la pantalla. */
const fold = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

export function applyView(count: number, valueAt: (index: number, key: string) => string, kindOf: (key: string) => "text" | "number" | "date" | "bool", view: GridViewState): number[] {
  const active = Object.entries(view.filters).filter(([, f]) => f.trim() !== "").map(([k, f]) => [k, fold(f.trim())] as const);
  let idx = Array.from({ length: count }, (_, i) => i);
  if (active.length) idx = idx.filter((i) => active.every(([k, f]) => fold(valueAt(i, k)).includes(f)));
  if (view.sort) {
    const { key, dir } = view.sort;
    const kind = kindOf(key);
    const sign = dir === "asc" ? 1 : -1;
    idx = idx
      .map((i, pos) => ({ i, pos }))
      .sort((p, q) => {
        const a = valueAt(p.i, key);
        const b = valueAt(q.i, key);
        const ea = a.trim() === "";
        const eb = b.trim() === "";
        if (ea || eb) return ea === eb ? p.pos - q.pos : ea ? 1 : -1; // vacíos al final en ambos sentidos
        return sign * compareCells(a, b, kind) || p.pos - q.pos;
      })
      .map((x) => x.i);
  }
  return idx;
}

/** Siguiente estado de ordenamiento de una columna: sin orden → ascendente → descendente → sin orden. */
export function nextSort(current: GridViewState["sort"], key: string): GridViewState["sort"] {
  if (!current || current.key !== key) return { key, dir: "asc" };
  return current.dir === "asc" ? { key, dir: "desc" } : null;
}
