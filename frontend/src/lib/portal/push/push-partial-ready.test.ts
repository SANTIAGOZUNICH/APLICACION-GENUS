import { describe, expect, it } from "vitest";
import { detectPartialReady, type PartialReadyProduct } from "./push-rules";

const product = (over: Partial<PartialReadyProduct> = {}): PartialReadyProduct => ({
  orderKey: "op:1", orderRef: "OP-1", orderOpaqueId: "o1", productId: "p1", name: "Serum", available: 2500, orderComplete: false,
  availabilityHistory: [{ at: "2027-01-10T10:00:00Z", quantity: 2500 }], ...over,
});
const none = new Map<string, number>();

describe("aviso de parcial listo para retirar", () => {
  it("2.500 listas: avisa esa cantidad con el texto acordado", () => {
    const [e] = detectPartialReady([product()], none, null);
    expect(e).toMatchObject({ title: "¡Tu pedido tiene una entrega parcial lista!", body: "Ya podés retirar 2.500 unidades de Serum.", productKey: "p1#2500" });
  });
  it("solo la cantidad NUEVA cuando se completan otras 1.500; sin duplicar ante reintentos", () => {
    const more = product({ available: 4000, availabilityHistory: [{ at: "2027-01-10T10:00:00Z", quantity: 2500 }, { at: "2027-01-11T10:00:00Z", quantity: 1500 }] });
    expect(detectPartialReady([more], new Map([["p1", 2500]]), null)[0]!.body).toBe("Ya podés retirar 1.500 unidades de Serum.");
    expect(detectPartialReady([more], new Map([["p1", 4000]]), null)).toEqual([]);
  });
  it("lo que ya estaba listo al habilitar el piloto no se avisa retroactivamente", () => {
    expect(detectPartialReady([product()], none, "2027-01-10T12:00:00Z")).toEqual([]);
  });
  it("corrección a la baja o retiro del cliente no vuelven a avisar; pedido completo lo cubre «LISTO»", () => {
    expect(detectPartialReady([product({ available: 500, availabilityHistory: [{ at: "2027-01-10T10:00:00Z", quantity: 2000 }] })], new Map([["p1", 2500]]), null)).toEqual([]);
    expect(detectPartialReady([product({ orderComplete: true })], none, null)).toEqual([]);
    expect(detectPartialReady([product({ available: 0 })], none, null)).toEqual([]);
  });
  it("al desplegar la función no avisa lo que ya estaba listo de antes", () => {
    expect(detectPartialReady([product({ availabilityHistory: [{ at: "2026-11-10T10:00:00Z", quantity: 2500 }] })], none, "2026-11-01T00:00:00Z")).toEqual([]);
  });
});
