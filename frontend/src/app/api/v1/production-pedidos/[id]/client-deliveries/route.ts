import { NextResponse } from "next/server";
import { withPortalPush } from "@/lib/portal/push/push-trigger";
import { resolveOrdersActor } from "@/lib/orders/actor";
import { ordersErrorResponse } from "@/lib/orders/http";
import { OrdersValidationError } from "@/lib/orders/types";
import { listClientDeliveries, registerClientDelivery, voidClientDelivery } from "@/lib/production-pedidos/client-deliveries";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(request: Request, ctx: Ctx) {
  try {
    const actor = await resolveOrdersActor(request);
    const { id } = await ctx.params;
    return NextResponse.json(await listClientDeliveries(actor, id));
  } catch (err) {
    return ordersErrorResponse(err);
  }
}

async function handlePost(request: Request, ctx: Ctx) {
  try {
    const actor = await resolveOrdersActor(request);
    const { id } = await ctx.params;
    const body = (await request.json()) as { quantity?: number; deliveredAt?: string; note?: string; idempotencyKey?: string };
    if (!String(body.idempotencyKey ?? "").trim()) throw new OrdersValidationError("Falta la clave de idempotencia de la operación: actualizá la pantalla e intentá de nuevo.");
    const out = await registerClientDelivery(actor, { pedidoId: id, quantity: Number(body.quantity), deliveredAt: String(body.deliveredAt ?? ""), note: body.note, idempotencyKey: body.idempotencyKey });
    return NextResponse.json(out, { status: out.duplicate ? 200 : 201 });
  } catch (err) {
    return ordersErrorResponse(err);
  }
}

async function handleDelete(request: Request) {
  try {
    const actor = await resolveOrdersActor(request);
    const body = (await request.json()) as { deliveryId?: string; reason?: string; idempotencyKey?: string };
    if (!String(body.idempotencyKey ?? "").trim()) throw new OrdersValidationError("Falta la clave de idempotencia de la operación: actualizá la pantalla e intentá de nuevo.");
    return NextResponse.json({ record: await voidClientDelivery(actor, String(body.deliveryId ?? ""), String(body.reason ?? ""), String(body.idempotencyKey)) });
  } catch (err) {
    return ordersErrorResponse(err);
  }
}

/** Tras confirmar la operación se dispara (en segundo plano) la detección de avisos del Portal (solo transiciones reales). */
export const POST = withPortalPush(handlePost, { idParam: "pedido" });
export const DELETE = handleDelete;
