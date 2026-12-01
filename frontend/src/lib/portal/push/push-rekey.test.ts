import { describe, expect, it } from "vitest";
import { planOrderRekeys } from "./push-rekey";
import type { OrderSnapshot } from "./push-rules";

const snap = (orderKey: string, orderRef: string): OrderSnapshot => ({ orderKey, orderRef, opaqueId: "x", statusId: 3, cancelled: false, todoListo: false }) as OrderSnapshot;

describe("planOrderRekeys (D11)", () => {
  it("renombre 1:1 hereda el rango", () => {
    expect(planOrderRekeys([snap("op:2", "2")], [{ orderKey: "op:1", lastRank: 4 }])).toEqual([{ fromKey: "op:1", toKey: "op:2", toRef: "2", lastRank: 4 }]);
  });
  it("sin cambios: nada", () => {
    expect(planOrderRekeys([snap("op:1", "1")], [{ orderKey: "op:1", lastRank: 4 }])).toEqual([]);
  });
  it("ambiguo (2 nuevos o 2 huérfanos): nada", () => {
    expect(planOrderRekeys([snap("op:2", "2"), snap("op:3", "3")], [{ orderKey: "op:1", lastRank: 4 }])).toEqual([]);
    expect(planOrderRekeys([snap("op:3", "3")], [{ orderKey: "op:1", lastRank: 4 }, { orderKey: "op:2", lastRank: 2 }])).toEqual([]);
  });
  it("pedido nuevo sin huérfano: sigue avisando", () => {
    expect(planOrderRekeys([snap("op:1", "1"), snap("op:2", "2")], [{ orderKey: "op:1", lastRank: 4 }])).toEqual([]);
  });
});
