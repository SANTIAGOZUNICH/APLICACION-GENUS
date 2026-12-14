/**
 * DEPÓSITO GENERAL = la cuenta MP (sector interno MATERIA_PRIMA, credenciales y datos históricos intactos) con TODAS las funciones de Depósito.
 * El id interno NO cambia (no se rompen permisos, historial ni referencias): solo cambia la etiqueta visible y se SUMAN los permisos de Depósito.
 * Un único lugar define «¿tiene los permisos de Depósito?» para que servidor y pantallas usen la misma regla.
 */
export const DEPOSITO_GENERAL_LABEL = "Depósito General";

/** Sector interno de la cuenta que se muestra como DEPÓSITO GENERAL (antes «Materia Prima»). */
export const DEPOSITO_GENERAL_SECTOR_ID = "MATERIA_PRIMA";

/** Depósito (cuenta original) o Depósito General (cuenta MP ampliada): ambos operan sobre los MISMOS registros. */
export function hasDepositoRights(sector: string | null | undefined): boolean {
  const s = String(sector ?? "").toUpperCase();
  return s === "DEPOSITO" || s === DEPOSITO_GENERAL_SECTOR_ID;
}

export function isDepositoGeneral(sector: string | null | undefined): boolean {
  return String(sector ?? "").toUpperCase() === DEPOSITO_GENERAL_SECTOR_ID;
}

/** Secciones del menú de Depósito General (ids de sidebar). Los ids no listados caen en "General" arriba. */
export const DEPOSITO_GENERAL_MENU_GROUPS: ReadonlyArray<{ title: string; items: readonly string[] }> = [
  { title: "Materias Primas", items: ["stock", "mp_ingresos", "control_mp", "mp_compras", "ordenes_elaboracion", "historial"] },
  { title: "Materiales de Envase", items: ["ingresos_me", "salidas_me", "inventario_me"] },
  {
    title: "Gestión de Depósito",
    items: ["deposito_graneles", "pedidos_deposito", "entregas", "ingreso_cajas_genus", "ubicaciones", "remitos"],
  },
];

/** Módulos de Depósito/Plan retirados de Depósito General (menú + ruta). Los datos y la cuenta Depósito no cambian. */
export const DEPOSITO_GENERAL_BLOCKED_NAV: readonly string[] = ["plan-semanal", "semanas-produccion", "expedicion", "entregas-produccion", "me-envasado", "control-me"];
export const isNavBlockedForSector = (sector: string | null | undefined, nav: string): boolean =>
  isDepositoGeneral(sector) && DEPOSITO_GENERAL_BLOCKED_NAV.includes(nav);
