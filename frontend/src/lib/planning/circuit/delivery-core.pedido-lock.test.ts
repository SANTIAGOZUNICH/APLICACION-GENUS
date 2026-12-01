import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db/client", () => ({ getDb: () => ({}) }));

import { closePedidoIfAllDelivered } from "./delivery-core";
import { productionPedidos, workItems } from "@/lib/db/schema";

/**
 * Carrera de dos entregas finales concurrentes de trabajos hermanos: si ninguna bloquea el pedido ANTES de leer a
 * las hermanas, cada transacción ve a la otra como «no entregada» y el pedido nunca se cierra. El pedido se bloquea
 * (SELECT … FOR UPDATE) antes de consultar a las hermanas, así la segunda espera el commit de la primera.
 */
type Sib = { id: string; operationalStatus: string; sector: string };
/** Hermana con los datos que lee la regla única de cierre (cantidad planificada 100 y, si está entregada, una entrega de 100). */
const full = (s: Sib) => ({ parentWorkItemId: null, via: false, progressAt: null, sentToCodificadoAt: null, plannedQuantity: "100", unit: "un.", finishedQty: null, deliverableUnits: null, packagingTotalUnits: null, ...s });
function recordingTx(opts: { pedidoEstado: string; siblings: Sib[] }) {
  const calls: string[] = [];
  const updates: unknown[] = [];
  const events: unknown[] = [];
  const tx = {
    // Entregas finales activas (líneas) de las hermanas `entregado`; sin registros históricos ni regularizaciones (tabla 0103 ausente).
    execute: (() => {
      let n = 0;
      return async () => {
        n += 1;
        if (n === 1) return { rows: opts.siblings.filter((s) => s.operationalStatus === "entregado").map((s) => ({ id: `l-${s.id}`, work_item_id: s.id, at: new Date("2026-10-19T12:00:00Z"), quantity: 100 })) };
        if (n === 2) return { rows: [] };
        return { rows: [{ t: null }] };
      };
    })(),
    select() {
      let table: unknown = null;
      const api = {
        from(t: unknown) {
          table = t;
          calls.push(t === productionPedidos ? "select:pedido" : t === workItems ? "select:hermanas" : "select:?");
          return api;
        },
        where() {
          return api;
        },
        for(mode: string) {
          calls.push(`for:${mode}:${table === productionPedidos ? "pedido" : "otro"}`);
          return api;
        },
        limit() {
          return Promise.resolve(table === productionPedidos ? [{ id: "ped-1", estado: opts.pedidoEstado }] : []);
        },
        then(resolve: (v: unknown) => unknown) {
          return Promise.resolve(resolve(opts.siblings.map(full)));
        },
      };
      return api;
    },
    update() {
      return {
        set(patch: unknown) {
          updates.push(patch);
          return { where: () => Promise.resolve() };
        },
      };
    },
    insert() {
      return {
        values(v: unknown) {
          events.push(v);
          return Promise.resolve();
        },
      };
    },
  };
  return { tx, calls, updates, events };
}

const actor = { email: "p@x.com", sector: "PRODUCCION", displayName: "P" } as never;

describe("closePedidoIfAllDelivered — bloqueo del pedido (carrera entre hermanas)", () => {
  it("1) bloquea el pedido FOR UPDATE ANTES de consultar a las hermanas", async () => {
    const r = recordingTx({
      pedidoEstado: "EN_ENVASADO",
      siblings: [
        { id: "w1", operationalStatus: "entregado", sector: "ENVASADO_MASIVO" },
        { id: "w2", operationalStatus: "entregado", sector: "ENVASADO_MASIVO" },
      ],
    });
    const closed = await closePedidoIfAllDelivered(r.tx as never, { id: "w2", productionPedidoId: "ped-1" }, actor);
    expect(closed).toBe(true);
    expect(r.calls.indexOf("for:update:pedido")).toBeGreaterThan(r.calls.indexOf("select:pedido"));
    expect(r.calls.indexOf("for:update:pedido")).toBeLessThan(r.calls.indexOf("select:hermanas"));
    expect(r.updates).toHaveLength(1);
    expect(r.events).toHaveLength(1);
  });

  it("no cierra mientras falte una hermana, y es monótono si el pedido ya está ENTREGADO", async () => {
    const pending = recordingTx({
      pedidoEstado: "EN_ENVASADO",
      siblings: [
        { id: "w1", operationalStatus: "entregado", sector: "ENVASADO_MASIVO" },
        { id: "w2", operationalStatus: "en_curso", sector: "CODIFICADO" },
      ],
    });
    expect(await closePedidoIfAllDelivered(pending.tx as never, { id: "w1", productionPedidoId: "ped-1" }, actor)).toBe(false);
    expect(pending.updates).toHaveLength(0);

    const already = recordingTx({ pedidoEstado: "ENTREGADO", siblings: [] });
    expect(await closePedidoIfAllDelivered(already.tx as never, { id: "w1", productionPedidoId: "ped-1" }, actor)).toBe(false);
    expect(already.events).toHaveLength(0);
  });

  it("D1: un trabajo `entregado` con entrega PARCIAL (menos de su objetivo) no cierra el pedido (misma regla que el derivado del Portal)", async () => {
    const r = recordingTx({ pedidoEstado: "EN_ENVASADO", siblings: [{ id: "w1", operationalStatus: "entregado", sector: "ENVASADO_MASIVO" }] });
    // la hermana planificó 100 y la entrega registrada es 100 => cierra; con una línea de 40 no.
    const exec = r.tx.execute;
    r.tx.execute = (async (...a: unknown[]) => {
      const out = (await (exec as (...x: unknown[]) => Promise<{ rows: Array<{ quantity?: number }> }>)(...a));
      return { rows: out.rows.map((x) => (x.quantity === 100 ? { ...x, quantity: 40 } : x)) };
    }) as never;
    expect(await closePedidoIfAllDelivered(r.tx as never, { id: "w1", productionPedidoId: "ped-1" }, actor)).toBe(false);
    expect(r.updates).toHaveLength(0);
  });
});
