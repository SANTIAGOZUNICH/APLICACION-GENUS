import { NextResponse } from "next/server";
import { withPortalPush } from "@/lib/portal/push/push-trigger";
import { resolveOrdersActor } from "@/lib/orders/actor";
import { ordersErrorResponse } from "@/lib/orders/http";
import { OrdersValidationError } from "@/lib/orders/types";
import { correctClientDelivery, listClientDeliveries, registerClientDelivery, voidClientDelivery } from "@/lib/production-pedidos/client-deliveries";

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
    const body = (await request.json()) as { quantity?: number; deliveredAt?: string; note?: string; lot?: string; confirmExcess?: boolean; idempotencyKey?: string };
    if (!String(body.idempotencyKey ?? "").trim()) throw new OrdersValidationError("Falta la clave de idempotencia de la operación: actualizá la pantalla e intentá de nuevo.");
    const out = await registerClientDelivery(actor, { pedidoId: id, quantity: Number(body.quantity), deliveredAt: String(body.deliveredAt ?? ""), note: body.note, lot: body.lot, confirmExcess: body.confirmExcess === true, idempotencyKey: body.idempotencyKey });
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

/** Corrección autorizada de un parcial: anula el vigente y crea su reemplazo con el mismo número (Producción/Administración/Dirección). */
async function handlePatch(request: Request, ctx: Ctx) {
  try {
    const actor = await resolveOrdersActor(request);
    await ctx.params;
    const body = (await request.json()) as { deliveryId?: string; quantity?: number; deliveredAt?: string; reason?: string; lot?: string; confirmExcess?: boolean; idempotencyKey?: string };
    if (!String(body.idempotencyKey ?? "").trim()) throw new OrdersValidationError("Falta la clave de idempotencia de la operación: actualizá la pantalla e intentá de nuevo.");
    const out = await correctClientDelivery(actor, { deliveryId: String(body.deliveryId ?? ""), quantity: Number(body.quantity), deliveredAt: String(body.deliveredAt ?? ""), reason: String(body.reason ?? ""), lot: body.lot, confirmExcess: body.confirmExcess === true, idempotencyKey: String(body.idempotencyKey) });
    return NextResponse.json(out, { status: out.duplicate ? 200 : 201 });
  } catch (err) {
    return ordersErrorResponse(err);
  }
}

/** Tras confirmar la operación se dispara (en segundo plano) la detección de avisos del Portal (solo transiciones reales). */
export const POST = withPortalPush(handlePost, { idParam: "pedido" });
export const PATCH = withPortalPush(handlePatch, { idParam: "pedido" });
export const DELETE = handleDelete;
