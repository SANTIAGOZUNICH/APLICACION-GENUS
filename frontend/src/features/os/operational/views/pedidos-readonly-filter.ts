import type { PedidoReadonlyRow } from "@/lib/production-pedidos/readonly-overview";

const norm = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

/** Búsqueda por OP, cliente o producto (cada palabra por separado, sin acentos ni mayúsculas) + estado real. */
export function filterPedidosReadonly(rows: PedidoReadonlyRow[], query: string, estado = ""): PedidoReadonlyRow[] {
  const terms = norm(query).split(/\s+/).filter(Boolean);
  return rows.filter((r) => {
    if (estado && r.estado !== estado) return false;
    if (!terms.length) return true;
    const hay = norm(`${r.op ?? ""} ${r.cliente ?? ""} ${r.producto ?? ""}`);
    return terms.every((t) => hay.includes(t));
  });
}
