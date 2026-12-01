import { NextResponse } from "next/server";
import { resolveOrdersActor } from "@/lib/orders/actor";
import { ordersErrorResponse } from "@/lib/orders/http";
import { ignoreFinding, listOpenFindings } from "@/lib/circuito-integridad/runner";
import { canManagePortal } from "@/lib/portal/portal-access";
import { requireDb } from "@/lib/portal/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "private, no-store" };
const FORBIDDEN = "Solo Administración, Producción y Dirección ven las inconsistencias del circuito.";

/**
 * Hallazgos del detector de integridad (solo lectura) — Administración, Producción y Dirección (sesión de GENUS OS).
 * `?status=ABIERTO|RESUELTO|IGNORADO` (por defecto ABIERTO), `?limit=` (máx. 500). Incluye la última corrida (latido del cron).
 */
export async function GET(request: Request) {
  try {
    const actor = await resolveOrdersActor(request);
    if (!canManagePortal(actor.sector)) return NextResponse.json({ error: FORBIDDEN }, { status: 403, headers: NO_STORE });
    const url = new URL(request.url);
    const data = await listOpenFindings(requireDb(), { status: url.searchParams.get("status") ?? undefined, limit: Number(url.searchParams.get("limit")) || undefined });
    return NextResponse.json(data, { headers: NO_STORE });
  } catch (err) {
    return ordersErrorResponse(err);
  }
}

/** `{ id, reason }`: deja de mostrar un hallazgo (p. ej. merma aceptada). Queda IGNORADO con motivo y el detector no lo reabre. */
export async function POST(request: Request) {
  try {
    const actor = await resolveOrdersActor(request);
    if (!canManagePortal(actor.sector)) return NextResponse.json({ error: FORBIDDEN }, { status: 403, headers: NO_STORE });
    const body = (await request.json().catch(() => ({}))) as { id?: unknown; reason?: unknown };
    const id = typeof body.id === "string" ? body.id : "";
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (!/^[0-9a-f-]{36}$/i.test(id)) return NextResponse.json({ error: "Falta el id del hallazgo." }, { status: 400, headers: NO_STORE });
    if (reason.length < 5) return NextResponse.json({ error: "Indicá el motivo (mínimo 5 caracteres)." }, { status: 400, headers: NO_STORE });
    const ok = await ignoreFinding(requireDb(), id, actor.email, reason.slice(0, 500));
    return NextResponse.json({ ok }, { status: ok ? 200 : 404, headers: NO_STORE });
  } catch (err) {
    return ordersErrorResponse(err);
  }
}
