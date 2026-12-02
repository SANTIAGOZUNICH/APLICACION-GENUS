import { describe, expect, it } from "vitest";
import type { PortalOrderView, PortalProductView } from "@/lib/portal/overview";
import { EMPTY_FILTERS, buildRows, daysAgo, exportRows, parsePrefs, summarize, tabOf, view, type OrderFilters, type SortKey } from "./orders-view";

const st = (id: number, key: string, label: string) => ({ id, key, label }) as PortalOrderView["status"];
function product(id: string, orderId: string, name: string, q: Partial<PortalProductView["quantities"]>, extra: Partial<PortalProductView> = {}): PortalProductView {
  return { id, orderId, product: name, orderRef: null, orderedAt: null, lastDeliveryAt: null, deliveredAt: null, availableSince: null, quantities: { unit: "u.", requested: 0, delivered: 0, pending: 0, available: 0, mixedUnits: false, ...q }, ...extra } as PortalProductView;
}
function order(id: string, ref: string, status: PortalOrderView["status"], productIds: string[], extra: Partial<PortalOrderView> = {}): PortalOrderView {
  return { id, orderRef: ref, status, cancelled: false, todoListo: false, partial: false, message: "", progress: { total: 1 } as never, progressText: "", productIds, deliveredAt: null, ...extra };
}
const LISTO = st(5, "LISTO", "Listo para entregar");
const ELAB = st(3, "ELABORACION", "En elaboración");
const ENTR = st(6, "ENTREGADO", "Entregado");

// Mismos números que el caso real 26492 (5.000 pedidas, 2.640 entregadas, 2.360 para retirar) sin atarse a ese pedido.
const products = [
  product("p1", "o1", "Crema Hidratante", { requested: 5000, delivered: 2640, available: 2360, pending: 0 }, { orderedAt: "2026-10-01", availableSince: "2026-11-20T12:00:00Z" }),
  product("p2", "o2", "Shampoo", { requested: 1200, delivered: 0, available: 0, pending: 1200 }, { orderedAt: "2026-11-10" }),
  product("p3", "o3", "Jabón líquido", { requested: 300, delivered: 300, available: 0, pending: 0 }, { orderedAt: "2026-08-01", lastDeliveryAt: "2026-08-20T15:00:00Z" }),
  product("p4", "o4", "Acondicionador", { requested: 800, delivered: 800, available: 0 }, { orderedAt: "2026-07-01" }),
];
const orders = [
  order("o1", "26492", LISTO, ["p1"]),
  order("o2", "26500", ELAB, ["p2"]),
  order("o3", "26100", ENTR, ["p3"], { deliveredAt: "2026-08-20T15:00:00Z" }),
  order("o4", "26050", ENTR, ["p4"], { deliveredAt: "2026-07-15T15:00:00Z" }),
];

describe("pestañas", () => {
  it("un pedido con unidades para retirar (parcial) queda en «En proceso»; solo ENTREGADO va a «Entregados»", () => {
    const rows = buildRows(orders, products);
    expect(rows.find((r) => r.order.orderRef === "26492")!.tab).toBe("proceso");
    expect(rows.filter((r) => r.tab === "proceso").map((r) => r.order.orderRef).sort()).toEqual(["26492", "26500"]);
    expect(rows.filter((r) => r.tab === "entregados")).toHaveLength(2);
  });
  it("archivados: solo los entregados que el cliente archivó; uno reabierto vuelve a «En proceso»", () => {
    const rows = buildRows(orders, products, ["o3", "o1"]);
    expect(rows.find((r) => r.order.id === "o3")!.tab).toBe("archivados");
    expect(rows.find((r) => r.order.id === "o1")!.tab).toBe("proceso"); // archivado pero no entregado: no se oculta
    expect(tabOf(orders[2]!, new Set())).toBe("entregados");
  });
  it("contadores por pestaña", () => {
    const { counts } = view(buildRows(orders, products, ["o4"]), EMPTY_FILTERS, "fecha_desc");
    expect(counts).toEqual({ proceso: 2, entregados: 1, archivados: 1 });
  });
});

describe("resumen superior (cantidades reales)", () => {
  it("en proceso, listos, unidades disponibles y entregados", () => {
    const s = summarize(buildRows(orders, products));
    expect(s).toEqual({ inProcess: 2, ready: 1, availableByUnit: { "u.": 2360 }, delivered: 2 });
  });
  it("no se ve afectado por filtros ni por archivar", () => {
    expect(summarize(buildRows(orders, products, ["o3"])).delivered).toBe(2);
  });
});

describe("filtros combinables", () => {
  const rows = buildRows(orders, products);
  const run = (f: Partial<OrderFilters>, sort: SortKey = "fecha_desc") => view(rows, { ...EMPTY_FILTERS, ...f }, sort);
  it("busca por número y por producto, sin tildes ni mayúsculas", () => {
    expect(run({ q: "26492" }).counts.proceso).toBe(1);
    expect(run({ q: "jabon liquido" }).counts.entregados).toBe(1);
    expect(run({ q: "crema 26492" }).counts.proceso).toBe(1);
    expect(run({ q: "crema 26500" }).counts.proceso).toBe(0);
  });
  it("rango de fechas por fecha del pedido o de la entrega", () => {
    expect(run({ from: "2026-10-01", to: "2026-12-31" }).counts).toEqual({ proceso: 2, entregados: 0, archivados: 0 });
    expect(run({ dateKind: "entrega", from: "2026-08-01", to: "2026-08-31" }).counts.entregados).toBe(1);
    expect(run({ dateKind: "entrega", from: "2026-08-01" }).counts.proceso).toBe(0); // sin fecha de entrega: no entra
  });
  it("cantidad mínima y máxima de unidades solicitadas, y estado", () => {
    expect(run({ min: "1.000", max: "5000" }).counts.proceso).toBe(2);
    expect(run({ min: "2000" }).counts.proceso).toBe(1);
    expect(run({ max: "500" }).counts).toEqual({ proceso: 0, entregados: 1, archivados: 0 });
    expect(run({ status: "ELABORACION" }).counts.proceso).toBe(1);
  });
  it("combinados: producto + cantidad + estado", () => {
    expect(run({ q: "crema", min: "4000", status: "LISTO" }).counts.proceso).toBe(1);
    expect(run({ q: "crema", min: "4000", status: "ELABORACION" }).counts.proceso).toBe(0);
  });
  it("períodos rápidos", () => {
    expect(daysAgo("2026-12-02", 7)).toBe("2026-11-25");
    expect(daysAgo("2026-03-02", 7)).toBe("2026-02-23");
  });
});

describe("orden", () => {
  const rows = buildRows(orders, products);
  const refs = (k: SortKey) => view(rows, EMPTY_FILTERS, k).byTab.entregados.map((r) => r.order.orderRef);
  it("fecha y cantidad", () => {
    expect(refs("fecha_desc")).toEqual(["26100", "26050"]);
    expect(refs("fecha_asc")).toEqual(["26050", "26100"]);
    expect(refs("cantidad_desc")).toEqual(["26050", "26100"]);
    expect(refs("cantidad_asc")).toEqual(["26100", "26050"]);
  });
  it("prioridad de retiro: lo disponible para retirar primero", () => {
    expect(view(rows, EMPTY_FILTERS, "retiro").byTab.proceso.map((r) => r.order.orderRef)).toEqual(["26492", "26500"]);
  });
});

describe("exportación y preferencias", () => {
  it("una fila por producto con las cantidades reales, respetando los filtros", () => {
    const rows = buildRows(orders, products);
    const { byTab } = view(rows, { ...EMPTY_FILTERS, q: "26492" }, "fecha_desc");
    expect(exportRows(byTab)).toEqual([["26492", "Crema Hidratante", "Listo para entregar", "En proceso", "01/10/2026", "", 5000, 2640, 2360, 0, "", "u."]]);
  });
  it("preferencias inválidas caen a los valores por defecto", () => {
    expect(parsePrefs(null)).toEqual({ sort: "fecha_desc", view: "expanded" });
    expect(parsePrefs("{x")).toEqual({ sort: "fecha_desc", view: "expanded" });
    expect(parsePrefs(JSON.stringify({ sort: "retiro", view: "collapsed" }))).toEqual({ sort: "retiro", view: "collapsed" });
    expect(parsePrefs(JSON.stringify({ sort: "hack", view: "x" }))).toEqual({ sort: "fecha_desc", view: "expanded" });
  });
});
