"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type { OrdersClientSession } from "@/lib/orders/orders-client";
import { fetchClientDeliveriesApi, registerClientDeliveryApi, voidClientDeliveryApi, type PedidoClientDelivery, type PedidoQuantitiesView } from "@/lib/production-pedidos/client";

const fmt = (n: number | null | undefined) => (n == null ? "—" : new Intl.NumberFormat("es-AR", { maximumFractionDigits: 2 }).format(n));
const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Argentina/Buenos_Aires" }).format(new Date());

/** «Registrar entrega al cliente»: cantidad + fecha del retiro; historial y anulación. Idempotente (una clave por intento de alta). */
export function ClientDeliveryDialog({ session, pedidoId, title, onClose, onChanged }: { session: OrdersClientSession; pedidoId: string; title: string; onClose: () => void; onChanged?: () => void }) {
  const [items, setItems] = useState<PedidoClientDelivery[]>([]);
  const [q, setQ] = useState<PedidoQuantitiesView>(null);
  const [qty, setQty] = useState("");
  const [date, setDate] = useState(today());
  const [note, setNote] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const key = useRef<string>(typeof crypto !== "undefined" ? crypto.randomUUID() : String(Math.random()));
  const load = useCallback(async () => {
    try {
      const r = await fetchClientDeliveriesApi(session, pedidoId);
      setItems(r.items);
      setQ(r.quantities);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Error");
    }
  }, [session, pedidoId]);
  useEffect(() => void load(), [load]);

  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      await registerClientDeliveryApi(session, pedidoId, { quantity: Number(qty.replace(",", ".")), deliveredAt: `${date}T12:00:00-03:00`, note, idempotencyKey: key.current });
      key.current = crypto.randomUUID();
      setQty("");
      setNote("");
      await load();
      onChanged?.();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Error");
    } finally {
      setBusy(false);
    }
  };
  const voidIt = async (id: string) => {
    const reason = window.prompt("Motivo de la anulación");
    if (!reason?.trim()) return;
    try {
      await voidClientDeliveryApi(session, pedidoId, id, reason);
      await load();
      onChanged?.();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Error");
    }
  };
  const live = items.filter((i) => !i.voidedAt);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--os-navy)]/50 p-3" data-testid="client-delivery-dialog">
      <div className="os-modal-in w-full max-w-lg space-y-3 rounded border border-[var(--os-border)] bg-[var(--os-surface)] p-4">
        <h3 className="text-lg font-semibold">Entregas al cliente</h3>
        <p className="text-xs text-[var(--os-text-muted)]">{title}</p>
        {q ? (
          <p className="text-sm" data-testid="client-delivery-summary">
            Solicitado {fmt(q.requested)} · Entregado {fmt(q.delivered)} · Disponible para retirar <b>{fmt(q.available)}</b> · Pendiente de fabricación {fmt(q.pending)}
          </p>
        ) : null}
        <ul className="max-h-40 space-y-1 overflow-auto text-sm">
          {live.length === 0 ? <li className="text-[var(--os-text-muted)]">Todavía no hay entregas registradas.</li> : null}
          {live.map((i) => (
            <li key={i.id} className="flex items-center justify-between gap-2" data-testid="client-delivery-row">
              <span>{fmt(i.quantity)} · {new Intl.DateTimeFormat("es-AR", { timeZone: "America/Argentina/Buenos_Aires" }).format(new Date(i.deliveredAt))}{i.note ? ` · ${i.note}` : ""}</span>
              <button type="button" className="text-xs underline text-amber-300" onClick={() => void voidIt(i.id)}>Anular</button>
            </li>
          ))}
        </ul>
        <div className="grid grid-cols-2 gap-2">
          <label className="text-xs">Cantidad entregada<input data-testid="client-delivery-qty" className="mt-1 w-full rounded border border-[var(--os-border)] bg-transparent p-2 text-sm" inputMode="decimal" value={qty} onChange={(e) => setQty(e.target.value)} /></label>
          <label className="text-xs">Fecha de entrega<input data-testid="client-delivery-date" type="date" className="mt-1 w-full rounded border border-[var(--os-border)] bg-transparent p-2 text-sm" value={date} max={today()} onChange={(e) => setDate(e.target.value)} /></label>
        </div>
        <label className="block text-xs">Nota (opcional)<input className="mt-1 w-full rounded border border-[var(--os-border)] bg-transparent p-2 text-sm" value={note} onChange={(e) => setNote(e.target.value)} /></label>
        {err ? <p className="text-sm text-red-400" role="alert">{err}</p> : null}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onClose}>Cerrar</Button>
          <Button type="button" data-testid="client-delivery-save" disabled={busy || !qty.trim() || !date} onClick={() => void save()}>Registrar entrega</Button>
        </div>
      </div>
    </div>
  );
}
