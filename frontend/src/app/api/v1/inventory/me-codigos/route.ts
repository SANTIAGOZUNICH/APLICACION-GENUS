import { NextResponse } from "next/server";
import { ensureInventoryPersistenceReady, inventoryErrorResponse, resolveInventoryActor } from "@/lib/inventory/http";
import { InventoryForbiddenError } from "@/lib/inventory/inventory-service";
import { memoryInventoryRepo } from "@/lib/inventory/get-inventory-service";
import { hydrateInventoryFromNeon } from "@/lib/inventory/neon-persist";
import { canViewMeInventarioScreen, canWriteOaMeSalida } from "@/lib/inventory/rbac";
import type { MeCodigoOption } from "@/lib/inventory/me-codigo-suggest";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Materiales ME activos (código, descripción breve, cliente y stock) para el selector de código de las OA. Solo lectura. */
export async function GET(request: Request) {
  try {
    const blocked = ensureInventoryPersistenceReady();
    if (blocked) return blocked;
    const actor = await resolveInventoryActor(request);
    if (!actor.isSuperadmin && !canWriteOaMeSalida(actor.sector) && !canViewMeInventarioScreen(actor.sector, actor.isSuperadmin)) {
      throw new InventoryForbiddenError(`Sector ${actor.sector} no puede consultar códigos ME.`);
    }
    await hydrateInventoryFromNeon(memoryInventoryRepo, { force: true });
    const data: MeCodigoOption[] = memoryInventoryRepo
      .listMeMaterials()
      .filter((m) => !m.archived && m.codigo.trim())
      .map((m) => ({ id: m.id, codigo: m.codigo, descripcion: m.descripcion, cliente: m.cliente, stockActual: m.stockActual, unidad: m.unidad }));
    return NextResponse.json({ data });
  } catch (err) {
    return inventoryErrorResponse(err);
  }
}
