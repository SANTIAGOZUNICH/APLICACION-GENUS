/**
 * Reinicio de Inventario ME: piezas puras compartidas. El reinicio en sí es una transacción SQL (scripts/me-reinicio/); ver
 * docs/inventario-me-reinicio.md. Los movimientos anteriores quedan marcados (`reinicio`) y los materiales archivados.
 */
import type { MeMaterial } from "./types";

/**
 * Un material archivado por el reinicio que vuelve por un ingreso nuevo conserva su identidad (id) pero arranca LIMPIO: nada de
 * descripción, ubicación, umbrales ni observaciones del inventario anterior (quedan en el respaldo y en la auditoría).
 */
export function freshAfterReset(m: MeMaterial, hint: { descripcion?: string; cliente?: string; ubicacion?: string; unidad?: string }): MeMaterial {
  return {
    ...m,
    reinicio: null,
    descripcion: hint.descripcion?.trim() || m.codigo,
    cliente: hint.cliente?.trim() ?? "",
    producto: "",
    pedidoId: null,
    ubicacion: hint.ubicacion ?? "",
    unidad: hint.unidad || m.unidad || "u",
    stockPendiente: null,
    codigoDesvinculado: null,
    cantidadPorBulto: null,
    stockActual: 0,
    stockMinimo: null,
    puntoReposicion: null,
    responsable: "",
    observacion: "",
    archived: false,
    archivedAt: null,
    archivedBy: null,
    archivedReason: null,
    updatedAt: new Date().toISOString(),
  };
}
