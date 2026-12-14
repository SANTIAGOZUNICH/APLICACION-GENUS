import { describe, expect, it } from "vitest";
import { hasDepositoRights, isDepositoGeneral, DEPOSITO_GENERAL_LABEL } from "./deposito-general";
import { canAccessRemitos, canReadRemitos } from "@/lib/remitos/types";
import { canMutateDespachos } from "@/lib/despachos/despachos-rbac";
import { canMutateGraneles } from "@/lib/graneles/graneles-rbac";
import { canWriteInventory } from "@/lib/inventory/rbac";
import { SECTOR_LABELS } from "@/types/operational/sector";
import { getSectorDefinition } from "@/lib/role-engine/sector-registry";

describe("Depósito General (MATERIA_PRIMA)", () => {
  it("etiqueta visible cambia; id interno se conserva", () => {
    expect(SECTOR_LABELS.MATERIA_PRIMA).toBe(DEPOSITO_GENERAL_LABEL);
    expect(isDepositoGeneral("MATERIA_PRIMA")).toBe(true);
  });
  it("hasDepositoRights: solo DEPOSITO y MATERIA_PRIMA", () => {
    expect(hasDepositoRights("DEPOSITO")).toBe(true);
    expect(hasDepositoRights("materia_prima")).toBe(true);
    for (const s of ["PRODUCCION", "CALIDAD", "ELABORACION", "ENVASADO_MASIVO", "DIRECCION", null, undefined]) expect(hasDepositoRights(s)).toBe(false);
  });
  it("conserva permisos MP y suma los de Depósito", () => {
    expect(canWriteInventory("MATERIA_PRIMA", "mp_compras")).toBe(true);
    expect(canWriteInventory("MATERIA_PRIMA", "me_ingresos")).toBe(true);
    expect(canMutateDespachos("MATERIA_PRIMA")).toBe(true);
    expect(canMutateGraneles("MATERIA_PRIMA")).toBe(true);
  });
  it("Depósito original sigue igual y NO accede a remitos; otros sectores sin cambios", () => {
    expect(canWriteInventory("DEPOSITO", "me_ingresos")).toBe(true);
    expect(canWriteInventory("DEPOSITO", "mp_compras")).toBe(false);
    expect(canAccessRemitos("DEPOSITO")).toBe(false);
    expect(canReadRemitos("DEPOSITO")).toBe(false);
    expect(canAccessRemitos("MATERIA_PRIMA")).toBe(true);
    expect(canReadRemitos("ADMINISTRACION")).toBe(true);
    expect(canAccessRemitos("ADMINISTRACION")).toBe(false);
  });
  it("menú: incluye remitos y las secciones de Depósito", () => {
    const items = getSectorDefinition("MATERIA_PRIMA")!.sidebarItems as string[];
    for (const i of ["stock", "ingresos_me", "deposito_graneles", "remitos", "ubicaciones"]) expect(items).toContain(i);
  });
});
