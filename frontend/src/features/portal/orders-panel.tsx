"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PortalOrderView, PortalProductView } from "@/lib/portal/overview";
import { fmtDate, fmtNumber, fmtQty } from "./format";
import { ProductCard } from "./product-card";
import {
  DEFAULT_PREFS, EMPTY_FILTERS, EXPORT_HEADERS, PAGE_SIZE, STATUS_OPTIONS, buildRows, daysAgo, exportRows, filtersActive, parsePrefs, summarize, todayBA, view,
  type OrderFilters, type OrderRow, type OrderTab, type Prefs, type SortKey,
} from "./orders-view";

const TABS: { id: OrderTab; label: string }[] = [
  { id: "proceso", label: "En proceso" },
  { id: "entregados", label: "Entregados" },
  { id: "archivados", label: "Archivados" },
];
const SORT_LABEL: Record<SortKey, string> = {
  fecha_desc: "Fecha: más reciente primero",
  fecha_asc: "Fecha: más antigua primero",
  cantidad_desc: "Cantidad: mayor a menor",
  cantidad_asc: "Cantidad: menor a mayor",
  retiro: "Prioridad de retiro",
};
const EMPTY_TEXT: Record<OrderTab, string> = {
  proceso: "No tenés pedidos en proceso. Cuando haya novedades, las vas a ver acá.",
  entregados: "Todavía no tenés pedidos entregados.",
  archivados: "No archivaste ningún pedido. Podés archivar los pedidos entregados para despejar tu lista.",
};

function Chevron({ open }: { open: boolean }) {
  return (
    <svg className={`gp-chev${open ? " is-open" : ""}`} width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
  );
}

const availText = (r: OrderRow) => Object.entries(r.availableByUnit).map(([u, n]) => fmtQty(n, u)).join(" · ");

/** Un pedido: cabecera siempre visible (con la flecha) y detalle plegable con transición suave. */
export function OrderCard({ row, expanded, onToggle, onArchive, busy }: { row: OrderRow; expanded: boolean; onToggle: () => void; onArchive?: (archived: boolean) => void; busy?: boolean }) {
  const o: PortalOrderView = row.order;
  const names = row.products.map((p) => p.product);
  const bodyId = `pedido-body-${o.id}`;
  return (
    <article className={`gp-order${expanded ? "" : " is-min"}`} id={`pedido-${o.id}`} data-testid="order" data-status={o.status.key} data-expanded={expanded ? "1" : "0"} aria-label={o.orderRef ? `Pedido ${o.orderRef}` : "Pedido"}>
      <header className="gp-order-head">
        <div className="gp-order-title">
          <h3>{o.orderRef ? `Pedido ${o.orderRef}` : "Pedido sin número asignado"}</h3>
          {expanded ? (
            <>
              <div className="gp-meta" data-testid="order-progress">{o.progress.total > 1 || o.partial ? o.progressText : `${row.products.length} ${row.products.length === 1 ? "producto" : "productos"}`}</div>
              {o.deliveredAt ? <div className="gp-meta" data-testid="order-delivered-at">Entregado el {fmtDate(o.deliveredAt)}</div> : null}
            </>
          ) : (
            <div className="gp-meta gp-min-line" data-testid="order-min-summary">
              <span className="gp-min-prod">{names.join(" · ") || "Sin productos"}</span>
              {row.available > 0 ? <span className="gp-min-ready" data-testid="order-min-ready">Listo para retirar: {availText(row)}</span> : null}
            </div>
          )}
        </div>
        <div className="gp-order-right">
          <span className={`gp-pill s-${o.status.key}`} data-testid="order-status">{o.status.label}</span>
          <button type="button" className="gp-fold" onClick={onToggle} aria-expanded={expanded} aria-controls={bodyId} aria-label={`${expanded ? "Minimizar" : "Expandir"} ${o.orderRef ? `pedido ${o.orderRef}` : "pedido"}`} data-testid="order-toggle">
            <Chevron open={expanded} />
          </button>
        </div>
      </header>
      <div className={`gp-fold-body${expanded ? " is-open" : ""}`} id={bodyId} inert={!expanded}>
        <div className="gp-fold-in">
          <p className="gp-message" data-testid="order-message">{o.message}</p>
          <div className="gp-grid">{row.products.map((p: PortalProductView) => <ProductCard key={p.id} product={p} detailHref={`/entregas/producto/${p.id}`} />)}</div>
          {onArchive ? (
            <div className="gp-order-actions">
              {row.tab === "archivados" ? (
                <button type="button" className="gp-btn gp-btn-ghost gp-btn-sm" disabled={busy} onClick={() => onArchive(false)} data-testid="unarchive">Desarchivar</button>
              ) : row.tab === "entregados" ? (
                <button type="button" className="gp-btn gp-btn-ghost gp-btn-sm" disabled={busy} onClick={() => onArchive(true)} data-testid="archive">Archivar</button>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </article>
  );
}

function usePrefs(scope: string) {
  const key = `gp-prefs:v1:${scope}`;
  const [prefs, setPrefs] = useState<Prefs>(DEFAULT_PREFS);
  useEffect(() => {
    try { setPrefs(parsePrefs(window.localStorage.getItem(key))); } catch { /* sin almacenamiento: se usan los valores por defecto */ }
  }, [key]);
  const update = useCallback((patch: Partial<Prefs>) => {
    setPrefs((p) => {
      const n = { ...p, ...patch };
      try { window.localStorage.setItem(key, JSON.stringify(n)); } catch { /* ignorar */ }
      return n;
    });
  }, [key]);
  return [prefs, update] as const;
}

export function OrdersPanel({ orders, products, archivedOrderIds, scope, canArchive, onChanged }: { orders: PortalOrderView[]; products: PortalProductView[]; archivedOrderIds: string[]; scope: string; canArchive: boolean; onChanged: () => void }) {
  const [tab, setTab] = useState<OrderTab>("proceso");
  const [filters, setFilters] = useState<OrderFilters>(EMPTY_FILTERS);
  const [panelOpen, setPanelOpen] = useState(false);
  const [prefs, setPrefs] = usePrefs(scope);
  const [overrides, setOverrides] = useState<Record<string, boolean>>({});
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Archivado optimista: el pedido pasa de pestaña en el acto y el servidor lo confirma en el próximo refresco.
  const [pending, setPending] = useState<Record<string, boolean>>({});

  const effArchived = useMemo(() => {
    const s = new Set(archivedOrderIds);
    for (const [id, v] of Object.entries(pending)) v ? s.add(id) : s.delete(id);
    return [...s];
  }, [archivedOrderIds, pending]);
  useEffect(() => setPending({}), [archivedOrderIds]);

  const rows = useMemo(() => buildRows(orders, products, effArchived), [orders, products, effArchived]);
  const { byTab, counts } = useMemo(() => view(rows, filters, prefs.sort), [rows, filters, prefs.sort]);
  const sum = useMemo(() => summarize(rows), [rows]);
  const statusOptions = useMemo(() => STATUS_OPTIONS(rows), [rows]);
  const list = byTab[tab];
  const shown = list.slice(0, limit);
  const active = filtersActive(filters);
  useEffect(() => setLimit(PAGE_SIZE), [tab, filters, prefs.sort]);

  // Notificación → #pedido-<id>: si el pedido está en otra pestaña o plegado, se lo muestra antes de enfocarlo.
  useEffect(() => {
    const go = () => {
      const h = window.location.hash;
      if (!h.startsWith("#pedido-")) return;
      const id = h.slice("#pedido-".length);
      const r = rows.find((x) => x.order.id === id);
      if (!r) return;
      setFilters(EMPTY_FILTERS);
      setTab(r.tab);
      setOverrides((o) => ({ ...o, [id]: true }));
      setLimit(Math.max(PAGE_SIZE, rows.length));
      window.setTimeout(() => {
        const el = document.getElementById(h.slice(1));
        if (!el) return;
        el.scrollIntoView({ behavior: "smooth", block: "start" });
        el.classList.add("gp-order-focus");
        window.setTimeout(() => el.classList.remove("gp-order-focus"), 4000);
      }, 80);
    };
    go();
    window.addEventListener("hashchange", go);
    return () => window.removeEventListener("hashchange", go);
  }, [rows]);

  const isOpen = (id: string) => overrides[id] ?? prefs.view === "expanded";
  const setAll = (v: "expanded" | "collapsed") => { setOverrides({}); setPrefs({ view: v }); };
  const set = (patch: Partial<OrderFilters>) => setFilters((f) => ({ ...f, ...patch }));
  const quick = (n: number) => { const t = todayBA(); set({ from: daysAgo(t, n), to: t }); };

  async function archive(id: string, archived: boolean) {
    setBusyId(id);
    setError(null);
    setPending((p) => ({ ...p, [id]: archived }));
    try {
      const res = await fetch("/entregas/api/archive", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ orderId: id, archived }) });
      if (!res.ok) throw new Error(res.status === 409 ? "Solo se pueden archivar pedidos entregados." : "No se pudo guardar. Probá de nuevo.");
      onChanged();
    } catch (e) {
      setPending((p) => { const n = { ...p }; delete n[id]; return n; });
      setError(e instanceof Error ? e.message : "No se pudo guardar.");
    } finally {
      setBusyId(null);
    }
  }

  async function exportXlsx() {
    const XLSX = await import("xlsx");
    const ws = XLSX.utils.aoa_to_sheet([[...EXPORT_HEADERS], ...exportRows(byTab)]);
    ws["!cols"] = [10, 34, 22, 12, 14, 14, 12, 12, 22, 24, 10].map((wch) => ({ wch }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Pedidos");
    XLSX.writeFile(wb, `pedidos-genus-${todayBA()}.xlsx`);
  }

  const availSummary = Object.entries(sum.availableByUnit).map(([u, n]) => fmtQty(n, u)).join(" · ") || "0";
  const total = rows.length;

  return (
    <>
      <section className="gp-summary" aria-label="Resumen">
        <div className="gp-tile"><b data-testid="sum-process">{sum.inProcess}</b><span>Pedidos en proceso</span></div>
        <div className="gp-tile is-ready"><b data-testid="sum-ready">{sum.ready}</b><span>Listos para retirar</span></div>
        <div className="gp-tile is-ready"><b data-testid="sum-available" className="gp-tile-qty">{availSummary}</b><span>Disponibles para retirar</span></div>
        <div className="gp-tile"><b data-testid="sum-delivered">{sum.delivered}</b><span>Pedidos entregados</span></div>
      </section>

      <section className="gp-section" aria-labelledby="gp-prod">
        <h2 id="gp-prod">Tus pedidos</h2>
        <div className="gp-tabs" role="tablist" aria-label="Estado de los pedidos">
          {TABS.map((t) => (
            <button key={t.id} role="tab" type="button" id={`gp-tab-${t.id}`} aria-selected={tab === t.id} aria-controls="gp-tabpanel" className={`gp-tab${tab === t.id ? " is-on" : ""}`} onClick={() => setTab(t.id)} data-testid={`tab-${t.id}`}>
              {t.label}<span className="gp-tab-count" data-testid={`count-${t.id}`}>{counts[t.id]}</span>
            </button>
          ))}
        </div>

        <div className="gp-toolbar">
          <input className="gp-input gp-search" type="search" inputMode="search" placeholder="Buscar pedido o producto" aria-label="Buscar por número de pedido o producto" value={filters.q} onChange={(e) => set({ q: e.target.value })} data-testid="filter-q" />
          <button type="button" className={`gp-btn gp-btn-ghost gp-btn-sm gp-filter-toggle${active ? " is-active" : ""}`} aria-expanded={panelOpen} aria-controls="gp-filters" onClick={() => setPanelOpen((v) => !v)} data-testid="filters-toggle">
            Filtros{active ? " •" : ""}
          </button>
        </div>
        <div id="gp-filters" className={`gp-filters${panelOpen ? " is-open" : ""}`} data-testid="filters-panel">
          <div className="gp-filters-in">
          <div className="gp-filters-grid">
            <label className="gp-field"><span>Tipo de fecha</span>
              <select className="gp-input" value={filters.dateKind} onChange={(e) => set({ dateKind: e.target.value as OrderFilters["dateKind"] })} data-testid="filter-datekind">
                <option value="pedido">Fecha del pedido</option><option value="entrega">Fecha de entrega</option>
              </select>
            </label>
            <label className="gp-field"><span>Desde</span><input className="gp-input" type="date" value={filters.from} max={filters.to || undefined} onChange={(e) => set({ from: e.target.value })} data-testid="filter-from" /></label>
            <label className="gp-field"><span>Hasta</span><input className="gp-input" type="date" value={filters.to} min={filters.from || undefined} onChange={(e) => set({ to: e.target.value })} data-testid="filter-to" /></label>
            <div className="gp-field gp-quick"><span>Período rápido</span>
              <div>{[7, 30, 90].map((n) => <button key={n} type="button" className="gp-chip" onClick={() => quick(n)} data-testid={`quick-${n}`}>{n} días</button>)}</div>
            </div>
            <label className="gp-field"><span>Unidades mínimas</span><input className="gp-input" inputMode="numeric" placeholder="Mín." value={filters.min} onChange={(e) => set({ min: e.target.value })} data-testid="filter-min" /></label>
            <label className="gp-field"><span>Unidades máximas</span><input className="gp-input" inputMode="numeric" placeholder="Máx." value={filters.max} onChange={(e) => set({ max: e.target.value })} data-testid="filter-max" /></label>
            <label className="gp-field"><span>Estado</span>
              <select className="gp-input" value={filters.status} onChange={(e) => set({ status: e.target.value })} data-testid="filter-status">
                <option value="">Todos</option>
                {statusOptions.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
              </select>
            </label>
            <label className="gp-field"><span>Ordenar por</span>
              <select className="gp-input" value={prefs.sort} onChange={(e) => setPrefs({ sort: e.target.value as SortKey })} data-testid="sort">
                {(Object.keys(SORT_LABEL) as SortKey[]).map((k) => <option key={k} value={k}>{SORT_LABEL[k]}</option>)}
              </select>
            </label>
          </div>
          <div className="gp-filters-actions">
            <button type="button" className="gp-btn gp-btn-ghost gp-btn-sm" onClick={() => setFilters(EMPTY_FILTERS)} disabled={!active} data-testid="filters-clear">Limpiar filtros</button>
          </div>
          </div>
        </div>

        <div className="gp-viewbar">
          <span className="gp-note" data-testid="results-count">{active ? `${list.length} de ${tabTotal(rows, tab)} pedidos` : `${list.length} ${list.length === 1 ? "pedido" : "pedidos"}`}</span>
          <div className="gp-viewbar-btns" role="group" aria-label="Acciones de la lista">
            <button type="button" className="gp-act" onClick={() => setAll("collapsed")} data-testid="collapse-all" disabled={list.length === 0}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m7 11 5-5 5 5M7 18l5-5 5 5" /></svg>
              <span>Minimizar todos</span>
            </button>
            <button type="button" className="gp-act" onClick={() => setAll("expanded")} data-testid="expand-all" disabled={list.length === 0}>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m7 6 5 5 5-5M7 13l5 5 5-5" /></svg>
              <span>Expandir todos</span>
            </button>
            <button type="button" className="gp-act gp-act-xls" onClick={() => void exportXlsx()} disabled={total === 0} data-testid="export-xlsx">
              <svg className="gp-act-ico" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5M8 13h8M8 17h8M12 11v8" /></svg>
              <span>Exportar Excel</span>
              <svg className="gp-act-dl" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 4v11m0 0-4-4m4 4 4-4M5 20h14" /></svg>
            </button>
          </div>
        </div>
        {error ? <div className="gp-error" role="alert" data-testid="archive-error">{error}</div> : null}

        <div id="gp-tabpanel" role="tabpanel" aria-labelledby={`gp-tab-${tab}`} data-testid={tab === "entregados" ? "delivered-section" : `panel-${tab}`}>
          {total === 0 ? (
            <div className="gp-empty" data-testid="no-products">Por ahora no tenés producciones en curso. Cuando haya novedades, las vas a ver acá.</div>
          ) : list.length === 0 ? (
            <div className="gp-empty" data-testid="empty-tab">{active ? "Ningún pedido coincide con los filtros." : EMPTY_TEXT[tab]}</div>
          ) : (
            <div className="gp-orders">
              {shown.map((r) => <OrderCard key={r.order.id} row={r} expanded={isOpen(r.order.id)} onToggle={() => setOverrides((o) => ({ ...o, [r.order.id]: !isOpen(r.order.id) }))} onArchive={canArchive ? (a) => void archive(r.order.id, a) : undefined} busy={busyId === r.order.id} />)}
              {list.length > shown.length ? (
                <button type="button" className="gp-btn gp-btn-ghost" onClick={() => setLimit((l) => l + PAGE_SIZE)} data-testid="show-more">Mostrar más ({fmtNumber(list.length - shown.length)} restantes)</button>
              ) : null}
            </div>
          )}
        </div>
      </section>
    </>
  );
}

const tabTotal = (rows: OrderRow[], tab: OrderTab) => rows.filter((r) => r.tab === tab).length;

/** Deslizar hacia abajo desde el tope de la pantalla (celulares) para actualizar. */
export function usePullToRefresh(onRefresh: () => Promise<void> | void) {
  const [pull, setPull] = useState(0);
  const [busy, setBusy] = useState(false);
  const start = useRef<number | null>(null);
  const cb = useRef(onRefresh);
  useEffect(() => { cb.current = onRefresh; });
  useEffect(() => {
    const THRESHOLD = 70;
    const ts = (e: TouchEvent) => { start.current = window.scrollY <= 0 && e.touches.length === 1 ? e.touches[0]!.clientY : null; };
    const tm = (e: TouchEvent) => {
      if (start.current == null) return;
      const d = e.touches[0]!.clientY - start.current;
      if (d <= 0) { setPull(0); return; }
      if (window.scrollY > 0) { start.current = null; setPull(0); return; }
      setPull(Math.min(d * 0.5, 110));
    };
    const te = async () => {
      const done = start.current != null;
      start.current = null;
      setPull((p) => {
        if (done && p >= THRESHOLD * 0.5) {
          setBusy(true);
          void Promise.resolve(cb.current()).finally(() => setBusy(false));
        }
        return 0;
      });
    };
    window.addEventListener("touchstart", ts, { passive: true });
    window.addEventListener("touchmove", tm, { passive: true });
    window.addEventListener("touchend", te);
    window.addEventListener("touchcancel", te);
    return () => {
      window.removeEventListener("touchstart", ts);
      window.removeEventListener("touchmove", tm);
      window.removeEventListener("touchend", te);
      window.removeEventListener("touchcancel", te);
    };
  }, []);
  return { pull, busy };
}
