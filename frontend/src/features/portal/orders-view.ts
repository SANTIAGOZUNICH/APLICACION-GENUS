/**
 * Vista de pedidos del Portal (PURO, sin E/S): pestañas, filtros, orden, resumen y filas de exportación.
 * SOLO organiza lo que ya calculó la lógica central (`overview.ts`): estados, cantidades y entregas se leen tal cual, nunca se recalculan.
 */
import type { PortalOrderView, PortalProductView } from "@/lib/portal/overview";

export type OrderTab = "proceso" | "entregados" | "archivados";
export type DateKind = "pedido" | "entrega";
export type SortKey = "fecha_desc" | "fecha_asc" | "cantidad_desc" | "cantidad_asc" | "retiro";
export type ViewMode = "expanded" | "collapsed";

export type OrderFilters = {
  q: string;
  from: string; // YYYY-MM-DD o ""
  to: string;
  dateKind: DateKind;
  min: string; // texto del input; "" = sin límite
  max: string;
  status: string; // clave de estado comercial o ""
};
export const EMPTY_FILTERS: OrderFilters = { q: "", from: "", to: "", dateKind: "pedido", min: "", max: "", status: "" };

export type OrderRow = {
  order: PortalOrderView;
  products: PortalProductView[];
  tab: OrderTab;
  /** Texto en minúsculas y sin tildes para buscar. */
  haystack: string;
  /** Total solicitado (suma de los productos con una sola unidad); null si ningún producto tiene cantidad. */
  requested: number | null;
  /** Unidades disponibles para retirar (suma de los productos), por unidad. */
  availableByUnit: Record<string, number>;
  available: number;
  availableSince: string | null;
  /** Día (YYYY-MM-DD, hora de Buenos Aires) de la fecha del pedido / de la entrega; null si no hay. */
  orderedDay: string | null;
  deliveryDay: string | null;
};

const TZ = "America/Argentina/Buenos_Aires";
export const dayOf = (iso: string | null | undefined): string | null => {
  if (!iso) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  const t = new Date(iso);
  return Number.isNaN(t.getTime()) ? null : t.toLocaleDateString("en-CA", { timeZone: TZ });
};
export const norm = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

/** Hoy (YYYY-MM-DD) en Buenos Aires. */
export const todayBA = (now: Date = new Date()) => now.toLocaleDateString("en-CA", { timeZone: TZ });
export function daysAgo(today: string, n: number): string {
  const d = new Date(`${today}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}

export function tabOf(o: PortalOrderView, archived: ReadonlySet<string>): OrderTab {
  if (o.status.id !== 6) return "proceso"; // un pedido reabierto vuelve a «En proceso» aunque estuviera archivado
  return archived.has(o.id) ? "archivados" : "entregados";
}

export function buildRows(orders: PortalOrderView[], products: PortalProductView[], archivedIds: readonly string[] = []): OrderRow[] {
  const archived = new Set(archivedIds);
  const byId = new Map(products.map((p) => [p.id, p]));
  return orders.map((order) => {
    const ps = order.productIds.map((id) => byId.get(id)).filter((p): p is PortalProductView => !!p);
    let requested: number | null = null;
    const availableByUnit: Record<string, number> = {};
    let available = 0;
    let since: string | null = null;
    for (const p of ps) {
      const q = p.quantities;
      if (q.requested != null) requested = (requested ?? 0) + q.requested;
      if (!q.mixedUnits && q.available > 0 && order.status.id !== 6) {
        const u = q.unit ?? "u.";
        availableByUnit[u] = (availableByUnit[u] ?? 0) + q.available;
        available += q.available;
        if (p.availableSince && (!since || p.availableSince < since)) since = p.availableSince;
      }
    }
    const ordered = ps.map((p) => p.orderedAt).filter((d): d is string => !!d).sort()[0] ?? null;
    // Fecha de entrega = SOLO entregas al cliente registradas (nunca un movimiento interno entre sectores).
    const lastDelivery = ps.map((p) => p.lastDeliveryAt).filter((d): d is string => !!d).sort().pop() ?? null;
    return {
      order,
      products: ps,
      tab: tabOf(order, archived),
      haystack: norm([order.orderRef ?? "", ...ps.map((p) => p.product)].join(" ")),
      requested,
      availableByUnit,
      available,
      availableSince: since,
      orderedDay: dayOf(ordered),
      deliveryDay: dayOf(order.deliveredAt ?? lastDelivery),
    };
  });
}

const num = (s: string): number | null => {
  const t = s.trim().replace(/\./g, "").replace(",", ".");
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
};

export const filtersActive = (f: OrderFilters) => !!(f.q.trim() || f.from || f.to || f.min.trim() || f.max.trim() || f.status);

export function matches(r: OrderRow, f: OrderFilters): boolean {
  const q = norm(f.q);
  if (q && !q.split(/\s+/).every((w) => r.haystack.includes(w))) return false;
  if (f.status && r.order.status.key !== f.status) return false;
  if (f.from || f.to) {
    const d = f.dateKind === "entrega" ? r.deliveryDay : r.orderedDay;
    if (!d) return false;
    if (f.from && d < f.from) return false;
    if (f.to && d > f.to) return false;
  }
  const min = num(f.min);
  const max = num(f.max);
  if (min != null || max != null) {
    if (r.requested == null) return false;
    if (min != null && r.requested < min) return false;
    if (max != null && r.requested > max) return false;
  }
  return true;
}

export function sortRows(rows: OrderRow[], key: SortKey, dateKind: DateKind): OrderRow[] {
  const date = (r: OrderRow) => (dateKind === "entrega" ? r.deliveryDay ?? r.orderedDay : r.orderedDay ?? r.deliveryDay) ?? "";
  const ref = (r: OrderRow) => r.order.orderRef ?? "";
  const tie = (a: OrderRow, b: OrderRow) => ref(b).localeCompare(ref(a), "es", { numeric: true });
  const out = [...rows];
  switch (key) {
    case "fecha_asc": out.sort((a, b) => date(a).localeCompare(date(b)) || -tie(a, b)); break;
    case "cantidad_desc": out.sort((a, b) => (b.requested ?? -1) - (a.requested ?? -1) || tie(a, b)); break;
    case "cantidad_asc": out.sort((a, b) => (a.requested ?? Infinity) - (b.requested ?? Infinity) || tie(a, b)); break;
    case "retiro":
      // Lo que espera ser retirado primero (el que lleva más tiempo disponible, arriba); después el resto por fecha reciente.
      out.sort((a, b) => {
        const A = a.available > 0 ? 0 : 1;
        const B = b.available > 0 ? 0 : 1;
        if (A !== B) return A - B;
        if (A === 0) return (a.availableSince ?? "9").localeCompare(b.availableSince ?? "9") || b.available - a.available || tie(a, b);
        return date(b).localeCompare(date(a)) || tie(a, b);
      });
      break;
    default: out.sort((a, b) => date(b).localeCompare(date(a)) || tie(a, b));
  }
  return out;
}

export type TabCounts = Record<OrderTab, number>;
export function view(rows: OrderRow[], f: OrderFilters, sort: SortKey): { byTab: Record<OrderTab, OrderRow[]>; counts: TabCounts } {
  const byTab: Record<OrderTab, OrderRow[]> = { proceso: [], entregados: [], archivados: [] };
  for (const r of rows) if (matches(r, f)) byTab[r.tab].push(r);
  for (const t of Object.keys(byTab) as OrderTab[]) byTab[t] = sortRows(byTab[t], sort, f.dateKind);
  return { byTab, counts: { proceso: byTab.proceso.length, entregados: byTab.entregados.length, archivados: byTab.archivados.length } };
}

export type TopSummary = { inProcess: number; ready: number; availableByUnit: Record<string, number>; delivered: number };
/** Resumen superior: SIEMPRE sobre todos los pedidos (sin filtros), con las cantidades reales de la lógica central. */
export function summarize(rows: OrderRow[]): TopSummary {
  const s: TopSummary = { inProcess: 0, ready: 0, availableByUnit: {}, delivered: 0 };
  for (const r of rows) {
    if (r.tab === "proceso") {
      s.inProcess++;
      if (r.available > 0) {
        s.ready++;
        for (const [u, n] of Object.entries(r.availableByUnit)) s.availableByUnit[u] = (s.availableByUnit[u] ?? 0) + n;
      }
    } else s.delivered++;
  }
  return s;
}

export const STATUS_OPTIONS = (rows: OrderRow[]): { key: string; label: string }[] => {
  const m = new Map<string, string>();
  for (const r of rows) m.set(r.order.status.key, r.order.status.label);
  return [...m.entries()].map(([key, label]) => ({ key, label }));
};

export const EXPORT_HEADERS = ["Pedido", "Producto", "Estado", "Pestaña", "Fecha del pedido", "Fecha de entrega", "Solicitado", "Entregado", "Disponible para retirar", "Pendiente de fabricación", "Excedente", "Unidad"] as const;
const TAB_LABEL: Record<OrderTab, string> = { proceso: "En proceso", entregados: "Entregados", archivados: "Archivados" };
const dmy = (d: string | null) => (d ? d.split("-").reverse().join("/") : "");

/** Una fila por producto, con las mismas cantidades que ve el cliente en pantalla. */
export function exportRows(byTab: Record<OrderTab, OrderRow[]>): (string | number)[][] {
  const out: (string | number)[][] = [];
  for (const t of ["proceso", "entregados", "archivados"] as OrderTab[]) {
    for (const r of byTab[t]) {
      for (const p of r.products) {
        const q = p.quantities;
        const n = (v: number | null) => (q.mixedUnits || v == null ? "" : v);
        out.push([r.order.orderRef ?? "Sin número", p.product, r.order.status.label, TAB_LABEL[t], dmy(r.orderedDay), dmy(r.deliveryDay), n(q.requested), n(q.delivered), n(q.available), n(q.pending), q.mixedUnits ? "" : q.excess && q.excess > 0 ? q.excess : "", q.mixedUnits ? "Varias" : q.unit ?? ""]);
      }
    }
  }
  return out;
}

// ── Preferencias (se recuerdan por cliente en el dispositivo) ──
export type Prefs = { sort: SortKey; view: ViewMode };
export const DEFAULT_PREFS: Prefs = { sort: "fecha_desc", view: "expanded" };
const SORTS: SortKey[] = ["fecha_desc", "fecha_asc", "cantidad_desc", "cantidad_asc", "retiro"];
export function parsePrefs(raw: string | null): Prefs {
  try {
    const j = raw ? (JSON.parse(raw) as Partial<Prefs>) : {};
    return { sort: SORTS.includes(j.sort as SortKey) ? (j.sort as SortKey) : DEFAULT_PREFS.sort, view: j.view === "collapsed" ? "collapsed" : "expanded" };
  } catch {
    return DEFAULT_PREFS;
  }
}
export const PAGE_SIZE = 20;
