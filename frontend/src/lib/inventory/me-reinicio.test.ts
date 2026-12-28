import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db/client", () => ({ getDb: () => ({}), isDatabaseConfigured: () => false }));

describe("reinicio de Inventario ME", () => {
  it("el SQL embebido es idéntico al de la migración 0109 y es un no-op fuera de Production", async () => {
    const mod = await import("./me-reinicio");
    const file = readFileSync("drizzle/0109_me_reinicio_inventario.sql", "utf8").split("--> statement-breakpoint").map((s) => s.split("\n").filter((l) => !l.startsWith("--")).join("\n").trim());
    expect([...mod.ME_REINICIO_STATEMENTS]).toEqual(file);
    expect(mod.ME_REINICIO_ID).toBe("me-reinicio-20261228");
    await expect(mod.ensureMeReinicio()).resolves.toBeUndefined();
  });
});
