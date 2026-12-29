"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type { EligibleDelivery } from "@/lib/remitos/delivery-grouping";
import { ageInDays, CONSOLIDATED_PERIODS, DEFAULT_CONSOLIDATED_PERIOD, splitByPeriod, summarizeClients, type ConsolidatedPeriod } from "@/lib/remitos/consolidated-period";
import { createConsolidatedRemitoApi, fetchEligibleDeliveriesApi } from "@/lib/remitos/remitos-client";

type Session = { email: string; sector: string };

const fmt = (n: number) => new Intl.NumberFormat("es-AR", { maximumFractionDigits: 3 }).format(n);
const fmtDate = (iso: string) => iso.split("-").reverse().join("/");
const todayIso = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Argentina/Buenos_Aires" });

/**
 * «Remito por cliente»: se elige primero el CLIENTE; el sistema trae todo lo entregable de ese cliente (varios pedidos/OP/lotes), por defecto
 * lo disponible en los últimos 25 días. Se tildan productos, se editan cantidades (entrega parcial) y se genera UN solo remito en borrador.
 * El borrador no registra entregas ni mueve stock. Mismo panel para Producción y Depósito General.
 */
const REFRESH_MS = 10_000;
const SECTOR_NAME: Record<string, string> = { ENVASADO_MASIVO: "Envasado Masivo", ENVASADO_PREMIUM: "Envasado Premium", CODIFICADO: "Codificado" };
const boxesOf = (d: EligibleDelivery) => {
  if (!d.packingGroups.length) return "Sin detalle";
  const cajas = d.packingGroups.reduce((a, g) => a + g.cajas, 0);
  const loose = d.quantity - d.packingGroups.reduce((a, g) => a + g.cajas * g.unidadesPorCaja, 0);
  return `${d.packingGroups.map((g) => `${g.cajas} × ${g.unidadesPorCaja}`).join(" + ")} (${cajas} ${cajas === 1 ? "caja" : "cajas"}${loose > 0 ? ` + ${loose} sueltas` : ""})`;
};

export function RemitosConsolidadoPanel({ session, canManage, onCreated }: { session: Session; canManage: boolean; onCreated: (remitoId?: string) => void }) {
  const [items, setItems] = useState<EligibleDelivery[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [client, setClient] = useState<string | null>(null);
  const [period, setPeriod] = useState<ConsolidatedPeriod>(DEFAULT_CONSOLIDATED_PERIOD);
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [qty, setQty] = useState<Record<string, string>>({});
  const [remitoDate, setRemitoDate] = useState(todayIso());
  const [obs, setObs] = useState("");
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState(false);
  const requestId = useRef<string>(crypto.randomUUID().replace(/-/g, ""));
  const today = todayIso();

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const r = await fetchEligibleDeliveriesApi(session);
      setItems(r.deliveries);
      setError(r.schemaPending ? "Falta aplicar la migración de remitos en la base." : null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "No se pudieron cargar las entregas");
    } finally {
      setLoading(false);
    }
  }, [session]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);
  // Los parciales que el laboratorio termina aparecen solos (sin recargar); la selección y las cantidades escritas se conservan.
  useEffect(() => {
    const t = setInterval(() => {
      if (document.visibilityState === "visible") void load(true);
    }, REFRESH_MS);
    return () => clearInterval(t);
  }, [load]);

  const clients = useMemo(() => summarizeClients(items), [items]);
  const ofClient = useMemo(() => (client ? items.filter((d) => d.client === client) : []), [items, client]);
  const { inPeriod, older } = useMemo(() => splitByPeriod(ofClient, period, today), [ofClient, period, today]);
  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const base = q ? inPeriod.filter((d) => [d.product, d.pedido ?? "", d.orderRef ?? "", d.lote].some((x) => x.toLowerCase().includes(q))) : inPeriod;
    // agrupado visualmente por producto; cada entrega conserva su OP / OC / lote
    return [...base].sort((a, b) => a.product.localeCompare(b.product) || a.deliveryDate.localeCompare(b.deliveryDate));
  }, [inPeriod, filter]);

  const qtyOf = (d: EligibleDelivery) => {
    const raw = qty[d.deliveryLineId];
    return raw === undefined ? d.quantity : Number(String(raw).replace(/\./g, "").replace(",", "."));
  };
  const invalid = (d: EligibleDelivery) => {
    const q = qtyOf(d);
    return !Number.isFinite(q) || q <= 0 || q > d.quantity + 1e-6;
  };
  const chosen = useMemo(() => visible.filter((d) => selected.has(d.deliveryLineId)), [visible, selected]);
  const total = chosen.reduce((s, d) => s + (invalid(d) ? 0 : qtyOf(d)), 0);
  const hasInvalid = chosen.some(invalid);
  const allSelected = visible.length > 0 && visible.every((d) => selected.has(d.deliveryLineId));

  const pickClient = (c: string) => {
    setClient(c);
    setSelected(new Set());
    setQty({});
    setNotice(null);
    setPeriod(DEFAULT_CONSOLIDATED_PERIOD);
  };
  const toggle = (id: string) => setSelected((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const toggleAll = () => setSelected((p) => { const n = new Set(p); if (allSelected) visible.forEach((d) => n.delete(d.deliveryLineId)); else visible.forEach((d) => n.add(d.deliveryLineId)); return n; });

  async function confirm() {
    if (busy || !client) return;
    setBusy(true);
    setError(null);
    try {
      const r = await createConsolidatedRemitoApi(session, { client, items: chosen.map((d) => ({ deliveryLineId: d.deliveryLineId, quantity: qtyOf(d) })), remitoDate, observations: obs || undefined, requestId: requestId.current });
      requestId.current = crypto.randomUUID().replace(/-/g, "");
      setPreview(false);
      setSelected(new Set());
      setQty({});
      setObs("");
      setNotice(`Se creó un borrador de remito con ${r.remito.lines.length} producto${r.remito.lines.length === 1 ? "" : "s"} (${fmt(r.remito.totalUnits)} u.). Revisalo en «Borradores» antes de generarlo.${r.sameDayRemitos.length ? ` Atención: ya existe${r.sameDayRemitos.length === 1 ? "" : "n"} ${r.sameDayRemitos.length} remito${r.sameDayRemitos.length === 1 ? "" : "s"} de este cliente en la misma fecha; este es adicional.` : ""}`);
      await load();
      onCreated(r.remito.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : "No se pudo crear el remito");
      setPreview(false);
      await load();
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="space-y-3" data-testid="remito-cons">
      {notice ? <p className="rounded border border-[var(--os-teal)]/40 bg-[var(--os-teal)]/10 px-3 py-2 text-sm" data-testid="remito-cons-notice">{notice}</p> : null}
      {error ? <p className="rounded border border-[var(--genus-warning)]/30 bg-[var(--genus-warning-soft)] px-3 py-2 text-sm text-[var(--genus-warning)]" data-testid="remito-cons-error">{error}</p> : null}
      {loading ? <p className="text-sm text-[var(--os-text-muted)]">Cargando entregas…</p> : null}

      <div className="flex flex-wrap items-center gap-2 text-sm">
        <label className="flex min-w-[14rem] flex-1 items-center gap-2">
          <span className="text-[var(--os-text-muted)]">Cliente</span>
          <select value={client ?? ""} onChange={(e) => (e.target.value ? pickClient(e.target.value) : setClient(null))} className="min-h-10 flex-1 rounded border border-[var(--os-border)] bg-[var(--os-surface)] px-2" data-testid="remito-cons-client">
            <option value="">Elegí un cliente…</option>
            {clients.map((c) => <option key={c.client} value={c.client}>{c.client} — {c.lines} entrega{c.lines === 1 ? "" : "s"} · {fmt(c.units)} u.</option>)}
          </select>
        </label>
        {client ? (
          <label className="flex items-center gap-2">
            <span className="text-[var(--os-text-muted)]">Período</span>
            <select value={String(period)} onChange={(e) => setPeriod(e.target.value === "all" ? "all" : (Number(e.target.value) as ConsolidatedPeriod))} className="min-h-10 rounded border border-[var(--os-border)] bg-[var(--os-surface)] px-2" data-testid="remito-cons-period">
              {CONSOLIDATED_PERIODS.map((p) => <option key={String(p)} value={String(p)}>{p === "all" ? "Todas las pendientes" : `Últimos ${p} días`}</option>)}
            </select>
          </label>
        ) : null}
      </div>
      {!loading && clients.length === 0 ? <p className="text-sm text-[var(--os-text-muted)]" data-testid="remito-cons-empty">No hay entregas pendientes de remito.</p> : null}

      {client ? (
        <>
          {older.length > 0 ? (
            <p className="flex flex-wrap items-center gap-2 rounded border border-[var(--os-border)] bg-[var(--os-surface)] px-3 py-1.5 text-xs" data-testid="remito-cons-older">
              <span>{older.length} entrega{older.length === 1 ? "" : "s"} pendiente{older.length === 1 ? "" : "s"} más antigua{older.length === 1 ? "" : "s"} que {String(period)} días (hasta {Math.max(...older.map((d) => ageInDays(d.deliveryDate, today)))} días).</span>
              <button type="button" className="underline" onClick={() => setPeriod("all")} data-testid="remito-cons-ver-todas">Ver todas</button>
            </p>
          ) : null}
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <input type="search" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Buscar producto, OP, OC o lote" className="min-h-10 min-w-[14rem] flex-1 rounded border border-[var(--os-border)] bg-[var(--os-surface)] px-2" data-testid="remito-cons-search" />
            {canManage ? <label className="flex items-center gap-2"><input type="checkbox" className="size-5" checked={allSelected} onChange={toggleAll} data-testid="remito-cons-all" /> Seleccionar todo</label> : null}
          </div>
          <div className="overflow-x-auto rounded border border-[var(--os-border)] bg-[var(--os-surface)]">
            <table className="w-full min-w-[70rem] text-left text-xs" data-testid="remito-cons-table">
              <thead className="text-[var(--os-text-muted)]">
                <tr>
                  {canManage ? <th className="w-10 px-2 py-2" /> : null}
                  <th className="px-2 py-2">Producto</th><th className="px-2 py-2">Parcial</th><th className="px-2 py-2">Cajas</th><th className="px-2 py-2">OP / Pedido</th><th className="px-2 py-2">OC</th><th className="px-2 py-2">Lote</th>
                  <th className="px-2 py-2">Entregada</th><th className="px-2 py-2">Disponible</th><th className="px-2 py-2">A incluir</th><th className="px-2 py-2">Disponible desde</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((d) => {
                  const on = selected.has(d.deliveryLineId);
                  return (
                    <tr key={d.deliveryLineId} className={`border-t border-[var(--os-border)] ${on ? "bg-[var(--os-teal)]/15" : ""}`} data-testid="remito-cons-row">
                      {canManage ? <td className="px-2 py-1.5"><input type="checkbox" className="size-5" checked={on} onChange={() => toggle(d.deliveryLineId)} aria-label={`Elegir ${d.product}`} data-testid="remito-cons-check" /></td> : null}
                      <td className="px-2 py-1.5 font-medium">{d.product}</td>
                      <td className="px-2 py-1.5" data-testid="remito-cons-partial">{d.sequence ? `Parcial ${d.sequence}` : "—"}{d.sourceSector ? <span className="block text-[var(--os-text-muted)]">{SECTOR_NAME[d.sourceSector] ?? d.sourceSector}</span> : null}</td>
                      <td className="px-2 py-1.5" data-testid="remito-cons-boxes">{boxesOf(d)}</td>
                      <td className="px-2 py-1.5">{d.pedido ?? "—"}</td>
                      <td className="px-2 py-1.5">{d.orderRef ?? "—"}</td>
                      <td className="px-2 py-1.5 font-mono">{d.lote || "—"}</td>
                      <td className="px-2 py-1.5 tabular-nums">{fmt(d.deliveredQuantity ?? d.quantity)}</td>
                      <td className="px-2 py-1.5 tabular-nums">{fmt(d.quantity)} {d.unit ?? ""}</td>
                      <td className="px-2 py-1.5">
                        {canManage ? (
                          <input inputMode="decimal" value={qty[d.deliveryLineId] ?? String(d.quantity)} onChange={(e) => setQty((p) => ({ ...p, [d.deliveryLineId]: e.target.value }))} disabled={!on} aria-invalid={on && invalid(d)} aria-label={`Cantidad de ${d.product}`} className={`w-24 rounded border px-1.5 py-1 tabular-nums ${on && invalid(d) ? "border-[var(--genus-warning)]" : "border-[var(--os-border)]"} bg-[var(--os-surface)]`} data-testid="remito-cons-qty" />
                        ) : fmt(d.quantity)}
                      </td>
                      <td className="px-2 py-1.5">{fmtDate(d.deliveryDate)}<span className="block text-[var(--os-text-muted)]">{ageInDays(d.deliveryDate, today)} d</span></td>
                    </tr>
                  );
                })}
                {visible.length === 0 && !loading ? <tr><td colSpan={11} className="px-3 py-3 text-[var(--os-text-muted)]">No hay entregas de este cliente en el período elegido.</td></tr> : null}
              </tbody>
            </table>
          </div>
          {canManage ? (
            <div className="sticky bottom-0 flex flex-wrap items-center gap-3 rounded border border-[var(--os-border)] bg-[var(--os-surface)] px-3 py-2 text-sm" data-testid="remito-cons-bar">
              <span data-testid="remito-cons-total">{chosen.length} producto{chosen.length === 1 ? "" : "s"} · {fmt(total)} u.</span>
              {hasInvalid ? <span className="text-xs text-[var(--genus-warning)]">Revisá las cantidades (mayores que 0 y hasta lo disponible).</span> : null}
              <Button type="button" className="ml-auto min-h-10" disabled={chosen.length === 0 || hasInvalid || busy} onClick={() => setPreview(true)} data-testid="remito-cons-preview">Vista previa del remito</Button>
            </div>
          ) : <p className="text-xs text-[var(--os-text-muted)]">Solo consulta</p>}
        </>
      ) : null}

      {preview ? (
        <div className="space-y-2 rounded border border-[var(--os-border)] bg-[var(--os-surface)] p-3 text-sm" data-testid="remito-cons-preview-box">
          <p className="font-medium">Remito consolidado · {client}</p>
          <label className="flex items-center gap-2 text-xs">Fecha del remito <input type="date" value={remitoDate} onChange={(e) => setRemitoDate(e.target.value)} className="rounded border border-[var(--os-border)] bg-[var(--os-surface)] px-2 py-1" data-testid="remito-cons-date" /></label>
          <ul className="space-y-0.5 text-xs">
            {chosen.map((d) => <li key={d.deliveryLineId}><span className="font-medium">{d.product}</span> — {fmt(qtyOf(d))} {d.unit ?? "u."} · OP {d.pedido ?? "—"}{d.orderRef ? ` · OC ${d.orderRef}` : ""}{d.lote ? ` · lote ${d.lote}` : ""}</li>)}
          </ul>
          <input value={obs} onChange={(e) => setObs(e.target.value)} placeholder="Observaciones (opcional)" className="w-full rounded border border-[var(--os-border)] bg-[var(--os-surface)] px-2 py-1 text-xs" />
          <p className="text-xs text-[var(--os-text-muted)]">Total {fmt(total)} u. Se crea un borrador: no registra entregas ni mueve stock. El formato del PDF institucional no cambia.</p>
          <div className="flex gap-2">
            <Button variant="secondary" disabled={busy} onClick={() => setPreview(false)}>Volver</Button>
            <Button disabled={busy} onClick={() => void confirm()} data-testid="remito-cons-confirm">{busy ? "Creando…" : "Crear borrador de remito"}</Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
