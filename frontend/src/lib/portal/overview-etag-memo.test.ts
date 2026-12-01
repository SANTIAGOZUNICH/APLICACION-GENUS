import { describe, expect, it } from "vitest";
import { OverviewEtagMemo } from "./overview-etag-memo";

describe("OverviewEtagMemo (atajo del 304)", () => {
  const t0 = 1_000_000;
  it("304 solo con mismo ETag + misma firma + mismo día + dentro del tope", () => {
    const m = new OverviewEtagMemo(30_000);
    m.remember("c1", '"a"', "sig1", "2026-01-01", t0);
    expect(m.canShortCircuit("c1", '"a"', "sig1", "2026-01-01", t0 + 5000)).toBe(true);
    expect(m.canShortCircuit("c1", '"b"', "sig1", "2026-01-01", t0 + 5000)).toBe(false);
    expect(m.canShortCircuit("c1", '"a"', "sig2", "2026-01-01", t0 + 5000)).toBe(false);
    expect(m.canShortCircuit("c1", '"a"', "sig1", "2026-01-02", t0 + 5000)).toBe(false);
    expect(m.canShortCircuit("c1", '"a"', "sig1", "2026-01-01", t0 + 30_000)).toBe(false);
    expect(m.canShortCircuit("c2", '"a"', "sig1", "2026-01-01", t0)).toBe(false);
    expect(m.canShortCircuit("c1", null, "sig1", "2026-01-01", t0)).toBe(false);
    expect(m.canShortCircuit("c1", '"a"', null, "2026-01-01", t0)).toBe(false);
  });
  it("sin firma no recuerda (se calcula todo)", () => {
    const m = new OverviewEtagMemo();
    m.remember("c1", '"a"', "s", "d", t0);
    m.remember("c1", '"a"', null, "d", t0);
    expect(m.size).toBe(0);
  });
});
