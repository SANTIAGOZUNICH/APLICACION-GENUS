import { NextResponse } from "next/server";
import { resolveOrdersActor } from "@/lib/orders/actor";
import { ordersErrorResponse } from "@/lib/orders/http";
import { registerProductionAdjustment, reopenPedido, voidProductionAdjustment } from "@/lib/production-pedidos/client-deliveries";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/**
 * Reabrir un pedido cerrado por error y regularizar producción terminada. A propósito SIN `withPortalPush`: no dispara detección ni avisos
 * (nada retroactivo; el estado ya notificado nunca baja ni se reenvía).
 */
export async function POST(request: Request, ctx: Ctx) {
  try {
    const actor = await resolveOrdersActor(request);
    const { id } = await ctx.params;
    const body = (await request.json()) as { action?: string; reason?: string; quantity?: number; adjustedAt?: string; idempotencyKey?: string; allowOverRequested?: boolean };
    if (body.action === "reopen") return NextResponse.json(await reopenPedido(actor, { pedidoId: id, reason: String(body.reason ?? "") }));
    if (body.action === "adjust") {
      const out = await registerProductionAdjustment(actor, { pedidoId: id, quantity: Number(body.quantity), reason: String(body.reason ?? ""), adjustedAt: body.adjustedAt, idempotencyKey: body.idempotencyKey, allowOverRequested: body.allowOverRequested === true });
      return NextResponse.json(out, { status: out.duplicate ? 200 : 201 });
    }
    return NextResponse.json({ error: "Acción inválida." }, { status: 400 });
  } catch (err) {
    return ordersErrorResponse(err);
  }
}

export async function DELETE(request: Request) {
  try {
    const actor = await resolveOrdersActor(request);
    const body = (await request.json()) as { adjustmentId?: string; reason?: string };
    return NextResponse.json({ record: await voidProductionAdjustment(actor, String(body.adjustmentId ?? ""), String(body.reason ?? "")) });
  } catch (err) {
    return ordersErrorResponse(err);
  }
}
