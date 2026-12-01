/**
 * Traduce la respuesta de PATCH /inventory/cells al resultado que entiende la grilla, separando los errores
 * TRANSITORIOS (red, 5xx, versión re-sincronizable → «Reintentar») de los PERMANENTES (validación, celda protegida,
 * duplicado, registro inexistente, rechazo 4xx → se muestran una vez y solo se puede Descartar/corregir).
 * Función pura: se prueba sin navegador.
 */
import type { GenusGridCommitResult } from "@/components/data-grid/genus-grid";

export interface CellApiResultLike {
  ok: boolean;
  results: Array<{ ok: boolean; message?: string; code?: string }>;
  error?: string;
  /** Estado HTTP cuando el servidor no devolvió resultados por celda. */
  status?: number;
}

/** Códigos por celda que NUNCA se arreglan reintentando lo mismo. CONFLICT sí: se re-sincroniza y vuelve a comparar. */
const PERMANENT_CODES = new Set(["PROTECTED", "INVALID", "DUPLICATE", "NOT_FOUND"]);
export const isPermanentCellCode = (code?: string): boolean => PERMANENT_CODES.has(String(code ?? ""));

/** 4xx es un rechazo (permanente) salvo tiempo agotado, demasiados pedidos o conflicto re-sincronizable. 0 / 5xx / sin estado: transitorio. */
export function isPermanentHttpStatus(status?: number): boolean {
  if (status == null || status < 400 || status >= 500) return false;
  return ![408, 409, 425, 429].includes(status);
}

export function buildCellsCommitResult(
  sent: Array<{ id: string; field: string }>,
  columnKeyOf: (field: string) => string,
  res: CellApiResultLike,
  /** Cambios de la grilla que NO se enviaron (columna sin campo del dominio): nunca se muestran como guardados. */
  dropped: Array<{ rowId: string; columnKey: string }> = []
): GenusGridCommitResult {
  const failures = res.results.flatMap((r, i) =>
    r.ok
      ? []
      : [{ rowId: sent[i]?.id ?? "", columnKey: columnKeyOf(sent[i]?.field ?? ""), message: r.message ?? "Error", permanent: isPermanentCellCode(r.code) }]
  );
  for (const d of dropped) failures.push({ rowId: d.rowId, columnKey: d.columnKey, message: "Esta columna no se guarda desde la planilla.", permanent: true });
  if (res.ok && failures.length === 0) return { ok: true };
  const noResults = res.results.length === 0;
  return {
    ok: false,
    message: res.error ?? failures[0]?.message,
    permanent: noResults ? isPermanentHttpStatus(res.status) : undefined,
    failures,
  };
}
