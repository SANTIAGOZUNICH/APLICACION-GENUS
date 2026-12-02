import { describe, expect, it } from "vitest";
import { SECTOR_DEFINITIONS } from "@/lib/role-engine/sector-registry";
import { resolvePortalQuantities } from "@/lib/portal/quantities";
import type { PedidoReadonlyRow } from "@/lib/production-pedidos/readonly-overview";
import { filterPedidosReadonly } from "./pedidos-readonly-filter";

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

describe("cantidades: excedente (26589: 6.000 solicitadas, 6.200 entregadas)", () => {
  const fb = { unit: null, requested: null, delivered: 0, pending: null, available: 0, mixedUnits: false };
  it("el excedente existe solo si se produjo o entregó más que lo solicitado; nunca resta lo pendiente", () => {
    expect(resolvePortalQuantities({ pedidoQ: 6000, closed: false, produced: 6200, clientDelivered: 6200, fallback: fb })).toMatchObject({ requested: 6000, delivered: 6200, available: 0, pending: 0, excess: 200 });
    expect(resolvePortalQuantities({ pedidoQ: 6000, closed: false, produced: 6200, clientDelivered: 2500, fallback: fb })).toMatchObject({ delivered: 2500, available: 3700, pending: 0, excess: 200 });
    expect(resolvePortalQuantities({ pedidoQ: 6000, closed: false, produced: 6000, clientDelivered: 6000, fallback: fb })).toMatchObject({ excess: 0 });
    expect(resolvePortalQuantities({ pedidoQ: 6000, closed: false, produced: 2000, clientDelivered: 0, fallback: fb })).toMatchObject({ pending: 4000, excess: 0 });
  });
});
