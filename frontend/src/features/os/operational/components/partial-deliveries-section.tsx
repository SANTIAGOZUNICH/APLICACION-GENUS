"use client";

/**
 * «ENTREGAS PARCIALES [+]» dentro de la tarjeta principal del trabajo (compacto, pensado para tablet): cantidades reales, historial,
 * alta sin cambiar de pantalla, corrección/anulación y finalización explícita. El servidor valida todo.
 */
import { useEffect, useRef, useState } from "react";
import { PackingGroupsEditor } from "./packing-groups-editor";
import { validateDeliveryPacking } from "@/lib/remitos/delivery-packing";
import type { PackingGroup } from "@/lib/remitos/packing-math";
import { useOptionalPreviewSession } from "@/features/os/session/preview-context";
import { correctPartial, partialsAction, subscribePartials, type PartialDestination, type WorkPartialsView } from "../adapters/work-partials-client";

const fmt = (n: number) => new Intl.NumberFormat("es-AR", { maximumFractionDigits: 3, useGrouping: "always" }).format(n);
const when = (iso: string) => new Date(iso).toLocaleString("es-AR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
const DEST: Record<PartialDestination, string> = { CODIFICADO: "Codificado", PRODUCCION: "Producción" };
const btn = "min-h-10 rounded-md border border-white/20 px-3 text-[13px] font-semibold text-[#e6f0f6] disabled:opacity-50";
const input = "min-h-10 rounded-md border border-white/20 bg-[#0b2233] px-2 text-[15px] text-white";
/** «10 × 48 + 1 × 20 · 11 cajas · 3 sueltas»; vacío si no se informaron cajas. */
export function boxesSummary(groups: PackingGroup[], quantity: number): string {
  if (!groups.length) return "";
  const cajas = groups.reduce((a, g) => a + g.cajas, 0);
  const loose = quantity - groups.reduce((a, g) => a + g.cajas * g.unidadesPorCaja, 0);
  return `${groups.map((g) => `${g.cajas} × ${fmt(g.unidadesPorCaja)}`).join(" + ")} · ${cajas} ${cajas === 1 ? "caja" : "cajas"}${loose > 0 ? ` · ${fmt(loose)} sueltas` : ""}`;
}
const newKey = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `p-${Date.now()}-${Math.random().toString(36).slice(2)}`);

export function PartialDeliveriesSection({ workItemId, onChanged }: { workItemId: string; onChanged?: () => void }) {
  const id = workItemId.replace(/^native:/, "");
  const session = useOptionalPreviewSession();
  const email = session?.email;
  const sectorId = session?.sectorId;
  const signedIn = session != null;
  const [view, setView] = useState<WorkPartialsView | null>(null);
  const [adding, setAdding] = useState(false);
  const [typed, setTyped] = useState("");
  const [showBoxes, setShowBoxes] = useState(false);
  const [boxes, setBoxes] = useState<PackingGroup[]>([]);
  const [loose, setLoose] = useState("");
  const [observation, setObservation] = useState("");
  const [destination, setDestination] = useState<PartialDestination | null>(null);
  const [confirmMore, setConfirmMore] = useState(false);
  const [regularize, setRegularize] = useState("");
  const [editing, setEditing] = useState<{ id: string; mode: "edit" | "cancel"; value: string } | null>(null);
  const [closing, setClosing] = useState<null | "close" | "shortfall">(null);
  const [reason, setReason] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Misma clave mientras se reintenta la MISMA entrega (doble clic / red); se renueva al confirmarse. */
  const key = useRef(newKey());

  useEffect(() => (signedIn ? subscribePartials({ email, sector: sectorId }, id, setView) : undefined), [signedIn, email, sectorId, id]);
  if (!view) return null;
  const who = { email, sector: sectorId };
  const dest = destination ?? view.destinations[0]!;
  const canCorrect = view.canRegister;
  // Con cajas o sueltas, la cantidad se CALCULA; sin ellas, se escribe.
  const checked = validateDeliveryPacking(boxes, null);
  const groups = showBoxes && checked.ok ? checked.groups : [];
  const looseUnits = showBoxes ? Number(loose.replace(",", ".")) || 0 : 0;
  const computed = (groups.length ? groups.reduce((a, g) => a + g.cajas * g.unidadesPorCaja, 0) : 0) + looseUnits;
  const quantity = computed > 0 ? String(computed) : typed;
  const boxesProblem = showBoxes && !checked.ok ? checked.error : null;

  async function run(action: () => Promise<void>, done: () => void) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
      done();
      onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : "No se pudo completar la operación.");
    } finally {
      setBusy(false);
    }
  }

  const register = () =>
    run(
      () => partialsAction(who, id, { action: "register", quantity, destination: dest, packingGroups: groups.length ? groups : null, confirmProduced: confirmMore, regularizeReason: regularize.trim() || null, observation: observation.trim() || null, idempotencyKey: key.current }),
      () => {
        key.current = newKey();
        setTyped("");
        setBoxes([]);
        setLoose("");
        setObservation("");
        setShowBoxes(false);
        setConfirmMore(false);
        setRegularize("");
        setAdding(false);
      }
    );

  const figures: Array<[string, number | null, string]> = [
    ["Solicitada", view.requested, "requested"],
    ...(view.received != null ? ([["Recibida", view.received, "received"]] as Array<[string, number, string]>) : []),
    [view.received != null ? "Procesada" : "Producida", view.produced, "produced"],
    ...(view.received != null ? ([["Por procesar", Math.max(0, view.received - (view.produced ?? 0)), "to-process"]] as Array<[string, number, string]>) : []),
    ["Entregada", view.delivered, "delivered"],
    ["Disponible", view.available, "available"],
    ...(view.closed ? ([["Faltante", view.shortfall, "shortfall"]] as Array<[string, number, string]>) : ([["Falta del pedido", view.pending, "pending"]] as Array<[string, number | null, string]>)),
    ...(view.excess > 0 ? ([["Excedente", view.excess, "excess"]] as Array<[string, number, string]>) : []),
  ];

  return (
    <div className="rounded-lg border border-white/10 bg-black/20 p-2 text-[#e6f0f6]" data-testid="partials-section" data-work-id={id} onClick={(e) => e.stopPropagation()}>
      <dl className="flex flex-wrap gap-x-4 gap-y-1">
        {figures.map(([label, value, tid]) => (
          <div key={tid}>
            <dt className="text-[10px] uppercase text-[#9fb8c8]">{label}</dt>
            <dd className="text-[15px] font-bold tabular-nums" data-testid={`partials-${tid}`}>{value == null ? "—" : fmt(value)}</dd>
          </div>
        ))}
      </dl>
      <div className="mt-2 flex items-center justify-between gap-2">
        <span className="text-[12px] font-bold uppercase tracking-wide">
          Entregas parciales{view.closed ? " · finalizado" : ""}
        </span>
        {view.canRegister && (
          <button type="button" className={`${btn} min-w-11 text-lg`} aria-label="Agregar entrega parcial" aria-expanded={adding} data-testid="partials-add" onClick={() => { setAdding((v) => !v); setError(null); key.current = newKey(); }}>
            {adding ? "×" : "+"}
          </button>
        )}
      </div>

      {adding && view.canRegister && (
        <div className="mt-2 flex flex-wrap items-center gap-2" data-testid="partials-form">
          <input className={`${input} w-28`} inputMode="decimal" placeholder="Cantidad" aria-label="Cantidad a entregar" data-testid="partials-quantity" value={quantity} readOnly={computed > 0} onChange={(e) => { setTyped(e.target.value); key.current = newKey(); }} />
          {view.destinations.length > 1 ? (
            <select className={input} aria-label="Destino" data-testid="partials-destination" value={dest} onChange={(e) => { setDestination(e.target.value as PartialDestination); key.current = newKey(); }}>
              {view.destinations.map((d) => <option key={d} value={d}>{DEST[d]}</option>)}
            </select>
          ) : (
            <span className="text-[13px]">a {DEST[dest]}</span>
          )}
          <button type="button" className={`${btn} bg-emerald-700/60`} disabled={busy || !quantity.trim() || boxesProblem != null} data-testid="partials-confirm" onClick={register}>
            {busy ? "Guardando…" : "Confirmar entrega"}
          </button>
          <button type="button" className={btn} aria-expanded={showBoxes} data-testid="partials-boxes-toggle" onClick={() => { setShowBoxes((v) => !v); key.current = newKey(); }}>
            {showBoxes ? "Sin cajas" : "Cargar cajas"}
          </button>
          {showBoxes && (
            <div className="basis-full space-y-2 rounded-md border border-white/15 p-2" data-testid="partials-boxes">
              <PackingGroupsEditor groups={boxes} onChange={(g) => { setBoxes(g); key.current = newKey(); }} testIdPrefix="partials-box" />
              <label className="flex items-center gap-2 text-[13px]">
                Unidades sueltas
                <input className={`${input} w-24`} inputMode="numeric" data-testid="partials-loose" value={loose} onChange={(e) => { setLoose(e.target.value); key.current = newKey(); }} />
              </label>
              <p className="text-[13px] font-semibold" data-testid="partials-boxes-total">
                Total: {fmt(computed)} {view.unit}{groups.length ? ` · ${boxesSummary(groups, computed)}` : ""}
              </p>
              {boxesProblem && <p className="text-[12px] text-amber-200">{boxesProblem}</p>}
            </div>
          )}
          <label className="flex basis-full flex-col gap-1 text-[13px]">
            Observaciones (opcional)
            <textarea className={`${input} w-full`} rows={2} maxLength={500} data-testid="partials-observation" value={observation} onChange={(e) => { setObservation(e.target.value); key.current = newKey(); }} />
          </label>
          {view.canRegularize && (/recibid|recibió/i.test(error ?? "") || regularize) && (
            <label className="flex basis-full flex-wrap items-center gap-2 text-[13px]">
              Regularizar recepción (queda auditado)
              <input className={`${input} flex-1`} placeholder="Motivo de la diferencia" data-testid="partials-regularize" value={regularize} onChange={(e) => setRegularize(e.target.value)} />
            </label>
          )}
          {view.received == null && (/realiz/i.test(error ?? "") || confirmMore) && (
            <label className="flex basis-full items-center gap-2 text-[13px]">
              <input type="checkbox" className="size-5" checked={confirmMore} data-testid="partials-confirm-produced" onChange={(e) => setConfirmMore(e.target.checked)} />
              Confirmo que se produjeron más unidades: registrarlas como realizadas
            </label>
          )}
        </div>
      )}

      {error && <p role="alert" className="mt-1 text-[12px] font-semibold text-amber-200" data-testid="partials-error">{error}</p>}

      {view.incoming?.length > 0 && (
        <ul className="mt-1 text-[12px] text-[#9fb8c8]" data-testid="partials-incoming">
          {view.incoming.map((r, i) => (
            <li key={`${r.at}-${i}`}>Recibido {fmt(r.quantity)} {view.unit} · {when(r.at)}{r.packingGroups.length ? ` · ${boxesSummary(r.packingGroups, r.quantity)}` : ""}</li>
          ))}
        </ul>
      )}

      {view.entries.length > 0 && (
        <ul className="mt-1 divide-y divide-white/10 text-[13px]" data-testid="partials-history">
          {view.entries.map((e) => (
            <li key={e.id} className={`flex flex-wrap items-center gap-x-2 py-1 ${e.cancelled ? "line-through opacity-50" : ""}`} data-testid="partials-entry" title={`${view.op ?? "Sin OP"} · ${view.client} · ${view.product} · lote ${e.lote ?? "—"} · ${e.by} · ${e.from} → ${e.to}`}>
              <span className="font-semibold">Parcial {e.number}</span>
              <span className="font-bold tabular-nums">{fmt(e.quantity)} {view.unit}</span>
              <span className="tabular-nums text-[#9fb8c8]">{when(e.at)}</span>
              <span>→ {DEST[e.to]}</span>
              <span className="text-[11px] text-[#9fb8c8]">{e.by}</span>
              {e.packingGroups?.length > 0 && <span className="basis-full text-[12px] text-[#9fb8c8]" data-testid="partials-entry-boxes">{boxesSummary(e.packingGroups, e.quantity)}</span>}
              {canCorrect && !e.cancelled && (
                <span className="ml-auto flex gap-1">
                  <button type="button" className={btn} data-testid="partials-edit" onClick={() => setEditing({ id: e.id, mode: "edit", value: String(e.quantity) })}>Corregir</button>
                  <button type="button" className={btn} data-testid="partials-cancel" onClick={() => setEditing({ id: e.id, mode: "cancel", value: "" })}>Anular</button>
                </span>
              )}
              {editing?.id === e.id && (
                <span className="flex basis-full flex-wrap gap-2 pt-1">
                  <input className={`${input} ${editing.mode === "edit" ? "w-28" : "flex-1"}`} inputMode={editing.mode === "edit" ? "decimal" : "text"} aria-label={editing.mode === "edit" ? "Cantidad corregida" : "Motivo de anulación"} placeholder={editing.mode === "edit" ? "Cantidad" : "Motivo"} data-testid="partials-correction-value" value={editing.value} onChange={(ev) => setEditing({ ...editing, value: ev.target.value })} />
                  <button type="button" className={btn} disabled={busy || !editing.value.trim()} data-testid="partials-correction-save" onClick={() => run(() => correctPartial(who, { action: editing.mode, kind: e.kind, id: e.id, expectedVersion: e.version, ...(editing.mode === "edit" ? { quantity: editing.value } : { reason: editing.value }) }), () => setEditing(null))}>
                    {editing.mode === "edit" ? "Guardar" : "Anular parcial"}
                  </button>
                  <button type="button" className={btn} onClick={() => setEditing(null)}>Volver</button>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}

      {view.canClose && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {!closing ? (
            <button type="button" className={btn} data-testid="partials-close" onClick={() => { setClosing("close"); setError(null); }}>Finalizar trabajo</button>
          ) : (
            <>
              <span className="text-[13px]">
                {closing === "shortfall" ? "¿Finalizar igual, sin entregar el saldo?" : `¿Finalizar con ${fmt(Math.max(view.produced ?? 0, view.delivered))} ${view.unit}?`}
              </span>
              <button type="button" className={`${btn} bg-amber-700/60`} disabled={busy} data-testid="partials-close-confirm" onClick={() => run(async () => {
                try {
                  await partialsAction(who, id, { action: "close", confirmShortfall: closing === "shortfall" });
                } catch (e) {
                  if (e instanceof Error && /sin entregar/.test(e.message)) setClosing("shortfall");
                  throw e;
                }
              }, () => setClosing(null))}>Sí, finalizar</button>
              <button type="button" className={btn} onClick={() => { setClosing(null); setError(null); }}>No</button>
            </>
          )}
        </div>
      )}

      {view.canReopen && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {reason == null ? (
            <button type="button" className={btn} data-testid="partials-reopen" onClick={() => setReason("")}>Reabrir trabajo</button>
          ) : (
            <>
              <input className={`${input} flex-1`} placeholder="Motivo de la reapertura" aria-label="Motivo de la reapertura" data-testid="partials-reopen-reason" value={reason} onChange={(e) => setReason(e.target.value)} />
              <button type="button" className={btn} disabled={busy || !reason.trim()} data-testid="partials-reopen-confirm" onClick={() => run(() => partialsAction(who, id, { action: "reopen", reason }), () => setReason(null))}>Reabrir</button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
