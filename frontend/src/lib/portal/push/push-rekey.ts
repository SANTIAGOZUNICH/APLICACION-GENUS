/**
 * D11: el `order_key` del aviso es `op:<clave(OP)>`; editar el `op` de un pedido lo cambia y `detectTransitions` lo vería como pedido
 * nuevo (aviso duplicado del estado actual). Sin esquema para guardar el ID del pedido, el renombre se reconoce SOLO si es inequívoco:
 * en un mismo cliente desapareció exactamente UNA clave `op:` con estado y apareció exactamente UNA sin estado. Cualquier otro caso
 * (0 o 2+ de cada lado) no se toca. La clave nueva hereda el rango ya notificado; nunca baja ni emite.
 */
import type { OrderSnapshot } from "./push-rules";

export type OrderRekey = { fromKey: string; toKey: string; toRef: string | null; lastRank: number };

export function planOrderRekeys(snaps: ReadonlyArray<OrderSnapshot>, state: ReadonlyArray<{ orderKey: string; lastRank: number }>): OrderRekey[] {
  const present = new Set(snaps.map((s) => s.orderKey));
  const known = new Set(state.map((s) => s.orderKey));
  const orphans = state.filter((s) => s.orderKey.startsWith("op:") && !present.has(s.orderKey));
  const fresh = snaps.filter((s) => s.orderKey.startsWith("op:") && !known.has(s.orderKey));
  if (orphans.length !== 1 || fresh.length !== 1) return [];
  return [{ fromKey: orphans[0]!.orderKey, toKey: fresh[0]!.orderKey, toRef: fresh[0]!.orderRef, lastRank: orphans[0]!.lastRank }];
}
