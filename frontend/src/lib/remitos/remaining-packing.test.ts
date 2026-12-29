import { describe, expect, it } from "vitest";
import { remainingPacking } from "./delivery-boxes-input";
import { lineTotalCajas, lineTotalUnitsFromCajas } from "./line-qty";
import { remitoSlotsWithLoose } from "./packing-math";

const base = [{ cajas: 10, unidadesPorCaja: 48 }, { cajas: 1, unidadesPorCaja: 20 }];

describe("saldo de cajas después de remitir una parte", () => {
  it("resta exactamente las cajas que salieron", () => {
    expect(remainingPacking(503, base, [{ units: 192, groups: [{ cajas: 4, unidadesPorCaja: 48 }] }])).toEqual([{ cajas: 6, unidadesPorCaja: 48 }, { cajas: 1, unidadesPorCaja: 20 }]);
  });
  it("si no se sabe qué salió (sin cajas, caja inexistente o más sueltas que las que había) no inventa", () => {
    expect(remainingPacking(503, base, [{ units: 100, groups: [] }])).toEqual([]);
    expect(remainingPacking(503, base, [{ units: 100, groups: [{ cajas: 1, unidadesPorCaja: 100 }] }])).toEqual([]);
  });
});

describe("unidades sueltas en el renglón del remito", () => {
  it("suman al total y no cuentan como caja", () => {
    const line = remitoSlotsWithLoose(base, 503);
    expect(lineTotalUnitsFromCajas(line)).toBe(503);
    expect(lineTotalCajas(line)).toBe(11);
  });
  it("sin cajas informadas no se agrega nada", () => {
    expect(remitoSlotsWithLoose([], 500).extraCajas).toEqual([]);
  });
});
