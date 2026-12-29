"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type { OrdersClientSession } from "@/lib/orders/orders-client";
import { correctClientDeliveryApi, ExcessConfirmationRequired, fetchClientDeliveriesApi, registerClientDeliveryApi, registerProductionAdjustmentApi, reopenPedidoApi, voidClientDeliveryApi, voidProductionAdjustmentApi, type PedidoClientDelivery, type PedidoProductionAdjustment, type PedidoQuantitiesView } from "@/lib/production-pedidos/client";

const fmt = (n: number | null | undefined) => (n == null ? "—" : new Intl.NumberFormat("es-AR", { maximumFractionDigits: 2 }).format(n));
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires" }).format(new Date());

/** «Registrar entrega al cliente»: cantidad + fecha del retiro; historial y anulación. Idempotente (una clave por intento de alta). */
export function ClientDeliveryDialog({ session, pedidoId, title, onClose, onChanged }: { session: OrdersClientSession; pedidoId: string; title: string; onClose: () => void; onChanged?: () => void }) {
  const [items, setItems] = useState<PedidoClientDelivery[]>([]);
  const [q, setQ] = useState<PedidoQuantitiesView>(null);
  const [adjs, setAdjs] = useState<PedidoProductionAdjustment[]>([]);
  const [closed, setClosed] = useState(false);
  const [reason, setReason] = useState("");
  const [adjQty, setAdjQty] = useState("");
  const [over, setOver] = useState(false);
  const adjKey = useRef<string>(typeof crypto !== "undefined" ? crypto.randomUUID() : String(Math.random()));
  const [qty, setQty] = useState("");
  const [date, setDate] = useState(today());
  const [note, setNote] = useState("");
  const [lot, setLot] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const key = useRef<string>(typeof crypto !== "undefined" ? crypto.randomUUID() : String(Math.random()));
  const load = useCallback(async () => {
    try {
      const r = await fetchClientDeliveriesApi(session, pedidoId);
      setItems(r.items);
      setQ(r.quantities);
      setAdjs(r.adjustments);
      setClosed(r.closed);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Error");
    }
  }, [session, pedidoId]);
  useEffect(() => void load(), [load]);

  const save = async () => {
    // Validaciones antes del request (el servidor sigue siendo la autoridad).
    const n = Number(qty.replace(",", "."));
    if (!Number.isFinite(n) || n <= 0) { setErr("La cantidad entregada debe ser mayor a 0."); return; }
    if (q && n > q.available + 1e-6) { setErr(`La cantidad (${n}) supera lo disponible para retirar (${q.available}).`); return; }
    // Excedente legítimo (el límite es lo terminado y disponible, no lo solicitado): advertencia informativa y confirmación explícita.
    const excess = q && q.requested != null ? Math.max(0, q.delivered + n - q.requested) : 0;
    let confirmExcess = false;
    if (excess > 1e-6) {
      if (!window.confirm(`Con esta entrega el total supera lo solicitado en ${fmt(excess)} unidades (excedente). ¿Confirmás el excedente?`)) return;
      confirmExcess = true;
    }
    setBusy(true);
    setErr(null);
    try {
      await registerClientDeliveryApi(session, pedidoId, { quantity: n, deliveredAt: `${date}T12:00:00-03:00`, note, lot: lot.trim() || undefined, confirmExcess, idempotencyKey: key.current });
      key.current = crypto.randomUUID();
      setQty("");
      setNote("");
      setLot("");
      await load();
      onChanged?.();
    } catch (e) {
      setErr(e instanceof ExcessConfirmationRequired ? `${e.message}` : e instanceof Error ? e.message : "Error");
    } finally {
      setBusy(false);
    }
  };
  const correct = async (i: PedidoClientDelivery) => {
    if (busy) return;
    const nq = window.prompt(`Cantidad correcta del parcial ${i.partialNo ?? ""} (actual ${fmt(i.quantity)})`, String(i.quantity));
    if (nq == null) return;
    const n = Number(nq.replace(",", "."));
    if (!Number.isFinite(n) || n <= 0) { setErr("La cantidad entregada debe ser mayor a 0."); return; }
    const why = window.prompt("Motivo de la corrección (obligatorio)");
    if (!why?.trim()) return;
    const excess = q && q.requested != null ? Math.max(0, q.delivered - i.quantity + n - q.requested) : 0;
    if (excess > 1e-6 && !window.confirm(`Con esta corrección el total supera lo solicitado en ${fmt(excess)} unidades (excedente). ¿Confirmás?`)) return;
    setBusy(true);
    setErr(null);
    try {
      await correctClientDeliveryApi(session, pedidoId, { deliveryId: i.id, quantity: n, deliveredAt: i.deliveredAt, reason: why, confirmExcess: excess > 1e-6, idempotencyKey: crypto.randomUUID() });
      await load();
      onChanged?.();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Error");
    } finally {
      setBusy(false);
    }
  };
  const voidIt = async (id: string) => {
    if (busy) return;
    const reason = window.prompt("Motivo de la anulación");
    if (!reason?.trim()) return;
    setBusy(true);
    setErr(null);
    try {
      // Una clave por intento de anulación (doble clic/reintento = un solo efecto).
      await voidClientDeliveryApi(session, pedidoId, id, reason, typeof crypto !== "undefined" ? crypto.randomUUID() : String(Math.random()));
      await load();
      onChanged?.();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Error");
    } finally {
      setBusy(false);
    }
  };
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
      await load();
      onChanged?.();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Error");
    } finally {
      setBusy(false);
    }
  };
  const reopen = () => run(async () => {
    if (!window.confirm("Reabrir el pedido: deja de estar cerrado como ENTREGADO y su estado se calcula desde la evidencia. Las entregas ya hechas se reconocen como históricas. ¿Continuar?")) return;
    await reopenPedidoApi(session, pedidoId, reason);
    setReason("");
  });
  const adjust = () => run(async () => {
    await registerProductionAdjustmentApi(session, pedidoId, { quantity: Number(adjQty.replace(",", ".")), reason, allowOverRequested: over, idempotencyKey: adjKey.current });
    adjKey.current = crypto.randomUUID();
    setAdjQty("");
    setReason("");
    setOver(false);
  });
  const voidAdj = (id: string) => {
    const why = window.prompt("Motivo de la anulación");
    if (why?.trim()) void run(() => voidProductionAdjustmentApi(session, pedidoId, id, why));
  };
  const live = items.filter((i) => !i.voidedAt);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--os-navy)]/50 p-3" data-testid="client-delivery-dialog">
      <div className="os-modal-in w-full max-w-lg space-y-3 rounded border border-[var(--os-border)] bg-[var(--os-surface)] p-4">
        <h3 className="text-lg font-semibold">Entregas al cliente</h3>
        <p className="text-xs text-[var(--os-text-muted)]">{title}</p>
        <p className="text-xs text-amber-300">Generar un remito ya registra la entrega. Cargá acá solo lo que salió sin remito.</p>
        {q ? (
          <p className="text-sm" data-testid="client-delivery-summary">
            Solicitado {fmt(q.requested)} · Entregado {fmt(q.delivered)} · Disponible para retirar <b>{fmt(q.available)}</b> · Pendiente de fabricación {fmt(q.pending)}{q.excess && q.excess > 0 ? <> · Excedente <b>{fmt(q.excess)}</b></> : null}
          </p>
        ) : null}
        <ul className="max-h-40 space-y-1 overflow-auto text-sm">
          {live.length === 0 ? <li className="text-[var(--os-text-muted)]">Todavía no hay entregas al cliente.</li> : null}
          {live.map((i) => (
            <li key={i.id} className="flex items-center justify-between gap-2" data-testid="client-delivery-row">
              <span>{i.partialNo ? `Parcial ${i.partialNo} · ` : ""}{fmt(i.quantity)} · {new Intl.DateTimeFormat("es-AR", { timeZone: "America/Argentina/Buenos_Aires" }).format(new Date(i.deliveredAt))}{i.origin === "historico" ? " · histórica" : ""}{i.lot ? ` · lote ${i.lot}` : ""}{i.note && i.origin !== "historico" ? ` · ${i.note}` : ""}</span>
              {i.derived ? null : <span className="flex gap-2"><button type="button" className="text-xs underline text-amber-300" onClick={() => void correct(i)} data-testid="client-delivery-correct">Corregir</button><button type="button" className="text-xs underline text-amber-300" onClick={() => void voidIt(i.id)}>Anular</button></span>}
            </li>
          ))}
        </ul>
        <div className="grid grid-cols-2 gap-2">
          <label className="text-xs">Cantidad entregada<input data-testid="client-delivery-qty" className="mt-1 w-full rounded border border-[var(--os-border)] bg-transparent p-2 text-sm" inputMode="decimal" value={qty} onChange={(e) => setQty(e.target.value)} /></label>
          <label className="text-xs">Fecha de entrega<input data-testid="client-delivery-date" type="date" className="mt-1 w-full rounded border border-[var(--os-border)] bg-transparent p-2 text-sm" value={date} max={today()} onChange={(e) => setDate(e.target.value)} /></label>
        </div>
        <label className="block text-xs">Lote (opcional)<input data-testid="client-delivery-lot" className="mt-1 w-full rounded border border-[var(--os-border)] bg-transparent p-2 text-sm" value={lot} maxLength={80} onChange={(e) => setLot(e.target.value)} /></label>
        <label className="block text-xs">Nota (opcional)<input className="mt-1 w-full rounded border border-[var(--os-border)] bg-transparent p-2 text-sm" value={note} onChange={(e) => setNote(e.target.value)} /></label>
        <details className="rounded border border-[var(--os-border)] p-2 text-xs" data-testid="regularize-section" open={closed}>
          <summary className="cursor-pointer font-medium">Regularizar pedido (reabrir / unidades fabricadas listas para retirar)</summary>
          <div className="mt-2 space-y-2">
            {closed ? <p className="text-amber-300">El pedido figura cerrado como ENTREGADO. Si se cerró por error, reabrilo; si hubo merma legítima, no lo reabras.</p> : null}
            <label className="block">Motivo (obligatorio)<input data-testid="regularize-reason" className="mt-1 w-full rounded border border-[var(--os-border)] bg-transparent p-2 text-sm" value={reason} onChange={(e) => setReason(e.target.value)} /></label>
            {closed ? <Button type="button" variant="secondary" data-testid="regularize-reopen" disabled={busy || !reason.trim()} onClick={() => void reopen()}>Reabrir pedido</Button> : (
              <div className="space-y-2">
                <label className="block">Unidades fabricadas listas para retirar que el sistema no registró<input data-testid="regularize-qty" className="mt-1 w-full rounded border border-[var(--os-border)] bg-transparent p-2 text-sm" inputMode="decimal" value={adjQty} onChange={(e) => setAdjQty(e.target.value)} /></label>
                <label className="flex items-center gap-2"><input type="checkbox" checked={over} onChange={(e) => setOver(e.target.checked)} />Superar lo solicitado (excepcional, con motivo)</label>
                <p className="text-[var(--os-text-muted)]">No es una entrega al cliente: suma a lo fabricado y queda disponible para retirar.</p>
                <Button type="button" data-testid="regularize-save" disabled={busy || !adjQty.trim() || !reason.trim()} onClick={() => void adjust()}>Regularizar producción</Button>
              </div>
            )}
            {adjs.filter((a) => !a.voidedAt).map((a) => (
              <p key={a.id} className="flex items-center justify-between gap-2" data-testid="regularize-row"><span>+{fmt(a.quantity)} fabricadas · {new Intl.DateTimeFormat("es-AR", { timeZone: "America/Argentina/Buenos_Aires" }).format(new Date(a.adjustedAt))} · {a.reason}</span><button type="button" className="underline text-amber-300" onClick={() => voidAdj(a.id)}>Anular</button></p>
            ))}
          </div>
        </details>
        {err ? <p className="text-sm text-red-400" role="alert">{err}</p> : null}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onClose}>Cerrar</Button>
          <Button type="button" data-testid="client-delivery-save" disabled={busy || !qty.trim() || !date} onClick={() => void save()}>Registrar entrega</Button>
        </div>
      </div>
    </div>
  );
}
