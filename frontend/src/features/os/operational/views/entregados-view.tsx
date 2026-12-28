"use client";

import { describeDeliveryPacking } from "@/lib/remitos/delivery-packing";
import { expandDeliveryRows, remitoNumbersText, type DeliveryRowEntry, packingBreakdown, deliveryPackingEntries, unitsAndCajasText, type DeliveryLineLike } from "@/lib/remitos/packing-breakdown";
import { PackingSummary } from "../components/packing-summary";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  ConfirmDialog,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { TwinShell } from "@/features/os/shell/twin-shell";
import { usePreviewContext, usePreviewSession } from "@/features/os/session/preview-context";
import { useRequiredWorkspace } from "@/features/os/workspace/workspace-provider";
import { pushNotification } from "@/features/os/feedback/notifications-store";
import { postAnnulDelivery, postArchiveDelivery, postDeleteDeliveryRecord, postRestoreDelivery } from "@/lib/api/live-sync-client";
import { postCircuitDelivery, fetchDeliveryProgress, type DeliveryProgress } from "../adapters/circuit-client";
import { DeliverWorkDialog, type DeliverWorkPayload } from "../components/deliver-work-dialog";
import { EditDeliveredWorkDialog, type EditDeliveredWorkTarget } from "../components/edit-delivered-work-dialog";
import { ReceivedDeliveriesTable } from "../components/received-deliveries-table";
import { isReadyForDelivery } from "../lib/pending-delivery";
import { resolveDeliveryTarget } from "@/lib/planning/circuit/delivery-math";
import { deliveryLifecycleActions } from "@/lib/lifecycle/adapters/common";
import type { LifecycleAction } from "@/lib/lifecycle";
import { SECTOR_LABELS, type SectorId } from "@/types/operational/sector";
import type { WorkItem } from "@/types/operational/work-item";
import { displayField } from "@/lib/operational/display-fields";
import { PRODUCTION_MANAGED_SECTORS } from "@/lib/operational/production-managed-sectors";
import { resolveWorkItemPackedUnits } from "@/lib/remitos/packing-math";
import {
  OperationalTable,
  OperationalTabs,
  StatusChip,
  type OperationalTableColumn,
} from "../components/operational-ui";
import { applyQualityDecisionsToItems } from "../adapters/operational-sheets-adapter";
import { getAllAsignacionLotes } from "../adapters/asignacion-lotes-repository";
import { listAllManualWorkItems } from "../adapters/manual-work-items-repository";
import type { DeliveryRecord } from "../adapters/delivery-repository";
import { canDeliverWork, canMutateDeliveries, validateDeliverWorkActor } from "../lib/delivery-rbac";
import { useOperationalPlan } from "../hooks/use-operational-plan";
import { useOperationalStore } from "../store/operational-store-context";
import { getWorkProgress, recordWorkProgress } from "../store/operational-store";
import type { QualityItem } from "../types";
import { DeliveryFilesDialog } from "./delivery-files-dialog";
import { DeliveryLifecycleActions } from "../components/delivery-lifecycle-actions";
import { LifecycleConfirmDialog } from "../components/lifecycle-confirm-dialog";
import { syntheticLifecycleItem } from "../components/lifecycle-synthetic";
import {
  bulkDeleteConfirmMessage,
  ListSelectionEnterButton,
  ListSelectionToolbar,
  useListSelectionMode,
} from "../components/list-selection-mode";
import { SortSelect } from "../components/sort-select";
import { useSortPreference } from "../lib/use-sort-preference";
import { applySort, compareDates, compareStrings, type SortOption } from "@/lib/sorting/sort-contract";
import { WorkItemWarningBadge } from "../components/work-item-warning-badge";
import { qualityItemProgressKey } from "../lib/resolve-quality-work-item";

type EntregadosTab = "entregados" | "archivados" | "pendientes";
type TimelinessFilter = "todos" | "en_fecha" | "fuera_fecha";

export const ENTREGADOS_SORT_OPTIONS: SortOption<DeliveryRecord>[] = [
  {
    key: "actual_desc",
    label: "Más recientes",
    compare: (a, b) => compareDates(a.actualDeliveredAt, b.actualDeliveredAt, "desc"),
  },
  {
    key: "actual_asc",
    label: "Más antiguas",
    compare: (a, b) => compareDates(a.actualDeliveredAt, b.actualDeliveredAt, "asc"),
  },
  {
    key: "planned_asc",
    label: "Plan más próximo",
    compare: (a, b) => compareDates(a.plannedDeliveryDate, b.plannedDeliveryDate, "asc"),
  },
  {
    key: "planned_desc",
    label: "Plan más lejano",
    compare: (a, b) => compareDates(a.plannedDeliveryDate, b.plannedDeliveryDate, "desc"),
  },
  {
    key: "product_asc",
    label: "Producto A-Z",
    compare: (a, b) => compareStrings(a.product, b.product, "asc"),
  },
  {
    key: "product_desc",
    label: "Producto Z-A",
    compare: (a, b) => compareStrings(a.product, b.product, "desc"),
  },
  {
    key: "client_asc",
    label: "Cliente A-Z",
    compare: (a, b) => compareStrings(a.client, b.client, "asc"),
  },
  {
    key: "client_desc",
    label: "Cliente Z-A",
    compare: (a, b) => compareStrings(a.client, b.client, "desc"),
  },
];
const ENTREGADOS_SORT_KEYS = ENTREGADOS_SORT_OPTIONS.map((o) => o.key);

const TABS = [
  { id: "entregados", label: "Entregados" },
  { id: "archivados", label: "Archivados" },
  { id: "pendientes", label: "Pendientes de entrega" },
] as const;

const PAGE_SIZE = 20;
export const PRODUCING_SECTORS: SectorId[] = [...PRODUCTION_MANAGED_SECTORS];

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function formatDate(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value.length <= 10 ? `${value}T12:00:00` : value);
  return Number.isFinite(date.getTime()) ? date.toLocaleDateString("es-AR") : value;
}

function formatDateTime(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString("es-AR") : value;
}

function compareDateOnly(a: string | null | undefined, b: string | null | undefined): number | null {
  if (!a || !b) return null;
  const left = a.slice(0, 10);
  const right = b.slice(0, 10);
  return left.localeCompare(right);
}

function isLateDelivery(record: DeliveryRecord): boolean {
  const comparison = compareDateOnly(record.actualDeliveredAt, record.plannedDeliveryDate);
  return comparison != null && comparison > 0;
}

function uniqueOptions(records: DeliveryRecord[], field: keyof DeliveryRecord): string[] {
  return Array.from(
    new Set(records.map((record) => record[field]).filter((value): value is string => typeof value === "string" && value.trim().length > 0))
  ).sort((a, b) => a.localeCompare(b, "es"));
}

function getQualityRef(item: QualityItem): string | null {
  return item.kind === "granel" ? item.oe : item.oa;
}

function workRef(item: WorkItem | null | undefined): string | null {
  return item?.oeRef ?? item?.oaRef ?? null;
}

function splitQuantity(quantity: string | null | undefined, fallbackUnit?: string | null): { quantity: string | null; unit: string | null } {
  if (!quantity) return { quantity: null, unit: fallbackUnit ?? null };
  const match = /^([\d.,]+)\s*(.*)$/.exec(quantity.trim());
  if (!match) return { quantity, unit: fallbackUnit ?? null };
  return { quantity: match[1] || quantity, unit: match[2] || fallbackUnit || null };
}

function KpiTile({ label, value, tone }: { label: string; value: number; tone?: "ok" | "warn" | "danger" }) {
  const toneClass =
    tone === "ok" ? "text-[var(--genus-success)]" : tone === "danger" ? "text-[var(--genus-error)]" : tone === "warn" ? "text-amber-700" : "text-[var(--os-text)]";
  return (
    <div className="rounded-[var(--os-radius)] border border-[var(--os-border)] bg-[var(--os-surface)] p-4">
      <p className="text-xs font-medium uppercase tracking-wide text-[var(--os-text-muted)]">{label}</p>
      <p className={`mt-1 text-2xl font-semibold tabular-nums ${toneClass}`}>{value}</p>
    </div>
  );
}

/** Fila de la planilla de Entregados: el registro del trabajo + (si tiene 2 o más entregas) la entrega que representa esta fila. */
type DeliveryRow = DeliveryRecord & { __e: DeliveryRowEntry<DeliveryRecord> };
const fmtU = (n: number) => new Intl.NumberFormat("es-AR").format(n);

export function EntregadosView() {
  const workspace = useRequiredWorkspace();
  const { sectorId } = usePreviewSession();
  const { showToast } = usePreviewContext();
  const canMutate = canMutateDeliveries(sectorId);
  const { getQualityStatus, refreshDecisions } = useOperationalStore();

  const calidad = useOperationalPlan("CALIDAD");
  const elaboracion = useOperationalPlan("ELABORACION");
  const masivo = useOperationalPlan("ENVASADO_MASIVO");
  const premium = useOperationalPlan("ENVASADO_PREMIUM");
  const codificado = useOperationalPlan("CODIFICADO");

  const [tab, setTab] = useState<EntregadosTab>("entregados");
  const [tick, setTick] = useState(0);
  const [editWork, setEditWork] = useState<EditDeliveredWorkTarget | null>(null);
  const [deliveries, setDeliveries] = useState<DeliveryRecord[]>([]);
  const [deliveriesLoading, setDeliveriesLoading] = useState(true);
  const [deliveriesError, setDeliveriesError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [product, setProduct] = useState("");
  const [client, setClient] = useState("");
  const [codigo, setCodigo] = useState("");
  const [lote, setLote] = useState("");
  const [sector, setSector] = useState("");
  const [month, setMonth] = useState("");
  const [year, setYear] = useState("");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [timeliness, setTimeliness] = useState<TimelinessFilter>("todos");
  const [sort, setSort] = useSortPreference("entregados", "actual_desc", ENTREGADOS_SORT_KEYS);
  const [page, setPage] = useState(1);
  const [deliveryTarget, setDeliveryTarget] = useState<QualityItem | null>(null);
  const [deliveryProgress, setDeliveryProgress] = useState<DeliveryProgress | null>(null);
  const [detail, setDetail] = useState<DeliveryRecord | null>(null);
  // Cajas REALES de cada entrega (renglones de entrega): se cargan junto con el listado y no dependen de Remitos.
  const [deliveryLines, setDeliveryLines] = useState<DeliveryLineLike[]>([]);
  const [detailLines, setDetailLines] = useState<
    Array<{ id: string; sequence: number; quantity: number; unit: string | null; kind: string; status: string; actualDeliveredAt: string; remito: string | null; deliveredBy?: string | null; deliveredBySector?: string | null; cumulativeAfter?: number | null; pendingAfter?: number | null; packingGroups?: Array<{ cajas: number; unidadesPorCaja: number }> | null }>
  >([]);
  const [filesRef, setFilesRef] = useState<string | null>(null);
  const [deleteGuideTarget, setDeleteGuideTarget] = useState<DeliveryRecord | null>(null);
  const [deleteGuideStep, setDeleteGuideStep] = useState<"explain" | "reason" | "confirm">("explain");
  const [deleteReason, setDeleteReason] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  const [bulkPending, setBulkPending] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);

  const workItemsById = useMemo(() => {
    if (tick < 0) return new Map<string, WorkItem>();
    const items = [
      ...(elaboracion.data?.workItems ?? []),
      ...(masivo.data?.workItems ?? []),
      ...(premium.data?.workItems ?? []),
      ...(codificado.data?.workItems ?? []),
      ...listAllManualWorkItems(),
    ];
    return new Map(items.map((item) => [item.id, item]));
  }, [
    elaboracion.data?.workItems,
    masivo.data?.workItems,
    premium.data?.workItems,
    codificado.data?.workItems,
    tick,
  ]);

  // Historial de entregas (parciales) del detalle abierto.
  useEffect(() => {
    if (!detail) {
      setDetailLines([]);
      return;
    }
    let cancelled = false;
    void fetch(`/api/v1/deliveries?workItemId=${encodeURIComponent(detail.workItemId)}`, { credentials: "include", cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { lines?: typeof detailLines } | null) => {
        if (!cancelled) setDetailLines(data?.lines ?? []);
      })
      .catch(() => {
        if (!cancelled) setDetailLines([]);
      });
    return () => {
      cancelled = true;
    };
  }, [detail]);

  const lotsByLote = useMemo(() => {
    if (tick < 0) return new Map<string, ReturnType<typeof getAllAsignacionLotes>[number]>();
    const map = new Map<string, ReturnType<typeof getAllAsignacionLotes>[number]>();
    for (const item of getAllAsignacionLotes()) {
      if (item.lote) map.set(item.lote, item);
    }
    return map;
  }, [tick]);

  const qualityItems = useMemo(() => {
    const seed = calidad.data?.qualityItems ?? [];
    return applyQualityDecisionsToItems(seed, getQualityStatus);
  }, [calidad.data?.qualityItems, getQualityStatus]);

  // Entregados — fuente de verdad: Neon (work_item_deliveries), no localStorage.
  // Sobrevive refresh, logout/login, otra PC, cold start y nuevo deployment.
  const fetchDeliveries = useCallback(async (): Promise<DeliveryRecord[]> => {
    const res = await fetch("/api/v1/deliveries", { credentials: "include", cache: "no-store" });
    if (!res.ok) {
      throw new Error(`No se pudieron cargar las entregas (HTTP ${res.status}).`);
    }
    const data = (await res.json().catch(() => null)) as { deliveries?: DeliveryRecord[]; deliveryLines?: DeliveryLineLike[] } | null;
    if (!data) {
      throw new Error("Respuesta inválida del servidor al cargar entregas.");
    }
    setDeliveryLines(data.deliveryLines ?? []);
    return data.deliveries ?? [];
  }, []);

  useEffect(() => {
    let cancelled = false;
    setDeliveriesError(null);
    void fetchDeliveries()
      .then((rows) => {
        if (!cancelled) setDeliveries(rows);
      })
      .catch((err) => {
        if (cancelled) return;
        // No colapsar a "sin entregas" — una falla real de red/servidor no
        // es lo mismo que "todavía no hay entregas" (ver auditoría de
        // integridad operativa: un error silencioso acá puede hacer creer
        // a Producción que nada se entregó cuando en realidad no se pudo
        // consultar Neon).
        setDeliveriesError(
          err instanceof Error ? err.message : "No se pudieron cargar las entregas."
        );
      })
      .finally(() => {
        if (!cancelled) setDeliveriesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [fetchDeliveries, tick]);

  // Solo las entregas COMPLETAS sacan un trabajo de «Pendientes de entrega»: una entrega parcial deja saldo pendiente.
  const deliveryByWorkItemId = useMemo(() => {
    const map = new Map<string, DeliveryRecord>();
    for (const record of deliveries) {
      if (record.status === "ENTREGADO" && !record.annulledAt && record.deliveryComplete !== false) {
        map.set(record.workItemId, record);
      }
    }
    return map;
  }, [deliveries]);

  // Circuito sin Calidad: pendiente de entrega = terminado (`revision`) sin entrega completa, ya no «aprobado».
  const pendingApproved = useMemo(() => {
    if (tick < 0) return [];
    return qualityItems
      .filter((item) => isReadyForDelivery(item) && item.relatedWorkItemId)
      .filter((item) => !deliveryByWorkItemId.has(item.relatedWorkItemId!))
      .sort((a, b) => (a.deliveryDate ?? "").localeCompare(b.deliveryDate ?? ""));
  }, [qualityItems, tick, deliveryByWorkItemId]);

  const activeDeliveries = useMemo(
    () =>
      deliveries
        .filter((d) => d.status === "ENTREGADO" && !d.archived)
        .sort((a, b) => b.actualDeliveredAt.localeCompare(a.actualDeliveredAt)),
    [deliveries]
  );

  const archivedDeliveries = useMemo(
    () =>
      deliveries
        .filter((d) => d.status === "ENTREGADO" && d.archived)
        .sort((a, b) => (b.archivedAt ?? "").localeCompare(a.archivedAt ?? "")),
    [deliveries]
  );

  const filteredDeliveries = useMemo(() => {
    const q = search.trim().toLowerCase();
    const filtered = activeDeliveries
      .filter((record) => {
        if (q) {
          const haystack = [
            record.product,
            record.codigo,
            record.client,
            record.lote,
            record.remito,
            remitoNumbersText(record.id, null, deliveryLines),
            record.receivedBy,
            record.observations,
          ].join(" ").toLowerCase();
          if (!haystack.includes(q)) return false;
        }
        if (product && record.product !== product) return false;
        if (client && record.client !== client) return false;
        if (codigo && record.codigo !== codigo) return false;
        if (lote && record.lote !== lote) return false;
        if (sector && record.sourceSector !== sector) return false;
        const actualDate = record.actualDeliveredAt.slice(0, 10);
        if (month && actualDate.slice(5, 7) !== month) return false;
        if (year && actualDate.slice(0, 4) !== year) return false;
        if (fromDate && actualDate < fromDate) return false;
        if (toDate && actualDate > toDate) return false;
        if (timeliness === "en_fecha" && isLateDelivery(record)) return false;
        if (timeliness === "fuera_fecha" && !isLateDelivery(record)) return false;
        return true;
      });
    // Ordenar SIEMPRE sobre el array filtrado COMPLETO, antes del slice de
    // paginación de más abajo (pagedDeliveries) — nunca sobre la página visible.
    return applySort(filtered, ENTREGADOS_SORT_OPTIONS, sort);
  }, [activeDeliveries, client, codigo, deliveryLines, fromDate, lote, month, product, search, sector, sort, timeliness, toDate, year]);

  const pagedDeliveries = filteredDeliveries.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const totalPages = Math.max(1, Math.ceil(filteredDeliveries.length / PAGE_SIZE));
  const visibleIds = useMemo(() => pagedDeliveries.map((r) => r.id), [pagedDeliveries]);
  // Producción ve CADA entrega parcial por separado (fecha, cajas, observaciones). En modo selección (archivar varias) se mantiene una fila por trabajo.
  const deliveryRowsBase = useMemo<DeliveryRowEntry<DeliveryRecord>[]>(
    () => expandDeliveryRows(pagedDeliveries, deliveryLines),
    [pagedDeliveries, deliveryLines]
  );
  const sel = useListSelectionMode(visibleIds);
  const deliveryRows: DeliveryRow[] = (sel.active ? pagedDeliveries.map((record) => ({ record, line: null, index: 0, count: 1, totalUnits: 0, totalCajas: 0, withoutBoxes: 0, key: record.id })) : deliveryRowsBase).map((e) => ({ ...e.record, __e: e }));

  const periodCount = filteredDeliveries.length;
  const deliveredToday = activeDeliveries.filter((record) => record.actualDeliveredAt.slice(0, 10) === todayIso()).length;
  const lateCount = filteredDeliveries.filter(isLateDelivery).length;

  const openDeliveryModal = useCallback(
    (item: QualityItem) => {
      setActionError(null);
      const open = () => setDeliveryTarget(item);
      if (!item.relatedWorkItemId) {
        setDeliveryProgress(null);
        open();
        return;
      }
      void fetchDeliveryProgress({ email: workspace.context.email, sector: sectorId }, item.relatedWorkItemId)
        .then(setDeliveryProgress)
        .catch(() => setDeliveryProgress(null))
        .finally(open);
    },
    [workspace.context.email, sectorId]
  );

  const selectedPendingMeta = useMemo(() => {
    if (!deliveryTarget) return null;
    const work = deliveryTarget.relatedWorkItemId ? workItemsById.get(deliveryTarget.relatedWorkItemId) : null;
    const lot = deliveryTarget.lote ? lotsByLote.get(deliveryTarget.lote) : undefined;
    const quantityParts = splitQuantity(deliveryTarget.quantity, work?.unit);
    // Regla definitiva: la cantidad entregada al cliente es lo físicamente
    // embalado (packedUnits = SUM(cajas × unidadesPorCaja)) cuando hubo
    // cierre físico; si no, cae a la cantidad histórica del ítem de
    // Calidad (compat). Nunca la cantidad producida cruda, y nunca
    // producido-menos-muestras — muestras es metadata, no participa acá.
    const deliverable = resolveWorkItemPackedUnits(work);
    return {
      work,
      lot,
      product: deliveryTarget.product || lot?.producto || work?.product || "Producto",
      codigo: lot?.codigo ?? null,
      client: deliveryTarget.client || work?.client || null,
      lote: deliveryTarget.lote ?? work?.loteRef ?? null,
      sourceSector: deliveryTarget.receivedFrom ?? work?.sector ?? "ELABORACION",
      quantity: deliverable != null ? String(deliverable) : quantityParts.quantity ?? work?.quantity ?? null,
      unit: quantityParts.unit ?? work?.unit ?? null,
      plannedDeliveryDate: work?.deliveryDate ?? deliveryTarget.deliveryDate ?? work?.plannedDate ?? null,
      ref: getQualityRef(deliveryTarget) ?? workRef(work),
    };
  }, [deliveryTarget, lotsByLote, workItemsById]);

  /** Registra la entrega (total o parcial) con el diálogo compartido. Errores: se relanzan al diálogo. */
  const confirmDelivery = useCallback(
    async (payload: DeliverWorkPayload) => {
      if (!deliveryTarget || !deliveryTarget.relatedWorkItemId || !selectedPendingMeta) return;
      const gate = validateDeliverWorkActor(sectorId);
      if (!gate.ok) {
        showToast(gate.error, "info");
        throw new Error(gate.error);
      }
      const result = await postCircuitDelivery(
        { email: workspace.context.email, sector: sectorId },
        {
          workItemId: deliveryTarget.relatedWorkItemId,
          actorSectorId: sectorId,
          deliverQuantity: payload.deliverQuantity,
          confirmProduced: payload.confirmProduced === true,
          idempotencyKey: payload.idempotencyKey,
          actualDeliveredAt: payload.actualDeliveredAt,
          remito: payload.remito,
          receivedBy: payload.receivedBy,
          observations: payload.observations,
        deliveryPackingGroups: payload.deliveryPackingGroups ?? null,
          plannedDeliveryDate: selectedPendingMeta.plannedDeliveryDate,
          codigo: selectedPendingMeta.codigo,
          sourceSector: selectedPendingMeta.sourceSector,
        }
      );
      refreshDecisions();
      setTick((value) => value + 1);
      showToast(
        result.complete
          ? "Entrega confirmada."
          : `Entrega parcial registrada. Saldo pendiente: ${result.pending ?? "—"}.`
      );
    },
    [deliveryTarget, refreshDecisions, sectorId, selectedPendingMeta, showToast, workspace.context.email]
  );

  const executeArchive = useCallback(async (record: DeliveryRecord) => {
    const result = await postArchiveDelivery({ id: record.id, actorSectorId: sectorId });
    if (!result.ok) {
      showToast(result.error, "info");
      throw new Error(result.error);
    }
    setTick((value) => value + 1);
    showToast("Entrega archivada.");
  }, [sectorId, showToast]);

  const executeRestore = useCallback(async (record: DeliveryRecord) => {
    const result = await postRestoreDelivery({ id: record.id, actorSectorId: sectorId });
    if (!result.ok) {
      showToast(result.error, "info");
      throw new Error(result.error);
    }
    setTick((value) => value + 1);
    showToast("Entrega restaurada.");
  }, [sectorId, showToast]);

  const openEditDelivered = useCallback((record: DeliveryRecord) => {
    setEditWork({
      deliveryRecordId: record.id,
      workItemId: String(record.workItemId).replace(/^native:/, ""),
      client: record.client ?? "",
      product: record.product,
      lote: record.lote,
      unit: record.unit ?? "un.",
      plannedQuantity: record.plannedQuantity ?? null,
      quantity: record.quantity,
      observations: record.observations,
      packingGroups: record.packingGroups ?? [],
    });
  }, []);

  const handleDeliveryLifecycle = useCallback(
    async (record: DeliveryRecord, action: LifecycleAction, reason: string) => {
      if (action === "archivar") {
        await executeArchive(record);
        return;
      }
      if (action === "restaurar") {
        await executeRestore(record);
        return;
      }
      if (action === "anular") {
        const result = await postAnnulDelivery({ id: record.id, reason, actorSectorId: sectorId });
        if (!result.ok) {
          showToast(result.error, "info");
          throw new Error(result.error);
        }
        const existingProgress = getWorkProgress(result.record.workItemId);
        recordWorkProgress(result.record.workItemId, {
          finishedQty: existingProgress?.finishedQty ?? "",
          observation: existingProgress?.observation ?? "",
          status: "revision",
          updatedBy: workspace.context.displayName,
        });
        refreshDecisions();
        setTick((value) => value + 1);
        showToast("Entrega anulada. El trabajo vuelve a pendientes de entrega.");
      }
    },
    [executeArchive, executeRestore, refreshDecisions, sectorId, showToast, workspace.context.displayName]
  );

  const executeHardDelete = useCallback(
    async (record: DeliveryRecord, reason: string) => {
      const result = await postDeleteDeliveryRecord({ id: record.id, reason, actorSectorId: sectorId });
      if (!result.ok) {
        showToast(result.error, "info");
        throw new Error(result.error);
      }
      setTick((value) => value + 1);
      showToast("Entrega eliminada definitivamente. Queda auditoría REGISTRO_ELIMINADO.");
    },
    [sectorId, showToast]
  );

  const closeDeleteGuide = useCallback(() => {
    setDeleteGuideTarget(null);
    setDeleteGuideStep("explain");
    setDeleteReason("");
    setActionError(null);
  }, []);

  const openDeleteGuide = useCallback((record: DeliveryRecord) => {
    setDeleteGuideTarget(record);
    setDeleteReason("");
    setActionError(null);
    setDeleteGuideStep(record.archived ? "reason" : "explain");
  }, []);

  const executeGuidedDelete = useCallback(async () => {
    if (!deleteGuideTarget) return;
    const reason = deleteReason;

    let target = deleteGuideTarget;

    if (!target.archived && target.status === "ENTREGADO") {
      const archiveResult = await postArchiveDelivery({ id: target.id, actorSectorId: sectorId });
      if (!archiveResult.ok) {
        setActionError(archiveResult.error);
        showToast(archiveResult.error, "info");
        return;
      }
      target = archiveResult.record;
    }

    const result = await postDeleteDeliveryRecord({ id: target.id, reason, actorSectorId: sectorId });
    if (!result.ok) {
      setActionError(result.error);
      showToast(result.error, "info");
      return;
    }
    closeDeleteGuide();
    setTick((value) => value + 1);
    showToast("Entrega eliminada definitivamente. Queda auditoría REGISTRO_ELIMINADO.");
  }, [closeDeleteGuide, deleteGuideTarget, deleteReason, sectorId, showToast]);

  // Una fila por entrega cuando el trabajo tiene varias: SOLO las cajas de ESA entrega; si no, las del registro.
  const entriesOf = (record: DeliveryRow) =>
    record.__e.count > 1 && record.__e.line
      ? [{ key: record.__e.line.id, label: `Entrega #${record.__e.line.sequence}`, breakdown: packingBreakdown(record.__e.line.packingGroups) }]
      : deliveryPackingEntries(record, deliveryLines);

  const deliveryColumns: OperationalTableColumn<DeliveryRow>[] = [
    { key: "actual", header: "Entregado", render: (record) => formatDateTime(record.__e.line?.actualDeliveredAt && record.__e.count > 1 ? record.__e.line.actualDeliveredAt : record.actualDeliveredAt) },
    {
      key: "remitoNro",
      header: "Remito Nº",
      hideOnMobile: true,
      text: (record) => remitoNumbersText(record.id, record.__e.line, deliveryLines),
      render: (record) => remitoNumbersText(record.id, record.__e.line, deliveryLines),
    },
    {
      key: "product",
      header: "Producto",
      text: (record) =>
        record.__e.count > 1
          ? `${record.product} · Entrega #${record.__e.line?.sequence} de ${record.__e.count}${record.__e.index === 0 ? ` · TOTAL RECIBIDO ${fmtU(record.__e.totalUnits)} u. · ${fmtU(record.__e.totalCajas)} cajas` : ""}`
          : record.product,
      render: (record) => (
        <div>
          <p>{record.product}</p>
          {record.__e.count > 1 ? (
            <p className="text-xs text-[var(--os-text-muted)]" data-testid="entrega-row-label">
              Entrega #{record.__e.line?.sequence} de {record.__e.count}
              {record.__e.line?.observations ? ` · ${record.__e.line.observations}` : ""}
            </p>
          ) : null}
          {record.__e.count > 1 && record.__e.index === 0 ? (
            <p className="text-xs font-medium text-[var(--os-text)]" data-testid="entrega-row-total">
              Total recibido: {fmtU(record.__e.totalUnits)} u. · {fmtU(record.__e.totalCajas)} cajas ({record.__e.count} entregas)
              {record.__e.withoutBoxes > 0 ? ` · ${record.__e.withoutBoxes} sin detalle de cajas` : ""}
            </p>
          ) : null}
        </div>
      ),
    },
    {
      key: "cajas",
      header: "Cajas",
      headerTitle: "Cajas y unidades por caja registradas en ESTA entrega",
      // Texto para la planilla (la vista de lista usa el componente de abajo).
      text: (record) =>
        entriesOf(record)
          .map((e) => `${e.label ? `${e.label}: ` : ""}${e.breakdown ? `${unitsAndCajasText(e.breakdown)} (${e.breakdown.short})` : "Sin detalle de cajas registrado"}`)
          .join(" | "),
      render: (record) => (
        <div className="space-y-1" data-testid="entregado-cajas">
          {entriesOf(record).map((e) => (
            <PackingSummary key={e.key} breakdown={e.breakdown} label={e.label} testId="entregado-packing" />
          ))}
        </div>
      ),
    },
    {
      key: "client",
      header: "Cliente",
      hideOnMobile: true,
      render: (record) => displayField(record.client),
    },
    {
      key: "codigo",
      header: "Código",
      hideOnMobile: true,
      render: (record) => <span className="font-mono text-xs">{displayField(record.codigo)}</span>,
    },
    {
      key: "lote",
      header: "Lote",
      hideOnMobile: true,
      render: (record) => <span className="font-mono text-xs">{displayField(record.lote)}</span>,
    },
    {
      key: "sector",
      header: "Origen",
      hideOnMobile: true,
      render: (record) => SECTOR_LABELS[record.sourceSector],
    },
    {
      key: "status",
      header: "Estado",
      render: (record) => record.__e.count > 1 && record.__e.index > 0 ? (
        <span className="text-xs text-[var(--os-text-muted)]">↳ Entrega #{record.__e.line?.sequence}</span>
      ) : (
        <div className="space-y-1">
          <StatusChip status={isLateDelivery(record) ? "fuera_fecha" : "en_fecha"} />
          {record.deliveryComplete === false ? (
            <p className="text-xs font-medium text-[var(--genus-warning)]" data-testid="delivery-partial-badge">
              Parcial · saldo {record.pendingBalance ?? "—"} {record.unit ?? ""}
            </p>
          ) : null}
        </div>
      ),
    },
    {
      key: "actions",
      header: "Acción",
      render: (record) => record.__e.count > 1 && record.__e.index > 0 ? (
        <span className="text-xs text-[var(--os-text-muted)]">Acciones en la primera fila del trabajo</span>
      ) : (
        <div className="flex flex-wrap items-center justify-end gap-1">
          <DeliveryLifecycleActions
            record={record}
            canMutate={canMutate}
            onOpen={() => setDetail(record)}
            primaryLabel="Ver detalle"
            onAction={(action, reason) => handleDeliveryLifecycle(record, action, reason)}
          />
          {canMutate && record.status === "ENTREGADO" && !record.archived ? (
            <button type="button" className="min-h-9 rounded border border-[var(--os-border)] px-2 text-xs font-medium" onClick={() => openEditDelivered(record)} data-testid="edit-delivered-work">
              Editar trabajo entregado
            </button>
          ) : null}
        </div>
      ),
    },
  ];

  const pendingColumns: OperationalTableColumn<QualityItem>[] = [
    {
      key: "origin",
      header: "Origen",
      hideOnMobile: true,
      render: (item) => (item.receivedFrom ? SECTOR_LABELS[item.receivedFrom] : "Planilla"),
    },
    { key: "product", header: "Producto", render: (item) => item.product },
    {
      key: "client",
      header: "Cliente",
      hideOnMobile: true,
      render: (item) => item.client,
    },
    {
      key: "lote",
      header: "Lote",
      hideOnMobile: true,
      render: (item) => <span className="font-mono text-xs">{displayField(item.lote)}</span>,
    },
    {
      key: "quantity",
      header: "Cantidad",
      hideOnMobile: true,
      render: (item) => displayField(item.quantity),
    },
    {
      key: "ref",
      header: "OE / OA",
      hideOnMobile: true,
      render: (item) => <span className="font-mono text-xs">{displayField(getQualityRef(item))}</span>,
    },
    { key: "status", header: "Estado", render: () => <StatusChip status="revision" /> },
    {
      key: "warning",
      header: "",
      render: (item) => {
        const wi = workItemsById.get(item.relatedWorkItemId ?? qualityItemProgressKey(item)) ?? null;
        return wi ? (
          <WorkItemWarningBadge item={wi} onSelectField={() => openDeliveryModal(item)} />
        ) : null;
      },
    },
    {
      key: "actions",
      header: "Acción",
      render: (item) => canDeliverWork(sectorId) ? (
        <Button size="sm" variant="primary" onClick={() => openDeliveryModal(item)}>
          Registrar entrega
        </Button>
      ) : (
        <span className="text-xs text-[var(--os-text-muted)]">Solo Producción</span>
      ),
    },
  ];

  const archivedColumns: OperationalTableColumn<DeliveryRecord>[] = [
    { key: "archived", header: "Archivado", render: (record) => formatDateTime(record.archivedAt) },
    {
      key: "actual",
      header: "Entregado",
      hideOnMobile: true,
      render: (record) => formatDateTime(record.actualDeliveredAt),
    },
    { key: "product", header: "Producto", render: (record) => record.product },
    {
      key: "client",
      header: "Cliente",
      hideOnMobile: true,
      render: (record) => displayField(record.client),
    },
    {
      key: "lote",
      header: "Lote",
      hideOnMobile: true,
      render: (record) => <span className="font-mono text-xs">{displayField(record.lote)}</span>,
    },
    {
      key: "actions",
      header: "Acción",
      render: (record) => (
        <DeliveryLifecycleActions
          record={record}
          canMutate={canMutate}
          onOpen={() => setDetail(record)}
          primaryLabel="Ver detalle"
          includeHardDelete
          hardDeleteDecision={
            deliveryLifecycleActions({
              id: record.id,
              status: record.status,
              archived: record.archived,
            }).eliminarDefinitivo
          }
          onAction={(action, reason) => handleDeliveryLifecycle(record, action, reason)}
          onHardDelete={(reason) => executeHardDelete(record, reason)}
        />
      ),
    },
  ];

  const detailWork = detail ? workItemsById.get(detail.workItemId) : null;
  const detailRef = detail ? workRef(detailWork) : null;

  return (
    <TwinShell title="Entregados">
      <div className="space-y-6">
        <header className="space-y-2">
          <h2 className="text-2xl font-semibold tracking-tight">Entregados</h2>
          <p className="text-sm text-[var(--os-text-muted)]">
            Producción registra las entregas (totales o parciales) sin aprobación previa, archiva registros y puede anular una entrega para devolverla a pendientes.
          </p>
          <p className="text-sm text-[var(--os-text-muted)]">
            <strong className="font-medium text-[var(--os-text)]">Descartar notificación</strong> solo oculta el
            aviso en Creamy; no modifica la entrega.{" "}
            <strong className="font-medium text-[var(--os-text)]">Archivar</strong> saca la entrega de la lista
            principal pero permite restaurarla desde Archivados.{" "}
            <strong className="font-medium text-[var(--os-text)]">Borrar entrega</strong> elimina el registro
            visible y no se puede deshacer; queda solo una huella de auditoría (REGISTRO_ELIMINADO).
          </p>
          {!canMutate && (
            <p className="rounded-[var(--os-radius-sm)] border border-[var(--os-border)] bg-[var(--os-surface)] px-4 py-3 text-sm text-[var(--os-text-muted)]">
              Vista de consulta. Solo Producción puede marcar, anular, archivar o eliminar entregas.
            </p>
          )}
        </header>

        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <KpiTile label="Pendientes entrega" value={pendingApproved.length} tone="warn" />
          <KpiTile label="Entregados hoy" value={deliveredToday} tone="ok" />
          <KpiTile label="En período" value={periodCount} />
          <KpiTile label="Fuera de fecha" value={lateCount} tone="danger" />
        </div>

        <OperationalTabs
          tabs={TABS.map((item) => ({
            ...item,
            count: item.id === "entregados" ? activeDeliveries.length : item.id === "archivados" ? archivedDeliveries.length : pendingApproved.length,
          }))}
          activeId={tab}
          onChange={(id) => setTab(id as EntregadosTab)}
        />

        {tab === "entregados" && (
          <section className="space-y-4">
            <div className="grid grid-cols-1 gap-3 rounded-[var(--os-radius)] border border-[var(--os-border)] bg-[var(--os-surface)] p-4 md:grid-cols-3 lg:grid-cols-6">
              <input value={search} onChange={(e) => { setSearch(e.target.value); setPage(1); }} placeholder="Buscar" className="rounded border border-[var(--os-border)] px-3 py-2 text-sm" />
              <select value={product} onChange={(e) => { setProduct(e.target.value); setPage(1); }} className="rounded border border-[var(--os-border)] px-3 py-2 text-sm">
                <option value="">Producto</option>
                {uniqueOptions(activeDeliveries, "product").map((value) => <option key={value} value={value}>{value}</option>)}
              </select>
              <select value={client} onChange={(e) => { setClient(e.target.value); setPage(1); }} className="rounded border border-[var(--os-border)] px-3 py-2 text-sm">
                <option value="">Cliente</option>
                {uniqueOptions(activeDeliveries, "client").map((value) => <option key={value} value={value}>{value}</option>)}
              </select>
              <select value={codigo} onChange={(e) => { setCodigo(e.target.value); setPage(1); }} className="rounded border border-[var(--os-border)] px-3 py-2 text-sm">
                <option value="">Código</option>
                {uniqueOptions(activeDeliveries, "codigo").map((value) => <option key={value} value={value}>{value}</option>)}
              </select>
              <select value={lote} onChange={(e) => { setLote(e.target.value); setPage(1); }} className="rounded border border-[var(--os-border)] px-3 py-2 text-sm">
                <option value="">Lote</option>
                {uniqueOptions(activeDeliveries, "lote").map((value) => <option key={value} value={value}>{value}</option>)}
              </select>
              <select value={sector} onChange={(e) => { setSector(e.target.value); setPage(1); }} className="rounded border border-[var(--os-border)] px-3 py-2 text-sm">
                <option value="">Sector</option>
                {PRODUCING_SECTORS.map((value) => <option key={value} value={value}>{SECTOR_LABELS[value]}</option>)}
              </select>
              <input value={month} onChange={(e) => { setMonth(e.target.value.replace(/\D/g, "").slice(0, 2)); setPage(1); }} placeholder="Mes (MM)" maxLength={2} className="rounded border border-[var(--os-border)] px-3 py-2 text-sm" />
              <input value={year} onChange={(e) => { setYear(e.target.value); setPage(1); }} placeholder="Año" maxLength={4} className="rounded border border-[var(--os-border)] px-3 py-2 text-sm" />
              <input type="date" value={fromDate} onChange={(e) => { setFromDate(e.target.value); setPage(1); }} className="rounded border border-[var(--os-border)] px-3 py-2 text-sm" />
              <input type="date" value={toDate} onChange={(e) => { setToDate(e.target.value); setPage(1); }} className="rounded border border-[var(--os-border)] px-3 py-2 text-sm" />
              <select value={timeliness} onChange={(e) => { setTimeliness(e.target.value as TimelinessFilter); setPage(1); }} className="rounded border border-[var(--os-border)] px-3 py-2 text-sm">
                <option value="todos">En fecha / fuera</option>
                <option value="en_fecha">En fecha</option>
                <option value="fuera_fecha">Fuera de fecha</option>
              </select>
              <SortSelect
                value={sort}
                onChange={(key) => {
                  setSort(key);
                  setPage(1);
                }}
                options={ENTREGADOS_SORT_OPTIONS}
                testId="entregados-sort"
              />
            </div>
            {canMutate &&
              (!sel.active ? (
                <ListSelectionEnterButton onClick={sel.enter} />
              ) : (
                <ListSelectionToolbar
                  selectedCount={sel.selectedCount}
                  onSelectAll={sel.selectAllVisible}
                  onDeselectAll={sel.deselectAll}
                  onDelete={() => setBulkPending(true)}
                  onCancel={sel.cancel}
                  busy={bulkBusy}
                  deleteLabel="Archivar seleccionados"
                />
              ))}
            {deliveriesError ? (
              <p
                role="alert"
                data-testid="deliveries-error-banner"
                className="rounded border border-[var(--genus-error,#b91c1c)] bg-[var(--genus-error-bg,#fef2f2)] px-3 py-2 text-sm text-[var(--genus-error,#b91c1c)]"
              >
                {deliveriesError} No se muestran entregas hasta reintentar — no significa que no
                haya entregas registradas.
              </p>
            ) : null}
            <OperationalTable
              columns={deliveryColumns}
              rows={deliveryRows}
              rowKey={(record) => record.__e.key}
              emptyMessage={
                deliveriesLoading
                  ? "Cargando entregas..."
                  : deliveriesError
                    ? "No se pudo verificar — ver error arriba."
                    : "Sin entregas para los filtros seleccionados."
              }
              selection={sel.active ? { active: true, isSelected: sel.isSelected, onToggle: sel.toggle } : undefined}
            />
            <div className="flex items-center justify-between text-sm text-[var(--os-text-muted)]">
              <span>{filteredDeliveries.length} resultado(s)</span>
              <div className="flex items-center gap-2">
                <Button variant="secondary" size="sm" disabled={page <= 1} onClick={() => setPage((value) => Math.max(1, value - 1))}>Anterior</Button>
                <span>Página {page} de {totalPages}</span>
                <Button variant="secondary" size="sm" disabled={page >= totalPages} onClick={() => setPage((value) => Math.min(totalPages, value + 1))}>Siguiente</Button>
              </div>
            </div>
          </section>
        )}

        {tab === "archivados" && (
          <OperationalTable columns={archivedColumns} rows={archivedDeliveries} rowKey={(record) => record.id} emptyMessage={deliveriesLoading ? "Cargando entregas..." : "No hay entregas archivadas."} />
        )}

        {tab === "pendientes" && (
          <OperationalTable columns={pendingColumns} rows={pendingApproved} rowKey={(item) => item.id} emptyMessage={calidad.loading ? "Cargando trabajos terminados..." : "No hay trabajos pendientes de entrega."} />
        )}
      </div>

      {deliveryTarget && selectedPendingMeta ? (
        <DeliverWorkDialog
          open
          onOpenChange={(open) => !open && setDeliveryTarget(null)}
          item={selectedPendingMeta.work}
          productLabel={selectedPendingMeta.product}
          clientLabel={selectedPendingMeta.client}
          title="Registrar entrega"
          target={resolveDeliveryTarget({
            unit: selectedPendingMeta.unit,
            deliverableUnits: selectedPendingMeta.work ? resolveWorkItemPackedUnits(selectedPendingMeta.work) : null,
            packagingTotalUnits: selectedPendingMeta.work?.packagingTotalUnits ?? null,
            finishedQty: deliveryTarget.finishedQty ?? deliveryTarget.quantity ?? null,
            plannedQuantity: deliveryTarget.plannedQuantity ?? selectedPendingMeta.work?.quantity ?? null,
          })}
          unit={selectedPendingMeta.unit}
          progress={deliveryProgress}
          notice={
            <dl className="grid grid-cols-2 gap-3 text-sm md:grid-cols-3">
              <div><dt className="text-xs uppercase text-[var(--os-text-muted)]">Código</dt><dd className="font-mono text-xs">{displayField(selectedPendingMeta.codigo)}</dd></div>
              <div><dt className="text-xs uppercase text-[var(--os-text-muted)]">Lote</dt><dd className="font-mono text-xs">{displayField(selectedPendingMeta.lote)}</dd></div>
              <div><dt className="text-xs uppercase text-[var(--os-text-muted)]">Origen</dt><dd>{SECTOR_LABELS[selectedPendingMeta.sourceSector]}</dd></div>
              <div><dt className="text-xs uppercase text-[var(--os-text-muted)]">Entrega planificada</dt><dd>{formatDate(selectedPendingMeta.plannedDeliveryDate)}</dd></div>
              <div><dt className="text-xs uppercase text-[var(--os-text-muted)]">OE/OA</dt><dd className="font-mono text-xs">{displayField(selectedPendingMeta.ref)}</dd></div>
            </dl>
          }
          onConfirm={confirmDelivery}
        />
      ) : null}

      {editWork ? (
        <EditDeliveredWorkDialog
          target={editWork}
          onClose={() => setEditWork(null)}
          onSaved={(message) => {
            setEditWork(null);
            setDetail(null);
            setTick((t) => t + 1); // recarga Entregados desde la base: la tarjeta y el detalle muestran los datos nuevos de inmediato
            showToast(message, "success");
          }}
        />
      ) : null}
      <Dialog open={detail !== null} onOpenChange={(open) => !open && setDetail(null)}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>Detalle de entrega</DialogTitle>
            <DialogDescription>{detail?.product} · {detail?.client ?? "Sin cliente"}</DialogDescription>
          </DialogHeader>
          {detail && (
            <div className="space-y-4">
              <dl className="grid grid-cols-2 gap-3 text-sm md:grid-cols-3">
                <div><dt className="text-xs uppercase text-[var(--os-text-muted)]">Entregado</dt><dd>{formatDateTime(detail.actualDeliveredAt)}</dd></div>
                <div><dt className="text-xs uppercase text-[var(--os-text-muted)]">Planificado</dt><dd>{formatDate(detail.plannedDeliveryDate)}</dd></div>
                <div><dt className="text-xs uppercase text-[var(--os-text-muted)]">Estado</dt><dd>{isLateDelivery(detail) ? "Fuera de fecha" : "En fecha"}</dd></div>
                <div><dt className="text-xs uppercase text-[var(--os-text-muted)]">Código</dt><dd className="font-mono text-xs">{displayField(detail.codigo)}</dd></div>
                <div><dt className="text-xs uppercase text-[var(--os-text-muted)]">Lote</dt><dd className="font-mono text-xs">{displayField(detail.lote)}</dd></div>
                <div><dt className="text-xs uppercase text-[var(--os-text-muted)]">VTO</dt><dd className="font-mono text-xs">{displayField(detail.vto ?? null)}</dd></div>
                <div><dt className="text-xs uppercase text-[var(--os-text-muted)]">OA/OE</dt><dd className="font-mono text-xs">{displayField(detail.orderNumber ?? null)}</dd></div>
                <div><dt className="text-xs uppercase text-[var(--os-text-muted)]">Pedido</dt><dd className="font-mono text-xs">{displayField(detail.pedidoOp ?? null)}</dd></div>
                <div><dt className="text-xs uppercase text-[var(--os-text-muted)]">Origen</dt><dd>{SECTOR_LABELS[detail.sourceSector]}</dd></div>
                <div><dt className="text-xs uppercase text-[var(--os-text-muted)]">Cantidad teórica</dt><dd>{displayField(detail.plannedQuantity ?? null)}</dd></div>
                <div><dt className="text-xs uppercase text-[var(--os-text-muted)]">Cantidad final</dt><dd>{displayField(detail.finishedQty ?? null)}</dd></div>
                <div><dt className="text-xs uppercase text-[var(--os-text-muted)]">Cantidad entregada</dt><dd>{[detail.quantity, detail.unit].filter(Boolean).join(" ") || "—"}</dd></div>
                <div><dt className="text-xs uppercase text-[var(--os-text-muted)]">Muestras</dt><dd>{detail.sampleUnits != null ? detail.sampleUnits : "—"}</dd></div>
                <div><dt className="text-xs uppercase text-[var(--os-text-muted)]">Sobrante</dt><dd>{detail.bulkRemainderKg != null ? `${detail.bulkRemainderKg} kg` : "—"}</dd></div>
                <div><dt className="text-xs uppercase text-[var(--os-text-muted)]">Remito</dt><dd>{displayField(detail.remito)}</dd></div>
                <div><dt className="text-xs uppercase text-[var(--os-text-muted)]">Recibido por</dt><dd>{displayField(detail.receivedBy)}</dd></div>
              </dl>
              {detail.deliveryComplete === false ? (
                <p className="rounded bg-[var(--genus-warning-soft)] px-3 py-2 text-sm text-[var(--genus-warning)]" data-testid="detail-partial">
                  Entrega PARCIAL: saldo pendiente de {detail.pendingBalance ?? "—"} {detail.unit ?? ""}. El trabajo no se marca
                  como entregado hasta completar la cantidad.
                </p>
              ) : null}
              {detailLines.length > 0 ? (
                <div data-testid="detail-delivery-lines">
                  <p className="text-xs uppercase text-[var(--os-text-muted)]">Historial de entregas</p>
                  <ul className="mt-1 space-y-0.5 text-sm">
                    {detailLines.map((l) => (
                      <li key={l.id} className="font-mono text-xs">
                        #{l.sequence} · {formatDateTime(l.actualDeliveredAt)} · {l.quantity} {l.unit ?? ""}
                        {l.status === "ANULADA" ? " (anulada)" : l.kind === "FINAL" ? " (final)" : " (parcial)"}
                        {l.cumulativeAfter != null ? ` · acumulado ${l.cumulativeAfter}` : ""}
                        {l.pendingAfter != null ? ` · saldo ${l.pendingAfter}` : ""}
                        {l.deliveredBy ? ` · ${l.deliveredBy}${l.deliveredBySector ? ` (${SECTOR_LABELS[l.deliveredBySector as keyof typeof SECTOR_LABELS] ?? l.deliveredBySector})` : ""}` : ""}
                        {l.remito ? ` · remito ${l.remito}` : ""}
                        <PackingSummary groups={l.packingGroups} detail testId="detail-line-packing" />
                        {l.packingGroups && l.packingGroups.length > 0 ? <span className="sr-only" data-testid="detail-line-boxes">{describeDeliveryPacking(l.packingGroups)}</span> : null}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              {canMutate ? <ReceivedDeliveriesTable workItemId={String(detail.workItemId).replace(/^native:/, "")} canPrepare={canMutate} /> : null}
              {detail.packingGroups && detail.packingGroups.length > 0 && (
                <div>
                  <p className="text-xs uppercase text-[var(--os-text-muted)]">Packing</p>
                  <ul className="mt-1 space-y-0.5 text-sm">
                    {detail.packingGroups.map((g, idx) => (
                      <li key={idx} className="font-mono text-xs">
                        {g.cajas} caja{g.cajas === 1 ? "" : "s"} × {g.unidadesPorCaja}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              <div>
                <p className="text-xs uppercase text-[var(--os-text-muted)]">Observaciones</p>
                <p className="mt-1 text-sm">{detail.observations || "Sin observaciones."}</p>
              </div>
              <div className="flex justify-end">
                <Button variant="secondary" disabled={!detailRef} onClick={() => setFilesRef(detailRef)}>
                  Administrar archivos
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      <Dialog
        open={deleteGuideTarget !== null && deleteGuideStep === "explain"}
        onOpenChange={(open) => !open && closeDeleteGuide()}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Borrar entrega</DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-3 text-sm text-[var(--os-text-muted)]">
                <p>
                  Para proteger el historial, la entrega se archivará antes de poder eliminarse
                  definitivamente.
                </p>
                <p>
                  Descartar una notificación solo oculta el aviso. Archivar permite restaurar. Borrar
                  entrega elimina el registro visible y no se puede restaurar.
                </p>
              </div>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="flex-col gap-2 sm:flex-row">
            <Button variant="secondary" onClick={closeDeleteGuide}>
              Cancelar
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                if (deleteGuideTarget) {
                  void executeArchive(deleteGuideTarget)
                    .then(closeDeleteGuide)
                    .catch(() => {});
                }
              }}
            >
              Archivar solamente
            </Button>
            <Button variant="destructive" onClick={() => setDeleteGuideStep("reason")}>
              Continuar para eliminar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={deleteGuideTarget !== null && deleteGuideStep === "reason"}
        onOpenChange={(open) => !open && closeDeleteGuide()}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Motivo de eliminación</DialogTitle>
            <DialogDescription>
              El motivo es opcional. Si no lo informás, se registrará “Sin motivo informado”.
            </DialogDescription>
          </DialogHeader>
          {deleteGuideTarget && (
            <dl className="grid grid-cols-2 gap-3 text-sm">
              <div>
                <dt className="text-xs uppercase text-[var(--os-text-muted)]">Producto</dt>
                <dd className="font-medium">{deleteGuideTarget.product}</dd>
              </div>
              <div>
                <dt className="text-xs uppercase text-[var(--os-text-muted)]">Cliente</dt>
                <dd>{displayField(deleteGuideTarget.client)}</dd>
              </div>
              <div>
                <dt className="text-xs uppercase text-[var(--os-text-muted)]">Lote</dt>
                <dd className="font-mono text-xs">{displayField(deleteGuideTarget.lote)}</dd>
              </div>
              <div>
                <dt className="text-xs uppercase text-[var(--os-text-muted)]">Entregado</dt>
                <dd>{formatDateTime(deleteGuideTarget.actualDeliveredAt)}</dd>
              </div>
            </dl>
          )}
          <textarea
            value={deleteReason}
            onChange={(e) => setDeleteReason(e.target.value)}
            rows={3}
            className="w-full rounded border border-[var(--os-border)] px-3 py-2 text-sm"
            placeholder="Motivo de eliminación (opcional)"
          />
          {actionError && <p role="alert" className="text-sm text-[var(--genus-error)]">{actionError}</p>}
          <DialogFooter>
            <Button variant="secondary" onClick={closeDeleteGuide}>
              Cancelar
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                setActionError(null);
                setDeleteGuideStep("confirm");
              }}
            >
              Continuar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={deleteGuideTarget !== null && deleteGuideStep === "confirm"}
        onOpenChange={(open) => !open && closeDeleteGuide()}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Eliminar definitivamente</DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-3 text-sm text-[var(--os-text-muted)]">
                <p>
                  ¿Querés eliminar definitivamente esta entrega? Dejará de aparecer en Entregados y en las
                  búsquedas de Creamy. Esta acción no puede deshacerse.
                </p>
                <p>Quedará registrada una huella de auditoría (REGISTRO_ELIMINADO).</p>
              </div>
            </DialogDescription>
          </DialogHeader>
          {actionError && <p role="alert" className="text-sm text-[var(--genus-error)]">{actionError}</p>}
          <DialogFooter>
            <Button variant="secondary" onClick={closeDeleteGuide}>
              Cancelar
            </Button>
            <Button variant="destructive" onClick={executeGuidedDelete}>
              Eliminar definitivamente
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <DeliveryFilesDialog
        open={filesRef !== null}
        onOpenChange={(open) => !open && setFilesRef(null)}
        refNumber={filesRef}
      />

      <LifecycleConfirmDialog
        pending={
          bulkPending
            ? syntheticLifecycleItem(
                "archivar",
                "Archivar entregas",
                bulkDeleteConfirmMessage(sel.selectedCount)
              )
            : null
        }
        forceReason
        entityLabel={`${sel.selectedCount} entrega(s)`}
        onClose={() => setBulkPending(false)}
        onConfirm={async (_reason) => {
          setBulkBusy(true);
          let ok = 0;
          let failed = 0;
          const byId = new Map(pagedDeliveries.map((r) => [r.id, r]));
          for (const id of sel.selectedIds) {
            const record = byId.get(id);
            if (!record) continue;
            try {
              await executeArchive(record);
              ok += 1;
            } catch {
              failed += 1;
            }
          }
          setBulkPending(false);
          sel.cancel();
          setBulkBusy(false);
          showToast(`${ok} archivada(s)${failed ? ` · ${failed} error(es)` : ""}`);
        }}
      />
    </TwinShell>
  );
}
