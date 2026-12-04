import { describe, expect, it } from "vitest";
import { SECTOR_DEFINITIONS } from "@/lib/role-engine/sector-registry";
import { resolvePortalQuantities } from "@/lib/portal/quantities";
import type { PedidoReadonlyRow } from "@/lib/production-pedidos/readonly-overview";
import { PEDIDOS_RO_EXPORT_HEADERS, filterPedidosReadonly, fmtPedidoFecha, pedidosReadonlyToRows, sortPedidosByFecha } from "./pedidos-readonly-filter";

const row = (over: Partial<PedidoReadonlyRow>): PedidoReadonlyRow => ({ id: "1", op: "26589", fecha: null, cliente: "PIELLE", producto: "Crema Premium", estado: "EN_ENVASADO", quantities: null, adjustments: 0, works: [], partials: [], ...over });

describe("PEDIDOS de solo lectura", () => {
  it("la pestaña PEDIDOS existe en TODOS los sectores, una sola vez; Producción la conserva primera", () => {
    for (const s of SECTOR_DEFINITIONS) {
      const items = s.sidebarItems as string[];
      expect(items.filter((i) => i === "pedidos"), s.id).toHaveLength(1);
      expect(items.includes("pedidos_deposito"), s.id).toBe(false);
    }
    expect((SECTOR_DEFINITIONS.find((s) => s.id === "PRODUCCION")!.sidebarItems as string[])[0]).toBe("pedidos");
  });
  it("búsqueda por OP, cliente o producto (sin tildes) y por estado", () => {
    const rows = [row({}), row({ id: "2", op: "26590", cliente: "ACME", producto: "Jabón", estado: "ENTREGADO" })];
    expect(filterPedidosReadonly(rows, "26589").map((r) => r.id)).toEqual(["1"]);
    expect(filterPedidosReadonly(rows, "jabon acme").map((r) => r.id)).toEqual(["2"]);
    expect(filterPedidosReadonly(rows, "", "ENTREGADO").map((r) => r.id)).toEqual(["2"]);
    expect(filterPedidosReadonly(rows, "pielle", "ENTREGADO")).toEqual([]);
  });
});

describe("PEDIDOS: FECHA original del pedido (DD/MM/AAAA) — buscar, filtrar, ordenar, exportar", () => {
  const rows = [
    row({ id: "a", op: "26422", fecha: "2026-10-15", cliente: "PIELLE" }),
    row({ id: "b", op: "26589", fecha: "2026-12-01", cliente: "PIELLE" }),
    row({ id: "c", op: "26600", fecha: null, cliente: "ACME" }),
    row({ id: "d", op: "26601", fecha: "2026-11-01", cliente: "ACME" }),
  ];
  it("formato DD/MM/AAAA (también con hora ISO) y vacío si no hay fecha", () => {
    expect(fmtPedidoFecha("2026-10-15")).toBe("15/10/2026");
    expect(fmtPedidoFecha("2026-10-15T03:00:00.000Z")).toBe("15/10/2026");
    expect(fmtPedidoFecha(null)).toBe("");
  });
  it("la búsqueda incluye la fecha (DD/MM/AAAA y AAAA-MM-DD)", () => {
    expect(filterPedidosReadonly(rows, "15/10/2026").map((r) => r.id)).toEqual(["a"]);
    expect(filterPedidosReadonly(rows, "2026-12-01").map((r) => r.id)).toEqual(["b"]);
    expect(filterPedidosReadonly(rows, "acme 01/11/2026").map((r) => r.id)).toEqual(["d"]);
  });
  it("filtro por rango (inclusive) y los pedidos sin fecha quedan fuera de un rango", () => {
    expect(filterPedidosReadonly(rows, "", "", { from: "2026-11-01" }).map((r) => r.id)).toEqual(["b", "d"]);
    expect(filterPedidosReadonly(rows, "", "", { from: "2026-10-15", to: "2026-11-01" }).map((r) => r.id)).toEqual(["a", "d"]);
    expect(filterPedidosReadonly(rows, "", "", { to: "2026-10-31" }).map((r) => r.id)).toEqual(["a"]);
  });
  it("orden por fecha asc/desc; sin fecha al final; sin orden respeta el recibido (no muta)", () => {
    expect(sortPedidosByFecha(rows, "asc").map((r) => r.id)).toEqual(["a", "d", "b", "c"]);
    expect(sortPedidosByFecha(rows, "desc").map((r) => r.id)).toEqual(["b", "d", "a", "c"]);
    expect(sortPedidosByFecha(rows, "")).toBe(rows);
    expect(rows.map((r) => r.id)).toEqual(["a", "b", "c", "d"]);
  });
  it("Excel: FECHA va justo después de OP, en DD/MM/AAAA", () => {
    expect(PEDIDOS_RO_EXPORT_HEADERS.slice(0, 3)).toEqual(["OP", "FECHA", "CLIENTE"]);
    expect(pedidosReadonlyToRows([rows[0]!], (e) => e ?? "").at(0)!.slice(0, 3)).toEqual(["26422", "15/10/2026", "PIELLE"]);
  });
});

describe("cantidades: excedente (26589: 6.000 solicitadas, 6.200 entregadas)", () => {
  const fb = { unit: null, requested: null, delivered: 0, pending: null, available: 0, mixedUnits: false };
  it("el excedente existe solo si se produjo o entregó más que lo solicitado; nunca resta lo pendiente", () => {
    expect(resolvePortalQuantities({ pedidoQ: 6000, closed: false, produced: 6200, clientDelivered: 6200, fallback: fb })).toMatchObject({ requested: 6000, delivered: 6200, available: 0, pending: 0, excess: 200 });
    expect(resolvePortalQuantities({ pedidoQ: 6000, closed: false, produced: 6200, clientDelivered: 2500, fallback: fb })).toMatchObject({ delivered: 2500, available: 3700, pending: 0, excess: 200 });
    expect(resolvePortalQuantities({ pedidoQ: 6000, closed: false, produced: 6000, clientDelivered: 6000, fallback: fb })).toMatchObject({ excess: 0 });
    expect(resolvePortalQuantities({ pedidoQ: 6000, closed: false, produced: 2000, clientDelivered: 0, fallback: fb })).toMatchObject({ pending: 4000, excess: 0 });
  });
});
