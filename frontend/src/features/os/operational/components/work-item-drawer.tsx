"use client";

import { MeBadge } from "./me-badge";
import { WorkItemPriorityBadge } from "./work-item-priority-badge";
import { useEffect, useRef, useState } from "react";
import { Download, Eye, FileWarning } from "lucide-react";
import type { WorkItem } from "@/types/operational/work-item";
import { displayField } from "@/lib/operational/display-fields";
import { Button } from "@/components/ui/button";
import {
  Drawer,
  DrawerBody,
  DrawerCloseButton,
  DrawerContent,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from "@/components/ui/drawer";
import { getLatestDocumentByRef } from "../adapters/order-documents-repository";
import {
  isInCodificadoStatus,
  isWorkTransferredStatus,
  transferStatusNote,
  WORK_TRANSFER,
} from "../lib/work-transfer-labels";
import { StatusChip } from "./operational-ui";
import { PackagingQuantitiesBlock } from "./packaging-quantities-block";
import { usePreviewSession } from "@/features/os/session/preview-context";
import { MarkReadyPanel } from "./mark-ready-panel";
import { WorkObservationsButton } from "./work-observations";
import { WorkItemEditDeleteActions } from "./work-item-edit-delete-actions";
import { WorkItemPlanEditor } from "./work-item-plan-editor";
import { WorkFormulaPanel } from "./work-formula-panel";
import { isNativeWorkItemId } from "@/lib/planning/work-item-cell-edit";
import { SendToCodificadoDialog } from "./send-to-codificado-dialog";
import { DeliverToCodificadoDialog } from "./deliver-to-codificado-dialog";
import { EnvasadoCodificadoSummary } from "@/features/os/codificado-transfer/codificado-transfer-panel";
import { useTransferView } from "@/features/os/codificado-transfer/use-transfer-view";
import { SendToEnvasadoDialog, type SendToEnvasadoPayload } from "./send-to-envasado-dialog";
import { DeliverWorkDialog, type DeliverWorkPayload } from "./deliver-work-dialog";
import { WorkSchedulesPanel } from "./work-schedules-panel";
import { fetchDeliveryProgress, type DeliveryProgress } from "../adapters/circuit-client";
import { remaining } from "@/lib/circuito/rules";
import { resolveDeliveryTarget } from "@/lib/planning/circuit/delivery-math";
import { summarizePackingGroups } from "@/lib/remitos/packing-math";
import { packagingDraftFromItem, type PackagingDraft } from "./packaging-quantities-block";
import { WorkItemWarningBadge } from "./work-item-warning-badge";
import type { WorkItemWarningField } from "@/lib/planning/work-item-warnings";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

interface WorkItemDrawerProps {
  item: WorkItem | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** "partial": al abrir, va directo al diálogo «Entregar parcial» (acción de la tarjeta). */
  initialAction?: "partial" | null;
  variant: "elaboracion" | "envasado";
  responsibleLabel: string;
  getFinishedQty: (itemId: string) => string;
  getObservation: (itemId: string) => string;
  /** Producción: tras editar la planificación desde el detalle, recargar la lista. */
  onPlanningChanged?: () => void | Promise<void>;
  onSaveProgress: (itemId: string, payload: { finishedQty: string; observation: string }) => void;
  /** Elaboración: envía el trabajo DIRECTO a Envasado Masivo/Premium (sin Calidad). */
  onSendToEnvasado?: (item: WorkItem, payload: SendToEnvasadoPayload) => Promise<void>;
  /** Envasado: registra la entrega final (total o parcial) sin aprobación previa. */
  onDeliver?: (
    item: WorkItem,
    payload: DeliverWorkPayload & {
      completion: {
        finishedQty: string;
        observation: string;
        packagingLote: string | null;
        packagingVto: string | null;
        packagingTotalUnits: number | null;
        packingGroups: Array<{ cajas: number; unidadesPorCaja: number }>;
        sampleUnits: number | null;
        packingMismatchObservation: string | null;
      };
    }
  ) => Promise<void>;
  onSendToCodificado?: (
    item: WorkItem,
    payload: {
      totalUnits: number;
      observation: string;
      bulkRemainderKg?: number | null;
      bulkRemainderObservation?: string | null;
    }
  ) => { already?: boolean } | void | Promise<{ already?: boolean } | void>;
  onCancelCodificado?: (
    item: WorkItem,
    payload: { reason?: string }
  ) => Promise<{ ok: boolean } | void> | { ok: boolean } | void;
}

/** Drawer lateral de trabajo — Elaboración/Envasado: avance, archivo de orden y cierre. */
export function WorkItemDrawer({
  item,
  open,
  onOpenChange,
  initialAction = null,
  variant,
  responsibleLabel,
  getFinishedQty,
  getObservation,
  onPlanningChanged,
  onSaveProgress,
  onSendToEnvasado,
  onDeliver,
  onSendToCodificado,
  onCancelCodificado,
}: WorkItemDrawerProps) {
  const { email, sectorId } = usePreviewSession();
  const [finishedQty, setFinishedQty] = useState("");
  const [observation, setObservation] = useState("");
  const [confirmSendEnvasado, setConfirmSendEnvasado] = useState(false);
  const [confirmDeliver, setConfirmDeliver] = useState(false);
  const [deliveryProgress, setDeliveryProgress] = useState<DeliveryProgress | null>(null);
  const [deliverMode, setDeliverMode] = useState<"final" | "partial">("final");
  const [packagingDraft, setPackagingDraft] = useState<PackagingDraft | null>(null);
  const [confirmCodificado, setConfirmCodificado] = useState(false);
  const [confirmTransfer, setConfirmTransfer] = useState(false);
  const [confirmCancelCodificado, setConfirmCancelCodificado] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  const [cancelBusy, setCancelBusy] = useState(false);
  const [loadedItemId, setLoadedItemId] = useState<string | null>(null);
  const packagingRef = useRef<HTMLDivElement>(null);
  const finishedQtyRef = useRef<HTMLInputElement>(null);
  const canDeliverHere = variant !== "elaboracion" && Boolean(onDeliver);
  // Entregas parciales a Codificado de este trabajo (Envasado): asignada / terminada / entregada / pendiente + cada entrega.
  const { view: transferView, refresh: refreshTransfer } = useTransferView(item?.id, open && variant !== "elaboracion" && !isInCodificadoStatus(item?.status ?? ""));
  const initialItemId = item?.id ?? null;
  useEffect(() => {
    if (!open || initialAction !== "partial" || !initialItemId || !canDeliverHere) return;
    let cancelled = false;
    void fetchDeliveryProgress({ email, sector: sectorId }, initialItemId)
      .then((p) => { if (!cancelled) setDeliveryProgress(p); })
      .catch(() => undefined)
      .finally(() => { if (!cancelled) { setDeliverMode("partial"); setConfirmDeliver(true); } });
    return () => { cancelled = true; };
    // Solo al abrir con esa acción (cerrar el diálogo no la vuelve a disparar).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialAction, initialItemId]);
  // Envasado: unidades ya entregadas a Producción y saldo (se refresca al abrir el trabajo y tras cada entrega).
  const progressItemId = item?.id ?? null;
  const progressIsEnvasado = variant !== "elaboracion";
  useEffect(() => {
    if (!open || !progressItemId || !progressIsEnvasado || confirmDeliver) return;
    let cancelled = false;
    void fetchDeliveryProgress({ email, sector: sectorId }, progressItemId)
      .then((p) => { if (!cancelled) setDeliveryProgress(p); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [open, progressItemId, progressIsEnvasado, confirmDeliver, email, sectorId]);

  function focusMissingField(field: WorkItemWarningField) {
    if (field === "cantidadFinal") {
      finishedQtyRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
      finishedQtyRef.current?.focus();
      return;
    }
    packagingRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  if (item && item.id !== loadedItemId) {
    setLoadedItemId(item.id);
    // Igual que la tarjeta: en trabajos nativos las unidades realizadas son las del trabajo (Neon); el overlay local es el respaldo.
    setFinishedQty(isNativeWorkItemId(item.id) ? (item.finishedQty ?? getFinishedQty(item.id)) : getFinishedQty(item.id));
    setObservation(getObservation(item.id));
    setPackagingDraft(null);
    setDeliveryProgress(null);
  }

  if (!item) return null;

  const isElaboracion = variant === "elaboracion";
  const orderRef = isElaboracion ? item.oeRef : item.oaRef;
  const orderLabel = isElaboracion ? "OE" : "OA";
  const unit = item.unit ?? (isElaboracion ? "kg" : "un.");
  const planned = Number.parseFloat(item.quantity ?? "0") || 0;
  const finished = Number.parseFloat(finishedQty) || 0;
  const progressPct = planned > 0 ? Math.min(100, Math.round((finished / planned) * 100)) : 0;
  const missing = remaining(planned, finished);
  const doc = getLatestDocumentByRef(orderRef);
  const transferred = isWorkTransferredStatus(item.status);
  const inCodificado = isInCodificadoStatus(item.status);
  const showCodificado = !isElaboracion && Boolean(onSendToCodificado);
  const showDeliver = !isElaboracion && Boolean(onDeliver);
  const draft = packagingDraft ?? packagingDraftFromItem(item);
  // Cantidad objetivo de la entrega — espeja el servidor: lo embalado si hay distribución; si no, el total declarado,
  // lo realizado o lo planificado.
  const draftPacked = summarizePackingGroups(draft.packingGroups).totalEmbalado;
  const deliveryTarget = resolveDeliveryTarget({
    unit: item.unit,
    deliverableUnits: draftPacked > 0 ? draftPacked : null,
    packagingTotalUnits: draft.packagingTotalUnits,
    finishedQty: finishedQty || null,
    plannedQuantity: item.quantity,
  });
  function openDeliver(mode: "final" | "partial" = "final") {
    setDeliverMode(mode);
    void fetchDeliveryProgress({ email, sector: sectorId }, item!.id)
      .then(setDeliveryProgress)
      .catch(() => setDeliveryProgress(null))
      .finally(() => setConfirmDeliver(true));
  }
  // Entrega parcial: el saldo se mide contra lo ASIGNADO al trabajo; lo terminado (realizadas) limita lo que se puede entregar.
  const assignedQty = Number.parseFloat(String(item.quantity ?? "").replace(",", "."));
  // Producción ve el editor de planificación (dato fresco del servidor): no se repite un resumen estático que podría quedar viejo.
  const planEditable = sectorId === "PRODUCCION" && isNativeWorkItemId(item.id);

  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent aria-describedby={undefined}>
        <DrawerHeader>
          <div>
            <WorkItemPriorityBadge itemId={item.id} className="mb-1.5" />
            <DrawerTitle>{displayField(item.product)}</DrawerTitle>
            <p className="mt-1 text-sm text-[var(--os-text-muted)]">{displayField(item.client)}</p>
            <div className="mt-2">
              <WorkItemWarningBadge item={item} onSelectField={focusMissingField} />
            </div>
            {item.me ? (
              <div className="mt-2" data-testid="drawer-me">
                <MeBadge me={item.me} showObservation />
              </div>
            ) : null}
            <div className="mt-2">
              <WorkItemEditDeleteActions
                item={item}
                actorSectorId={sectorId}
                actorName={email ?? "Producción"}
                onChanged={() => onOpenChange(false)}
              />
            </div>
          </div>
          <DrawerCloseButton />
        </DrawerHeader>

        <DrawerBody className="space-y-6">
          {isNativeWorkItemId(item.id) && item.sector !== "CODIFICADO" ? (
            <WorkSchedulesPanel
              itemId={item.id}
              plannedDate={item.plannedDate}
              quantity={item.quantity}
              unit={item.unit}
              email={email ?? ""}
              sector={sectorId}
              canManage={sectorId === "PRODUCCION"}
              onChanged={() => onPlanningChanged?.()}
            />
          ) : null}
          <div><WorkObservationsButton workItemId={item.id} /></div>
          <WorkItemPlanEditor item={item} variant={variant} onChanged={onPlanningChanged} />
          {!planEditable && (
          <dl className="grid grid-cols-2 gap-4 text-sm">
            <div>
              <dt className="text-xs uppercase text-[var(--os-text-muted)]">{orderLabel}</dt>
              <dd className="font-mono font-medium">{displayField(orderRef)}</dd>
            </div>
            <div>
              <dt className="text-xs uppercase text-[var(--os-text-muted)]">Fecha</dt>
              <dd className="font-medium">{item.dayLabel ?? item.plannedDate ? displayField(item.dayLabel ?? item.plannedDate) : "Sin fecha asignada"}</dd>
            </div>
            <div>
              <dt className="text-xs uppercase text-[var(--os-text-muted)]">{responsibleLabel}</dt>
              <dd className="font-medium">
                {displayField(isElaboracion ? item.ownerPerson : item.line)}
              </dd>
            </div>
            <div>
              <dt className="text-xs uppercase text-[var(--os-text-muted)]">
                {isElaboracion ? "Kg planificados" : "Unidades planificadas"}
              </dt>
              <dd className="font-medium tabular-nums">
                {item.quantity ?? "—"} {unit}
              </dd>
            </div>
          </dl>
          )}

          {isElaboracion && isNativeWorkItemId(item.id) && <WorkFormulaPanel key={item.id} workItemId={item.id} />}

          <div>
            <p className="mb-1.5 text-xs uppercase text-[var(--os-text-muted)]">
              Archivo de {orderLabel}
            </p>
            {doc ? (
              <div className="flex items-center gap-3 rounded-[var(--os-radius-sm)] border border-[var(--os-border)] px-3 py-2">
                <span className="truncate text-sm">{doc.fileName}</span>
                <a
                  href={doc.fileDataUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="ml-auto inline-flex items-center gap-1 text-xs text-[var(--os-teal)] hover:underline"
                >
                  <Eye className="size-3.5" aria-hidden="true" /> Ver
                </a>
                <a
                  href={doc.fileDataUrl}
                  download={doc.fileName}
                  className="inline-flex items-center gap-1 text-xs text-[var(--os-teal)] hover:underline"
                >
                  <Download className="size-3.5" aria-hidden="true" /> Descargar
                </a>
              </div>
            ) : (
              <p className="flex items-center gap-2 rounded-[var(--os-radius-sm)] border border-dashed border-[var(--os-border)] px-3 py-2 text-xs text-[var(--os-text-muted)]">
                <FileWarning className="size-3.5" aria-hidden="true" />
                Sin archivo de {orderLabel} cargado.
              </p>
            )}
          </div>

          {!isElaboracion ? (
            <div ref={packagingRef}>
              <PackagingQuantitiesBlock
                item={item}
                actorName={email ?? "envasado"}
                readOnly={transferred}
                onDraftChange={setPackagingDraft}
              />
            </div>
          ) : null}

          <div className="space-y-2">
            <label htmlFor="drawer-finished-qty" className="text-sm font-medium text-[var(--os-text)]">
              {isElaboracion ? "Kg realizados" : "Unidades realizadas"}
            </label>
            <input
              id="drawer-finished-qty"
              ref={finishedQtyRef}
              type="text"
              inputMode="decimal"
              value={finishedQty}
              disabled={transferred}
              onChange={(e) => setFinishedQty(e.target.value)}
              className="w-full rounded-[var(--os-radius-sm)] border border-[var(--os-border)] bg-[var(--os-surface)] px-3 py-2 text-sm tabular-nums disabled:opacity-50"
            />
            <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--os-bg)]">
              <div
                className="h-full rounded-full bg-[var(--os-teal)] transition-all"
                style={{ width: `${progressPct}%` }}
              />
            </div>
            <div className="flex items-center justify-between text-xs text-[var(--os-text-muted)]">
              <span>{progressPct}% completado</span>
              {!isElaboracion && (
                <span>
                  Faltan {missing.toFixed(0)} {unit}
                </span>
              )}
            </div>
            {!isElaboracion && deliveryProgress && deliveryProgress.delivered > 0 ? (
              <p className="text-xs font-medium text-[var(--os-text)]" data-testid="drawer-delivery-progress">
                Entregadas a Producción: {deliveryProgress.delivered} {unit}
                {deliveryProgress.complete ? " · entrega completa" : ` · pendientes de entregar: ${remaining(Math.max(planned, finished), deliveryProgress.delivered)} ${unit}`}
              </p>
            ) : null}
          </div>

          <div className="space-y-2">
            <label htmlFor="drawer-observation" className="text-sm font-medium text-[var(--os-text)]">
              Observaciones
            </label>
            <textarea
              id="drawer-observation"
              value={observation}
              disabled={transferred}
              onChange={(e) => setObservation(e.target.value)}
              rows={3}
              className="w-full rounded-[var(--os-radius-sm)] border border-[var(--os-border)] bg-[var(--os-surface)] px-3 py-2 text-sm disabled:opacity-50"
            />
          </div>

          <div>
            <p className="mb-1.5 text-xs uppercase text-[var(--os-text-muted)]">Estado</p>
            <StatusChip status={item.status} transferredInbox={transferred} />
            {inCodificado ? (
              <p className="mt-2 text-xs text-[var(--os-teal)]">
                Enviado a Codificado · {WORK_TRANSFER.nextResponsibleCodificado}
                {item.codificadoRevision && item.codificadoRevision > 1
                  ? ` · Reenviado (rev. ${item.codificadoRevision})`
                  : ""}
              </p>
            ) : null}
            {transferred && !inCodificado ? (
              <p className="mt-2 text-xs text-[var(--os-teal)]">
                {transferStatusNote(item.status)}
                {item.status === "revision" ? ` · ${WORK_TRANSFER.nextResponsibleProduccion}` : ""}
              </p>
            ) : null}
          </div>
          {transferView && !isElaboracion && !inCodificado && (transferView.transfers.length > 0 || String(sectorId).toUpperCase().startsWith("ENVASADO")) ? <EnvasadoCodificadoSummary view={transferView} /> : null}
          {/* Último sector del recorrido: confirmación explícita de disponibilidad (Envasado sin Codificado). */}
          {!isElaboracion && !inCodificado ? <MarkReadyPanel workItemId={item.id} orderFallback={item.oaRef ?? null} /> : null}
        </DrawerBody>

        <DrawerFooter className="flex flex-wrap gap-2">
          <Button variant="secondary" disabled={transferred} onClick={() => onSaveProgress(item.id, { finishedQty, observation })}>
            Guardar avance
          </Button>
          {showCodificado && !inCodificado && !item.viaCodificado && !item.codificadoCancelledAt && String(sectorId).toUpperCase().startsWith("ENVASADO") ? (
            <Button
              variant="primary"
              disabled={transferred}
              onClick={() => setConfirmTransfer(true)}
              data-testid="deliver-to-codificado-btn"
            >
              Entregar a Codificado
            </Button>
          ) : null}
          {showCodificado && !inCodificado && (item.viaCodificado || item.codificadoCancelledAt || (transferView?.transfers.length ?? 0) === 0) ? (
            <Button
              variant="secondary"
              disabled={transferred}
              onClick={() => setConfirmCodificado(true)}
              data-testid="send-to-codificado-btn"
            >
              {item.viaCodificado || item.codificadoCancelledAt
                ? "Editar y reenviar"
                : String(sectorId).toUpperCase().startsWith("ENVASADO")
                  ? "Enviar todo a Codificado"
                  : WORK_TRANSFER.sendToCodificadoAction}
            </Button>
          ) : null}
          {showCodificado && inCodificado && onCancelCodificado ? (
            <Button
              variant="secondary"
              onClick={() => setConfirmCancelCodificado(true)}
              data-testid="cancel-codificado-btn"
            >
              Cancelar envío a Codificado
            </Button>
          ) : null}
          {isElaboracion && onSendToEnvasado ? (
            <Button
              variant="primary"
              disabled={transferred}
              onClick={() => setConfirmSendEnvasado(true)}
              data-testid="send-to-envasado-btn"
            >
              {WORK_TRANSFER.sendToEnvasadoAction}
            </Button>
          ) : null}
          {showDeliver ? (
            <Button
              variant="secondary"
              disabled={transferred}
              onClick={() => openDeliver("partial")}
              data-testid="deliver-partial-btn"
            >
              {WORK_TRANSFER.deliverPartialAction}
            </Button>
          ) : null}
          {showDeliver ? (
            <Button
              variant="primary"
              disabled={transferred}
              onClick={() => openDeliver("final")}
              data-testid="deliver-btn"
            >
              {WORK_TRANSFER.markFinishedAction}
            </Button>
          ) : null}
        </DrawerFooter>
      </DrawerContent>

      {isElaboracion && onSendToEnvasado ? (
        <SendToEnvasadoDialog
          open={confirmSendEnvasado}
          onOpenChange={setConfirmSendEnvasado}
          item={item}
          defaultProduced={finishedQty || item.quantity || ""}
          defaultObservation={observation}
          onConfirm={async (payload) => {
            await onSendToEnvasado(item, payload);
            onOpenChange(false);
          }}
        />
      ) : null}

      {showDeliver && onDeliver ? (
        <DeliverWorkDialog
          open={confirmDeliver}
          onOpenChange={setConfirmDeliver}
          item={item}
          title={deliverMode === "partial" ? WORK_TRANSFER.deliverPartialAction : "Entregar"}
          mode={deliverMode}
          produced={finished > 0 ? finished : null}
          target={deliverMode === "partial" ? (Number.isFinite(assignedQty) && assignedQty > 0 ? assignedQty : null) : deliveryTarget}
          unit={item.unit}
          progress={deliveryProgress}
          showBulkRemainder
          notice={
            <p className="rounded border border-[var(--os-border)] bg-[var(--os-surface-muted,#f8fafc)] p-2 text-xs" data-testid="deliver-boxes-rule">
              Las cajas son opcionales y se registran por entrega (cajas × unidades por caja). Si todavía no las tenés,
              entregá igual con la cantidad real y detallalas después; si no coinciden se avisa y queda la diferencia por conciliar. Si preferís enviar solo la cantidad total, usá «{WORK_TRANSFER.sendToCodificadoAction}».
            </p>
          }
          onConfirm={async (payload) => {
            await onDeliver(item, {
              ...payload,
              // Parcial: solo se informa lo realizado hasta ahora; el cierre de cajas/muestras queda para la entrega final.
              completion: payload.partial
                ? {
                    finishedQty: finishedQty.trim(),
                    observation,
                    packagingLote: null,
                    packagingVto: null,
                    packagingTotalUnits: null,
                    packingGroups: [],
                    sampleUnits: null,
                    packingMismatchObservation: null,
                  }
                : {
                    finishedQty: finishedQty.trim() || (draft.packagingTotalUnits != null ? String(draft.packagingTotalUnits) : ""),
                    observation,
                    packagingLote: draft.packagingLote.trim() || null,
                    packagingVto: draft.packagingVto.trim() || null,
                    packagingTotalUnits: draft.packagingTotalUnits,
                    packingGroups: draft.packingGroups,
                    sampleUnits: draft.sampleUnits,
                    packingMismatchObservation: draft.packingMismatchObservation.trim() || null,
                  },
            });
            onOpenChange(false);
          }}
        />
      ) : null}

      {showCodificado ? (
        <DeliverToCodificadoDialog
          open={confirmTransfer}
          onOpenChange={setConfirmTransfer}
          item={item}
          finishedDraft={finishedQty}
          onDone={() => {
            refreshTransfer();
            onPlanningChanged?.();
          }}
        />
      ) : null}

      {showCodificado && onSendToCodificado ? (
        <SendToCodificadoDialog
          open={confirmCodificado}
          onOpenChange={setConfirmCodificado}
          item={item}
          defaultTotal={
            item.packagingTotalUnits != null
              ? String(item.packagingTotalUnits)
              : finishedQty || item.quantity || ""
          }
          defaultObservation={observation}
          onConfirm={(payload) => {
            void Promise.resolve(onSendToCodificado(item, payload)).then((result) => {
              setConfirmCodificado(false);
              if (!result?.already) onOpenChange(false);
            });
          }}
        />
      ) : null}

      {showCodificado && onCancelCodificado ? (
        <Dialog open={confirmCancelCodificado} onOpenChange={setConfirmCancelCodificado}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Cancelar envío a Codificado</DialogTitle>
            </DialogHeader>
            <p className="text-sm text-[var(--os-text-muted)]">
              El trabajo volverá a Envasado para editar y reenviar. Motivo opcional.
            </p>
            <label className="mt-3 block text-sm font-medium" htmlFor="cancel-cod-reason">
              Motivo (opcional)
            </label>
            <textarea
              id="cancel-cod-reason"
              value={cancelReason}
              onChange={(e) => setCancelReason(e.target.value)}
              rows={3}
              className="mt-1 w-full rounded-[var(--os-radius-sm)] border border-[var(--os-border)] bg-[var(--os-surface)] px-3 py-2 text-sm"
            />
            <DialogFooter className="mt-4 gap-2">
              <Button
                variant="secondary"
                onClick={() => setConfirmCancelCodificado(false)}
                disabled={cancelBusy}
              >
                Volver
              </Button>
              <Button
                variant="primary"
                disabled={cancelBusy}
                data-testid="confirm-cancel-codificado"
                onClick={() => {
                  setCancelBusy(true);
                  void Promise.resolve(
                    onCancelCodificado(item, { reason: cancelReason })
                  )
                    .then(() => {
                      setConfirmCancelCodificado(false);
                      setCancelReason("");
                      onOpenChange(false);
                    })
                    .finally(() => setCancelBusy(false));
                }}
              >
                Confirmar cancelación
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </Drawer>
  );
}
