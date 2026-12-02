import { NextResponse } from "next/server";
import { resolveOrdersActor } from "@/lib/orders/actor";
import { ordersErrorResponse } from "@/lib/orders/http";
import { getProductionPedidosService } from "@/lib/production-pedidos/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * PEDIDOS — SOLO LECTURA para todos los sectores internos: número, cliente, producto, solicitado, estado real, fechas, cantidades productivas,
 * trabajos y parciales. No define POST/PATCH/DELETE (405): las escrituras de Pedidos siguen en `/api/v1/production-pedidos*` y exigen Producción.
 * La identidad sale SIEMPRE de la sesión; el Portal de Clientes no usa esta ruta.
 */
export async function GET(request: Request) {
  try {
    const actor = await resolveOrdersActor(request);
    const result = await getProductionPedidosService().listReadOnly({ email: actor.email, sector: actor.sector, roleId: actor.roleId });
    return NextResponse.json({ items: result.items, schemaPending: result.schemaPending }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return ordersErrorResponse(err);
  }
}
