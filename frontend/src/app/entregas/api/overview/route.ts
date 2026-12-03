import { toClientPayload } from "@/lib/portal/overview";
import { loadPortalOverview, listNotifications, visibleIdsOf, listArchivedOrderIds, portalDataSignature } from "@/lib/portal/data-service";
import { OverviewEtagMemo } from "@/lib/portal/overview-etag-memo";
import { PORTAL_TIMEZONE } from "@/lib/portal/business-days";
import { demoPayload } from "@/lib/portal/demo-service";
import { demoSessionFrom, errorResponse, jsonResponse, requireSession } from "@/lib/portal/http";
import { sha256 } from "@/lib/portal/security";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Seguimiento en tiempo real: la página consulta esta ruta cada pocos segundos con `If-None-Match`. La firma (ETag) es un hash de
 * lo que ESE cliente ve; si no cambió responde 304 sin cuerpo (consulta liviana). Siempre `private, no-store`: la firma nunca la
 * comparte un caché intermedio entre clientes.
 */
const memo = new OverviewEtagMemo();
const dayKey = (now: number) => new Date(now).toLocaleDateString("en-CA", { timeZone: PORTAL_TIMEZONE });
const NOT_MODIFIED = (etag: string) => new Response(null, { status: 304, headers: { ETag: etag, "Cache-Control": "private, no-store" } });

function respond(request: Request, body: unknown, remember?: { clientId: string; signature: string | null }) {
  const etag = `"${sha256(JSON.stringify(body)).slice(0, 32)}"`;
  if (remember) memo.remember(remember.clientId, etag, remember.signature, dayKey(Date.now()), Date.now());
  if (request.headers.get("if-none-match") === etag) {
    return new Response(null, { status: 304, headers: { ETag: etag, "Cache-Control": "private, no-store" } });
  }
  return jsonResponse(body, 200, { ETag: etag });
}

/** Todo lo que ve el cliente, calculado SIEMPRE en el servidor para el cliente de la sesión (nunca por parámetro). */
export async function GET(request: Request) {
  try {
    // Sesión de demostración: datos ficticios generados en memoria, sin tocar GENUS OS.
    const d = await demoSessionFrom(request);
    if (d) return respond(request, { ok: true, ...(await demoPayload(d.demo)) });
    const { session } = await requireSession(request);
    // Atajo: firma barata (1 consulta compartida) ANTES de calcular. Si el cliente ya tiene el último ETag y nada cambió ⇒ 304 sin calcular.
    // La firma se lee antes del cálculo: si algo cambia mientras se calcula, el próximo poll ve otra firma y recalcula.
    const signature = await portalDataSignature();
    const inm = request.headers.get("if-none-match");
    if (inm && memo.canShortCircuit(session.clientId, inm, signature, dayKey(Date.now()), Date.now())) return NOT_MODIFIED(inm);
    const { overview } = await loadPortalOverview(session.clientId);
    const notifications = await listNotifications(session.clientId, 30, visibleIdsOf(overview));
    const archivedOrderIds = await listArchivedOrderIds(session.clientId);
    return respond(request, { ok: true, client: { name: session.clientName, code: session.publicCode }, ...toClientPayload(overview), notifications, archivedOrderIds }, { clientId: session.clientId, signature });
  } catch (err) {
    return errorResponse(err);
  }
}
