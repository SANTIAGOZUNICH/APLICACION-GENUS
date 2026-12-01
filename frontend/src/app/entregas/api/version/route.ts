import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Commit desplegado (solo el SHA, sin secretos ni datos). Público a propósito: lo consulta la app del Portal (que no tiene la sesión
 * de GENUS OS) para detectar que el servidor ya tiene una versión más nueva que el bundle que corre en la pestaña/PWA y actualizarse
 * sola. Nunca se cachea.
 */
export function GET() {
  const build = (process.env.VERCEL_GIT_COMMIT_SHA ?? process.env.NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA ?? "").trim();
  return NextResponse.json({ build }, { headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}
