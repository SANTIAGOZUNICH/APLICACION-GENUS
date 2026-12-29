import "server-only";
import { isDatabaseConfigured } from "@/lib/db/client";
import { normalizeMeCodigo } from "@/lib/inventory/me-codigo";
import type { InventoryActor } from "@/lib/inventory/inventory-service";
import { getDb } from "@/lib/db/client";
import { depositoUbicacionItems, invMeIngresos, invMeMaterials, invMeSalidas } from "@/lib/db/schema";
import { eq, inArray } from "drizzle-orm";
import { reconcileMeCodes, syncIngresoToMap, syncMapClient, syncMaterialToMap, unplaceMaterialFromMap } from "./service";

/** Campos de una planilla que pueden cambiar el vínculo con el mapa. */
const INGRESO_FIELDS = new Set(["ubicacion", "codigo", "bultos", "cantidad", "total", "cliente", "descripcionInsumo", "anulado"]);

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
        const p = m.payload as { codigo?: string; ubicacion?: string; archived?: boolean };
        codes.add(normalizeMeCodigo(p.codigo ?? ""));
        // Material eliminado (archivado) de Inventario ME: su asignación activa sale del mapa (el historial del mapa queda).
        if (p.archived) { await unplaceMaterialFromMap(ubActor, m.id); continue; }
        // Escribir la ubicación, o completar el CÓDIGO de una fila que ya tenía ubicación y cantidad (en cualquier orden), la lleva al mapa.
        if (input.fields?.includes("ubicacion") && !String(p.ubicacion ?? "").trim()) await unplaceMaterialFromMap(ubActor, m.id); // ubicación borrada: sale del mapa, el stock no cambia
        else if (!input.fields || input.fields.includes("ubicacion") || input.fields.includes("codigo")) await syncMaterialToMap(ubActor, m.id, p.ubicacion ?? "");
        else if (input.fields.some((f) => f === "stockTotal" || f === "bultosStock")) {
          // Cantidad escrita DESPUÉS de la ubicación (o ajuste manual): si el material aún no está en el mapa, o está en UNA sola posición (la declarada), se refleja ahí; nunca se reparte entre posiciones.
          const where = await db.select({ locationId: depositoUbicacionItems.locationId }).from(depositoUbicacionItems).where(eq(depositoUbicacionItems.meMaterialId, m.id));
          const locs = [...new Set(where.map((w) => w.locationId))];
          const declared = String(p.ubicacion ?? "").trim();
          if (locs.length <= 1 && declared && !/[,;/]/.test(declared)) await syncMaterialToMap(ubActor, m.id, declared);
        }
        // Cliente completado / cambiado / borrado: el renglón del mapa lo sigue (identidad, cantidad y posición intactas).
        if (input.fields?.includes("cliente")) await syncMapClient(ubActor, { materialId: m.id });
      }
    }
    // Ubicación BORRADA en Ingresos ME: el material sale del mapa (su stock no cambia).
    if (input.resource === "me_ingresos" && input.fields?.includes("ubicacion") && input.ids?.length) {
      for (const r of await db.select({ payload: invMeIngresos.payload }).from(invMeIngresos).where(inArray(invMeIngresos.id, input.ids))) {
        const ing = r.payload as { ubicacion?: string; materialId?: string | null };
        if (!String(ing.ubicacion ?? "").trim() && ing.materialId) await unplaceMaterialFromMap(ubActor, ing.materialId, { clearText: true });
      }
    }
    if (touchesIngreso) for (const id of ingresoIds) await syncIngresoToMap(ubActor, id);
    // Cliente de un ingreso ya ubicado cambiado en Ingresos ME: el renglón del mapa de ese ingreso lo sigue.
    if (input.resource === "me_ingresos" && input.fields?.includes("cliente")) for (const id of ingresoIds) await syncMapClient(ubActor, { ingresoId: id });
    codes.delete("");
    await reconcileMeCodes(ubActor, [...codes]);
  } catch (err) {
    console.error("[ubicaciones] sincronización con las planillas ME", err);
  }
}
