import { setOrderArchived } from "@/lib/portal/data-service";
import { assertSameOrigin, demoSessionFrom, errorResponse, jsonResponse, readJson, requireSession } from "@/lib/portal/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Archivar / desarchivar un pedido ENTREGADO del cliente de la sesión (el cliente sale SIEMPRE de la sesión, nunca del cuerpo).
 * Solo visual: no cambia el estado productivo, las cantidades, el stock ni genera notificaciones.
 */
export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    if (await demoSessionFrom(request)) return jsonResponse({ ok: false, error: "En la demostración no se puede archivar.", code: "DEMO" }, 403);
    const { session } = await requireSession(request);
    const body = await readJson(request);
    const orderId = typeof body.orderId === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(body.orderId) ? body.orderId : null;
    if (!orderId || typeof body.archived !== "boolean") return jsonResponse({ ok: false, error: "Pedido no válido.", code: "BAD_REQUEST" }, 400);
    const r = await setOrderArchived(session, orderId, body.archived);
    if (!r.ok) {
      return r.reason === "not_found"
        ? jsonResponse({ ok: false, error: "Pedido no encontrado.", code: "NOT_FOUND" }, 404)
        : jsonResponse({ ok: false, error: "Solo se pueden archivar pedidos entregados.", code: "NOT_DELIVERED" }, 409);
    }
    return jsonResponse({ ok: true, archived: r.archived, changed: r.changed });
  } catch (err) {
    return errorResponse(err);
  }
}
