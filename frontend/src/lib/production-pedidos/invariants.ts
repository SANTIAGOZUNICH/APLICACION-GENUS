/**
 * Invariantes de escritura de cantidades del circuito (Bloque C). Reglas PURAS, compartidas por el servidor (autoritativas) y el
 * frontend (mensajes antes del request). No leen la base ni cambian fórmulas: reciben las cantidades ya calculadas.
 *
 *  I1. entregado al cliente ≤ producido (+ regularizado). Anular/editar una entrega final del último sector no puede romperlo.
 *  I2. `q` no baja por debajo de lo fabricado ni de lo entregado sin motivo explícito (queda auditado).
 *  I3. Cierre manual ENTREGADO con producido < `q` exige advertencia + confirmación explícita + motivo (merma autorizada).
 */
export const QTY_EPS = 1e-6;

const fmt = (n: number) => new Intl.NumberFormat("es-AR", { maximumFractionDigits: 3 }).format(n);

/** I1: ¿la producción (final + regularizada) cubre lo entregado al cliente? */
export function producedCoversClientDeliveries(produced: number, clientDelivered: number): boolean {
  return clientDelivered <= produced + QTY_EPS;
}

/** Mensaje de I1 cuando anular/editar una entrega final dejaría producido < entregado al cliente (null si no hay conflicto). */
export function clientDeliveryConflictMessage(produced: number, clientDelivered: number): string | null {
  if (producedCoversClientDeliveries(produced, clientDelivered)) return null;
  return `No se puede anular ni reducir esta entrega: el pedido ya tiene ${fmt(clientDelivered)} unidades entregadas al cliente y la producción quedaría en ${fmt(Math.max(0, produced))}. Anulá primero la entrega al cliente (Producción → Pedidos → Entregas al cliente).`;
}

export type QuantityChangeCheck = { ok: true; needsOverride: false } | { ok: false; needsOverride: true; floor: number; message: string };

/** I2: bajar `q` por debajo de max(producido, entregado al cliente) requiere override con motivo. Subir o igualar siempre se permite. */
export function checkQuantityChange(input: { oldQ: number | null; newQ: number | null; produced: number; clientDelivered: number }): QuantityChangeCheck {
  const { oldQ, newQ } = input;
  if (newQ == null || !Number.isFinite(newQ)) return { ok: true, needsOverride: false };
  if (oldQ != null && newQ >= oldQ) return { ok: true, needsOverride: false };
  const floor = Math.max(0, input.produced, input.clientDelivered);
  if (newQ + QTY_EPS >= floor) return { ok: true, needsOverride: false };
  const what = input.clientDelivered >= input.produced - QTY_EPS ? `ya se entregaron ${fmt(input.clientDelivered)}` : `ya se fabricaron ${fmt(input.produced)}`;
  return {
    ok: false,
    needsOverride: true,
    floor,
    message: `La cantidad pedida (${fmt(newQ)}) no puede quedar por debajo de lo ya producido o entregado: ${what}. Para reducirla indicá un motivo explícito (queda auditado).`,
  };
}

export type ClosureCheck = { shortfall: false } | { shortfall: true; produced: number; requested: number; missing: number; message: string };

/** I3: cierre manual ENTREGADO; con producido < q hay faltante (merma) y se exige confirmación + motivo. Sin `q` conocido no hay faltante. */
export function checkManualClosure(input: { requested: number | null; produced: number }): ClosureCheck {
  const requested = input.requested;
  if (requested == null || !Number.isFinite(requested) || requested <= 0) return { shortfall: false };
  const produced = Math.max(0, input.produced);
  if (produced + QTY_EPS >= requested) return { shortfall: false };
  const missing = requested - produced;
  return {
    shortfall: true,
    produced,
    requested,
    missing,
    message: `ADVERTENCIA: se produjeron ${fmt(produced)} de ${fmt(requested)} unidades pedidas (faltan ${fmt(missing)}). Cerrar el pedido como ENTREGADO lo da por terminado con esa merma. Si falta producción real, regularizala o reabrí el pedido en lugar de cerrarlo.`,
  };
}

/** Códigos con los que el servidor pide confirmación (la UI los usa para mostrar el diálogo). */
export const CLOSURE_SHORTFALL_CODE = "PEDIDO_CLOSURE_SHORTFALL";
export const Q_BELOW_PRODUCED_CODE = "PEDIDO_Q_BELOW_PRODUCED";
export const VERSION_CONFLICT_MESSAGE = "Otro usuario modificó este pedido mientras lo editabas. Recargá el pedido antes de guardar para no pisar sus cambios.";

/** Validación local previa (sin red) del cierre: confirmación y motivo obligatorios cuando hay faltante. */
export function closureConfirmationProblem(check: ClosureCheck, input: { confirm: boolean; reason: string }): string | null {
  if (!check.shortfall) return null;
  if (!input.confirm) return check.message;
  if (!input.reason.trim()) return "Indicá el motivo del cierre con faltante (merma autorizada).";
  return null;
}
