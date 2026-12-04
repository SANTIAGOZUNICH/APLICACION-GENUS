"use client";

import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { TwinShell } from "@/features/os/shell/twin-shell";
import { usePreviewSession } from "@/features/os/session/preview-context";
import { ACTOR_EMAIL_HEADER, ACTOR_SECTOR_HEADER } from "@/lib/auth/header-names";
import type { PedidoReadonlyRow } from "@/lib/production-pedidos/readonly-overview";
import { downloadXlsx, exportFileName } from "@/lib/sheet-io";
import { PEDIDOS_RO_EXPORT_HEADERS, filterPedidosReadonly, fmtPedidoFecha, pedidosReadonlyToRows, sortPedidosByFecha, type PedidoFechaSort } from "./pedidos-readonly-filter";

const REFRESH_MS = 20_000;
const PAGE = 50;
const n = (v: number | null | undefined) => (v == null ? "—" : v.toLocaleString("es-AR", { maximumFractionDigits: 2 }));
const day = (iso: string) => new Intl.DateTimeFormat("es-AR", { timeZone: "America/Argentina/Buenos_Aires" }).format(new Date(iso));
const ESTADO: Record<string, string> = { INGRESO: "Ingreso", EN_ELABORACION: "En elaboración", EN_ENVASADO: "En envasado", EN_CODIFICADO: "En codificado", LISTO_PARA_ENTREGAR: "Listo para entregar", ENTREGADO: "Entregado" };

/**
 * PEDIDOS — SOLO LECTURA para todos los sectores: OP, cliente, producto, solicitado, estado real, fechas, cantidades productivas, trabajos, parciales
 * e historial. Sin formularios ni acciones (las escrituras siguen siendo de Producción y las exige el servidor). Se actualiza solo.
 */
export function PedidosReadonlyView() {
  const { email, sectorId } = usePreviewSession();
  const headers = useMemo<HeadersInit>(() => ({ [ACTOR_EMAIL_HEADER]: email ?? "", [ACTOR_SECTOR_HEADER]: sectorId }), [email, sectorId]);
  const [rows, setRows] = useState<PedidoReadonlyRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [estado, setEstado] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [limit, setLimit] = useState(PAGE);
  const [desde, setDesde] = useState("");
  const [hasta, setHasta] = useState("");
  const [fechaSort, setFechaSort] = useState<PedidoFechaSort>("");

  const load = useCallback(async (silent = false) => {
    try {
      const res = await fetch("/api/v1/production-pedidos/readonly", { credentials: "include", headers, cache: "no-store" });
      const body = (await res.json()) as { items?: PedidoReadonlyRow[]; error?: string };
      if (!res.ok) throw new Error(body.error ?? "No se pudieron cargar los pedidos.");
      setRows(body.items ?? []);
      setError(null);
    } catch (e) {
      if (!silent) setError(e instanceof Error ? e.message : "Error");
    } finally {
      setLoading(false);
    }
  }, [headers]);
  useEffect(() => {
    const t0 = setTimeout(() => void load(), 0);
    const t = setInterval(() => void load(true), REFRESH_MS);
    const onVis = () => document.visibilityState === "visible" && void load(true);
    document.addEventListener("visibilitychange", onVis);
    return () => { clearTimeout(t0); clearInterval(t); document.removeEventListener("visibilitychange", onVis); };
  }, [load]);

  const shown = useMemo(() => sortPedidosByFecha(filterPedidosReadonly(rows, q, estado, { from: desde, to: hasta }), fechaSort), [rows, q, estado, desde, hasta, fechaSort]);
  useEffect(() => setLimit(PAGE), [q, estado, desde, hasta, fechaSort]);
  const filtering = Boolean(q.trim() || estado || desde || hasta);
  const estados = useMemo(() => [...new Set(rows.map((r) => r.estado).filter((e): e is string => !!e))], [rows]);

  return (
    <TwinShell title="Pedidos">
      <header className="mb-4">
        <h2 className="text-2xl font-semibold tracking-tight">Pedidos</h2>
        <p className="text-sm text-[var(--os-text-muted)]">Solo consulta</p>
      </header>
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <input className="min-w-[16rem] flex-1 rounded border px-3 py-2 text-sm" placeholder="Buscar por OP, fecha, cliente o producto…" aria-label="Buscar por OP, fecha, cliente o producto" value={q} onChange={(e) => setQ(e.target.value)} data-testid="pedidos-ro-search" />
        <select className="rounded border px-3 py-2 text-sm" value={estado} onChange={(e) => setEstado(e.target.value)} aria-label="Estado" data-testid="pedidos-ro-estado">
          <option value="">Todos los estados</option>
          {estados.map((e) => <option key={e} value={e}>{ESTADO[e] ?? e}</option>)}
        </select>
        <label className="text-xs">Fecha desde<input type="date" value={desde} onChange={(e) => setDesde(e.target.value)} className="ml-1 rounded border px-2 py-1.5 text-sm" data-testid="pedidos-ro-desde" /></label>
        <label className="text-xs">hasta<input type="date" value={hasta} onChange={(e) => setHasta(e.target.value)} className="ml-1 rounded border px-2 py-1.5 text-sm" data-testid="pedidos-ro-hasta" /></label>
        <button type="button" className="rounded border px-3 py-2 text-sm" disabled={shown.length === 0} onClick={() => void downloadXlsx(exportFileName("pedidos", "xlsx"), "Pedidos", PEDIDOS_RO_EXPORT_HEADERS, pedidosReadonlyToRows(shown, (e) => ESTADO[e ?? ""] ?? e ?? ""))} data-testid="pedidos-ro-export">Exportar Excel</button>
        <span className="text-xs text-[var(--os-text-muted)]" data-testid="pedidos-ro-count">{shown.length}{filtering ? ` de ${rows.length}` : ""} pedido{shown.length === 1 ? "" : "s"}</span>
      </div>
      {error ? <p className="mb-3 rounded border border-rose-300 bg-rose-50 px-3 py-2 text-sm text-rose-900" role="alert">{error}</p> : null}
      {loading ? <p className="text-sm text-[var(--os-text-muted)]">Cargando…</p> : (
        <div className="overflow-x-auto">
          <table className="os-table w-full text-left text-sm" data-testid="pedidos-ro-table">
            <thead className="text-xs uppercase text-[var(--os-text-muted)]">
              <tr>
                <th className="p-2">OP</th>
                <th className="p-2" aria-sort={fechaSort === "asc" ? "ascending" : fechaSort === "desc" ? "descending" : "none"}>
                  <button type="button" className="font-semibold uppercase" onClick={() => setFechaSort((d) => (d === "" ? "desc" : d === "desc" ? "asc" : ""))} title="Ordenar por fecha del pedido" data-testid="pedidos-ro-sort-fecha">Fecha{fechaSort === "asc" ? " ↑" : fechaSort === "desc" ? " ↓" : ""}</button>
                </th>
                <th className="p-2">Cliente</th><th className="p-2">Producto</th><th className="p-2">Estado</th>
                <th className="p-2 text-right">Solicitado</th><th className="p-2 text-right">Terminado</th><th className="p-2 text-right">Entregado</th><th className="p-2 text-right">Disponible</th><th className="p-2 text-right">Pendiente</th><th className="p-2 text-right">Excedente</th>
              </tr>
            </thead>
            <tbody>
              {shown.length === 0 ? <tr><td colSpan={11} className="p-3 text-[var(--os-text-muted)]" data-testid="pedidos-ro-empty">{rows.length === 0 ? "Todavía no hay pedidos registrados." : "Ningún pedido coincide."}</td></tr> : null}
              {shown.slice(0, limit).map((r) => {
                const qty = r.quantities;
                const isOpen = open === r.id;
                return (
                  <Fragment key={r.id}>
                    <tr className="cursor-pointer border-t border-[var(--os-border)] hover:bg-[var(--os-surface-2,transparent)]" onClick={() => setOpen(isOpen ? null : r.id)} data-testid="pedidos-ro-row" aria-expanded={isOpen}>
                      <td className="p-2 font-medium">{r.op || "—"}</td><td className="p-2 tabular-nums" data-testid="pedidos-ro-fecha">{fmtPedidoFecha(r.fecha) || "—"}</td><td className="p-2">{r.cliente || "—"}</td><td className="p-2">{r.producto || "—"}</td>
                      <td className="p-2">{ESTADO[r.estado ?? ""] ?? r.estado ?? "—"}</td>
                      <td className="p-2 text-right tabular-nums">{n(qty?.requested)}</td><td className="p-2 text-right tabular-nums">{n(qty?.produced)}</td><td className="p-2 text-right tabular-nums">{n(qty?.delivered)}</td>
                      <td className="p-2 text-right tabular-nums">{n(qty?.available)}</td><td className="p-2 text-right tabular-nums">{n(qty?.pending)}</td><td className="p-2 text-right tabular-nums">{qty && qty.excess > 0 ? n(qty.excess) : ""}</td>
                    </tr>
                    {isOpen ? (
                      <tr data-testid="pedidos-ro-detail"><td colSpan={11} className="bg-[var(--os-surface)] p-3">
                        <div className="grid gap-4 md:grid-cols-2">
                          <div>
                            <h4 className="mb-1 text-xs font-semibold uppercase text-[var(--os-text-muted)]">Parciales al cliente</h4>
                            {r.partials.length === 0 ? <p className="text-sm text-[var(--os-text-muted)]">Sin entregas al cliente.</p> : (
                              <ul className="space-y-1 text-sm">{r.partials.map((p) => (
                                <li key={p.id} className={p.voided ? "text-[var(--os-text-muted)] line-through" : ""} data-testid="pedidos-ro-partial">Parcial {p.partialNo ?? "—"} · {n(p.quantity)} · {day(p.deliveredAt)}{p.lot ? ` · lote ${p.lot}` : ""} · {p.by}{p.voided ? " · anulado" : ""}</li>
                              ))}</ul>
                            )}
                            {r.adjustments > 0 ? <p className="mt-1 text-xs text-[var(--os-text-muted)]">Regularizado: +{n(r.adjustments)}</p> : null}
                          </div>
                          <div>
                            <h4 className="mb-1 text-xs font-semibold uppercase text-[var(--os-text-muted)]">Trabajos del pedido</h4>
                            {r.works.length === 0 ? <p className="text-sm text-[var(--os-text-muted)]">Sin trabajos asignados.</p> : (
                              <ul className="space-y-1 text-sm">{r.works.map((w, i) => <li key={i}>{w.sector.replaceAll("_", " ")} · {w.estado} · plan {w.planificado ?? "—"}{w.finalizado ? ` · finalizado ${w.finalizado}` : ""}</li>)}</ul>
                            )}
                          </div>
                        </div>
                      </td></tr>
                    ) : null}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
          {shown.length > limit ? <button type="button" className="mt-3 rounded border px-3 py-2 text-sm" onClick={() => setLimit((l) => l + PAGE)} data-testid="pedidos-ro-more">Mostrar más ({shown.length - limit})</button> : null}
        </div>
      )}
    </TwinShell>
  );
}
