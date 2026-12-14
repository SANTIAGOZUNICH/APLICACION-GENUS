/** RBAC — Depósito «Entregas Producción». Depósito carga/edita/elimina; Producción y Dirección consultan. */
import type { SectorId } from "@/types/operational/sector";
import { hasDepositoRights } from "@/lib/sectors/deposito-general";

const READ_SECTORS = new Set<SectorId>(["DEPOSITO", "MATERIA_PRIMA", "PRODUCCION", "DIRECCION"]);

export function canAccessDespachos(sectorId: SectorId | null | undefined): boolean {
  return Boolean(sectorId && READ_SECTORS.has(sectorId));
}

export function canMutateDespachos(sectorId: SectorId | null | undefined): boolean {
  return hasDepositoRights(sectorId);
}
