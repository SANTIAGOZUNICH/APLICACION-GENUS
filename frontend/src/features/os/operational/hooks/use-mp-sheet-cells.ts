"use client";

/**
 * Edición tipo planilla de Materias Primas (Ingresos, Compras): la MISMA política que aplica el servidor
 * (`mp-sheet-edit.ts`). Cada guardado va a PATCH /api/v1/inventory/cells (una transacción con versión por fila y
 * auditoría) y después se recarga: lo que se ve es lo que la base confirmó (incluido el stock que movió una corrección).
 */
import { useCallback } from "react";
import type { GenusGridCellChange, GenusGridCommitResult } from "@/components/data-grid/genus-grid";
import {
  isMpSheetField,
  mpSheetFieldKind,
  mpSheetProtection,
  validateMpSheetValue,
  type MpSheetResource,
} from "@/lib/inventory/mp-sheet-edit";
import type { SectorId } from "@/types/operational/sector";
import { patchInventoryCells } from "../adapters/inventory-client";
import { buildCellsCommitResult } from "./sheet-commit-result";

export function useMpSheetEditing<R extends { id?: string; updatedAt: string; status?: string; estado?: string }>(
  resource: MpSheetResource,
  sector: SectorId | null | undefined,
  canWrite: boolean,
  /** clave de columna de la tabla → campo del dominio (las que no estén quedan de solo lectura). */
  fieldOf: Record<string, string>,
  rows: R[],
  reload: () => Promise<void> | void
) {
  const onCellsCommit = useCallback(
    async (changes: GenusGridCellChange[]): Promise<GenusGridCommitResult> => {
      const payload = changes.flatMap((c) => {
        const field = fieldOf[c.columnKey];
        return field ? [{ id: c.rowId, field, value: c.newValue, expectedVersion: c.rowVersion ?? "", reason: c.reason }] : [];
      });
      const dropped = changes.filter((c) => !fieldOf[c.columnKey]).map((c) => ({ rowId: c.rowId, columnKey: c.columnKey }));
      const res = payload.length ? await patchInventoryCells(resource, payload) : { ok: true, results: [] as Array<{ ok: boolean }> };
      // Ver use-me-sheet-cells: una recarga fallida no desmiente lo que el servidor ya confirmó.
      try {
        await reload();
      } catch {
        /* se actualiza en el próximo ciclo */
      }
      return buildCellsCommitResult(payload, (f) => Object.keys(fieldOf).find((k) => fieldOf[k] === f) ?? "", res, dropped);
    },
    [resource, fieldOf, reload]
  );

  /**
   * Sin motivos ni confirmaciones: corregir un ingreso confirmado se guarda directo; el servidor ajusta el stock por la
   * diferencia y registra usuario, fecha, valor anterior y nuevo (se deshace con Ctrl+Z).
   */
  const reasonRequired = useCallback((): string | null => null, []);

  const edit = useCallback(
    (columnKey: string) => {
      const field = fieldOf[columnKey];
      if (!field || !isMpSheetField(resource, field)) return undefined;
      return {
        kind: mpSheetFieldKind(field),
        sensitive: false,
        protection: (r: R) => (canWrite ? mpSheetProtection(resource, r, field, sector) : "Tu sector no puede editar esta planilla."),
        validate: (raw: string) => {
          const v = validateMpSheetValue(resource, field, raw);
          return v.ok ? null : v.message;
        },
      };
    },
    [resource, sector, canWrite, fieldOf]
  );

  return { canEditCells: canWrite, onCellsCommit, reasonRequired, edit, rowVersion: (r: R) => r.updatedAt };
}
