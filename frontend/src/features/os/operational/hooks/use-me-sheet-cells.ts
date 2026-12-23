"use client";

/**
 * Edición tipo planilla de Depósito ME (Ingresos, Salidas, Inventario): la MISMA política que aplica el servidor
 * (`me-sheet-edit.ts`). Cada guardado va a PATCH /api/v1/inventory/cells (transaccional, versión por fila, auditoría)
 * y después se recarga: lo que se ve es lo que la base confirmó (incluido el stock recalculado).
 */
import { useCallback } from "react";
import type { GenusGridCellChange, GenusGridCommitResult } from "@/components/data-grid/genus-grid";
import {
  ME_STOCK_FIELDS,
  isMeSheetField,
  meSheetFieldKind,
  meSheetProtection,
  validateMeSheetValue,
  type MeSheetResource,
} from "@/lib/inventory/me-sheet-edit";
import type { SectorId } from "@/types/operational/sector";
import { patchInventoryCells } from "../adapters/inventory-client";
import { buildCellsCommitResult } from "./sheet-commit-result";
import { reloadInBackground } from "./background-reload";

export function useMeSheetEditing<R extends { id?: string; updatedAt: string }>(
  resource: MeSheetResource,
  sector: SectorId | null | undefined,
  canWrite: boolean,
  /** clave de columna de la tabla → campo del dominio (las que no estén quedan de solo lectura). */
  fieldOf: Record<string, string>,
  reload: () => Promise<void> | void,
  /** Se avisa apenas el servidor confirma un guardado (antes de recargar): la vista descarta listados que salieron ANTES de esa confirmación. */
  onWritten?: (items: Array<Record<string, unknown> & { id?: string }>) => void
) {
  const onCellsCommit = useCallback(
    async (changes: GenusGridCellChange[]): Promise<GenusGridCommitResult> => {
      const payload = changes.flatMap((c) => {
        const field = fieldOf[c.columnKey];
        return field ? [{ id: c.rowId, field, value: c.newValue, expectedVersion: c.rowVersion ?? "", reason: c.reason, expectedValue: c.oldValue }] : [];
      });
      const dropped = changes.filter((c) => !fieldOf[c.columnKey]).map((c) => ({ rowId: c.rowId, columnKey: c.columnKey }));
      const res = payload.length ? await patchInventoryCells(resource, payload) : { ok: true, results: [] as Array<{ ok: boolean }>, items: [] as Array<Record<string, unknown> & { id?: string }> };
      onWritten?.(res.items ?? []);
      // El servidor YA respondió: una recarga que falla NO convierte un guardado confirmado en «sin guardar».
      // Datos descriptivos: la recarga va en segundo plano (el guardado no espera). Salidas: lo que mueve stock espera la recarga (Ingresos e Inventario no:
      // igual que Ingresos MP, el guardado ya devolvió la fila confirmada y gana el último guardado, sin versión que esperar).
      if (resource === "me_salidas" && payload.some((c) => ME_STOCK_FIELDS.has(c.field))) {
        try {
          await reload();
        } catch {
          /* se actualiza en el próximo ciclo */
        }
      } else reloadInBackground(reload);
      return buildCellsCommitResult(payload, (f) => Object.keys(fieldOf).find((k) => fieldOf[k] === f) ?? "", res, dropped);
    },
    [resource, fieldOf, reload, onWritten]
  );

  const edit = useCallback(
    (columnKey: string) => {
      const field = fieldOf[columnKey];
      if (!field || !isMeSheetField(resource, field)) return undefined;
      return {
        kind: meSheetFieldKind(field),
        sensitive: ME_STOCK_FIELDS.has(field),
        protection: (r: R) => (canWrite ? meSheetProtection(resource, r as never, field, sector) : "Tu sector no puede editar esta planilla."),
        validate: (raw: string) => {
          const v = validateMeSheetValue(resource, field, raw);
          return v.ok ? null : v.message;
        },
      };
    },
    [resource, sector, canWrite, fieldOf]
  );

  return { canEditCells: canWrite, onCellsCommit, edit, rowVersion: (r: R) => r.updatedAt };
}
