import "server-only";
import { isDatabaseConfigured } from "@/lib/db/client";
import { normalizeMeCodigo } from "@/lib/inventory/me-codigo";
import type { InventoryActor } from "@/lib/inventory/inventory-service";
import { getDb } from "@/lib/db/client";
import { invMeIngresos, invMeMaterials, invMeSalidas } from "@/lib/db/schema";
import { inArray } from "drizzle-orm";
import { clearMaterialFromMap, reconcileMeCodes, syncIngresoToMap, syncMaterialToMap } from "./service";

/** Campos de una planilla que pueden cambiar el vínculo con el mapa. */
const INGRESO_FIELDS = new Set(["ubicacion", "codigo", "bultos", "cantidad", "total", "cliente", "descripcionInsumo", "anulado"]);

/** Campos de Inventario ME que, con una UBICACIÓN ya escrita, hay que reflejar en el mapa. */
const MATERIAL_FIELDS = new Set(["ubicacion", "codigo", "stockTotal", "bultosStock", "cliente", "descripcion"]);

/**
 * Punto ÚNICO de sincronización planillas ↔ mapa, llamado después de que la planilla ya quedó confirmada en la base. Best-effort: un fallo del mapa
 * nunca deshace ni rompe el guardado de la planilla (queda registrado y lo detecta la auditoría de ubicaciones). Todo es idempotente.
 */
export async function syncMeAfterWrite(
  actor: InventoryActor,
  input: { resource?: string; ids?: string[]; fields?: string[]; codes?: string[]; ingresoIds?: string[] }
): Promise<void> {
  if (!isDatabaseConfigured()) return;
  try {
    const ubActor = { email: actor.email, sector: actor.sector, displayName: actor.displayName ?? actor.email };
    const db = getDb();
    const codes = new Set<string>((input.codes ?? []).map(normalizeMeCodigo).filter(Boolean));
    const ingresoIds = new Set<string>(input.ingresoIds ?? []);
    const touchesIngreso = !input.fields || input.fields.some((f) => INGRESO_FIELDS.has(f));
    if (input.resource === "me_ingresos") for (const id of input.ids ?? []) ingresoIds.add(id);
    if (input.resource === "me_ingresos" && input.ids?.length) {
      for (const r of await db.select({ payload: invMeIngresos.payload }).from(invMeIngresos).where(inArray(invMeIngresos.id, input.ids))) codes.add(normalizeMeCodigo(String((r.payload as { codigo?: string }).codigo ?? "")));
    }
    if (input.resource === "me_salidas" && input.ids?.length) {
      for (const r of await db.select({ payload: invMeSalidas.payload }).from(invMeSalidas).where(inArray(invMeSalidas.id, input.ids))) codes.add(normalizeMeCodigo(String((r.payload as { codigo?: string }).codigo ?? "")));
    }
    if (input.resource === "me_inventario" && input.ids?.length) {
      const mats = await db.select({ id: invMeMaterials.id, payload: invMeMaterials.payload }).from(invMeMaterials).where(inArray(invMeMaterials.id, input.ids));
      for (const m of mats) {
        const p = m.payload as { codigo?: string; ubicacion?: string };
        codes.add(normalizeMeCodigo(p.codigo ?? ""));
        const declared = String(p.ubicacion ?? "").trim();
        const locationEdited = Boolean(input.fields?.includes("ubicacion"));
        // UBICACIÓN borrada: sale del mapa (el stock no cambia). Escrita: se refleja, y también cuando el código, la cantidad,
        // el cliente o el insumo se completan DESPUÉS de la ubicación (cualquier orden de carga).
        if (locationEdited && !declared) await clearMaterialFromMap(ubActor, m.id);
        else if (declared && !/[,;/]/.test(declared) && (!input.fields || input.fields.some((f) => MATERIAL_FIELDS.has(f)))) await syncMaterialToMap(ubActor, m.id, declared);
      }
    }
    if (touchesIngreso) for (const id of ingresoIds) await syncIngresoToMap(ubActor, id, { locationEdited: Boolean(input.fields?.includes("ubicacion")) });
    codes.delete("");
    await reconcileMeCodes(ubActor, [...codes]);
  } catch (err) {
    console.error("[ubicaciones] sincronización con las planillas ME", err);
  }
}
