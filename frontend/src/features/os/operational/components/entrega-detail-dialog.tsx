"use client";

/**
 * Entregas — tarjeta flotante del cliente en un día: todas sus entregas programadas con el detalle completo
 * (productos, cantidades, lote, vencimiento, sector, estados, trabajos vinculados, OA, observaciones, responsable e
 * historial). Producción/Dirección además modifican, reprograman (con motivo), cancelan (con motivo) y vinculan trabajos.
 * Cancelar una entrega PROGRAMADA no es borrar una entrega REAL: esa vive en «Entregados» y no se toca desde acá.
 */
import { useCallback, useEffect, useState } from "react";
import { CalendarClock, ChevronDown, History, Pencil, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { longDateLabel, shortDateLabel } from "@/lib/entregas/calendar";
import { entregasApi, type DeliveryDetailResponse } from "@/lib/entregas/entregas-client";
import { itemQuantities, MIN_ENTREGAS_REASON } from "@/lib/entregas/rules";
import {
  DELIVERY_ORIGIN_LABEL,
  DELIVERY_STATUS_LABEL,
  isDerivedDelivery,
  ITEM_SECTOR_LABEL,
  type DeliveryDisplayStatus,
  type ScheduledDelivery,
  type ScheduledDeliveryItem,
} from "@/lib/entregas/types";
import { friendlySaveError } from "@/lib/ui/friendly-error";
import { DeletedItemsList, DerivedWorkActions, RestoreDeliveryAction, ReviewFlagsNote, ScheduledItemActions } from "./entrega-corrections";

const STATUS_STYLE: Record<DeliveryDisplayStatus, string> = {
  programada: "border-slate-400/50 bg-slate-400/10 text-slate-200",
  produccion_pendiente: "border-amber-400/50 bg-amber-400/10 text-amber-200",
  produccion_en_proceso: "border-sky-400/50 bg-sky-400/10 text-sky-200",
  lista_para_entregar: "border-teal-400/60 bg-teal-400/10 text-teal-200",
  entrega_parcial: "border-indigo-400/50 bg-indigo-400/10 text-indigo-200",
  entregada: "border-emerald-400/60 bg-emerald-400/15 text-emerald-200",
  cancelada: "border-rose-400/50 bg-rose-400/10 text-rose-200",
};

export function DeliveryStatusChip({ status }: { status: DeliveryDisplayStatus }) {
  return (
    <span className={`inline-flex items-center whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-semibold ${STATUS_STYLE[status]}`} data-testid="entrega-status" data-status={status}>
      {DELIVERY_STATUS_LABEL[status]}
    </span>
  );
}

const ACTION_LABEL: Record<string, string> = {
  create: "Creada",
  update: "Modificada",
  reschedule: "Reprogramada",
  cancel: "Cancelada",
  link: "Trabajo vinculado",
  unlink: "Trabajo desvinculado",
  apply_to_work: "Cambios aplicados a un trabajo",
  keep_work_as_is: "Trabajo mantenido como estaba",
  restore: "Restaurada",
  move_item_out: "Producto pasado a otra fecha",
  move_item_in: "Producto recibido de otra fecha",
  delete_item: "Producto quitado",
  restore_item: "Producto restaurado",
};

const Field = ({ label, children }: { label: string; children: React.ReactNode }) => (
  <div className="min-w-0">
    <div className="text-[10px] font-semibold uppercase tracking-[0.12em] text-[#8fb3c9]">{label}</div>
    <div className="break-words text-[13px] font-semibold text-[#e6f0f6]">{children || <span className="font-normal italic text-white/45" data-testid="entrega-no-registrado">No registrado</span>}</div>
  </div>
);

export interface EntregaDetailDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  client: string;
  date: string;
  deliveries: ScheduledDelivery[];
  canManage: boolean;
  /** Producción puede aplicar cambios a trabajos (usa la edición por celda, solo Producción). */
  canApplyToWork: boolean;
  onEdit: (delivery: ScheduledDelivery) => void;
  /** Recarga el calendario tras un cambio. */
  onChanged: () => void | Promise<void>;
}

export function EntregaDetailDialog({ open, onOpenChange, client, date, deliveries, canManage, canApplyToWork, onEdit, onChanged }: EntregaDetailDialogProps) {
  const [details, setDetails] = useState<Record<string, DeliveryDetailResponse>>({});
  const [loadError, setLoadError] = useState<string | null>(null);
  // Cada cambio hecho desde la tarjeta fuerza recargar diferencias e historial (algunos cambios no alteran la entrega en sí).
  const [tick, setTick] = useState(0);
  const ids = deliveries.map((d) => `${d.id}:${d.version}:${d.items.map((i) => i.updatedAt + i.works.map((w) => w.operationalStatus + w.linkId).join()).join()}`).join("|") + `#${tick}`;

  const loadDetails = useCallback(async () => {
    try {
      // Lo recuperado de los trabajos (solo lectura) no tiene detalle propio ni historial de entrega programada.
      const results = await Promise.all(deliveries.filter((d) => !isDerivedDelivery(d)).map((d) => entregasApi.detail(d.id)));
      setDetails(Object.fromEntries(results.map((r) => [r.delivery.id, r])));
      setLoadError(null);
    } catch (e) {
      setLoadError(friendlySaveError(e, "No se pudo cargar el detalle."));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (open) void loadDetails();
  }, [open, loadDetails]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[94vh] w-[min(97vw,900px)] max-w-[97vw] flex-col gap-0 overflow-hidden p-0" data-testid="entrega-detail">
        <div className="shrink-0 border-b border-[var(--os-border)] px-5 py-3">
          <DialogHeader className="space-y-1 pr-8">
            <DialogTitle data-testid="entrega-detail-client">{client}</DialogTitle>
            <DialogDescription>
              Entrega del {longDateLabel(date)} · {deliveries.length} {deliveries.length === 1 ? "entrega" : "entregas"}
            </DialogDescription>
          </DialogHeader>
        </div>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4 sm:px-5">
          {loadError && (
            <p role="alert" className="text-sm text-[var(--genus-error,#e85d5d)]">
              {loadError}
            </p>
          )}
          {deliveries.map((d) => (
            <DeliveryCard key={d.id} delivery={d} detail={details[d.id]} canManage={canManage} canApplyToWork={canApplyToWork} onEdit={onEdit} onChanged={async () => { await onChanged(); setTick((t) => t + 1); }} />
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}

type Panel = null | "reschedule" | "cancel" | "history";

function DeliveryCard({ delivery: d, detail, canManage, canApplyToWork, onEdit, onChanged }: {
  delivery: ScheduledDelivery;
  detail?: DeliveryDetailResponse;
  canManage: boolean;
  canApplyToWork: boolean;
  onEdit: (d: ScheduledDelivery) => void;
  onChanged: () => Promise<void>;
}) {
  const [panel, setPanel] = useState<Panel>(null);
  const [newDate, setNewDate] = useState(d.deliveryDate);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancelled = d.state === "cancelada";
  const derived = isDerivedDelivery(d);
  const origin = d.origin ?? "programada_manual";

  async function run(body: Record<string, unknown>, after?: () => void) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await entregasApi.patch(d.id, { ...body, expectedVersion: d.version });
      after?.();
      setPanel(null);
      setReason("");
      await onChanged();
    } catch (e) {
      setError(friendlySaveError(e, "No se pudo guardar el cambio."));
    } finally {
      setBusy(false);
    }
  }

  const reasonOk = reason.trim().length >= MIN_ENTREGAS_REASON;

  return (
    <article className={`space-y-3 rounded-xl border p-3.5 ${cancelled ? "border-rose-400/30 bg-[#2a1f2c]" : "border-white/10 bg-[#10304a]"}`} data-testid="entrega-card" data-delivery-id={d.id}>
      <header className="flex flex-wrap items-center gap-2">
        <DeliveryStatusChip status={d.status} />
        <span className="rounded-full border border-white/20 px-2 py-0.5 text-[11px] font-semibold text-[#cfe0ea]" data-testid="entrega-origin" data-origin={origin}>
          {DELIVERY_ORIGIN_LABEL[origin]}
        </span>
        {d.rescheduleCount > 0 && (
          <span className="rounded-full border border-amber-300/40 px-2 py-0.5 text-[11px] font-semibold text-amber-200" data-testid="entrega-reprogramada">
            Reprogramada {d.rescheduleCount} {d.rescheduleCount === 1 ? "vez" : "veces"}
          </span>
        )}
        <span className="text-xs text-[#8fb3c9]">Fecha de entrega: <b className="text-[#e6f0f6]">{shortDateLabel(d.deliveryDate)}</b></span>
        {canManage && !cancelled && !derived && (
          <div className="ml-auto flex flex-wrap gap-1.5">
            <Button type="button" size="sm" variant="secondary" onClick={() => onEdit(d)} data-testid="entrega-edit">
              <Pencil className="mr-1 size-3.5" aria-hidden="true" /> Modificar
            </Button>
            <Button type="button" size="sm" variant="secondary" onClick={() => { setPanel(panel === "reschedule" ? null : "reschedule"); setError(null); }} data-testid="entrega-reschedule-open">
              <CalendarClock className="mr-1 size-3.5" aria-hidden="true" /> Reprogramar
            </Button>
            <Button type="button" size="sm" variant="secondary" onClick={() => { setPanel(panel === "cancel" ? null : "cancel"); setError(null); }} data-testid="entrega-cancel-open">
              <XCircle className="mr-1 size-3.5" aria-hidden="true" /> Cancelar entrega
            </Button>
          </div>
        )}
      </header>

      {cancelled && (
        <p className="rounded-md border border-rose-300/30 bg-rose-300/10 px-2.5 py-1.5 text-xs text-rose-100" data-testid="entrega-cancelled-note">
          Entrega cancelada el {d.cancelledAt ? new Date(d.cancelledAt).toLocaleDateString("es-AR") : "—"} por {d.cancelledBy ?? "—"}. Motivo: {d.cancelReason ?? "—"}. Queda como historial (no se borra).
        </p>
      )}
      {cancelled && canManage && !derived && <RestoreDeliveryAction delivery={d} onChanged={onChanged} />}

      {panel === "reschedule" && (
        <form className="space-y-2 rounded-md border border-[var(--os-border)] p-2.5" onSubmit={(e) => { e.preventDefault(); void run({ action: "reschedule", newDate, reason }); }} data-testid="entrega-reschedule-form">
          <div className="grid gap-2 sm:grid-cols-[10rem_1fr]">
            <label className="space-y-1 text-xs text-[#8fb3c9]">
              Nueva fecha
              <input type="date" value={newDate} onChange={(e) => setNewDate(e.target.value)} className="w-full rounded border border-[var(--os-border)] bg-[var(--os-bg)] px-2 py-1 text-sm text-[var(--os-text)]" data-testid="entrega-reschedule-date" />
            </label>
            <label className="space-y-1 text-xs text-[#8fb3c9]">
              Motivo (opcional)
              <input value={reason} onChange={(e) => setReason(e.target.value)} className="w-full rounded border border-[var(--os-border)] bg-[var(--os-bg)] px-2 py-1 text-sm text-[var(--os-text)]" data-testid="entrega-reschedule-reason" />
            </label>
          </div>
          <p className="text-[11px] text-[#8fb3c9]">Los trabajos vinculados no se modifican solos: después vas a ver qué cambió y confirmás si lo aplicás.</p>
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={busy || !newDate || newDate === d.deliveryDate} data-testid="entrega-reschedule-confirm">
              {busy ? "Guardando…" : "Reprogramar"}
            </Button>
            <Button type="button" size="sm" variant="secondary" onClick={() => setPanel(null)}>Cerrar</Button>
          </div>
        </form>
      )}
      {panel === "cancel" && (
        <form className="space-y-2 rounded-md border border-rose-300/30 p-2.5" onSubmit={(e) => { e.preventDefault(); void run({ action: "cancel", reason }); }} data-testid="entrega-cancel-form">
          <label className="block space-y-1 text-xs text-[#8fb3c9]">
            Motivo de la cancelación (obligatorio, queda auditado)
            <input value={reason} onChange={(e) => setReason(e.target.value)} className="w-full rounded border border-[var(--os-border)] bg-[var(--os-bg)] px-2 py-1 text-sm text-[var(--os-text)]" data-testid="entrega-cancel-reason" />
          </label>
          <p className="text-[11px] text-[#8fb3c9]">Se cancela la entrega PROGRAMADA y queda en el historial. No toca entregas reales, trabajos ni stock.</p>
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={busy || !reasonOk} data-testid="entrega-cancel-confirm">{busy ? "Cancelando…" : "Confirmar cancelación"}</Button>
            <Button type="button" size="sm" variant="secondary" onClick={() => setPanel(null)}>Volver</Button>
          </div>
        </form>
      )}
      {error && (
        <p role="alert" className="text-xs text-[var(--genus-error,#e85d5d)]" data-testid="entrega-card-error">{error}</p>
      )}

      {derived ? (
        <p className="text-xs text-[#8fb3c9]" data-testid="entrega-derived-note">
          {origin === "entrega_registrada"
            ? "Entrega real ya registrada en «Entregados». Se muestra en su fecha real de entrega y no se edita ni se borra desde acá: una entrega física solo se corrige con la anulación auditada de «Entregados»."
            : "Surge de la fecha de entrega cargada en el trabajo. Producción puede editarla (se guarda en el trabajo) o quitarla del calendario con motivo. Para programarla a mano, vinculala desde una entrega programada."}
        </p>
      ) : (
        <div className="grid gap-x-4 gap-y-2 sm:grid-cols-3">
          <Field label="Responsable">{d.responsible}</Field>
          <div className="sm:col-span-2">
            <Field label="Observaciones">{d.notes}</Field>
          </div>
        </div>
      )}

      <div className="space-y-2.5">
        {d.items.length === 0 && <p className="text-sm text-[#8fb3c9]">Sin productos visibles para tu sector.</p>}
        {d.items.map((it) => (
          <ItemBlock
            key={it.id}
            delivery={d}
            item={it}
            canManage={canManage && !cancelled && !derived}
            canCorrectDerived={canManage && origin === "desde_trabajo"}
            canEditWork={canApplyToWork}
            readOnly={derived}
            onChanged={onChanged}
          />
        ))}
      </div>
      {canManage && !derived && detail?.deletedItems?.length ? <DeletedItemsList delivery={d} items={detail.deletedItems} onChanged={onChanged} /> : null}

      {canManage && !derived && (
      <div>
        <button type="button" onClick={() => setPanel(panel === "history" ? null : "history")} className="inline-flex items-center gap-1 text-xs font-semibold text-[var(--os-teal)] hover:underline" aria-expanded={panel === "history"} data-testid="entrega-history-toggle">
          <History className="size-3.5" aria-hidden="true" /> Historial de modificaciones
          <ChevronDown className={`size-3.5 transition ${panel === "history" ? "rotate-180" : ""}`} aria-hidden="true" />
        </button>
        {panel === "history" && (
          <ul className="mt-2 space-y-1 text-xs text-[#cfe0ea]" data-testid="entrega-history">
            {(detail?.history ?? []).map((h) => (
              <li key={h.id} className="rounded border border-white/10 px-2 py-1" data-action={h.action}>
                <b>{ACTION_LABEL[h.action] ?? h.action}</b> · {new Date(h.createdAt).toLocaleString("es-AR")} · {h.actorEmail}
                <HistoryDetail action={h.action} payload={h.payload} />
              </li>
            ))}
            {!detail && <li>Cargando…</li>}
          </ul>
        )}
      </div>
      )}
    </article>
  );
}

function HistoryDetail({ action, payload }: { action: string; payload: Record<string, unknown> }) {
  const p = payload as { from?: string; to?: string; reason?: string; product?: string; fields?: Array<{ field: string; from: string; to: string }> };
  if (action === "reschedule") return <span> — {p.from ? shortDateLabel(p.from) : "—"} → {p.to ? shortDateLabel(p.to) : "—"}{p.reason ? `. Motivo: ${p.reason}` : ""}</span>;
  if (action === "cancel" || action === "unlink" || action === "restore" || action === "delete_item" || action === "restore_item") {
    return <span> — {p.product ? `${p.product}. ` : ""}Motivo: {p.reason}</span>;
  }
  if (action === "move_item_out" || action === "move_item_in") {
    return <span> — {p.product}: {p.from ? shortDateLabel(p.from) : "—"} → {p.to ? shortDateLabel(p.to) : "—"}{p.reason ? `. Motivo: ${p.reason}` : ""}</span>;
  }
  if (action === "keep_work_as_is" && p.fields) return <span> — Se mantuvo: {p.fields.map((f) => `${f.field}: trabajo ${f.from}, entrega ${f.to}`).join("; ")}{p.reason ? `. Motivo: ${p.reason}` : ""}</span>;
  if (action === "link") return <span> — {p.product}</span>;
  if (action === "apply_to_work" && p.fields) return <span> — {p.fields.map((f) => `${f.field}: ${f.from} → ${f.to}`).join("; ")}{p.reason ? `. Motivo: ${p.reason}` : ""}</span>;
  return null;
}

const fmtQty = (n: number | null, unit: string | null) => (n == null ? null : `${n.toLocaleString("es-AR")}${unit ? ` ${unit}` : ""}`);
const joinUnique = (vals: Array<string | null | undefined>) => [...new Set(vals.map((v) => (v ?? "").trim()).filter(Boolean))].join(" · ");

function ItemBlock({ delivery, item, canManage, canCorrectDerived, canEditWork, readOnly, onChanged }: {
  delivery: ScheduledDelivery;
  item: ScheduledDeliveryItem;
  canManage: boolean;
  /** Producción en una entrega «Desde trabajo»: editar / quitar del calendario / restaurar. */
  canCorrectDerived?: boolean;
  /** La edición del trabajo usa la edición canónica (solo Producción). */
  canEditWork?: boolean;
  readOnly?: boolean;
  onChanged: () => Promise<void>;
}) {
  // Detalle compacto: producida / entregada / lote / vencimiento / fechas de producción y real / trabajos vinculados ya no se muestran acá
  // (los datos y los vínculos siguen intactos en la base; solo se retiraron de esta tarjeta).
  const active = item.works.filter((w) => !w.cancelled);
  const q = itemQuantities(item);
  // En una entrega registrada, la fecha programada es la que tenía el trabajo; en las demás, la de la entrega que la contiene.
  const workDeliveryDates = [...new Set(active.map((w) => w.deliveryDate).filter((x): x is string => !!x))].sort();
  const programmedDates = delivery.origin === "entrega_registrada" ? workDeliveryDates : [delivery.deliveryDate];
  const notes = joinUnique([item.notes, ...active.map((w) => w.notes)]);
  return (
    <section className="space-y-2 rounded-lg border border-white/10 bg-black/10 p-3" data-testid="entrega-item" data-item-id={item.id}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[10px] font-semibold uppercase tracking-[0.12em] text-[#8fb3c9]">Producto</div>
          <div className="break-words text-[16px] font-bold leading-snug text-white" data-testid="entrega-item-name">{item.product}</div>
        </div>
        <DeliveryStatusChip status={item.status} />
      </div>
      <ReviewFlagsNote flags={item.reviewFlags} />
      {!readOnly && canManage && <ScheduledItemActions delivery={delivery} item={item} onChanged={onChanged} />}
      {readOnly && canCorrectDerived && <DerivedWorkActions item={item} canEditWork={Boolean(canEditWork)} onChanged={onChanged} />}
      <div className="grid grid-cols-2 gap-x-3 gap-y-2 md:grid-cols-4" data-testid="entrega-item-detail">
        <Field label="Cantidad planificada">{item.quantity ? <span className="text-[15px] font-extrabold text-[#5eead4]">{item.quantity}{item.unit ? ` ${item.unit}` : ""}</span> : fmtQty(q.planned, item.unit)}</Field>
        <div data-testid="entrega-item-pending" data-pending={q.pending ?? ""}><Field label="Pendiente de entregar">{fmtQty(q.pending, item.unit)}</Field></div>
        <Field label="Fecha de entrega programada">{programmedDates.map(shortDateLabel).join(" · ")}</Field>
        <Field label="Sector">{item.sector ? ITEM_SECTOR_LABEL[item.sector] : null}</Field>
        <Field label="Responsable">{joinUnique(active.map((w) => w.responsible))}</Field>
        <Field label="N° de orden">{joinUnique(active.map((w) => w.orderNumber))}</Field>
        {notes ? <div className="col-span-2"><Field label="Observaciones">{notes}</Field></div> : null}
      </div>
    </section>
  );
}
