/**
 * Borradores de las hojas de Insumos (filas incompletas) — lógica PURA, compartida por cliente y servidor.
 *
 * Un borrador NO es un ingreso: vive en `inv_sheet_drafts` (PostgreSQL) y no suma stock ni aparece en el inventario. Los valores son
 * los textos escritos en las celdas (clave = encabezado de la planilla). Su id es la clave de fila generada en el cliente: es también
 * el id del registro real al confirmar, así reintentos / doble clic / dos sesiones nunca duplican.
 */
import type { InventoryModule } from "./rbac";
import { ME_INGRESO_DRAFT_CREATE_KEYS, ME_INGRESO_DRAFT_REQUIRED_KEYS, ME_INVENTARIO_DRAFT_CREATE_KEYS, ME_INVENTARIO_DRAFT_REQUIRED_KEYS, ME_SALIDA_DRAFT_CREATE_KEYS, ME_SALIDA_DRAFT_REQUIRED_KEYS } from "./me-draft-rows";
import { MP_INGRESO_DRAFT_CREATE_KEYS, MP_INGRESO_DRAFT_REQUIRED_KEYS, MP_STOCK_DRAFT_CREATE_KEYS, MP_STOCK_DRAFT_REQUIRED_KEYS } from "./mp-draft-rows";

export type DraftSheetResource = "me_ingresos" | "me_salidas" | "me_inventario" | "mp_stock" | "mp_ingresos";
export type DraftValues = Record<string, string>;

export const DRAFT_SHEETS: Record<DraftSheetResource, { module: InventoryModule; createKeys: readonly string[]; requiredKeys: readonly string[]; label: string }> = {
  me_ingresos: { module: "me_ingresos", createKeys: ME_INGRESO_DRAFT_CREATE_KEYS, requiredKeys: ME_INGRESO_DRAFT_REQUIRED_KEYS, label: "Ingresos ME" },
  me_salidas: { module: "me_salidas", createKeys: ME_SALIDA_DRAFT_CREATE_KEYS, requiredKeys: ME_SALIDA_DRAFT_REQUIRED_KEYS, label: "Salidas ME" },
  me_inventario: { module: "me_stock", createKeys: ME_INVENTARIO_DRAFT_CREATE_KEYS, requiredKeys: ME_INVENTARIO_DRAFT_REQUIRED_KEYS, label: "Inventario ME" },
  mp_stock: { module: "mp_stock", createKeys: MP_STOCK_DRAFT_CREATE_KEYS, requiredKeys: MP_STOCK_DRAFT_REQUIRED_KEYS, label: "Stock MP" },
  mp_ingresos: { module: "mp_ingresos", createKeys: MP_INGRESO_DRAFT_CREATE_KEYS, requiredKeys: MP_INGRESO_DRAFT_REQUIRED_KEYS, label: "Ingresos MP" },
};

export const isDraftSheetResource = (r: unknown): r is DraftSheetResource => typeof r === "string" && Object.prototype.hasOwnProperty.call(DRAFT_SHEETS, r);
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const MAX_DRAFT_VALUE_LENGTH = 1000;
export const MAX_DRAFT_BATCH = 200;
/** Una confirmación que quedó «en curso» más de este tiempo se puede retomar (la creación del registro real es idempotente por id). */
export const DRAFT_CLAIM_TTL_MS = 90_000;

/** Solo columnas editables de la hoja, solo texto, sin valores vacíos (vacío = ausente; `keepEmpty` conserva «borrar esta celda» en un cambio). */
export function sanitizeDraftValues(resource: DraftSheetResource, raw: unknown, keepEmpty = false): DraftValues {
  const out: DraftValues = {};
  if (!raw || typeof raw !== "object") return out;
  const allowed = new Set(DRAFT_SHEETS[resource].createKeys);
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!allowed.has(k) || typeof v !== "string") continue;
    const t = v.slice(0, MAX_DRAFT_VALUE_LENGTH);
    if (keepEmpty || t.trim() !== "") out[k] = t;
  }
  return out;
}

export const isBlankDraft = (values: DraftValues) => Object.values(values).every((v) => v.trim() === "");

export function missingDraftKeys(resource: DraftSheetResource, values: DraftValues): string[] {
  return DRAFT_SHEETS[resource].requiredKeys.filter((k) => (values[k] ?? "").trim() === "");
}
export const isDraftValuesComplete = (resource: DraftSheetResource, values: DraftValues) => missingDraftKeys(resource, values).length === 0;

export interface CellConflict {
  key: string;
  /** Lo que hay ahora en el servidor (otro usuario lo cambió). */
  current: string;
  /** Lo que se quería escribir. */
  attempted: string;
}

/**
 * Aplica cambios por celda con valor esperado: cada celda se escribe solo si el servidor todavía tiene lo que el usuario vio (`expected`).
 * Celdas distintas de dos usuarios se combinan; la MISMA celda cambiada por otro a otro valor es conflicto (no se pisa).
 */
export function applyCellPatch(current: DraftValues, set: DraftValues, expected: DraftValues): { values: DraftValues; conflicts: CellConflict[]; changed: boolean } {
  const values = { ...current };
  const conflicts: CellConflict[] = [];
  let changed = false;
  for (const [key, next] of Object.entries(set)) {
    const cur = current[key] ?? "";
    const exp = expected[key] ?? "";
    if (cur === next) continue;
    if (cur !== exp) {
      conflicts.push({ key, current: cur, attempted: next });
      continue;
    }
    changed = true;
    if (next.trim() === "") delete values[key];
    else values[key] = next;
  }
  return { values, conflicts, changed };
}

/** Importación de un borrador local sobre uno que ya existe en el servidor: solo completa lo que el servidor tiene vacío (nunca pisa). */
export function mergeImported(server: DraftValues, local: DraftValues): { values: DraftValues; changed: boolean } {
  const values = { ...server };
  let changed = false;
  for (const [k, v] of Object.entries(local)) {
    if ((values[k] ?? "").trim() === "" && v.trim() !== "") {
      values[k] = v;
      changed = true;
    }
  }
  return { values, changed };
}

export interface DraftRecordDto {
  id: string;
  values: DraftValues;
  version: number;
  status: "DRAFT" | "CONFIRMING";
  createdBy: string;
  updatedBy: string;
  updatedAt: string;
}
