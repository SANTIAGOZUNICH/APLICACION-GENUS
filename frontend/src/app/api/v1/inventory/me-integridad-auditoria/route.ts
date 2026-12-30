import { NextResponse } from "next/server";
import { getDb } from "@/lib/db/client";
import { invAjustes, invMeIngresos, invMeMaterials, invMeSalidas } from "@/lib/db/schema";
import { ensureInventoryPersistenceReady, inventoryErrorResponse, resolveInventoryActor } from "@/lib/inventory/http";
import { InventoryForbiddenError, InventoryValidationError } from "@/lib/inventory/inventory-service";
import type { StockAjuste } from "@/lib/inventory/memory-repo";
import type { MeIngresoRow, MeMaterial, MeSalidaRow } from "@/lib/inventory/types";
import { diagnosticarMeStock, reparacionHabilitada, repararMeStock } from "@/lib/inventory/me-reparacion-db";
import { canWriteInventory } from "@/lib/inventory/rbac";
import { auditMeIntegridad, resumenIntegridad } from "@/lib/ubicaciones/me-integridad-audit";
import { sql } from "drizzle-orm";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Hallazgos que ameritan un aviso a los responsables (el resto se consulta en la auditoría completa). */
const AVISAR = new Set(["INGRESO_DUPLICADO", "EGRESO_DUPLICADO", "STOCK_NEGATIVO", "MATERIAL_DUPLICADO", "CONSUMO_OA_SIN_MATERIAL", "INGRESO_SIN_MATERIAL"]);

async function auditar() {
  const db = getDb();
  const [ing, sal, mat, aj, items, locs] = await Promise.all([
    db.select({ payload: invMeIngresos.payload }).from(invMeIngresos),
    db.select({ payload: invMeSalidas.payload }).from(invMeSalidas),
    db.select({ payload: invMeMaterials.payload }).from(invMeMaterials),
    db.select({ payload: invAjustes.payload }).from(invAjustes),
    db.execute(sql`select i.id::text as id, l.code as location_code, i.codigo, i.me_material_id, i.quantity, i.client_key from deposito_ubicacion_items i join deposito_ubicaciones l on l.id = i.location_id`),
    db.execute(sql`select code from deposito_ubicaciones where active = true`),
  ]);
  return auditMeIntegridad({
    ingresos: ing.map((r) => r.payload as MeIngresoRow),
    salidas: sal.map((r) => r.payload as MeSalidaRow),
    materials: mat.map((r) => r.payload as MeMaterial),
    ajustes: aj.map((r) => r.payload as StockAjuste),
    mapItems: (items.rows as Array<{ id: string; location_code: string; codigo: string | null; me_material_id: string | null; quantity: string | null; client_key: string }>).map((r) => ({ id: r.id, locationCode: r.location_code, codigo: r.codigo, meMaterialId: r.me_material_id, quantity: r.quantity == null ? null : Number(r.quantity), clientKey: r.client_key })),
    mapLocationCodes: (locs.rows as Array<{ code: string }>).map((r) => r.code),
  });
}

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
    // Aviso para los responsables (Depósito y Dirección): ingresos que no impactaron el stock, con antes / después.
    if (new URL(request.url).searchParams.get("vista") === "aviso") {
      if (!actor.isSuperadmin && !canWriteInventory(actor.sector, "me_stock")) throw new InventoryForbiddenError("Sin permiso para ver el diagnóstico de stock.");
      const otros = (await auditar()).filter((f) => AVISAR.has(f.tipo)).map((f) => ({ codigo: f.codigo, detalle: f.detalle }));
      return NextResponse.json({ readOnly: true, puedeReparar: Boolean(actor.isSuperadmin) && reparacionHabilitada(), soloDiagnostico: !reparacionHabilitada(), otros, ...(await diagnosticarMeStock()) });
    }
    if (!actor.isSuperadmin) throw new InventoryForbiddenError("Solo Dirección puede ver la auditoría.");
    const findings = await auditar();
    return NextResponse.json({ readOnly: true, total: findings.length, resumen: resumenIntegridad(findings), findings });
  } catch (err) {
    return inventoryErrorResponse(err);
  }
}

/** Reparación autorizada: SOLO Dirección, con confirmación explícita y los códigos elegidos. Se recalcula dentro de la transacción. */
export async function POST(request: Request) {
  try {
    const blocked = ensureInventoryPersistenceReady();
    if (blocked) return blocked;
    const actor = await resolveInventoryActor(request);
    if (!actor.isSuperadmin) throw new InventoryForbiddenError("Solo Dirección puede reparar existencias.");
    const body = (await request.json().catch(() => ({}))) as { confirmar?: string; codigos?: unknown };
    if (body.confirmar !== "REPARAR") throw new InventoryValidationError('Falta la confirmación: enviá confirmar: "REPARAR".');
    return NextResponse.json(await repararMeStock(actor, Array.isArray(body.codigos) ? body.codigos.map(String) : []));
  } catch (err) {
    return inventoryErrorResponse(err);
  }
}
