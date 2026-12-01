import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { hashPassword, verifyPassword } from "@/lib/auth/password";
import { PORTAL_REMEMBER_TTL_SECONDS, PORTAL_SESSION_TTL_SECONDS } from "./config";
import { buildPortalCookie, clearPortalCookie } from "./cookies";
import { PASSWORD_LOGIN_LIMITS } from "./user-rules";
import { GET as gGet, POST as gPost } from "@/app/entregas/api/auth/request/route";
import { GET as vGet, POST as vPost } from "@/app/entregas/api/auth/verify/route";
import { GET as lGet, POST as lPost } from "@/app/entregas/api/auth/link/route";

describe("mecanismos antiguos del portal: ELIMINADOS (410, sin tocar base ni enviar correos)", () => {
  it.each([
    ["request", gPost, gGet],
    ["verify", vPost, vGet],
    ["link", lPost, lGet],
  ])("auth/%s responde 410 uniforme por POST y GET", async (_n, post, get) => {
    for (const h of [post, get]) {
      const res = await h();
      expect(res.status).toBe(410);
      const body = (await res.json()) as { ok: boolean; code: string; error: string };
      expect(body).toMatchObject({ ok: false, code: "GONE" });
      expect(body.error).toContain("usuario y contraseña");
    }
  });
  it("la pantalla de ingreso no ofrece correo, código de cliente ni código temporal", () => {
    const src = readFileSync(path.join(process.cwd(), "src/features/portal/login-form.tsx"), "utf8");
    for (const bad of ["Correo autorizado", "Código de cliente", "Código por correo", "auth/request", "auth/verify", "one-time-code", "type=\"email\""]) expect(src).not.toContain(bad);
    expect(src).toContain("Comunicate con Laboratorio Genus para restablecerla");
    expect(src).toContain("Mantener sesión iniciada");
  });
});

describe("«mantener sesión iniciada»", () => {
  it("sin marcar: 12 h; marcada: 30 días, mucho más larga", () => {
    expect(PORTAL_SESSION_TTL_SECONDS).toBe(12 * 3600);
    expect(PORTAL_REMEMBER_TTL_SECONDS).toBe(30 * 24 * 3600);
    expect(buildPortalCookie("t".repeat(43))).toContain(`Max-Age=${PORTAL_SESSION_TTL_SECONDS}`);
    expect(buildPortalCookie("t".repeat(43), PORTAL_REMEMBER_TTL_SECONDS)).toContain(`Max-Age=${PORTAL_REMEMBER_TTL_SECONDS}`);
  });
  it("la cookie es HttpOnly, SameSite=Lax y acotada a /entregas; cerrar sesión la borra", () => {
    const c = buildPortalCookie("t".repeat(43), PORTAL_REMEMBER_TTL_SECONDS);
    expect(c).toMatch(/HttpOnly/);
    expect(c).toMatch(/SameSite=Lax/);
    expect(c).toMatch(/Path=\/entregas/);
    expect(c).not.toMatch(/Domain=/);
    expect(clearPortalCookie()).toContain("Max-Age=0");
  });
});

describe("contraseñas y límites", () => {
  it("el hash no contiene la contraseña y verifica solo la correcta", async () => {
    const h = await hashPassword("Clave-Segura-2026");
    expect(h).not.toContain("Clave-Segura");
    expect(h).toMatch(/^\$2[aby]\$/);
    expect(await verifyPassword("Clave-Segura-2026", h)).toBe(true);
    expect(await verifyPassword("clave-segura-2026", h)).toBe(false);
  });
  it("el ingreso mantiene límites por IP y por usuario", () => {
    expect(PASSWORD_LOGIN_LIMITS.ip.max).toBeGreaterThan(0);
    expect(PASSWORD_LOGIN_LIMITS.username.max).toBeLessThan(PASSWORD_LOGIN_LIMITS.ip.max);
  });
});
