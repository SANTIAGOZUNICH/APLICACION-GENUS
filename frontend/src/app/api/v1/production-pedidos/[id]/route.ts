import { withPortalPush } from "@/lib/portal/push/push-trigger";
import { NextResponse } from "next/server";
import { resolveOrdersActor } from "@/lib/orders/actor";
import { ordersErrorResponse } from "@/lib/orders/http";
import { isSuperadminEmail } from "@/lib/auth/superadmin";
import { OrdersForbiddenError, OrdersValidationError } from "@/lib/orders/types";
import { getProductionPedidosService } from "@/lib/production-pedidos/service";
import { canAccessProductionPedidos, type ProductionPedidoUpdateInput } from "@/lib/production-pedidos/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

async function handlePatch(request: Request, ctx: Ctx) {
  try {
    const actor = await resolveOrdersActor(request);
    const { id } = await ctx.params;
    // Permiso ANTES que cualquier validación del cuerpo: un sector sin edición recibe 403, no un error de formato.
    if (!canAccessProductionPedidos({ email: actor.email, sector: actor.sector, roleId: actor.roleId, isSuperadmin: isSuperadminEmail(actor.email) })) throw new OrdersForbiddenError("Solo PRODUCCIÓN puede acceder a Pedidos.");
    const body = (await request.json()) as ProductionPedidoUpdateInput;
    if (!String(body.expectedVersion ?? "").trim()) throw new OrdersValidationError("Falta la versión del pedido que estás editando: recargá el pedido e intentá de nuevo.");
    const item = await getProductionPedidosService().update(
      { email: actor.email, sector: actor.sector, roleId: actor.roleId },
      id,
      body
    );
    return NextResponse.json({ item });
  } catch (err) {
    return ordersErrorResponse(err);
  }
}

async function handleDelete(request: Request, ctx: Ctx) {
  try {
    const actor = await resolveOrdersActor(request);
    const { id } = await ctx.params;
    const body = (await request.json().catch(() => ({}))) as { reason?: string };
    const item = await getProductionPedidosService().remove(
      { email: actor.email, sector: actor.sector, roleId: actor.roleId },
      id,
      String(body.reason ?? "")
    );
    return NextResponse.json({ item });
  } catch (err) {
    return ordersErrorResponse(err);
  }
}

/** Tras confirmar la operación se dispara (en segundo plano, sin afectarla) la detección de avisos del Portal de Clientes. */
export const PATCH = withPortalPush(handlePatch, { idParam: "pedido" });

/** Tras confirmar la operación se dispara (en segundo plano, sin afectarla) la detección de avisos del Portal de Clientes. */
export const DELETE = withPortalPush(handleDelete, { idParam: "pedido" });
