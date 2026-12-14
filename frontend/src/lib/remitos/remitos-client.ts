import {
  ACTOR_EMAIL_HEADER,
  ACTOR_SECTOR_HEADER,
} from "@/lib/auth/header-names";
import type { OrdersClientSession } from "@/lib/orders/orders-client";
import type {
  RemitoApprovalInput,
  RemitoDraftPatch,
  RemitoEditGeneratedOptions,
  RemitoGenerateOptions,
  RemitoListFilters,
  RemitoRecord,
  RemitoUpsertResult,
  RemitoVersionInfo,
  RemitoWorkItemStatus,
} from "@/lib/remitos/types";

function headers(session: OrdersClientSession): HeadersInit {
  return {
    "Content-Type": "application/json",
    [ACTOR_EMAIL_HEADER]: session.email,
    [ACTOR_SECTOR_HEADER]: session.sector,
  };
}

/** Headers de actor sin Content-Type (GET binarios). */
function actorHeaders(session: OrdersClientSession): HeadersInit {
  return {
    [ACTOR_EMAIL_HEADER]: session.email,
    [ACTOR_SECTOR_HEADER]: session.sector,
  };
}

export async function fetchRemitosApi(
  session: OrdersClientSession,
  filters: RemitoListFilters = {}
): Promise<{ remitos: RemitoRecord[]; schemaPending: boolean }> {
  const qs = new URLSearchParams();
  if (filters.tab) qs.set("tab", filters.tab);
  if (filters.q) qs.set("q", filters.q);
  if (filters.clientId) qs.set("clientId", filters.clientId);
  if (filters.deliveryDate) qs.set("deliveryDate", filters.deliveryDate);
  if (filters.status) qs.set("status", filters.status);
  const res = await fetch(`/api/v1/remitos?${qs}`, { credentials: "include", headers: headers(session) });
  const body = (await res.json()) as {
    remitos?: RemitoRecord[];
    error?: string;
    schemaPending?: boolean;
  };
  if (!res.ok) throw new Error(body.error ?? "No se pudieron cargar remitos");
  return {
    remitos: body.remitos ?? [],
    schemaPending: Boolean(body.schemaPending),
  };
}

export async function remitoActionApi(
  session: OrdersClientSession,
  action: string,
  remitoId: string,
  extra?: Record<string, unknown>
): Promise<RemitoRecord> {
  const res = await fetch(`/api/v1/remitos/${remitoId}`, {
    method: "PATCH",
    credentials: "include",
    headers: headers(session),
    body: JSON.stringify({ action, ...extra }),
  });
  const body = (await res.json()) as { remito?: RemitoRecord; error?: string };
  if (!res.ok) throw new Error(body.error ?? "Acción de remito falló");
  return body.remito!;
}

export async function upsertRemitoDraftApi(
  session: OrdersClientSession,
  input: RemitoApprovalInput
): Promise<RemitoUpsertResult> {
  const res = await fetch("/api/v1/remitos", {
    method: "POST",
    credentials: "include",
    headers: headers(session),
    body: JSON.stringify({ action: "upsert_draft", input }),
  });
  const body = (await res.json()) as RemitoUpsertResult & { error?: string };
  if (!res.ok) throw new Error(body.error ?? "No se pudo actualizar borrador");
  return body;
}

export async function updateRemitoDraftApi(
  session: OrdersClientSession,
  remitoId: string,
  patch: RemitoDraftPatch
): Promise<RemitoRecord> {
  return remitoActionApi(session, "update_draft", remitoId, { patch });
}

export async function generateRemitoApi(
  session: OrdersClientSession,
  remitoId: string,
  options: RemitoGenerateOptions
): Promise<RemitoRecord> {
  return remitoActionApi(session, "generate", remitoId, options);
}

export async function renameRemitoApi(
  session: OrdersClientSession,
  remitoId: string,
  displayName: string
): Promise<RemitoRecord> {
  return remitoActionApi(session, "rename", remitoId, { displayName });
}

export async function editGeneratedRemitoApi(
  session: OrdersClientSession,
  remitoId: string,
  options: RemitoEditGeneratedOptions
): Promise<RemitoRecord> {
  return remitoActionApi(session, "edit_generated", remitoId, options);
}

export async function deleteRemitoDraftApi(
  session: OrdersClientSession,
  remitoId: string
): Promise<void> {
  const res = await fetch(`/api/v1/remitos/${remitoId}`, {
    method: "DELETE",
    credentials: "include",
    headers: headers(session),
  });
  const body = (await res.json()) as { deleted?: boolean; error?: string };
  if (!res.ok) throw new Error(body.error ?? "No se pudo eliminar el borrador");
}

export async function remitoStatusForWorkApi(
  session: OrdersClientSession,
  workItemId: string
): Promise<RemitoWorkItemStatus> {
  const res = await fetch("/api/v1/remitos", {
    method: "POST",
    credentials: "include",
    headers: headers(session),
    body: JSON.stringify({ action: "status_for_work", workItemId }),
  });
  const body = (await res.json()) as RemitoWorkItemStatus & { error?: string };
  if (!res.ok) throw new Error(body.error ?? "No se pudo consultar estado de remito");
  return { status: body.status, remitoId: body.remitoId ?? null };
}

export async function listRemitoVersionsApi(
  session: OrdersClientSession,
  remitoId: string
): Promise<RemitoVersionInfo[]> {
  const res = await fetch(`/api/v1/remitos/${remitoId}`, {
    method: "PATCH",
    credentials: "include",
    headers: headers(session),
    body: JSON.stringify({ action: "list_versions" }),
  });
  const body = (await res.json()) as {
    versions?: RemitoVersionInfo[];
    remito?: RemitoRecord;
    error?: string;
  };
  if (!res.ok) throw new Error(body.error ?? "No se pudieron listar versiones");
  return body.versions ?? body.remito?.versions ?? [];
}

export async function fetchRemitoPreviewHtmlApi(
  session: OrdersClientSession,
  remitoId: string
): Promise<string> {
  const res = await fetch(`/api/v1/remitos/${remitoId}/preview`, {
    credentials: "include",
    headers: actorHeaders(session),
  });
  const body = (await res.json()) as { html?: string; error?: string };
  if (!res.ok) throw new Error(body.error ?? "No se pudo generar vista previa");
  return body.html ?? "";
}

export function remitoDownloadUrl(
  remitoId: string,
  format: "pdf" | "xlsx",
  opts?: { filename?: string; version?: number }
): string {
  const qs = new URLSearchParams({ format });
  if (opts?.filename) qs.set("filename", opts.filename);
  if (opts?.version != null) {
    return `/api/v1/remitos/${remitoId}/versions/${opts.version}/download?${qs}`;
  }
  return `/api/v1/remitos/${remitoId}/download?${qs}`;
}

export type RemitoBlobDownload = {
  blob: Blob;
  fileName: string;
  mimeType: string;
};

/**
 * Descarga autenticada (headers de actor). No usar href/window.open:
 * esas navegaciones no envían x-genus-actor-* y el API responde JSON "Sesión requerida".
 */
export async function downloadRemitoBlobApi(
  session: OrdersClientSession,
  remitoId: string,
  format: "pdf" | "xlsx",
  opts?: { filename?: string; version?: number }
): Promise<RemitoBlobDownload> {
  const url = remitoDownloadUrl(remitoId, format, opts);
  const res = await fetch(url, { credentials: "include", headers: actorHeaders(session) });
  const ct = res.headers.get("Content-Type") || "";
  if (!res.ok) {
    const body = ct.includes("application/json")
      ? ((await res.json().catch(() => ({}))) as { error?: string })
      : {};
    throw new Error(body.error ?? `Descarga falló (${res.status})`);
  }
  if (ct.includes("application/json")) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? "La descarga devolvió JSON en lugar del archivo");
  }
  const blob = await res.blob();
  const cd = res.headers.get("Content-Disposition") ?? "";
  const match = /filename\*=UTF-8''([^;]+)|filename="?([^"]+)"?/i.exec(cd);
  const rawName = match?.[1] || match?.[2];
  const fileName = opts?.filename?.trim()
    || (rawName ? decodeURIComponent(rawName) : `remito.${format}`);
  return { blob, fileName, mimeType: ct || blob.type };
}

/** Dispara descarga en el navegador vía Blob URL temporal (no href directo al API). */
export async function triggerRemitoDownload(
  session: OrdersClientSession,
  remitoId: string,
  format: "pdf" | "xlsx",
  opts?: { filename?: string; version?: number }
): Promise<void> {
  const { blob, fileName } = await downloadRemitoBlobApi(session, remitoId, format, opts);
  const objectUrl = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = objectUrl;
    a.download = fileName;
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

import type { EligibleDelivery, RemitoPreviewGroup } from "./delivery-grouping";

/** Entregas reales pendientes de remito (agrupadas por cliente + fecha). */
export async function fetchEligibleDeliveriesApi(session: OrdersClientSession): Promise<{ deliveries: EligibleDelivery[]; groups: RemitoPreviewGroup[]; schemaPending: boolean }> {
  const res = await fetch("/api/v1/remitos/deliveries", { credentials: "include", headers: headers(session), cache: "no-store" });
  const body = (await res.json().catch(() => ({}))) as { deliveries?: EligibleDelivery[]; groups?: RemitoPreviewGroup[]; error?: string; schemaPending?: boolean };
  if (res.status === 503 && body.schemaPending) return { deliveries: [], groups: [], schemaPending: true };
  if (!res.ok) throw new Error(body.error ?? "No se pudieron cargar las entregas pendientes de remito");
  return { deliveries: body.deliveries ?? [], groups: body.groups ?? [], schemaPending: false };
}

export async function previewRemitosFromDeliveriesApi(session: OrdersClientSession, lineIds: string[]): Promise<{ groups: RemitoPreviewGroup[]; missing: string[] }> {
  const res = await fetch("/api/v1/remitos/deliveries", { method: "POST", credentials: "include", headers: { ...headers(session), "content-type": "application/json" }, body: JSON.stringify({ action: "preview", lineIds }) });
  const body = (await res.json().catch(() => ({}))) as { groups?: RemitoPreviewGroup[]; missing?: string[]; error?: string };
  if (!res.ok) throw new Error(body.error ?? "No se pudo armar la vista previa del remito");
  return { groups: body.groups ?? [], missing: body.missing ?? [] };
}

export async function createRemitosFromDeliveriesApi(session: OrdersClientSession, lineIds: string[]): Promise<{ remitos: RemitoRecord[]; skipped: string[] }> {
  const res = await fetch("/api/v1/remitos/deliveries", { method: "POST", credentials: "include", headers: { ...headers(session), "content-type": "application/json" }, body: JSON.stringify({ action: "create", lineIds }) });
  const body = (await res.json().catch(() => ({}))) as { remitos?: RemitoRecord[]; skipped?: string[]; error?: string };
  if (!res.ok) throw new Error(body.error ?? "No se pudo crear el remito");
  return { remitos: body.remitos ?? [], skipped: body.skipped ?? [] };
}

/** Remito CONSOLIDADO de un cliente: un único borrador con todas las entregas elegidas (cantidades editables). */
export async function createConsolidatedRemitoApi(
  session: OrdersClientSession,
  input: { client: string; items: Array<{ deliveryLineId: string; quantity: number }>; remitoDate?: string; observations?: string; requestId: string }
): Promise<{ remito: RemitoRecord; replayed: boolean; sameDayRemitos: Array<{ id: string; number: string | null; status: string }> }> {
  const res = await fetch("/api/v1/remitos/deliveries", { method: "POST", credentials: "include", headers: { ...headers(session), "content-type": "application/json" }, body: JSON.stringify({ action: "consolidated", ...input }) });
  const body = (await res.json().catch(() => ({}))) as { remito?: RemitoRecord; replayed?: boolean; sameDayRemitos?: Array<{ id: string; number: string | null; status: string }>; error?: string };
  if (!res.ok || !body.remito) throw new Error(body.error ?? "No se pudo crear el remito consolidado");
  return { remito: body.remito, replayed: Boolean(body.replayed), sameDayRemitos: body.sameDayRemitos ?? [] };
}

export type MarkedDeliveryView = {
  deliveryLineId: string;
  mark: "EXCLUIDA" | "REMITO_EXTERNO";
  externalRemitoNumber: string | null;
  externalRemitoDate: string | null;
  notes: string | null;
  markedBy: string;
  markedAt: string;
  client: string;
  pedido: string | null;
  product: string;
  lote: string;
  quantity: number;
  unit: string | null;
  deliveryDate: string;
  boxesText: string | null;
};

export async function fetchMarkedDeliveriesApi(session: OrdersClientSession): Promise<MarkedDeliveryView[]> {
  const res = await fetch("/api/v1/remitos/deliveries/marks", { credentials: "include", headers: headers(session), cache: "no-store" });
  const body = (await res.json().catch(() => ({}))) as { marked?: MarkedDeliveryView[]; error?: string };
  if (!res.ok) throw new Error(body.error ?? "No se pudieron cargar las entregas marcadas");
  return body.marked ?? [];
}

export async function markDeliveriesApi(
  session: OrdersClientSession,
  input: { action: "exclude" | "mark_created" | "restore"; lineIds: string[]; externalRemitoNumber?: string; externalRemitoDate?: string; notes?: string }
): Promise<{ marked?: string[]; skipped?: string[]; restored?: string[] }> {
  const res = await fetch("/api/v1/remitos/deliveries/marks", { method: "POST", credentials: "include", headers: { ...headers(session), "content-type": "application/json" }, body: JSON.stringify(input) });
  const body = (await res.json().catch(() => ({}))) as { marked?: string[]; skipped?: string[]; restored?: string[]; error?: string };
  if (!res.ok) throw new Error(body.error ?? "No se pudo completar la acción");
  return body;
}
