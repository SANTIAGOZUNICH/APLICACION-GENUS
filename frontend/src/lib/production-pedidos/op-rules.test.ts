import { describe, expect, it } from "vitest";
import { findOpClientConflict, unrelatedClientNames } from "./op-rules";

describe("un OP pertenece a un solo cliente", () => {
  it("nombres: PIELLE vs THELMA Y LOUISE = distintos; variantes del mismo cliente = no", () => {
    expect(unrelatedClientNames("PIELLE", "THELMA Y LOUISE")).toBe(true);
    expect(unrelatedClientNames("PIELLE", "Pielle S.A.")).toBe(false);
    expect(unrelatedClientNames("", "THELMA")).toBe(false);
  });
  it("conflicto: mismo OP en otro cliente; sin conflicto en el mismo cliente (otra línea) o con el mismo cliente del Portal", () => {
    const thelma = { id: "t", cliente: "THELMA Y LOUISE", portalClientId: "c-thelma" };
    expect(findOpClientConflict({ cliente: "PIELLE", portalClientId: "c-pielle" }, [thelma])).toBe(thelma);
    expect(findOpClientConflict({ cliente: "PIELLE" }, [thelma])).toBe(thelma);
    expect(findOpClientConflict({ cliente: "Thelma y Louise SRL" }, [thelma])).toBeNull();
    expect(findOpClientConflict({ cliente: "otro texto", portalClientId: "c-thelma" }, [thelma])).toBeNull();
    expect(findOpClientConflict({ cliente: "PIELLE" }, [])).toBeNull();
  });
});
