/**
 * Un OP pertenece a UN solo cliente (PURO). Dos pedidos con el mismo OP pueden ser líneas de un mismo pedido (otros productos), pero nunca de clientes
 * distintos: un OP compartido entre clientes fue la puerta por la que entró un pedido inexistente (PIELLE · OP 26422, que ya era de THELMA Y LOUISE).
 */
const words = (v: string | null | undefined): Set<string> => new Set((v ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3));

/** «Clientes distintos»: ambos tienen nombre y no comparten NINGUNA palabra (PIELLE ≠ THELMA Y LOUISE; «PIELLE» = «PIELLE S.A.»). */
export function unrelatedClientNames(a: string | null | undefined, b: string | null | undefined): boolean {
  const A = words(a), B = words(b);
  if (!A.size || !B.size) return false;
  for (const w of A) if (B.has(w)) return false;
  return true;
}

export type OpOwner = { id: string; cliente: string | null; portalClientId: string | null };

/** ¿El pedido que se quiere crear/editar choca con otro pedido vivo que tiene el MISMO OP pero es de OTRO cliente? Devuelve el pedido en conflicto. */
export function findOpClientConflict(candidate: { cliente: string | null; portalClientId?: string | null }, sameOp: readonly OpOwner[]): OpOwner | null {
  for (const o of sameOp) {
    if (candidate.portalClientId && o.portalClientId) {
      if (candidate.portalClientId !== o.portalClientId) return o;
      continue; // mismo cliente del Portal: es el mismo cliente aunque el texto difiera
    }
    if (unrelatedClientNames(candidate.cliente, o.cliente)) return o;
  }
  return null;
}
