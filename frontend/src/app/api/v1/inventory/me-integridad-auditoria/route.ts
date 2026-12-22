import { NextResponse } from "next/server";
import { getDb } from "@/lib/db/client";
import { invAjustes, invMeIngresos, invMeMaterials, invMeSalidas } from "@/lib/db/schema";
import { ensureInventoryPersistenceReady, inventoryErrorResponse, resolveInventoryActor } from "@/lib/inventory/http";
import { InventoryForbiddenError } from "@/lib/inventory/inventory-service";
import type { StockAjuste } from "@/lib/inventory/memory-repo";
import type { MeIngresoRow, MeMaterial, MeSalidaRow } from "@/lib/inventory/types";
import { auditMeIntegridad, resumenIntegridad } from "@/lib/ubicaciones/me-integridad-audit";
import { sql } from "drizzle-orm";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Auditoría de integridad de SOLO LECTURA (solo Dirección): ingresos sin impacto, duplicados, negativos, materiales duplicados, diferencias entre ficha y
 * libro mayor, consumos de OA sin material, ubicaciones fuera del mapa y cantidades ubicadas vs stock. No modifica NADA: cada hallazgo trae su
 * propuesta de regularización, que requiere autorización y trazabilidad.
 */
export async function GET(request: Request) {
  try {
    const blocked = ensureInventoryPersistenceReady();
    if (blocked) return blocked;
    const actor = await resolveInventoryActor(request);
    if (!actor.isSuperadmin) throw new InventoryForbiddenError("Solo Dirección puede ver la auditoría.");
    const db = getDb();
    const [ing, sal, mat, aj, items, locs] = await Promise.all([
      db.select({ payload: invMeIngresos.payload }).from(invMeIngresos),
      db.select({ payload: invMeSalidas.payload }).from(invMeSalidas),
      db.select({ payload: invMeMaterials.payload }).from(invMeMaterials),
      db.select({ payload: invAjustes.payload }).from(invAjustes),
      db.execute(sql`select i.id::text as id, l.code as location_code, i.codigo, i.me_material_id, i.quantity, i.client_key from deposito_ubicacion_items i join deposito_ubicaciones l on l.id = i.location_id`),
      db.execute(sql`select code from deposito_ubicaciones where active = true`),
    ]);
    const findings = auditMeIntegridad({
      ingresos: ing.map((r) => r.payload as MeIngresoRow),
      salidas: sal.map((r) => r.payload as MeSalidaRow),
      materials: mat.map((r) => r.payload as MeMaterial),
      ajustes: aj.map((r) => r.payload as StockAjuste),
      mapItems: (items.rows as Array<{ id: string; location_code: string; codigo: string | null; me_material_id: string | null; quantity: string | null; client_key: string }>).map((r) => ({ id: r.id, locationCode: r.location_code, codigo: r.codigo, meMaterialId: r.me_material_id, quantity: r.quantity == null ? null : Number(r.quantity), clientKey: r.client_key })),
      mapLocationCodes: (locs.rows as Array<{ code: string }>).map((r) => r.code),
    });
    return NextResponse.json({ readOnly: true, total: findings.length, resumen: resumenIntegridad(findings), findings });
  } catch (err) {
    return inventoryErrorResponse(err);
  }
}
