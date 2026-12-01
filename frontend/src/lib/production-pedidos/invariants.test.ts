import { describe, expect, it } from "vitest";
import { checkManualClosure, checkQuantityChange, clientDeliveryConflictMessage, closureConfirmationProblem, producedCoversClientDeliveries } from "./invariants";

describe("invariantes de cantidades (Bloque C)", () => {
  it("I1: producido cubre lo entregado al cliente", () => {
    expect(producedCoversClientDeliveries(500, 500)).toBe(true);
    expect(producedCoversClientDeliveries(200, 300)).toBe(false);
    expect(clientDeliveryConflictMessage(500, 300)).toBeNull();
    expect(clientDeliveryConflictMessage(0, 300)).toMatch(/Anulá primero la entrega al cliente/);
  });
  it("I2: bajar q bajo lo producido o entregado exige override; subir o igualar no", () => {
    expect(checkQuantityChange({ oldQ: 500, newQ: 600, produced: 500, clientDelivered: 0 }).ok).toBe(true);
    expect(checkQuantityChange({ oldQ: 500, newQ: 500, produced: 500, clientDelivered: 0 }).ok).toBe(true);
    expect(checkQuantityChange({ oldQ: 500, newQ: 400, produced: 300, clientDelivered: 0 }).ok).toBe(true);
    const r = checkQuantityChange({ oldQ: 500, newQ: 250, produced: 300, clientDelivered: 0 });
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.floor).toBe(300);
    const d = checkQuantityChange({ oldQ: 500, newQ: 100, produced: 0, clientDelivered: 200 });
    expect(d.ok === false && d.message).toMatch(/se entregaron/);
    expect(checkQuantityChange({ oldQ: 500, newQ: null, produced: 300, clientDelivered: 0 }).ok).toBe(true);
  });
  it("I3: cierre con faltante exige confirmación y motivo", () => {
    expect(checkManualClosure({ requested: 500, produced: 500 }).shortfall).toBe(false);
    expect(checkManualClosure({ requested: null, produced: 0 }).shortfall).toBe(false);
    const c = checkManualClosure({ requested: 5000, produced: 2640 });
    expect(c.shortfall && c.missing).toBe(2360);
    expect(closureConfirmationProblem(c, { confirm: false, reason: "" })).toMatch(/ADVERTENCIA/);
    expect(closureConfirmationProblem(c, { confirm: true, reason: " " })).toMatch(/motivo/);
    expect(closureConfirmationProblem(c, { confirm: true, reason: "merma" })).toBeNull();
    expect(closureConfirmationProblem(checkManualClosure({ requested: 10, produced: 10 }), { confirm: false, reason: "" })).toBeNull();
  });
});
