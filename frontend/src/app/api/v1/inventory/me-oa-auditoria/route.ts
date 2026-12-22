import { NextResponse } from "next/server";
import { ensureInventoryPersistenceReady, inventoryErrorResponse, resolveInventoryActor } from "@/lib/inventory/http";
import { InventoryForbiddenError } from "@/lib/inventory/inventory-service";
import { memoryInventoryRepo } from "@/lib/inventory/get-inventory-service";
import { hydrateInventoryFromNeon } from "@/lib/inventory/neon-persist";
import { auditOaMeDuplicates } from "@/lib/inventory/me-oa-audit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Auditoría de SOLO LECTURA (Dirección): posibles duplicados históricos generados por OA. No modifica ni elimina datos. */
export async function GET(request: Request) {
  try {
    const blocked = ensureInventoryPersistenceReady();
    if (blocked) return blocked;
    const actor = await resolveInventoryActor(request);
    if (!actor.isSuperadmin) throw new InventoryForbiddenError("Solo Dirección puede ver la auditoría.");
    await hydrateInventoryFromNeon(memoryInventoryRepo, { force: true });
    const findings = auditOaMeDuplicates({
      materials: memoryInventoryRepo.listMeMaterials(),
      ingresos: memoryInventoryRepo.listMeIngresos(),
      salidas: memoryInventoryRepo.listMeSalidas(),
    });
    return NextResponse.json({ readOnly: true, total: findings.length, findings });
  } catch (err) {
    return inventoryErrorResponse(err);
  }
}
