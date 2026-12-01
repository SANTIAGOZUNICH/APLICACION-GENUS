/** Utilidades HTTP de los endpoints del portal: respuestas sin caché, chequeo de origen y sesión por cookie. */
import "server-only";

import { NextResponse } from "next/server";
import { resolvePortalSession, type PortalSession } from "./auth-service";
import { parseDemoCookie, parsePortalCookie } from "./cookies";
import { resolveDemoSession, type DemoSession } from "./demo-service";
import { isAllowedOrigin } from "./security";
import { PortalError } from "./store";

const NO_STORE = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };

export function jsonResponse(body: unknown, status = 200, extraHeaders: Record<string, string> = {}) {
  return NextResponse.json(body, { status, headers: { ...NO_STORE, ...extraHeaders } });
}

/** POST de navegador: exige un Origin del mismo sitio (defensa CSRF adicional a SameSite=Lax). */
export function assertSameOrigin(request: Request): void {
  if (!isAllowedOrigin(request.headers, request.url)) throw new PortalError("Solicitud no permitida.", 403, "BAD_ORIGIN");
}

export async function readJson(request: Request): Promise<Record<string, unknown>> {
  try {
    const text = await request.text();
    if (text.length > 4_000) throw new Error("big");
    const v = JSON.parse(text) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    throw new PortalError("Solicitud inválida.", 400, "BAD_JSON");
  }
}

/**
 * Sesión del cliente (cookie). Un usuario con contraseña TEMPORAL no puede ver ni hacer nada hasta elegir una propia:
 * solo el endpoint de cambio de contraseña pasa `allowPasswordChange`.
 */
export async function requireSession(request: Request, opts: { allowPasswordChange?: boolean } = {}): Promise<{ session: PortalSession; token: string }> {
  const token = parsePortalCookie(request.headers.get("cookie"));
  const session = await resolvePortalSession(token);
  if (!token || !session) throw new PortalError("Tu sesión venció. Ingresá de nuevo.", 401, "NO_SESSION");
  if (session.mustChangePassword && !opts.allowPasswordChange) throw new PortalError("Tenés que elegir una contraseña nueva antes de continuar.", 403, "PASSWORD_CHANGE_REQUIRED");
  return { session, token };
}

/** Sesión de demostración (cookie propia). Si existe una vigente, tiene prioridad sobre la de un cliente real en ESTE navegador. */
export async function demoSessionFrom(request: Request): Promise<{ demo: DemoSession; token: string } | null> {
  const token = parseDemoCookie(request.headers.get("cookie"));
  if (!token) return null;
  const demo = await resolveDemoSession(token);
  return demo ? { demo, token } : null;
}

/** Convierte cualquier error en una respuesta segura (sin detalles internos). */
export function errorResponse(err: unknown) {
  if (err instanceof PortalError) return jsonResponse({ ok: false, error: err.message, code: err.code }, err.status);
  console.error("[portal] error inesperado", err);
  return jsonResponse({ ok: false, error: "No pudimos completar la operación. Probá de nuevo en unos minutos.", code: "INTERNAL" }, 500);
}

/** Mecanismos de ingreso eliminados (correo + código, código de cliente, enlace seguro): 410 uniforme, sin leer el cuerpo ni enviar nada. */
export function goneResponse() {
  return jsonResponse({ ok: false, error: "Este método de ingreso ya no está disponible. Ingresá con tu usuario y contraseña.", code: "GONE" }, 410);
}
