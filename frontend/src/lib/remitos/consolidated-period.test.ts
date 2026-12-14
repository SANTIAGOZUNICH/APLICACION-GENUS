import { describe, expect, it } from "vitest";
import { ageInDays, splitByPeriod, summarizeClients } from "./consolidated-period";

const today = "2031-07-31";
const items = [
  { client: "X", deliveryDate: "2031-07-20", quantity: 1 },
  { client: "X", deliveryDate: "2031-07-06", quantity: 2 },
  { client: "X", deliveryDate: "2031-07-05", quantity: 3 },
  { client: "y", deliveryDate: "2031-07-30", quantity: 4 },
];

describe("período del remito consolidado", () => {
  it("cuenta días corridos desde que la mercadería quedó disponible", () => {
    expect(ageInDays("2031-07-06", today)).toBe(25);
    expect(ageInDays("2031-08-05", today)).toBe(0);
  });
  it("25 días por defecto: lo más antiguo se separa para avisar, nunca se pierde", () => {
    const s = splitByPeriod(items, 25, today);
    expect(s.inPeriod.map((i) => i.quantity)).toEqual([1, 2, 4]);
    expect(s.older.map((i) => i.quantity)).toEqual([3]);
  });
  it("20/30 días y «todas»", () => {
    expect(splitByPeriod(items, 20, today).older).toHaveLength(2);
    expect(splitByPeriod(items, 30, today).older).toHaveLength(0);
    expect(splitByPeriod(items, "all", today).inPeriod).toHaveLength(4);
  });
  it("resume clientes con su entrega más antigua", () => {
    expect(summarizeClients(items)).toEqual([
      { client: "X", lines: 3, units: 6, oldestDate: "2031-07-05" },
      { client: "y", lines: 1, units: 4, oldestDate: "2031-07-30" },
    ]);
  });
});
