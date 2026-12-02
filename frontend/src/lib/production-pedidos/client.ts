import {
  ACTOR_EMAIL_HEADER,
  ACTOR_SECTOR_HEADER,
} from "@/lib/auth/header-names";
import type { OrdersClientSession } from "@/lib/orders/orders-client";
import type {
  ProductionPedidoCreateInput,
  ProductionPedidoInput,
  ProductionPedidoUpdateInput,
  ProductionPedidoListFilters,
  ProductionPedidoRecord,
} from "./types";
import type { ColumnAssociation, ParseExcelPasteResult } from "./excel-paste";

function headers(session: OrdersClientSession): HeadersInit {
  return {
    "Content-Type": "application/json",
    [ACTOR_EMAIL_HEADER]: session.email,
    [ACTOR_SECTOR_HEADER]: session.sector,
  };
}

function publicError(body: { error?: string }, fallback: string): string {
  const msg = body.error ?? fallback;
  if (/failed query|sql|syntax|postgres|neon|stack/i.test(msg)) {
    return "No se pudo completar la operación. Intentá de nuevo.";
  }
  return msg;
}

export async function fetchProductionPedidosApi(
  session: OrdersClientSession,
  filters: ProductionPedidoListFilters = {}
): Promise<{ items: ProductionPedidoRecord[]; schemaPending: boolean }> {
  const qs = new URLSearchParams();
  if (filters.op) qs.set("op", filters.op);
  if (filters.nroOc) qs.set("nroOc", filters.nroOc);
  if (filters.cliente) qs.set("cliente", filters.cliente);
  if (filters.producto) qs.set("producto", filters.producto);
  if (filters.estado) qs.set("estado", filters.estado);
  if (filters.fechaFrom) qs.set("fechaFrom", filters.fechaFrom);
  if (filters.fechaTo) qs.set("fechaTo", filters.fechaTo);
  const res = await fetch(`/api/v1/production-pedidos?${qs}`, {
    credentials: "include",
    headers: headers(session),
  });
  const body = (await res.json()) as {
    items?: ProductionPedidoRecord[];
    error?: string;
    schemaPending?: boolean;
  };
  if (!res.ok) throw new Error(publicError(body, "No se pudieron cargar pedidos"));
  return { items: body.items ?? [], schemaPending: Boolean(body.schemaPending) };
}

export async function createProductionPedidoApi(
  session: OrdersClientSession,
  input: ProductionPedidoCreateInput
): Promise<ProductionPedidoRecord & { opReassigned?: boolean }> {
  const res = await fetch("/api/v1/production-pedidos", {
    method: "POST",
    credentials: "include",
    headers: headers(session),
    body: JSON.stringify(input),
  });
  const body = (await res.json()) as { item?: ProductionPedidoRecord; opReassigned?: boolean; error?: string };
  if (!res.ok) throw new Error(publicError(body, "No se pudo crear el pedido"));
  return { ...body.item!, opReassigned: Boolean(body.opReassigned) };
}

export type PortalClientChoice = { id: string; name: string; code: string; status: string; labels: string[] };

/** Clientes del Portal de Clientes para el selector del formulario (vacío si no se pudo consultar: el texto libre sigue funcionando). */
export async function fetchPortalClientChoicesApi(session: OrdersClientSession): Promise<PortalClientChoice[]> {
  try {
    const res = await fetch("/api/v1/production-pedidos/clients", { credentials: "include", cache: "no-store", headers: headers(session) });
    if (!res.ok) return [];
    return ((await res.json()) as { clients?: PortalClientChoice[] }).clients ?? [];
  } catch {
    return [];
  }
}

/** Siguiente N° de OP correlativo según el último OP real del sistema (null si no hay o no se pudo consultar). */
export async function fetchNextOpApi(session: OrdersClientSession): Promise<string | null> {
  try {
    const res = await fetch("/api/v1/production-pedidos/next-op", {
      credentials: "include",
      cache: "no-store",
      headers: headers(session),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { nextOp?: string | null };
    return body.nextOp ?? null;
  } catch {
    return null;
  }
}

/** El servidor pide una confirmación explícita (cierre con faltante / bajar `q` bajo lo producido): la UI la muestra y reintenta con el motivo. */
export class PedidoConfirmationRequiredError extends Error {
  constructor(message: string, readonly code: "PEDIDO_CLOSURE_SHORTFALL" | "PEDIDO_Q_BELOW_PRODUCED") {
    super(message);
    this.name = "PedidoConfirmationRequiredError";
  }
}

export async function updateProductionPedidoApi(
  session: OrdersClientSession,
  id: string,
  input: ProductionPedidoUpdateInput
): Promise<ProductionPedidoRecord> {
  const res = await fetch(`/api/v1/production-pedidos/${id}`, {
    method: "PATCH",
    credentials: "include",
    headers: headers(session),
    body: JSON.stringify(input),
  });
  const body = (await res.json()) as { item?: ProductionPedidoRecord; error?: string; code?: string };
  if (!res.ok && (body.code === "PEDIDO_CLOSURE_SHORTFALL" || body.code === "PEDIDO_Q_BELOW_PRODUCED")) throw new PedidoConfirmationRequiredError(publicError(body, "Confirmá la operación"), body.code);
  if (!res.ok) throw new Error(publicError(body, "No se pudo actualizar el pedido"));
  return body.item!;
}

export async function deleteProductionPedidoApi(
  session: OrdersClientSession,
  id: string,
  reason: string
): Promise<ProductionPedidoRecord> {
  const res = await fetch(`/api/v1/production-pedidos/${id}`, {
    method: "DELETE",
    credentials: "include",
    headers: headers(session),
    body: JSON.stringify({ reason }),
  });
  const body = (await res.json()) as { item?: ProductionPedidoRecord; error?: string };
  if (!res.ok) throw new Error(publicError(body, "No se pudo eliminar el pedido"));
  return body.item!;
}

export type ImportResult = {
  created: ProductionPedidoRecord[];
  inserted: number;
  rejected: number;
  duplicateWarnings: number;
  idempotentReplay: boolean;
};

export async function importProductionPedidosApi(
  session: OrdersClientSession,
  rows: ProductionPedidoInput[],
  idempotencyKey: string
): Promise<ImportResult> {
  const res = await fetch("/api/v1/production-pedidos/import", {
    method: "POST",
    credentials: "include",
    headers: headers(session),
    body: JSON.stringify({ rows, confirm: true, idempotencyKey }),
  });
  const body = (await res.json()) as ImportResult & { error?: string; skipped?: number };
  if (!res.ok) throw new Error(publicError(body, "No se pudo importar"));
  return {
    created: body.created ?? [],
    inserted: body.inserted ?? body.created?.length ?? 0,
    rejected: body.rejected ?? body.skipped ?? 0,
    duplicateWarnings: body.duplicateWarnings ?? 0,
    idempotentReplay: Boolean(body.idempotentReplay),
  };
}

export async function previewProductionPedidosPasteApi(
  session: OrdersClientSession,
  text: string,
  opts?: { forcePosition?: boolean; fieldSourceOverrides?: Record<string, number> }
): Promise<ParseExcelPasteResult> {
  const res = await fetch("/api/v1/production-pedidos/paste-preview", {
    method: "POST",
    credentials: "include",
    headers: headers(session),
    body: JSON.stringify({
      text,
      forcePosition: opts?.forcePosition,
      fieldSourceOverrides: opts?.fieldSourceOverrides,
    }),
  });
  const body = (await res.json()) as ParseExcelPasteResult & { error?: string };
  if (!res.ok) throw new Error(publicError(body, "No se pudo parsear el pegado"));
  return {
    rows: body.rows ?? [],
    headerDetected: Boolean(body.headerDetected),
    mode: body.mode ?? (body.headerDetected ? "by-header" : "by-position"),
    associations: (body.associations ?? []) as ColumnAssociation[],
    ignoredHeaders: body.ignoredHeaders ?? [],
    missingFields: body.missingFields ?? [],
    validCount: body.validCount ?? (body.rows ?? []).filter((r) => r.valid).length,
    invalidCount: body.invalidCount ?? 0,
    summary: body.summary ?? "",
  };
}

export class PedidoCellsApiError extends Error {
  constructor(
    message: string,
    readonly failures: Array<{ index: number; id: string; field: string; code: string; message: string }>,
    readonly status: number
  ) {
    super(message);
    this.name = "PedidoCellsApiError";
  }
}

/** PATCH parcial y atómico por celda: envía solo {id, campo, valor, versión}. Resuelve únicamente tras la confirmación del servidor. */
export async function patchProductionPedidoCellsApi(
  session: OrdersClientSession,
  changes: Array<{ id: string; field: string; value: string; expectedVersion: string }>
): Promise<{ items: ProductionPedidoRecord[]; changedCells: number }> {
  let res: Response;
  try {
    res = await fetch("/api/v1/production-pedidos/cells", {
      method: "PATCH",
      credentials: "include",
      headers: headers(session),
      body: JSON.stringify({ changes }),
    });
  } catch {
    throw new PedidoCellsApiError("Sin conexión con el servidor. Reintentá.", [], 0);
  }
  const body = (await res.json().catch(() => ({}))) as {
    items?: ProductionPedidoRecord[];
    changedCells?: number;
    error?: string;
    failures?: Array<{ index: number; id: string; field: string; code: string; message: string }>;
  };
  if (!res.ok) throw new PedidoCellsApiError(body.failures?.[0]?.message ?? body.error ?? "No se pudo guardar.", body.failures ?? [], res.status);
  return { items: body.items ?? [], changedCells: body.changedCells ?? 0 };
}

export type PedidoClientDelivery = { id: string; quantity: number; deliveredAt: string; registeredBy: string; note: string | null; voidedAt: string | null; origin?: "registro" | "historico"; derived?: boolean; partialNo?: number | null; lot?: string | null; replacesId?: string | null };
export type PedidoProductionAdjustment = { id: string; quantity: number; adjustedAt: string; registeredBy: string; reason: string; voidedAt: string | null };
export type PedidoQuantitiesView = { requested: number | null; delivered: number; available: number; pending: number | null; excess?: number; unit: string | null } | null;

export async function fetchClientDeliveriesApi(session: OrdersClientSession, pedidoId: string): Promise<{ items: PedidoClientDelivery[]; adjustments: PedidoProductionAdjustment[]; closed: boolean; quantities: PedidoQuantitiesView }> {
  const res = await fetch(`/api/v1/production-pedidos/${pedidoId}/client-deliveries`, { credentials: "include", headers: headers(session), cache: "no-store" });
  const body = (await res.json()) as { items?: PedidoClientDelivery[]; adjustments?: PedidoProductionAdjustment[]; closed?: boolean; quantities?: PedidoQuantitiesView; error?: string };
  if (!res.ok) throw new Error(publicError(body, "No se pudieron leer las entregas al cliente"));
  return { items: body.items ?? [], adjustments: body.adjustments ?? [], closed: body.closed === true, quantities: body.quantities ?? null };
}

export class ExcessConfirmationRequired extends Error {
  readonly code = "EXCESS_REQUIRES_CONFIRMATION";
}

export async function registerClientDeliveryApi(session: OrdersClientSession, pedidoId: string, input: { quantity: number; deliveredAt: string; note?: string; lot?: string; confirmExcess?: boolean; idempotencyKey: string }): Promise<void> {
  const res = await fetch(`/api/v1/production-pedidos/${pedidoId}/client-deliveries`, { method: "POST", credentials: "include", headers: headers(session), body: JSON.stringify(input) });
  const body = (await res.json()) as { error?: string; code?: string };
  if (!res.ok) {
    if (body.code === "EXCESS_REQUIRES_CONFIRMATION") throw new ExcessConfirmationRequired(publicError(body, "La entrega supera lo solicitado"));
    throw new Error(publicError(body, "No se pudo registrar la entrega"));
  }
}

/** Corrección autorizada de un parcial (anula el vigente y crea su reemplazo con el mismo número). */
export async function correctClientDeliveryApi(session: OrdersClientSession, pedidoId: string, input: { deliveryId: string; quantity: number; deliveredAt: string; reason: string; lot?: string; confirmExcess?: boolean; idempotencyKey: string }): Promise<void> {
  const res = await fetch(`/api/v1/production-pedidos/${pedidoId}/client-deliveries`, { method: "PATCH", credentials: "include", headers: headers(session), body: JSON.stringify(input) });
  const body = (await res.json()) as { error?: string; code?: string };
  if (!res.ok) {
    if (body.code === "EXCESS_REQUIRES_CONFIRMATION") throw new ExcessConfirmationRequired(publicError(body, "La corrección supera lo solicitado"));
    throw new Error(publicError(body, "No se pudo corregir la entrega"));
  }
}

export async function voidClientDeliveryApi(session: OrdersClientSession, pedidoId: string, deliveryId: string, reason: string, idempotencyKey: string): Promise<void> {
  const res = await fetch(`/api/v1/production-pedidos/${pedidoId}/client-deliveries`, { method: "DELETE", credentials: "include", headers: headers(session), body: JSON.stringify({ deliveryId, reason, idempotencyKey }) });
  const body = (await res.json()) as { error?: string };
  if (!res.ok) throw new Error(publicError(body, "No se pudo anular la entrega"));
}

async function regularizeCall(session: OrdersClientSession, pedidoId: string, method: "POST" | "DELETE", payload: unknown, fallback: string): Promise<void> {
  const res = await fetch(`/api/v1/production-pedidos/${pedidoId}/regularize`, { method, credentials: "include", headers: headers(session), body: JSON.stringify(payload) });
  const body = (await res.json()) as { error?: string };
  if (!res.ok) throw new Error(publicError(body, fallback));
}
export const reopenPedidoApi = (session: OrdersClientSession, pedidoId: string, reason: string) => regularizeCall(session, pedidoId, "POST", { action: "reopen", reason }, "No se pudo reabrir el pedido");
export const registerProductionAdjustmentApi = (session: OrdersClientSession, pedidoId: string, input: { quantity: number; reason: string; adjustedAt?: string; allowOverRequested?: boolean; idempotencyKey: string }) =>
  regularizeCall(session, pedidoId, "POST", { action: "adjust", ...input }, "No se pudo regularizar la producción");
export const voidProductionAdjustmentApi = (session: OrdersClientSession, pedidoId: string, adjustmentId: string, reason: string) => regularizeCall(session, pedidoId, "DELETE", { adjustmentId, reason }, "No se pudo anular la regularización");
