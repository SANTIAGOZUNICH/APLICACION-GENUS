/**
 * Cruce TEMPORAL de pools de análisis contra la planificación de Elaboración (solo lectura).
 * Compara por producto + cliente (tolerando tildes, guiones, espacios y mayúsculas) con los trabajos de Elaboración YA cargados
 * en GENUS OS y marca ASIGNADO (fecha anterior al corte) / SIN ASIGNAR / NO ENCONTRADO. No escribe nada.
 */
import type { WorkItem } from "@/types/operational/work-item";

export interface PoolProducto {
  pool: number;
  lote: string;
  producto: string;
  cliente: string;
}

/** Corte: fecha de elaboración asignada ANTERIOR a este día (ISO, exclusivo). */
export const POOLS_CORTE_ISO = "2026-12-11";

export const POOLS_DE_ANALISIS: readonly PoolProducto[] = [
  { pool: 1, lote: "D26008", producto: "MIXOLOGY PIEL DESVITALIZADA", cliente: "NIZA" },
  { pool: 1, lote: "D26009", producto: "MIXOLOGY PIEL DESHIDRATADA Y APAGADA", cliente: "NIZA" },
  { pool: 1, lote: "D26010", producto: "PROBIOTONIC HYDRA", cliente: "NIZA" },
  { pool: 2, lote: "D26011", producto: "PROBIOTONIC BALANCE", cliente: "NIZA" },
  { pool: 2, lote: "D26012", producto: "CLEAR ACNE SHOCK LOTION", cliente: "NIZA" },
  { pool: 2, lote: "D26013", producto: "SIGNATURE BLEND REVERSE", cliente: "NIZA" },
  { pool: 3, lote: "D26014", producto: "AQUA BOMB EYES 1%", cliente: "NIZA" },
  { pool: 3, lote: "D26015", producto: "AQUA BOMB RICH", cliente: "NIZA" },
  { pool: 3, lote: "D26016", producto: "REVIVE GEL", cliente: "NIZA" },
  { pool: 4, lote: "D26024", producto: "EMULSIÓN CORPORAL LOVE GIRL", cliente: "ALL BEAUTY" },
  { pool: 4, lote: "D26025", producto: "EMULSIÓN CORPORAL LFTA ROSA", cliente: "ALL BEAUTY" },
  { pool: 4, lote: "D26026", producto: "EMULSIÓN CORPORAL PROTEGEME", cliente: "ALL BEAUTY" },
  { pool: 5, lote: "D26027", producto: "EMULSIÓN CORPORAL INVICTO", cliente: "ALL BEAUTY" },
  { pool: 5, lote: "D26028", producto: "EMULSIÓN CORPORAL SALVAJE", cliente: "ALL BEAUTY" },
  { pool: 5, lote: "D26029", producto: "EMULSIÓN CORPORAL DIVINA", cliente: "ALL BEAUTY" },
  { pool: 6, lote: "D26030", producto: "EMULSIÓN CORPORAL VAINILLA", cliente: "ALL BEAUTY" },
  { pool: 6, lote: "D26031", producto: "EMULSIÓN CORPORAL ER PURA", cliente: "ALL BEAUTY" },
  { pool: 6, lote: "D26032", producto: "EMULSIÓN CORPORAL ESCÁNDALO", cliente: "ALL BEAUTY" },
  { pool: 7, lote: "D26033", producto: "EMULSIÓN CORPORAL LA VIDA ES LINDA", cliente: "ALL BEAUTY" },
  { pool: 7, lote: "D26036", producto: "CREMA ANTIAGE", cliente: "KORIDERM" },
  { pool: 7, lote: "D26038", producto: "LUMEN CREMA DE LUZ", cliente: "LUCE LAB" },
  { pool: 8, lote: "D26037", producto: "ECLIPSE PROTECTOR SOLAR FPS 50", cliente: "LUCE LAB" },
  { pool: 8, lote: "D26039", producto: "ALBOR LOCIÓN REPARADORA", cliente: "LUCE LAB" },
  { pool: 8, lote: "D26040", producto: "ADVANCED SÉRUM DE ALTA EFICIENCIA", cliente: "LUCE LAB" },
  { pool: 9, lote: "D26051", producto: "SÉRUM COLÁGENO", cliente: "LAB BIOCON" },
  { pool: 9, lote: "D26052", producto: "SÉRUM ARG DMAE OLIGOELEMENTOS", cliente: "LAB BIOCON" },
  { pool: 9, lote: "D26054", producto: "SÉRUM EXOSOMAS CÉLULAS MADRE", cliente: "LAB BIOCON" },
  { pool: 10, lote: "D26053", producto: "SÉRUM CAPILAR", cliente: "LAB BIOCON" },
  { pool: 10, lote: "D26055", producto: "SÉRUM PDRN", cliente: "LAB BIOCON" },
  { pool: 10, lote: "D26018", producto: "SÉRUM AH+NIA+PDRN", cliente: "PIELLE" },
  { pool: 11, lote: "D26017", producto: "PROTECTOR SOLAR FPS50", cliente: "PAUSA" },
  { pool: 11, lote: "D26049", producto: "PROTECTOR SOLAR FPS50 BIU", cliente: "ICONO" },
  { pool: 11, lote: "D26050", producto: "PROTECTOR SOLAR FPS50", cliente: "ICONO" },
  { pool: 12, lote: "D26019", producto: "AGUA MICELAR BIFÁSICA", cliente: "JACTANS" },
  { pool: 12, lote: "D26020", producto: "AGUA MICELAR", cliente: "JACTANS" },
  { pool: 12, lote: "D26021", producto: "TÓNICO CORPORAL EQUILIBRIO", cliente: "WSABI" },
  { pool: 13, lote: "D26034", producto: "ALISADO EXPERT", cliente: "BL COSMETICS" },
  { pool: 13, lote: "D26035", producto: "GEL UNIESFERAS VIT C", cliente: "LABORATORIO ONCE" },
  { pool: 13, lote: "D26048", producto: "SHAVING GEL", cliente: "ORIGINAL BLACK" },
  { pool: 14, lote: "N26004", producto: "BRIGHT AND WITHE EYES", cliente: "NIZA" },
  { pool: 14, lote: "N26006", producto: "SKINRETIN 0,5%", cliente: "NIZA" },
  { pool: 14, lote: "N26007", producto: "AQUABOMB LIGHT", cliente: "NIZA" },
  { pool: 15, lote: "N26073", producto: "MIXOLOGY PIEL DESHIDRATADA Y APAGADA", cliente: "NIZA" },
  { pool: 15, lote: "N26074", producto: "MIXOLOGY PIEL DESIDRATADA", cliente: "NIZA" },
  { pool: 15, lote: "N26075", producto: "AQUA BOMB RICH", cliente: "NIZA" },
  { pool: 16, lote: "N26033", producto: "SÉRUM DESCONGESTIVO", cliente: "THELMA Y LOUISE" },
  { pool: 16, lote: "N26034", producto: "SÉRUM HIDRATANTE", cliente: "THELMA Y LOUISE" },
  { pool: 16, lote: "N26035", producto: "SÉRUM PORCELANA DETOX", cliente: "THELMA Y LOUISE" },
  { pool: 17, lote: "N26062", producto: "SÉRUM BIFÁSICO JOJOBA POMELO", cliente: "THELMA Y LOUISE" },
  { pool: 17, lote: "N26063", producto: "SÉRUM BIFÁSICO LAVANDA BLUEBERRY", cliente: "THELMA Y LOUISE" },
  { pool: 17, lote: "N26064", producto: "SÉRUM BIFÁSICO ROSA MOSQUETA ROSAS", cliente: "THELMA Y LOUISE" },
  { pool: 18, lote: "N26036", producto: "SÉRUM ANTIOXIDANTE", cliente: "THELMA Y LOUISE" },
  { pool: 18, lote: "N26065", producto: "SÉRUM BIFÁSICO PEPINO HAMAMELIS", cliente: "THELMA Y LOUISE" },
  { pool: 18, lote: "N26099", producto: "SÉRUM PDRN", cliente: "PIELLE" },
  { pool: 19, lote: "N26066", producto: "LOCIÓN TÓNICA", cliente: "ECODERM" },
  { pool: 19, lote: "N26067", producto: "LOCIÓN TÓNICA ROSEHIP", cliente: "ECODERM" },
  { pool: 19, lote: "N26068", producto: "GEL CORPORAL ROSEHIP", cliente: "ECODERM" },
  { pool: 20, lote: "N26070", producto: "CREMA HIDRATANTE LAVANDA", cliente: "ECODERM" },
  { pool: 20, lote: "N26071", producto: "CREMA HIDRATANTE SIN PERFUME AGUAZÚ", cliente: "ECODERM" },
  { pool: 20, lote: "N26072", producto: "CREMA HIDRATANTE BEBÉ AGUAZÚ", cliente: "ECODERM" },
  { pool: 21, lote: "N26093", producto: "CREMA BASE", cliente: "NOCE CANÁ" },
  { pool: 21, lote: "N26094", producto: "CREMA BASE TIPO ORDEÑE", cliente: "NOCE CANÁ" },
  { pool: 21, lote: "N26005", producto: "LECHE EMOLIENTE", cliente: "CRISLY" },
  { pool: 22, lote: "N26001", producto: "MILKY SERUM", cliente: "WSABI" },
  { pool: 22, lote: "N26098", producto: "CONTORNO DE OJOS", cliente: "WSABI" },
  { pool: 22, lote: "N26008", producto: "CONTORNO DE OJOS", cliente: "BOR" },
  { pool: 23, lote: "N26102", producto: "LACA INFANTIL ROJO (+6)", cliente: "JACTANS-DISNEY" },
  { pool: 23, lote: "N26103", producto: "LACA INFANTIL ROSA (+6)", cliente: "JACTANS-DISNEY" },
  { pool: 23, lote: "N26104", producto: "LACA INFANTIL CORAL (+6)", cliente: "JACTANS-DISNEY" },
  { pool: 24, lote: "N26105", producto: "LACA INFANTIL LILA (+6)", cliente: "JACTANS-DISNEY" },
  { pool: 24, lote: "N26092", producto: "2ND SKIN", cliente: "THE CHEMIST LOOK" },
];

export type EstadoPool = "ASIGNADO" | "SIN ASIGNAR" | "NO ENCONTRADO";

export interface FilaCruce extends PoolProducto {
  estado: EstadoPool;
  /** Fechas ISO anteriores al corte (ordenadas), separadas por «; » en el CSV. */
  fechas: string[];
  /** Aclaraciones: coincidencia aproximada, fecha posterior al corte, varios trabajos. */
  observacion: string;
}

/** Mayúsculas, sin tildes y sin ningún carácter que no sea letra o número. */
export function normalizarClave(s: string | null | undefined): string {
  return (s ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "");
}

function mismoCliente(workClient: string | null, cliente: string): boolean {
  const a = normalizarClave(workClient);
  const b = normalizarClave(cliente);
  return a.length > 0 && b.length > 0 && (a.includes(b) || b.includes(a));
}

export function cruzarPools(items: readonly WorkItem[], pools: readonly PoolProducto[] = POOLS_DE_ANALISIS, corte: string = POOLS_CORTE_ISO): FilaCruce[] {
  const elab = items.filter((w) => w.sector === "ELABORACION");
  return pools.map((p) => {
    const clave = normalizarClave(p.producto);
    const delCliente = elab.filter((w) => mismoCliente(w.client, p.cliente));
    const exactos = delCliente.filter((w) => normalizarClave(w.product) === clave);
    // Aproximado: el nombre cargado contiene al buscado o al revés (p. ej. sufijos o aclaraciones).
    const aprox = exactos.length ? [] : delCliente.filter((w) => {
      const k = normalizarClave(w.product);
      return k.length >= 6 && (k.includes(clave) || clave.includes(k));
    });
    const coinc = exactos.length ? exactos : aprox;
    if (coinc.length === 0) return { ...p, estado: "NO ENCONTRADO", fechas: [], observacion: "" };
    const fechas = [...new Set(coinc.map((w) => w.plannedDate).filter((d): d is string => Boolean(d) && (d as string) < corte))].sort();
    const posteriores = [...new Set(coinc.map((w) => w.plannedDate).filter((d): d is string => Boolean(d) && (d as string) >= corte))].sort();
    const obs: string[] = [];
    if (!exactos.length) obs.push(`coincidencia aproximada: ${[...new Set(coinc.map((w) => w.product))].join(" / ")}`);
    if (coinc.length > 1) obs.push(`${coinc.length} trabajos`);
    if (fechas.length === 0 && posteriores.length) obs.push(`fecha posterior al corte: ${posteriores.join("; ")}`);
    if (fechas.length === 0 && !posteriores.length) obs.push("trabajo cargado sin fecha");
    return { ...p, estado: fechas.length ? "ASIGNADO" : "SIN ASIGNAR", fechas, observacion: obs.join(" · ") };
  });
}

export interface ResumenPool {
  pool: number;
  asignados: number;
  total: number;
}

export function resumirPools(filas: readonly FilaCruce[]): { completos: ResumenPool[]; parciales: ResumenPool[]; ninguno: ResumenPool[] } {
  const por = new Map<number, ResumenPool>();
  for (const f of filas) {
    const r = por.get(f.pool) ?? { pool: f.pool, asignados: 0, total: 0 };
    r.total += 1;
    if (f.estado === "ASIGNADO") r.asignados += 1;
    por.set(f.pool, r);
  }
  const todos = [...por.values()].sort((a, b) => a.pool - b.pool);
  return {
    completos: todos.filter((r) => r.asignados === r.total),
    parciales: todos.filter((r) => r.asignados > 0 && r.asignados < r.total),
    ninguno: todos.filter((r) => r.asignados === 0),
  };
}

const ddmmyyyy = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
export const fechasTexto = (f: FilaCruce) => f.fechas.map(ddmmyyyy).join("; ");

function celda(v: string | number): string {
  const s = String(v);
  // Evita que Excel interprete fórmulas (=, +, -, @) en textos importados.
  const seguro = /^[=+\-@]/.test(s) ? `'${s}` : s;
  return /[",;\n]/.test(seguro) ? `"${seguro.replace(/"/g, '""')}"` : seguro;
}

/** CSV (separador «;», BOM para Excel) con pool, lote, cliente, producto, fecha asignada y estado. */
export function filasACsv(filas: readonly FilaCruce[]): string {
  const cab = ["Pool", "Lote", "Cliente", "Producto", "Fecha asignada", "Estado", "Observación"];
  const lineas = filas.map((f) => [f.pool, f.lote, f.cliente, f.producto, fechasTexto(f), f.estado, f.observacion].map(celda).join(";"));
  return "\uFEFF" + [cab.join(";"), ...lineas].join("\r\n");
}
