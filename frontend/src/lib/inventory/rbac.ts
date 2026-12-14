import type { SectorId } from "@/types/operational/sector";
import { hasDepositoRights } from "@/lib/sectors/deposito-general";

export type InventoryModule =
  | "me_ingresos"
  | "me_salidas"
  | "me_stock"
  | "me_avisos"
  | "me_ajustes"
  | "mp_stock"
  | "mp_ingresos"
  | "mp_control"
  | "mp_compras"
  | "semanas_ro";

/** Ocho accesos de planta que reciben avisos ME. */
export const ME_ALERT_NOTIFY_SECTORS: SectorId[] = [
  "ELABORACION",
  "PRODUCCION",
  "ENVASADO_MASIVO",
  "ENVASADO_PREMIUM",
  "CALIDAD",
  "MATERIA_PRIMA",
  "CODIFICADO",
  "DEPOSITO",
];

export function canReadInventory(sector: SectorId | undefined, module: InventoryModule): boolean {
  if (!sector) return false;
  if (module === "semanas_ro") return hasDepositoRights(sector) || sector === "PRODUCCION";
  if (sector === "DIRECCION" && (module.startsWith("me_") || module.startsWith("mp_"))) {
    return true;
  }
  if (module.startsWith("me_")) {
    return (
      sector === "DEPOSITO" ||
      sector === "PRODUCCION" ||
      sector === "CALIDAD" ||
      sector === "MATERIA_PRIMA" ||
      sector === "ENVASADO_MASIVO" ||
      sector === "ENVASADO_PREMIUM"
    );
  }
  if (module.startsWith("mp_")) {
    return (
      sector === "MATERIA_PRIMA" ||
      sector === "PRODUCCION" ||
      sector === "CALIDAD" ||
      sector === "DEPOSITO"
    );
  }
  return false;
}

/**
 * Pantalla/endpoint «Inventario ME» (listado y libro de movimientos de materiales). Producción NO accede (menú, URL ni API);
 * las consultas internas de stock del sistema (me_stock en servicios) no pasan por acá y siguen intactas.
 */
export function canViewMeInventarioScreen(sector: SectorId | undefined, isSuperadmin = false): boolean {
  if (isSuperadmin) return true;
  return sector !== "PRODUCCION" && canReadInventory(sector, "me_stock");
}

/** Escritura de salidas OA automáticas (entrega OA). */
export function canWriteOaMeSalida(sector: SectorId | undefined): boolean {
  if (!sector) return false;
  return (
    sector === "ENVASADO_MASIVO" ||
    sector === "ENVASADO_PREMIUM" ||
    sector === "PRODUCCION" ||
    sector === "CALIDAD" ||
    hasDepositoRights(sector)
  );
}

export function canWriteInventory(sector: SectorId | undefined, module: InventoryModule): boolean {
  if (!sector) return false;
  if (module === "semanas_ro") return false;
  /** DIRECCION: acceso de escritura total sobre inventario ME/MP (supervisión). */
  if (sector === "DIRECCION" && (module.startsWith("me_") || module.startsWith("mp_"))) {
    return true;
  }
  if (module === "me_ingresos" || module === "me_salidas") {
    return hasDepositoRights(sector);
  }
  // Inventario ME (materiales, cantidades, ajustes): lo administra Depósito. Producción lo CONSULTA (Producción → Inventario de Depósito)
  // pero no crea, edita, elimina ni ajusta nada; el servidor lo rechaza aunque se llame a la API directo.
  if (module === "me_ajustes" || module === "me_stock") {
    return hasDepositoRights(sector);
  }
  if (module === "me_avisos") {
    return hasDepositoRights(sector) || sector === "PRODUCCION";
  }
  if (module.startsWith("mp_")) {
    // Producción edita Stock MP e Ingresos MP completo (igual que Materia Prima), sin motivos ni bloqueos administrativos.
    return sector === "MATERIA_PRIMA" || sector === "PRODUCCION";
  }
  return false;
}

export function canAdjustMeStock(sector: SectorId | undefined): boolean {
  return hasDepositoRights(sector);
}

export function assertInventoryActor(
  actorSectorId: string | undefined | null
): asserts actorSectorId is SectorId {
  if (!actorSectorId || typeof actorSectorId !== "string") {
    throw Object.assign(new Error("actorSectorId requerido"), { status: 403, code: "FORBIDDEN" });
  }
}

export function assertCanWrite(sector: SectorId, module: InventoryModule): void {
  if (!canWriteInventory(sector, module)) {
    throw Object.assign(new Error(`Sector ${sector} no puede escribir ${module}`), {
      status: 403,
      code: "FORBIDDEN",
    });
  }
}

export function assertCanRead(sector: SectorId, module: InventoryModule): void {
  if (!canReadInventory(sector, module)) {
    throw Object.assign(new Error(`Sector ${sector} no puede leer ${module}`), {
      status: 403,
      code: "FORBIDDEN",
    });
  }
}
