import type { PedidoReadonlyRow } from "@/lib/production-pedidos/readonly-overview";

const norm = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

/** `2026-10-15` (o ISO con hora) → `15/10/2026`. Es la fecha ORIGINAL del pedido (production_pedidos.fecha), no la de elaboración/envasado/entrega. */
export function fmtPedidoFecha(fecha: string | null | undefined): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(fecha ?? ""));
  return m ? `${m[3]}/${m[2]}/${m[1]}` : "";
}

export type PedidoFechaRange = { from?: string; to?: string };
export type PedidoFechaSort = "" | "asc" | "desc";

/** Búsqueda por OP, FECHA (DD/MM/AAAA o AAAA-MM-DD), cliente o producto (cada palabra por separado, sin acentos ni mayúsculas) + estado real + rango de fechas. */
export function filterPedidosReadonly(rows: PedidoReadonlyRow[], query: string, estado = "", range: PedidoFechaRange = {}): PedidoReadonlyRow[] {
  const terms = norm(query).split(/\s+/).filter(Boolean);
  return rows.filter((r) => {
    if (estado && r.estado !== estado) return false;
    const iso = String(r.fecha ?? "").slice(0, 10);
    if (range.from && (!iso || iso < range.from)) return false;
    if (range.to && (!iso || iso > range.to)) return false;
    if (!terms.length) return true;
    const hay = norm(`${r.op ?? ""} ${fmtPedidoFecha(r.fecha)} ${iso} ${r.cliente ?? ""} ${r.producto ?? ""}`);
    return terms.every((t) => hay.includes(t));
  });
}

/** Orden por FECHA del pedido (los sin fecha van al final en ambos sentidos). Sin `dir` respeta el orden recibido. */
export function sortPedidosByFecha<T extends { fecha: string | null }>(rows: T[], dir: PedidoFechaSort): T[] {
  if (!dir) return rows;
  const k = (r: T) => String(r.fecha ?? "").slice(0, 10);
  return [...rows].sort((a, b) => {
    const x = k(a);
    const y = k(b);
    if (!x && !y) return 0;
    if (!x) return 1;
    if (!y) return -1;
    return dir === "asc" ? x.localeCompare(y) : y.localeCompare(x);
  });
}

export const PEDIDOS_RO_EXPORT_HEADERS = ["OP", "FECHA", "CLIENTE", "PRODUCTO", "ESTADO", "SOLICITADO", "TERMINADO", "ENTREGADO", "DISPONIBLE", "PENDIENTE", "EXCEDENTE"];
export function pedidosReadonlyToRows(rows: PedidoReadonlyRow[], estadoLabel: (e: string | null) => string): string[][] {
  const num = (v: number | null | undefined) => (v == null ? "" : String(v));
  return rows.map((r) => [r.op ?? "", fmtPedidoFecha(r.fecha), r.cliente ?? "", r.producto ?? "", estadoLabel(r.estado ?? null), num(r.quantities?.requested), num(r.quantities?.produced), num(r.quantities?.delivered), num(r.quantities?.available), num(r.quantities?.pending), r.quantities && r.quantities.excess > 0 ? String(r.quantities.excess) : ""]);
}
