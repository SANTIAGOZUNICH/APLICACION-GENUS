"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { TwinShell } from "@/features/os/shell/twin-shell";
import { Button } from "@/components/ui/button";
import { SchemaPendingBanner } from "@/components/ui/schema-pending-banner";
import { EmailOrderDraftsPanel } from "@/features/os/operational/components/email-order-drafts-panel";
import { usePreviewSession } from "@/features/os/session/preview-context";
import {
  GenusGrid,
  type GenusGridCellChange,
  type GenusGridColumn,
  type GenusGridCommitResult,
} from "@/components/data-grid/genus-grid";
import {
  PEDIDO_CELL_KIND,
  PEDIDO_IDENTITY_FIELDS,
  isPedidoCellField,
  pedidoCellProtection,
} from "@/lib/production-pedidos/cell-edit";
import {
  PedidoCellsApiError,
  patchProductionPedidoCellsApi,
  createProductionPedidoApi,
  deleteProductionPedidoApi,
  fetchNextOpApi,
  fetchPortalClientChoicesApi,
  fetchProductionPedidosApi,
  type PortalClientChoice,
  importProductionPedidosApi,
  previewProductionPedidosPasteApi,
  PedidoConfirmationRequiredError,
  updateProductionPedidoApi,
} from "@/lib/production-pedidos/client";
import { computeKg, formatKg } from "@/lib/production-pedidos/kg";
import { choicesMatching } from "@/lib/portal/client-link-rules";
import { coercePedidoFields, normalizeFecha } from "@/lib/production-pedidos/types";
import { todayDdMmAaArgentina } from "@/lib/production-pedidos/next-op";
import type { ColumnAssociation } from "@/lib/production-pedidos/excel-paste";
import {
  PRODUCTION_PEDIDO_STATUSES,
  PRODUCTION_PEDIDO_STATUS_LABELS,
  type ProductionPedidoInput,
  type ProductionPedidoUpdateInput,
  type ProductionPedidoRecord,
} from "@/lib/production-pedidos/types";
import {
  buildExcelTsv,
  copyTextToClipboard,
} from "@/features/os/operational/lib/excel-import-preview-utils";
import { ClientDeliveryDialog } from "@/features/os/operational/components/client-delivery-dialog";
import { LifecycleConfirmDialog } from "@/features/os/operational/components/lifecycle-confirm-dialog";
import { syntheticLifecycleItem } from "@/features/os/operational/components/lifecycle-synthetic";
import {
  bulkDeleteConfirmMessage,
  ListSelectionEnterButton,
  ListSelectionToolbar,
  selectedRowClassName,
  SelectionCheckbox,
  useListSelectionMode,
} from "@/features/os/operational/components/list-selection-mode";
import { SortSelect } from "@/features/os/operational/components/sort-select";
import { useSortPreference } from "@/features/os/operational/lib/use-sort-preference";
import {
  applySort,
  compareDates,
  compareNumbers,
  compareNumericField,
  compareStrings,
  type SortOption,
} from "@/lib/sorting/sort-contract";

export const PEDIDOS_SORT_OPTIONS: SortOption<ProductionPedidoRecord>[] = [
  { key: "fecha_desc", label: "Más recientes", compare: (a, b) => compareDates(a.fecha, b.fecha, "desc") },
  { key: "fecha_asc", label: "Más antiguos", compare: (a, b) => compareDates(a.fecha, b.fecha, "asc") },
  { key: "op_asc", label: "N° de Pedido menor a mayor", compare: (a, b) => compareNumericField(a.op, b.op, "asc") },
  { key: "op_desc", label: "N° de Pedido mayor a menor", compare: (a, b) => compareNumericField(a.op, b.op, "desc") },
  { key: "cliente_asc", label: "Cliente A-Z", compare: (a, b) => compareStrings(a.cliente, b.cliente, "asc") },
  { key: "cliente_desc", label: "Cliente Z-A", compare: (a, b) => compareStrings(a.cliente, b.cliente, "desc") },
  { key: "producto_asc", label: "Producto A-Z", compare: (a, b) => compareStrings(a.producto, b.producto, "asc") },
  { key: "producto_desc", label: "Producto Z-A", compare: (a, b) => compareStrings(a.producto, b.producto, "desc") },
  { key: "cantidad_desc", label: "Cantidad mayor a menor", compare: (a, b) => compareNumbers(a.q, b.q, "desc") },
  { key: "cantidad_asc", label: "Cantidad menor a mayor", compare: (a, b) => compareNumbers(a.q, b.q, "asc") },
];
const PEDIDOS_SORT_KEYS = PEDIDOS_SORT_OPTIONS.map((o) => o.key);

type Draft = {
  op: string;
  fecha: string;
  nroOc: string;
  cliente: string;
  producto: string;
  s: string;
  q: string;
  ml: string;
  estado: string;
  /** Cliente del Portal de Clientes elegido (vínculo por ID). Vacío = el servidor resuelve el texto sin ambigüedad. */
  portalClientId: string;
};

const emptyDraft = (): Draft => ({
  op: "",
  fecha: "",
  nroOc: "",
  cliente: "",
  producto: "",
  s: "",
  q: "",
  ml: "",
  estado: "",
  portalClientId: "",
});

function draftFromRecord(r: ProductionPedidoRecord): Draft {
  return {
    op: r.op ?? "",
    fecha: r.fecha ?? "",
    nroOc: r.nroOc ?? "",
    cliente: r.cliente ?? "",
    producto: r.producto ?? "",
    s: r.s ?? "",
    q: r.q == null ? "" : String(r.q),
    ml: r.ml == null ? "" : String(r.ml),
    estado: r.estado ?? "",
    portalClientId: r.portalClientId ?? "",
  };
}

function draftToInput(d: Draft): ProductionPedidoInput {
  return {
    op: d.op,
    fecha: d.fecha,
    nroOc: d.nroOc,
    cliente: d.cliente,
    producto: d.producto,
    s: d.s,
    q: d.q,
    ml: d.ml,
    estado: d.estado,
    portalClientId: d.portalClientId || null,
  };
}

function liveKg(d: Draft): string {
  const q = d.q.trim() === "" ? null : Number(String(d.q).replace(",", "."));
  const ml = d.ml.trim() === "" ? null : Number(String(d.ml).replace(",", "."));
  return formatKg(computeKg(Number.isFinite(q as number) ? q : null, Number.isFinite(ml as number) ? ml : null));
}

type PasteRow = {
  rowIndex: number;
  op: string | null;
  fecha: string | null;
  nroOc: string | null;
  cliente: string | null;
  producto: string | null;
  s: string | null;
  q: number | null;
  ml: number | null;
  kg: number | null;
  estado: string | null;
  errors: string[];
  warnings: string[];
  valid: boolean;
  selected: boolean;
};

type PasteUndoSnapshot = {
  rows: PasteRow[];
};

const PASTE_COPY_HEADERS = [
  "OP",
  "FECHA",
  "N.º OC",
  "CLIENTE",
  "PRODUCTO",
  "S",
  "Q",
  "ML",
  "KG",
  "ESTADO",
];

function pasteRowToTsvCells(r: PasteRow): string[] {
  return [
    r.op ?? "",
    r.fecha ?? "",
    r.nroOc ?? "",
    r.cliente ?? "",
    r.producto ?? "",
    r.s ?? "",
    r.q == null ? "" : String(r.q),
    r.ml == null ? "" : String(r.ml),
    r.kg == null ? "" : String(r.kg),
    r.estado ?? "",
  ];
}

export function ProductionPedidosView() {
  const { email, sectorId } = usePreviewSession();
  const session = useMemo(
    () => ({ email: email ?? "", sector: sectorId }),
    [email, sectorId]
  );

  const [items, setItems] = useState<ProductionPedidoRecord[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [schemaPending, setSchemaPending] = useState(false);
  const [opQ, setOpQ] = useState("");
  const [ocQ, setOcQ] = useState("");
  const [clienteQ, setClienteQ] = useState("");
  const [productoQ, setProductoQ] = useState("");
  const [estadoQ, setEstadoQ] = useState("");
  const [fechaFrom, setFechaFrom] = useState("");
  const [fechaTo, setFechaTo] = useState("");

  const [clientDeliveryFor, setClientDeliveryFor] = useState<ProductionPedidoRecord | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft>(emptyDraft());
  /** OP sugerido por el autocompletado (siguiente correlativo); null si no hay o el usuario no lo usa. */
  const [autoOp, setAutoOp] = useState<string | null>(null);
  const editingVersion = useRef<string>("");
  const openNewSeq = useRef(0);
  /** Clientes del Portal de Clientes para el selector (id + nombre comercial + alias). */
  const [clientChoices, setClientChoices] = useState<PortalClientChoice[]>([]);

  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [deleteReason, setDeleteReason] = useState("");
  const [bulkPending, setBulkPending] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);

  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState("");
  const [pasteRows, setPasteRows] = useState<PasteRow[]>([]);
  const [pasteHeader, setPasteHeader] = useState(false);
  const [pasteMode, setPasteMode] = useState<"by-header" | "by-position">("by-position");
  const [pasteAssociations, setPasteAssociations] = useState<ColumnAssociation[]>([]);
  const [pasteSummary, setPasteSummary] = useState("");
  const [pasteMissing, setPasteMissing] = useState<string[]>([]);
  const [forcePosition, setForcePosition] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<string | null>(null);
  const [importIdempotencyKey, setImportIdempotencyKey] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [confirmRemovePaste, setConfirmRemovePaste] = useState(false);
  const [pasteUndoStack, setPasteUndoStack] = useState<PasteUndoSnapshot[]>([]);
  const importLock = useRef(false);

  const reload = useCallback(async () => {
    try {
      const { items: list, schemaPending: pending } = await fetchProductionPedidosApi(session, {
        op: opQ,
        nroOc: ocQ,
        cliente: clienteQ,
        producto: productoQ,
        estado: estadoQ || undefined,
        fechaFrom: fechaFrom || undefined,
        fechaTo: fechaTo || undefined,
      });
      setItems(list);
      setSchemaPending(pending);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Error al cargar pedidos");
    }
  }, [session, opQ, ocQ, clienteQ, productoQ, estadoQ, fechaFrom, fechaTo]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const [sortKey, setSortKey] = useSortPreference("produccion-pedidos", "fecha_desc", PEDIDOS_SORT_KEYS);
  // Se ordena SIEMPRE sobre el array completo ya traído del servidor (esta
  // pantalla no pagina) — nunca sobre una porción visible.
  const sortedItems = useMemo(
    () => applySort(items, PEDIDOS_SORT_OPTIONS, sortKey),
    [items, sortKey]
  );

  // ---- Planilla tipo Excel (GenusGrid): selección/copia de rangos y edición por celda ----
  const [excelMode, setExcelMode] = useState(true);
  const pedidoColumns = useMemo<GenusGridColumn<ProductionPedidoRecord>[]>(() => {
    const editable = (key: "op" | "fecha" | "nroOc" | "cliente" | "producto" | "s" | "q" | "ml", title: string, basis: number, value: (r: ProductionPedidoRecord) => string): GenusGridColumn<ProductionPedidoRecord> => ({
      key,
      title,
      kind: PEDIDO_CELL_KIND[key],
      basis,
      sensitive: PEDIDO_IDENTITY_FIELDS.has(key),
      getValue: value,
      protection: (r) => pedidoCellProtection(r, key),
      validate: (raw) => {
        const f = coercePedidoFields({ [key]: raw.trim() === "" ? null : raw } as ProductionPedidoInput);
        return f.errors[0] ?? null;
      },
    });
    return [
      editable("op", "OP", 100, (r) => r.op ?? ""),
      editable("fecha", "FECHA", 110, (r) => r.fecha ?? ""),
      editable("nroOc", "N.º OC", 110, (r) => r.nroOc ?? ""),
      editable("cliente", "CLIENTE", 170, (r) => r.cliente ?? ""),
      editable("producto", "PRODUCTO", 220, (r) => r.producto ?? ""),
      editable("s", "S", 70, (r) => r.s ?? ""),
      editable("q", "Q", 90, (r) => (r.q == null ? "" : String(r.q))),
      editable("ml", "ML", 90, (r) => (r.ml == null ? "" : String(r.ml))),
      { key: "kg", title: "KG", basis: 100, getValue: (r) => r.kgDisplay, protection: (r) => pedidoCellProtection(r, "kg") },
      { key: "estado", title: "ESTADO", basis: 170, getValue: (r) => (r.estado ? PRODUCTION_PEDIDO_STATUS_LABELS[r.estado] : ""), protection: (r) => pedidoCellProtection(r, "estado") },
    ];
  }, []);
  const commitPedidoCells = useCallback(
    async (changes: GenusGridCellChange[]): Promise<GenusGridCommitResult> => {
      try {
        const res = await patchProductionPedidoCellsApi(
          session,
          changes.filter((c) => isPedidoCellField(c.columnKey)).map((c) => ({ id: c.rowId, field: c.columnKey, value: c.newValue, expectedVersion: c.rowVersion }))
        );
        const byId = new Map(res.items.map((r) => [r.id, r] as const));
        setItems((prev) => prev.map((r) => byId.get(r.id) ?? r));
        return { ok: true };
      } catch (err) {
        if (err instanceof PedidoCellsApiError) {
          return { ok: false, message: err.message, failures: err.failures.map((f) => ({ rowId: f.id, columnKey: f.field, message: f.message })) };
        }
        return { ok: false, message: err instanceof Error ? err.message : "No se pudo guardar." };
      }
    },
    [session]
  );

  const visibleIds = useMemo(() => sortedItems.map((r) => r.id), [sortedItems]);
  const sel = useListSelectionMode(visibleIds);

  function loadClientChoices() {
    void fetchPortalClientChoicesApi(session).then(setClientChoices);
  }

  /** Texto del cliente: si coincide EXACTO (normalizado) con UN cliente del portal se guarda su ID; si no, el servidor resuelve al guardar. */
  function setClienteText(text: string) {
    setDraft((d) => {
      const matches = choicesMatching(text, clientChoices);
      return { ...d, cliente: text, portalClientId: matches.length === 1 ? matches[0]! : "" };
    });
  }

  function openNew() {
    loadClientChoices();
    setEditingId(null);
    // FECHA: hoy en Buenos Aires (Intl con timeZone; no la hora del navegador), mostrada DD/MM/AA.
    setDraft({ ...emptyDraft(), fecha: todayDdMmAaArgentina() });
    setAutoOp(null);
    setEditorOpen(true);
    // OP: siguiente correlativo del sistema. Solo se completa si el usuario todavía no escribió nada.
    const seq = ++openNewSeq.current;
    void fetchNextOpApi(session).then((next) => {
      if (!next || seq !== openNewSeq.current) return;
      setAutoOp(next);
      setDraft((d) => (d.op.trim() === "" ? { ...d, op: next } : d));
    });
  }

  function openEdit(r: ProductionPedidoRecord) {
    loadClientChoices();
    setEditingId(r.id);
    editingVersion.current = r.updatedAt;
    setDraft(draftFromRecord(r));
    setEditorOpen(true);
  }

  async function saveEditor() {
    try {
      const input = draftToInput(draft);
      if (editingId) {
        const qNum = draft.q.trim() === "" ? null : Number(draft.q.replace(",", "."));
        if (qNum != null && (!Number.isFinite(qNum) || qNum < 0)) {
          setError("Q inválida: indicá un número mayor o igual a 0.");
          return;
        }
        // El servidor es la autoridad; si pide confirmación (cierre con faltante / bajar Q bajo lo producido) se muestra la advertencia y se reintenta con motivo.
        let extra: Partial<ProductionPedidoUpdateInput> = {};
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            await updateProductionPedidoApi(session, editingId, { ...input, ...extra, expectedVersion: editingVersion.current });
            break;
          } catch (e) {
            if (!(e instanceof PedidoConfirmationRequiredError)) throw e;
            if (e.code === "PEDIDO_CLOSURE_SHORTFALL") {
              if (!window.confirm(`${e.message}\n\n¿Cerrar igualmente como ENTREGADO (merma autorizada)?`)) return;
              const why = window.prompt("Motivo del cierre con faltante (obligatorio)");
              if (!why?.trim()) {
                setError("Indicá el motivo del cierre con faltante para confirmarlo.");
                return;
              }
              extra = { ...extra, confirmClosureWithShortfall: true, closureReason: why.trim() };
            } else {
              const why = window.prompt(`${e.message}\n\nMotivo para reducir la cantidad (obligatorio)`);
              if (!why?.trim()) {
                setError("Indicá el motivo para reducir la cantidad.");
                return;
              }
              extra = { ...extra, qOverrideReason: why.trim() };
            }
          }
        }
      } else {
        // El alta guarda la FECHA en ISO (formato del sistema) aunque se muestre DD/MM/AA.
        const fecha = draft.fecha.trim() ? normalizeFecha(draft.fecha) : null;
        if (draft.fecha.trim() && !fecha) {
          setError("FECHA inválida (usá DD/MM/AA)");
          return;
        }
        const opAuto = autoOp != null && draft.op.trim() === autoOp;
        const created = await createProductionPedidoApi(session, { ...input, fecha, opAuto });
        if (created.opReassigned) {
          setImportResult(
            `El N° de OP ${autoOp} ya había sido tomado por otro pedido: se asignó el siguiente disponible, OP ${created.op}.`
          );
        }
      }
      setEditorOpen(false);
      setError(null);
      void reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : "No se pudo guardar");
    }
  }

  async function confirmDelete() {
    if (!deleteId) return;
    try {
      await deleteProductionPedidoApi(session, deleteId, deleteReason);
      setDeleteId(null);
      setDeleteReason("");
      void reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : "No se pudo eliminar");
    }
  }

  async function runPastePreview(opts?: { forcePosition?: boolean }) {
    try {
      const force = opts?.forcePosition ?? forcePosition;
      const preview = await previewProductionPedidosPasteApi(session, pasteText, {
        forcePosition: force,
      });
      setPasteRows(
        preview.rows.map((row) => ({
          ...row,
          selected: row.valid,
        }))
      );
      setPasteHeader(preview.headerDetected);
      setPasteMode(preview.mode);
      setPasteAssociations(preview.associations);
      setPasteSummary(preview.summary);
      setPasteMissing(preview.missingFields);
      setForcePosition(force);
      setConfirmRemovePaste(false);
      setPasteUndoStack([]);
      setImportResult(null);
      setImportIdempotencyKey(
        `ped-import-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
      );
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Error al parsear pegado");
    }
  }

  async function confirmImport() {
    if (importing || importLock.current) return;
    const selectedValid = pasteRows.filter((r) => r.selected && r.valid);
    if (!selectedValid.length) {
      setError("No hay filas válidas seleccionadas para importar");
      return;
    }
    const key =
      importIdempotencyKey ??
      `ped-import-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    if (!importIdempotencyKey) setImportIdempotencyKey(key);
    importLock.current = true;
    setImporting(true);
    setImportResult(null);
    try {
      const result = await importProductionPedidosApi(
        session,
        selectedValid.map((r) => ({
          op: r.op,
          fecha: r.fecha,
          nroOc: r.nroOc,
          cliente: r.cliente,
          producto: r.producto,
          s: r.s,
          q: r.q,
          ml: r.ml,
          estado: r.estado,
        })),
        key
      );
      setImportResult(
        `Insertados: ${result.inserted} · Rechazados: ${result.rejected} · Duplicados advertidos: ${result.duplicateWarnings}${
          result.idempotentReplay ? " · (reintento idempotente)" : ""
        }`
      );
      setPasteOpen(false);
      setPasteText("");
      setPasteRows([]);
      setPasteAssociations([]);
      setPasteUndoStack([]);
      setConfirmRemovePaste(false);
      setError(null);
      void reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : "No se pudo importar");
      // Conserve pasteText, pasteRows, corrections and idempotency key; keep modal open.
    } finally {
      setImporting(false);
      importLock.current = false;
    }
  }

  function updatePasteRow(idx: number, patch: Partial<PasteRow>) {
    setPasteRows((prev) =>
      prev.map((r, i) => {
        if (i !== idx) return r;
        if (Object.keys(patch).length === 1 && "selected" in patch) {
          return { ...r, selected: Boolean(patch.selected) };
        }
        const merged = { ...r, ...patch };
        const coerced = coercePedidoFields({
          op: merged.op,
          fecha: merged.fecha,
          nroOc: merged.nroOc,
          cliente: merged.cliente,
          producto: merged.producto,
          s: merged.s,
          q: merged.q,
          ml: merged.ml,
          estado: merged.estado,
        });
        return {
          ...merged,
          op: coerced.op,
          fecha: coerced.fecha,
          nroOc: coerced.nroOc,
          cliente: coerced.cliente,
          producto: coerced.producto,
          s: coerced.s,
          q: coerced.q,
          ml: coerced.ml,
          kg: coerced.kg,
          estado: coerced.estado,
          errors: coerced.errors,
          valid: coerced.errors.length === 0,
        };
      })
    );
  }

  function setAllPasteSelection(value: boolean) {
    setPasteRows((prev) =>
      prev.map((row) => ({
        ...row,
        selected: value ? row.valid : false,
      }))
    );
  }

  async function copySelectedPasteRows() {
    const selected = pasteRows.filter((r) => r.selected);
    if (!selected.length) {
      setImportResult("No hay filas seleccionadas para copiar.");
      return;
    }
    const ok = await copyTextToClipboard(
      buildExcelTsv(
        PASTE_COPY_HEADERS,
        selected.map((row) => pasteRowToTsvCells(row))
      )
    );
    setImportResult(ok ? `${selected.length} filas copiadas` : "No se pudo copiar al portapapeles.");
  }

  function confirmRemoveSelectedPaste() {
    const remaining = pasteRows.filter((r) => !r.selected);
    setPasteUndoStack((stack) => [...stack, { rows: pasteRows }]);
    setPasteRows(remaining);
    setConfirmRemovePaste(false);
    setImportResult("Filas quitadas del preview. Podés deshacer mientras el modal esté abierto.");
  }

  function undoPasteRemove() {
    setPasteUndoStack((stack) => {
      if (!stack.length) return stack;
      const previous = stack[stack.length - 1]!;
      setPasteRows(previous.rows);
      return stack.slice(0, -1);
    });
    setImportResult("Se restauraron las filas quitadas.");
  }

  const pasteSelectedCount = pasteRows.filter((r) => r.selected).length;
  const pasteValidCount = pasteRows.filter((r) => r.valid).length;
  const pasteWarningCount = pasteRows.filter((r) => r.warnings.length > 0).length;
  const pasteInvalidCount = pasteRows.filter((r) => !r.valid).length;
  const selectedImportableCount = pasteRows.filter((r) => r.selected && r.valid).length;

  return (
    <TwinShell title="Pedidos">
      <div
        data-genus-production-pedidos
        className="os-page-pad mx-auto min-h-full w-full max-w-[var(--os-content-max,1400px)] space-y-4 overflow-x-hidden bg-transparent"
      >
        {schemaPending && <SchemaPendingBanner show />}
        {error && (
          <div role="alert" className="rounded border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm">
            {error}
          </div>
        )}

        <EmailOrderDraftsPanel email={session.email} sector={String(session.sector)} onPedidosCreated={() => void reload()} />

        <div className="flex flex-wrap gap-2">
          <Button type="button" className="os-btn-motion min-h-10" onClick={openNew}>
            Nuevo pedido
          </Button>
          {!sel.active ? (
            <ListSelectionEnterButton onClick={sel.enter} />
          ) : (
            <ListSelectionToolbar
              selectedCount={sel.selectedCount}
              onSelectAll={sel.selectAllVisible}
              onDeselectAll={sel.deselectAll}
              onDelete={() => setBulkPending(true)}
              onCancel={sel.cancel}
              busy={bulkBusy}
            />
          )}
          <Button
            type="button"
            variant="secondary"
            className="os-btn-motion min-h-10"
            onClick={() => {
              setPasteOpen(true);
              setPasteRows([]);
              setPasteText("");
              setPasteAssociations([]);
              setPasteSummary("");
              setImportResult(null);
              setForcePosition(false);
              setConfirmRemovePaste(false);
              setPasteUndoStack([]);
              setError(null);
            }}
          >
            Pegar desde Excel
          </Button>
        </div>

        {importResult && (
          <div className="rounded border border-[var(--os-teal)]/40 bg-[var(--os-teal)]/10 px-3 py-2 text-sm">
            {importResult}
          </div>
        )}

        <div className="grid gap-2 md:grid-cols-3 lg:grid-cols-6">
          <input
            className="min-h-10 rounded border border-[var(--os-border)] bg-transparent px-2 text-sm"
            placeholder="Buscar OP"
            value={opQ}
            onChange={(e) => setOpQ(e.target.value)}
          />
          <input
            className="min-h-10 rounded border border-[var(--os-border)] bg-transparent px-2 text-sm"
            placeholder="Buscar N.º OC"
            value={ocQ}
            onChange={(e) => setOcQ(e.target.value)}
          />
          <input
            className="min-h-10 rounded border border-[var(--os-border)] bg-transparent px-2 text-sm"
            placeholder="Buscar cliente"
            value={clienteQ}
            onChange={(e) => setClienteQ(e.target.value)}
          />
          <input
            className="min-h-10 rounded border border-[var(--os-border)] bg-transparent px-2 text-sm"
            placeholder="Buscar producto"
            value={productoQ}
            onChange={(e) => setProductoQ(e.target.value)}
          />
          <select
            className="min-h-10 rounded border border-[var(--os-border)] bg-transparent px-2 text-sm"
            value={estadoQ}
            onChange={(e) => setEstadoQ(e.target.value)}
          >
            <option value="">Todos los estados</option>
            {PRODUCTION_PEDIDO_STATUSES.map((s) => (
              <option key={s} value={s}>
                {PRODUCTION_PEDIDO_STATUS_LABELS[s]}
              </option>
            ))}
          </select>
          <div className="flex gap-1">
            <input
              type="date"
              className="min-h-10 w-full rounded border border-[var(--os-border)] bg-transparent px-2 text-sm"
              value={fechaFrom}
              onChange={(e) => setFechaFrom(e.target.value)}
              aria-label="Fecha desde"
            />
            <input
              type="date"
              className="min-h-10 w-full rounded border border-[var(--os-border)] bg-transparent px-2 text-sm"
              value={fechaTo}
              onChange={(e) => setFechaTo(e.target.value)}
              aria-label="Fecha hasta"
            />
          </div>
          <SortSelect
            value={sortKey}
            onChange={setSortKey}
            options={PEDIDOS_SORT_OPTIONS}
            testId="pedidos-sort"
          />
        </div>

        {/* Planilla tipo Excel (desktop): seleccionar/copiar rangos + editar celdas autorizadas */}
        {!sel.active && excelMode && (
          <div className="hidden lg:block" data-testid="pedidos-excel">
            <div className="mb-1 flex justify-end">
              <button type="button" className="text-xs text-[var(--os-text-muted)] underline" onClick={() => setExcelMode(false)} data-testid="pedidos-mode-toggle">
                Ver como lista
              </button>
            </div>
            <GenusGrid<ProductionPedidoRecord>
              rows={sortedItems}
              rowId={(r) => r.id}
              rowVersion={(r) => r.updatedAt}
              rowLabel={(r) => r.op || r.id}
              columns={pedidoColumns}
              onCommit={commitPedidoCells}
              canEdit
              onReload={() => void reload()}
              maxHeight={620}
              testId="pedidos-grid"
              sheet
              confirmSensitive
              renderRowActions={(r) => (
                <div className="flex gap-2 text-xs">
                  <button type="button" className="underline" onClick={() => openEdit(r)}>Editar</button>
                  <button type="button" className="underline" data-testid="pedido-entrega-cliente" onClick={() => setClientDeliveryFor(r)}>Entrega al cliente</button>
                  <button type="button" className="underline text-amber-300" onClick={() => { setDeleteId(r.id); setDeleteReason(""); }}>Eliminar</button>
                </div>
              )}
              rowActionsWidth={130}
              hint="Estado y KG son de solo lectura (flujo operativo / cálculo Q×ML); los pedidos ENTREGADOS están cerrados. Cada celda se guarda sola."
            />
          </div>
        )}
        {/* Desktop table */}
        <div className={`hidden overflow-x-hidden ${!sel.active && excelMode ? "" : "lg:block"}`}>
          {!sel.active && !excelMode && (
            <div className="mb-1 flex justify-end">
              <button type="button" className="text-xs text-[var(--os-text-muted)] underline" onClick={() => setExcelMode(true)}>
                Ver como planilla
              </button>
            </div>
          )}
          <table className="os-table w-full min-w-0 table-fixed text-left text-sm">
            <thead>
              <tr>
                {sel.active ? (
                  <th className="os-table-th w-8 px-2 py-2">
                    <span className="sr-only">Seleccionar</span>
                  </th>
                ) : null}
                {["OP", "FECHA", "N.º OC", "CLIENTE", "PRODUCTO", "S", "Q", "ML", "KG", "ESTADO", ""].map(
                  (h) => (
                    <th key={h || "actions"} className="os-table-th truncate px-2 py-2">
                      {h}
                    </th>
                  )
                )}
              </tr>
            </thead>
            <tbody>
              {sortedItems.map((r) => (
                <tr
                  key={r.id}
                  className={`border-t border-[var(--os-border)]/60 ${selectedRowClassName(sel.active && sel.isSelected(r.id))}`}
                >
                  {sel.active ? (
                    <td className="os-table-td px-2 py-2">
                      <SelectionCheckbox
                        checked={sel.isSelected(r.id)}
                        onChange={() => sel.toggle(r.id)}
                        label={`Seleccionar pedido ${r.op ?? r.id}`}
                      />
                    </td>
                  ) : null}
                  <td className="os-table-td os-mono-id truncate px-2 py-2">{r.op}</td>
                  <td className="os-table-td truncate px-2 py-2">{r.fecha}</td>
                  <td className="os-table-td os-mono-id truncate px-2 py-2">{r.nroOc}</td>
                  <td className="os-table-td truncate px-2 py-2" title={r.cliente ?? ""}>
                    {r.cliente}
                  </td>
                  <td className="os-table-td truncate px-2 py-2" title={r.producto ?? ""}>
                    {r.producto}
                  </td>
                  <td className="os-table-td truncate px-2 py-2">{r.s}</td>
                  <td className="os-table-td truncate px-2 py-2">{r.q}</td>
                  <td className="os-table-td truncate px-2 py-2">{r.ml}</td>
                  <td className="os-table-td truncate px-2 py-2 font-semibold text-[var(--os-teal)]">
                    {r.kgDisplay}
                  </td>
                  <td className="os-table-td truncate px-2 py-2">
                    {r.estado ? PRODUCTION_PEDIDO_STATUS_LABELS[r.estado] : ""}
                  </td>
                  <td className="os-table-td px-2 py-2">
                    <div className="os-row-actions flex gap-1">
                      <button type="button" className="text-xs underline" onClick={() => openEdit(r)}>
                        Editar
                      </button>
                      <button
                        type="button"
                        className="text-xs underline text-amber-300"
                        onClick={() => {
                          setDeleteId(r.id);
                          setDeleteReason("");
                        }}
                      >
                        Eliminar
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
              {!items.length && (
                <tr>
                  <td colSpan={sel.active ? 12 : 11} className="px-2 py-6 text-center text-[var(--os-text-muted)]">
                    Sin pedidos
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {/* Tablet: compact + más datos */}
        <div className="hidden space-y-2 md:block lg:hidden">
          {sortedItems.map((r) => (
            <div
              key={r.id}
              className={`os-glass-panel rounded border border-[var(--os-border)] p-3 ${selectedRowClassName(sel.active && sel.isSelected(r.id))}`}
            >
              {sel.active ? (
                <div className="mb-2">
                  <SelectionCheckbox
                    checked={sel.isSelected(r.id)}
                    onChange={() => sel.toggle(r.id)}
                    label={`Seleccionar pedido ${r.op ?? r.id}`}
                  />
                </div>
              ) : null}
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate font-semibold">
                    {r.op || "—"} · {r.producto || "Sin producto"}
                  </p>
                  <p className="truncate text-xs text-[var(--os-text-muted)]">
                    {r.cliente} · Q {r.q ?? "—"} · ML {r.ml ?? "—"} ·{" "}
                    <span className="font-semibold text-[var(--os-teal)]">KG {r.kgDisplay || "—"}</span>
                  </p>
                </div>
                <span className="shrink-0 text-xs">
                  {r.estado ? PRODUCTION_PEDIDO_STATUS_LABELS[r.estado] : ""}
                </span>
              </div>
              <button
                type="button"
                className="mt-2 text-xs underline"
                onClick={() => setExpandedId(expandedId === r.id ? null : r.id)}
              >
                Más datos
              </button>
              {expandedId === r.id && (
                <div className="mt-2 grid grid-cols-2 gap-1 text-xs text-[var(--os-text-muted)]">
                  <span>FECHA: {r.fecha || "—"}</span>
                  <span>N.º OC: {r.nroOc || "—"}</span>
                  <span>S: {r.s || "—"}</span>
                  <span>Creado: {r.createdBy || "—"}</span>
                </div>
              )}
              <div className="mt-2 flex gap-3 text-xs">
                <button type="button" className="underline" onClick={() => openEdit(r)}>
                  Editar
                </button>
                <button type="button" className="underline" data-testid="pedido-entrega-cliente" onClick={() => setClientDeliveryFor(r)}>
                  Entrega al cliente
                </button>
                <button
                  type="button"
                  className="underline text-amber-300"
                  onClick={() => {
                    setDeleteId(r.id);
                    setDeleteReason("");
                  }}
                >
                  Eliminar
                </button>
              </div>
            </div>
          ))}
        </div>

        {/* Mobile cards */}
        <div className="space-y-2 md:hidden">
          {sortedItems.map((r) => (
            <article
              key={r.id}
              className={`os-glass-panel rounded border border-[var(--os-border)] p-3 ${selectedRowClassName(sel.active && sel.isSelected(r.id))}`}
            >
              {sel.active ? (
                <div className="mb-2">
                  <SelectionCheckbox
                    checked={sel.isSelected(r.id)}
                    onChange={() => sel.toggle(r.id)}
                    label={`Seleccionar pedido ${r.op ?? r.id}`}
                  />
                </div>
              ) : null}
              <header className="mb-2 flex items-center justify-between gap-2">
                <strong className="truncate">{r.op || "Sin OP"}</strong>
                <span className="text-xs">
                  {r.estado ? PRODUCTION_PEDIDO_STATUS_LABELS[r.estado] : ""}
                </span>
              </header>
              <p className="truncate text-sm">{r.producto}</p>
              <p className="truncate text-xs text-[var(--os-text-muted)]">{r.cliente}</p>
              <p className="mt-2 text-sm">
                Q {r.q ?? "—"} · ML {r.ml ?? "—"} ·{" "}
                <span className="font-semibold text-[var(--os-teal)]">KG {r.kgDisplay || "—"}</span>
              </p>
              <div className="mt-2 flex gap-3 text-xs">
                <button type="button" className="underline" onClick={() => openEdit(r)}>
                  Editar
                </button>
                <button type="button" className="underline" data-testid="pedido-entrega-cliente" onClick={() => setClientDeliveryFor(r)}>
                  Entrega al cliente
                </button>
                <button
                  type="button"
                  className="underline text-amber-300"
                  onClick={() => {
                    setDeleteId(r.id);
                    setDeleteReason("");
                  }}
                >
                  Eliminar
                </button>
              </div>
            </article>
          ))}
        </div>

        {editorOpen && (
          <div className="fixed inset-0 z-50 flex items-end justify-center bg-[var(--os-navy)]/50 p-4 sm:items-center">
            <div className="os-modal-in max-h-[90dvh] w-full max-w-lg overflow-y-auto rounded border border-[var(--os-border)] bg-[var(--os-surface)] p-4">
              <h3 className="mb-3 text-lg font-semibold">{editingId ? "Editar pedido" : "Nuevo pedido"}</h3>
              <div className="grid gap-2 sm:grid-cols-2">
                {(
                  [
                    ["op", "OP"],
                    ["fecha", "FECHA"],
                    ["nroOc", "N.º OC"],
                    ["cliente", "CLIENTE"],
                    ["producto", "PRODUCTO"],
                    ["s", "S"],
                    ["q", "Q"],
                    ["ml", "ML"],
                  ] as const
                ).map(([key, label]) => (
                  <label key={key} className="block text-xs">
                    <span className="mb-1 block text-[var(--os-text-muted)]">{label}</span>
                    <input
                      type={key === "fecha" && editingId ? "date" : "text"}
                      placeholder={key === "fecha" && !editingId ? "DD/MM/AA" : undefined}
                      data-testid={key === "op" || key === "fecha" || key === "cliente" || key === "producto" || key === "q" ? `pedido-form-${key}` : undefined}
                      list={key === "cliente" ? "pedido-form-clientes" : undefined}
                      autoComplete={key === "cliente" ? "off" : undefined}
                      className="min-h-10 w-full rounded border border-[var(--os-border)] bg-transparent px-2 text-sm"
                      value={draft[key]}
                      onChange={(e) => (key === "cliente" ? setClienteText(e.target.value) : setDraft((d) => ({ ...d, [key]: e.target.value })))}
                    />
                    {key === "cliente" ? (
                      <span className="mt-1 block text-[11px] text-[var(--os-text-muted)]" data-testid="pedido-form-cliente-estado">
                        {draft.portalClientId
                          ? `Cliente del portal: ${clientChoices.find((c) => c.id === draft.portalClientId)?.name ?? "vinculado"} (vínculo por ID)`
                          : draft.cliente.trim()
                            ? "Sin cliente del portal elegido: se resuelve por nombre al guardar (elegí uno de la lista para vincularlo por ID)."
                            : "Elegí un cliente de la lista (vínculo por ID) o escribí su nombre."}
                      </span>
                    ) : null}
                  </label>
                ))}
                <datalist id="pedido-form-clientes">
                  {clientChoices.flatMap((c) => c.labels.map((l) => <option key={`${c.id}:${l}`} value={l}>{`${c.name} · ${c.code}`}</option>))}
                </datalist>
                <label className="block text-xs">
                  <span className="mb-1 block text-[var(--os-text-muted)]">KG (automático)</span>
                  <input
                    readOnly
                    className="min-h-10 w-full rounded border border-[var(--os-border)] bg-[var(--os-bg)]/40 px-2 text-sm font-semibold text-[var(--os-teal)]"
                    value={liveKg(draft)}
                  />
                </label>
                <label className="block text-xs">
                  <span className="mb-1 block text-[var(--os-text-muted)]">ESTADO</span>
                  <select
                    data-testid="pedido-form-estado"
                    className="min-h-10 w-full rounded border border-[var(--os-border)] bg-transparent px-2 text-sm"
                    value={draft.estado}
                    onChange={(e) => setDraft((d) => ({ ...d, estado: e.target.value }))}
                  >
                    <option value="">—</option>
                    {PRODUCTION_PEDIDO_STATUSES.map((s) => (
                      <option key={s} value={s}>
                        {PRODUCTION_PEDIDO_STATUS_LABELS[s]}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <div className="mt-4 flex justify-end gap-2">
                <Button type="button" variant="secondary" onClick={() => setEditorOpen(false)}>
                  Cancelar
                </Button>
                <Button type="button" data-testid="pedido-form-guardar" onClick={() => void saveEditor()}>
                  Guardar
                </Button>
              </div>
            </div>
          </div>
        )}

        {clientDeliveryFor && session ? (
          <ClientDeliveryDialog session={session} pedidoId={clientDeliveryFor.id} title={`${clientDeliveryFor.op ?? ""} · ${clientDeliveryFor.cliente ?? ""} · ${clientDeliveryFor.producto ?? ""}`} onClose={() => setClientDeliveryFor(null)} onChanged={() => void reload()} />
        ) : null}

        {pasteOpen && (
          <div className="fixed inset-0 z-50 flex items-end justify-center bg-[var(--os-navy)]/50 p-2 sm:items-center sm:p-4">
            <div className="os-modal-in flex h-[92vh] w-[96vw] max-w-none flex-col overflow-hidden rounded border border-[var(--os-border)] bg-[var(--os-surface)]">
              <div className="shrink-0 space-y-2 border-b border-[var(--os-border)] px-4 py-3">
                <h3 className="text-lg font-semibold">Pegar desde Excel</h3>
                <p className="text-xs text-[var(--os-text-muted)]">
                  Con encabezados: cada columna se asocia por su título (el orden no importa). Sin
                  encabezados: usá el orden estándar OP | FECHA | N.º OC | CLIENTE | PRODUCTO | S | Q |
                  ML | ESTADO. KG siempre se recalcula.
                </p>
                <textarea
                  className="min-h-24 w-full rounded border border-[var(--os-border)] bg-transparent p-2 font-mono text-xs"
                  value={pasteText}
                  onChange={(e) => setPasteText(e.target.value)}
                  placeholder="Pegá filas aquí…"
                  disabled={importing}
                />
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={importing || !pasteText.trim()}
                    onClick={() => void runPastePreview({ forcePosition: false })}
                  >
                    Vista previa
                  </Button>
                  {!pasteHeader && pasteRows.length > 0 && pasteMode === "by-position" && (
                    <span className="self-center text-xs text-amber-200">
                      Sin encabezados — pegado por orden estándar
                    </span>
                  )}
                  {pasteHeader && (
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={importing}
                      onClick={() => void runPastePreview({ forcePosition: true })}
                    >
                      Pegar por orden estándar
                    </Button>
                  )}
                  {pasteRows.length > 0 && (
                    <p className="text-xs text-[var(--os-text-muted)]">
                      {pasteSelectedCount} seleccionadas · {pasteValidCount} válidas ·{" "}
                      {pasteWarningCount} con advertencias · {pasteInvalidCount} inválidas
                    </p>
                  )}
                </div>
                {pasteSummary && (
                  <p className="text-xs text-[var(--os-teal)]">{pasteSummary}</p>
                )}
                {pasteAssociations.length > 0 && (
                  <div className="rounded border border-[var(--os-border)] p-2">
                    <p className="mb-1 text-sm font-semibold">Asociación de columnas</p>
                    <ul className="grid max-h-24 gap-1 overflow-y-auto text-xs sm:grid-cols-2">
                      {pasteAssociations.map((a) => (
                        <li key={`${a.sourceIndex}-${a.sourceHeader}`}>
                          <span className="text-[var(--os-text-muted)]">
                            “{a.sourceHeader || "(vacío)"}”
                          </span>{" "}
                          →{" "}
                          <span
                            className={
                              a.status === "ignored"
                                ? "text-amber-200"
                                : a.status === "conflict"
                                  ? "text-amber-300"
                                  : "text-[var(--os-text)]"
                            }
                          >
                            {a.status === "ignored"
                              ? "No utilizada"
                              : a.status === "conflict"
                                ? `${a.label} (conflicto)`
                                : a.label}
                          </span>
                        </li>
                      ))}
                    </ul>
                    {pasteMissing.length > 0 && pasteHeader && (
                      <p className="mt-1 text-xs text-[var(--os-text-muted)]">
                        Columnas Genus no presentes (quedarán vacías): {pasteMissing.join(", ")}
                      </p>
                    )}
                  </div>
                )}
              </div>

              <div className="z-20 flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--os-border)] bg-[var(--os-surface)] px-4 py-2">
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={importing || pasteRows.length === 0}
                  onClick={() => setAllPasteSelection(true)}
                >
                  Seleccionar todo
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={importing || pasteRows.length === 0}
                  onClick={() => setAllPasteSelection(false)}
                >
                  Deseleccionar
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={importing || pasteSelectedCount === 0}
                  onClick={() => void copySelectedPasteRows()}
                >
                  Copiar seleccionados
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={importing || pasteSelectedCount === 0}
                  onClick={() => setConfirmRemovePaste(true)}
                >
                  Quitar seleccionados
                </Button>
                {pasteUndoStack.length > 0 && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={importing}
                    onClick={undoPasteRemove}
                  >
                    Deshacer
                  </Button>
                )}
                <div className="ml-auto flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={importing}
                    onClick={() => {
                      setPasteOpen(false);
                      setPasteRows([]);
                      setPasteUndoStack([]);
                      setConfirmRemovePaste(false);
                    }}
                  >
                    Cancelar
                  </Button>
                  <Button
                    type="button"
                    disabled={importing || selectedImportableCount < 1}
                    onClick={() => void confirmImport()}
                  >
                    {importing
                      ? "Importando…"
                      : `Importar ${selectedImportableCount} seleccionado${selectedImportableCount === 1 ? "" : "s"}`}
                  </Button>
                </div>
                {confirmRemovePaste && (
                  <div className="flex w-full flex-wrap items-center gap-2 rounded border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm">
                    <span>¿Quitar {pasteSelectedCount} fila(s) solo de este preview?</span>
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      onClick={() => setConfirmRemovePaste(false)}
                    >
                      Cancelar
                    </Button>
                    <Button type="button" size="sm" onClick={confirmRemoveSelectedPaste}>
                      Quitar
                    </Button>
                  </div>
                )}
              </div>

              <div className="min-h-0 flex-1 overflow-hidden px-2 pb-3 sm:px-4">
                {pasteRows.length === 0 ? (
                  <p className="px-2 py-8 text-center text-sm text-[var(--os-text-muted)]">
                    {pasteText.trim()
                      ? "Pulsá «Vista previa» para revisar las filas."
                      : "Pegá datos de Excel para ver la vista previa."}
                  </p>
                ) : (
                  <>
                    <div className="hidden h-full overflow-auto md:block">
                      <table className="w-full table-fixed text-left text-xs">
                        <thead className="sticky top-0 z-10 bg-[var(--os-bg)]">
                          <tr>
                            <th className="w-8 px-1 py-1">
                              <span className="sr-only">Sel</span>
                            </th>
                            {["#", "OP", "FECHA", "OC", "CLIENTE", "PROD", "Q", "ML", "KG", "EST", "!"].map(
                              (h) => (
                                <th key={h} className="truncate px-1 py-1">
                                  {h}
                                </th>
                              )
                            )}
                          </tr>
                        </thead>
                        <tbody>
                          {pasteRows.map((r, idx) => (
                            <tr
                              key={r.rowIndex}
                              className={
                                r.errors.length
                                  ? "bg-amber-500/10"
                                  : r.warnings.length
                                    ? "bg-[var(--os-teal)]/5"
                                    : ""
                              }
                            >
                              <td className="px-1 py-1">
                                <input
                                  type="checkbox"
                                  checked={r.selected}
                                  disabled={importing}
                                  onChange={(e) =>
                                    updatePasteRow(idx, { selected: e.target.checked })
                                  }
                                  aria-label={`Seleccionar fila ${r.rowIndex}`}
                                />
                              </td>
                              <td className="px-1 py-1">{r.rowIndex}</td>
                              <td className="px-1 py-1">
                                <input
                                  className="w-full bg-transparent"
                                  value={r.op ?? ""}
                                  disabled={importing}
                                  onChange={(e) => updatePasteRow(idx, { op: e.target.value || null })}
                                />
                              </td>
                              <td className="px-1 py-1">
                                <input
                                  className="w-full bg-transparent"
                                  value={r.fecha ?? ""}
                                  disabled={importing}
                                  onChange={(e) =>
                                    updatePasteRow(idx, { fecha: e.target.value || null })
                                  }
                                />
                              </td>
                              <td className="px-1 py-1">
                                <input
                                  className="w-full bg-transparent"
                                  value={r.nroOc ?? ""}
                                  disabled={importing}
                                  onChange={(e) =>
                                    updatePasteRow(idx, { nroOc: e.target.value || null })
                                  }
                                />
                              </td>
                              <td className="truncate px-1 py-1">{r.cliente}</td>
                              <td className="truncate px-1 py-1">{r.producto}</td>
                              <td className="px-1 py-1">
                                <input
                                  className="w-full bg-transparent"
                                  value={r.q ?? ""}
                                  disabled={importing}
                                  onChange={(e) => {
                                    const q =
                                      e.target.value.trim() === ""
                                        ? null
                                        : Number(e.target.value.replace(",", "."));
                                    updatePasteRow(idx, {
                                      q: q != null && Number.isFinite(q) ? q : null,
                                    });
                                  }}
                                />
                              </td>
                              <td className="px-1 py-1">
                                <input
                                  className="w-full bg-transparent"
                                  value={r.ml ?? ""}
                                  disabled={importing}
                                  onChange={(e) => {
                                    const ml =
                                      e.target.value.trim() === ""
                                        ? null
                                        : Number(e.target.value.replace(",", "."));
                                    updatePasteRow(idx, {
                                      ml: ml != null && Number.isFinite(ml) ? ml : null,
                                    });
                                  }}
                                />
                              </td>
                              <td className="px-1 py-1 font-semibold text-[var(--os-teal)]">
                                {formatKg(r.kg)}
                              </td>
                              <td className="px-1 py-1">{r.estado}</td>
                              <td
                                className="px-1 py-1 text-amber-300"
                                title={[...r.errors, ...r.warnings].join("; ")}
                              >
                                {r.errors[0] || r.warnings[0] || ""}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>

                    <div className="h-full space-y-2 overflow-y-auto overflow-x-hidden p-1 md:hidden">
                      {pasteRows.map((r, idx) => (
                        <article
                          key={r.rowIndex}
                          className="rounded border border-[var(--os-border)] bg-[var(--os-surface)] p-3"
                        >
                          <div className="flex items-start gap-2">
                            <input
                              type="checkbox"
                              className="mt-1"
                              checked={r.selected}
                              disabled={importing}
                              onChange={(e) =>
                                updatePasteRow(idx, { selected: e.target.checked })
                              }
                              aria-label={`Seleccionar fila ${r.rowIndex}`}
                            />
                            <div className="min-w-0 flex-1 space-y-2">
                              <p className="text-xs text-[var(--os-text-muted)]">Fila {r.rowIndex}</p>
                              <label className="block text-xs font-medium">
                                OP
                                <input
                                  className="mt-0.5 w-full rounded border border-[var(--os-border)] bg-transparent px-2 py-1"
                                  value={r.op ?? ""}
                                  disabled={importing}
                                  onChange={(e) =>
                                    updatePasteRow(idx, { op: e.target.value || null })
                                  }
                                />
                              </label>
                              <label className="block text-xs font-medium">
                                Fecha
                                <input
                                  className="mt-0.5 w-full rounded border border-[var(--os-border)] bg-transparent px-2 py-1"
                                  value={r.fecha ?? ""}
                                  disabled={importing}
                                  onChange={(e) =>
                                    updatePasteRow(idx, { fecha: e.target.value || null })
                                  }
                                />
                              </label>
                              <label className="block text-xs font-medium">
                                N.º OC
                                <input
                                  className="mt-0.5 w-full rounded border border-[var(--os-border)] bg-transparent px-2 py-1"
                                  value={r.nroOc ?? ""}
                                  disabled={importing}
                                  onChange={(e) =>
                                    updatePasteRow(idx, { nroOc: e.target.value || null })
                                  }
                                />
                              </label>
                              <p className="os-break text-sm">
                                <span className="text-[var(--os-text-muted)]">Cliente: </span>
                                {r.cliente || "—"}
                              </p>
                              <p className="os-break text-sm">
                                <span className="text-[var(--os-text-muted)]">Producto: </span>
                                {r.producto || "—"}
                              </p>
                              <div className="grid grid-cols-2 gap-2">
                                <label className="block text-xs font-medium">
                                  Q
                                  <input
                                    className="mt-0.5 w-full rounded border border-[var(--os-border)] bg-transparent px-2 py-1"
                                    value={r.q ?? ""}
                                    disabled={importing}
                                    onChange={(e) => {
                                      const q =
                                        e.target.value.trim() === ""
                                          ? null
                                          : Number(e.target.value.replace(",", "."));
                                      updatePasteRow(idx, {
                                        q: q != null && Number.isFinite(q) ? q : null,
                                      });
                                    }}
                                  />
                                </label>
                                <label className="block text-xs font-medium">
                                  ML
                                  <input
                                    className="mt-0.5 w-full rounded border border-[var(--os-border)] bg-transparent px-2 py-1"
                                    value={r.ml ?? ""}
                                    disabled={importing}
                                    onChange={(e) => {
                                      const ml =
                                        e.target.value.trim() === ""
                                          ? null
                                          : Number(e.target.value.replace(",", "."));
                                      updatePasteRow(idx, {
                                        ml: ml != null && Number.isFinite(ml) ? ml : null,
                                      });
                                    }}
                                  />
                                </label>
                              </div>
                              <p className="text-sm font-semibold text-[var(--os-teal)]">
                                KG: {formatKg(r.kg)}
                              </p>
                              {(r.errors[0] || r.warnings[0]) && (
                                <p className="text-xs text-amber-300">
                                  {r.errors[0] || r.warnings[0]}
                                </p>
                              )}
                            </div>
                          </div>
                        </article>
                      ))}
                    </div>
                  </>
                )}
              </div>
            </div>
          </div>
        )}

        {deleteId && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--os-navy)]/50 p-4">
            <div className="os-modal-in w-full max-w-md rounded border border-[var(--os-border)] bg-[var(--os-surface)] p-4">
              <h3 className="text-lg font-semibold">¿Eliminar pedido?</h3>
              <p className="mt-1 text-sm text-[var(--os-text-muted)]">
                La eliminación conserva auditoría. El motivo es opcional; si no lo
                informás se registrará “Sin motivo informado”.
              </p>
              <textarea
                className="mt-3 min-h-20 w-full rounded border border-[var(--os-border)] bg-transparent p-2 text-sm"
                value={deleteReason}
                onChange={(e) => setDeleteReason(e.target.value)}
                placeholder="Motivo (opcional)"
              />
              <div className="mt-3 flex justify-end gap-2">
                <Button type="button" variant="secondary" onClick={() => setDeleteId(null)}>
                  Cancelar
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  onClick={() => void confirmDelete()}
                >
                  Eliminar
                </Button>
              </div>
            </div>
          </div>
        )}

        <LifecycleConfirmDialog
          pending={
            bulkPending
              ? syntheticLifecycleItem(
                  "eliminar",
                  "Eliminar pedidos",
                  bulkDeleteConfirmMessage(sel.selectedCount)
                )
              : null
          }
          forceReason
          entityLabel={`${sel.selectedCount} pedido(s)`}
          onClose={() => setBulkPending(false)}
          onConfirm={async (reason) => {
            setBulkBusy(true);
            let ok = 0;
            let failed = 0;
            for (const id of sel.selectedIds) {
              try {
                await deleteProductionPedidoApi(session, id, reason);
                ok += 1;
              } catch {
                failed += 1;
              }
            }
            setBulkPending(false);
            sel.cancel();
            setBulkBusy(false);
            void reload();
            setImportResult(`${ok} eliminado(s)${failed ? ` · ${failed} error(es)` : ""}`);
          }}
        />
      </div>
    </TwinShell>
  );
}
