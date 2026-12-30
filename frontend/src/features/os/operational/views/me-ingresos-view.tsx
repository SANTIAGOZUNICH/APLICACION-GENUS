"use client";

import { CompactAlertBar } from "@/components/alerts/compact-alert-bar";
import { readOnlyReason } from "@/features/os/operational/lib/readonly-reasons";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SyncStatus, listSignature, useAutoSync } from "../lib/use-auto-sync";
import { ClipboardPaste, History, Plus, RotateCcw } from "lucide-react";
import { MeHistoryDialog } from "@/features/os/operational/components/me-history-dialog";
import { useMeSheetEditing } from "@/features/os/operational/hooks/use-me-sheet-cells";
import { Button } from "@/components/ui/button";
import { TwinShell } from "@/features/os/shell/twin-shell";
import {
  fetchInventory,
  bulkDeleteInventory,
  mutateInventory,
  ensureBlankIngresoRows,
  InventoryClientError,
} from "@/features/os/operational/adapters/inventory-client";
import { ExcelPasteDialog } from "@/features/os/operational/components/excel-paste-dialog";
import { OperationalTable, type OperationalTableColumn } from "@/features/os/operational/components/operational-ui";
import {
} from "../components/list-selection-mode";
import { displayCell, meIngresoTotal, parseOptionalNumber } from "@/lib/inventory/calcs";
import { ME_INGRESO_COLUMNS, type MeIngresoRow } from "@/lib/inventory/types";
import { canWriteInventory } from "@/lib/inventory/rbac";
import { MeDiferenciaCell, MePedidoPicker, ingresoDifClass, ingresoDifText, ingresoPrevisto, previstoText, useIngresoDiferencias } from "@/features/os/operational/components/me-diferencia-cell";
import { IngresoUbicacionSelect } from "@/features/os/operational/components/ubicaciones/ingreso-ubicacion-select";
import { opIngresoMe } from "@/lib/ubicaciones/client";
import { IngresoRemitoFotosButton, useIngresoAdjuntoCounts } from "@/features/os/operational/components/ingreso-remito-fotos";
import { canManageAdjuntos, canViewAdjuntos } from "@/lib/inventory/ingreso-adjuntos-rules";
import { RecoverIngresoDialog } from "@/features/os/operational/components/recover-ingreso-dialog";
import { IngresoConRemitoButtons } from "@/features/os/operational/components/ingreso-con-remito";
import { usePreviewSession, usePreviewContext } from "@/features/os/session/preview-context";
import { SortSelect } from "@/features/os/operational/components/sort-select";
import { useDepositoDelete } from "@/features/os/operational/components/deposito-delete/use-deposito-delete";
import { useMeRowDelete, useSheetRowOps } from "@/features/os/operational/lib/use-sheet-row-ops";
import { useSortPreference } from "@/features/os/operational/lib/use-sort-preference";
import { applySort, compareDates, compareNumbers, compareStrings, type SortOption } from "@/lib/sorting/sort-contract";

/** Orden de la hoja (carga): la API trae las filas por `load_seq`; este comparador no reordena nada. Ordenar por una columna es voluntario. */
export const ME_ORDEN_HOJA_KEY = "orden_hoja";
export const ME_INGRESO_SORT_OPTIONS: SortOption<MeIngresoRow>[] = [
  { key: ME_ORDEN_HOJA_KEY, label: "Orden de la hoja (manual)", compare: () => 0 },
  { key: "fecha_desc", label: "Más recientes", compare: (a, b) => compareDates(a.fecha, b.fecha, "desc") },
  { key: "fecha_asc", label: "Más antiguos", compare: (a, b) => compareDates(a.fecha, b.fecha, "asc") },
  { key: "codigo_asc", label: "Código A-Z", compare: (a, b) => compareStrings(a.codigo, b.codigo, "asc") },
  { key: "proveedor_asc", label: "Proveedor A-Z", compare: (a, b) => compareStrings(a.proveedor, b.proveedor, "asc") },
  { key: "total_desc", label: "Total mayor a menor", compare: (a, b) => compareNumbers(a.total, b.total, "desc") },
  { key: "total_asc", label: "Total menor a mayor", compare: (a, b) => compareNumbers(a.total, b.total, "asc") },
];
const ME_INGRESO_SORT_KEYS = ME_INGRESO_SORT_OPTIONS.map((o) => o.key);

const ALIASES: Record<string, string[]> = {
  fecha: ["fecha"],
  ingresoNro: ["ingreso n", "ingreso nº", "ingreso nro", "ingreso"],
  proveedor: ["proveedor"],
  cliente: ["cliente"],
  remitoNro: ["remito", "remito n", "remito nº"],
  codigo: ["codigo", "código"],
  descripcionInsumo: ["descripcion", "descripción", "descripcion insumo", "descripción insumo"],
  bultos: ["bultos"],
  cantidad: ["cantidad"],
  total: ["total"],
  ubicacion: ["ubicacion", "ubicación"],
};

type FormState = {
  id?: string;
  /** Alta nueva: identificador estable de ESTA carga. Un doble clic o un reintento reenvía el mismo id y no suma el ingreso dos veces. */
  requestId: string;
  fecha: string;
  ingresoNro: string;
  proveedor: string;
  cliente: string;
  remitoNro: string;
  codigo: string;
  descripcionInsumo: string;
  bultos: string;
  cantidad: string;
  ubicacion: string;
};

function emptyForm(): FormState {
  return {
    requestId: crypto.randomUUID(),
    fecha: new Date().toISOString().slice(0, 10),
    ingresoNro: "",
    proveedor: "",
    cliente: "",
    remitoNro: "",
    codigo: "",
    descripcionInsumo: "",
    bultos: "",
    cantidad: "",
    ubicacion: "",
  };
}

/** Columna de la planilla → campo del ingreso (TOTAL corrige la cantidad por bulto: total ÷ bultos). */
const ME_INGRESO_SHEET_FIELD_OF: Record<string, string> = {
  FECHA: "fecha", "INGRESO Nº": "ingresoNro", PROVEEDOR: "proveedor", CLIENTE: "cliente", PRODUCTO: "producto", "REMITO Nº": "remitoNro", CÓDIGO: "codigo",
  "DESCRIPCIÓN INSUMO": "descripcionInsumo", BULTOS: "bultos", CANTIDAD: "cantidad", TOTAL: "total", UBICACIÓN: "ubicacion",
};

export function MeIngresosView() {
  const { sectorId, email } = usePreviewSession();
  const { showToast } = usePreviewContext();
  const canWrite = canWriteInventory(sectorId, "me_ingresos");
  // Fotos del remito por ingreso (tabla aparte: editar el ingreso no las pierde).
  const fotos = useIngresoAdjuntoCounts("ME", canViewAdjuntos(sectorId, "ME"));
  const canManageFotos = canManageAdjuntos(sectorId, "ME");
  const [rows, setRows] = useState<MeIngresoRow[]>([]);
  const dif = useIngresoDiferencias();
  const difRef = useRef(dif);
  difRef.current = dif;
  const [persistence, setPersistence] = useState(true);
  const [banner, setBanner] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [form, setForm] = useState<FormState | null>(null);
  const [ubicacionId, setUbicacionId] = useState("");
  const [pendingRecover, setPendingRecover] = useState<{ id: string; label: string } | null>(null);
  const [pasteOpen, setPasteOpen] = useState(false);
  // Igual que Ingresos MP: los anulados no ocupan la hoja (siguen en el historial; «Ver anulados» los muestra).
  const [showAnulados, setShowAnulados] = useState(false);
  const savingRef = useRef(false);

  const lastSig = useRef("");
  const markSyncedRef = useRef<() => void>(() => undefined);
  /**
   * Todas las lecturas del listado pasan por acá. Cada pedido lleva un número: una respuesta MÁS VIEJA que otra ya aplicada se descarta
   * (una sincronización lenta que salió antes de crear una fila no puede pisar el listado nuevo y «hacer desaparecer» la fila).
   */
  const [listLoaded, setListLoaded] = useState(false);
  const fetchSeq = useRef(0);
  const writeEpoch = useRef(0);
  const appliedSeq = useRef(0);
  const touched = useRef(new Map<string, number>()); // id de fila → número de guardado confirmado que la tocó
  const rowsRef = useRef<MeIngresoRow[]>([]);
  useEffect(() => {
    rowsRef.current = rows;
  }, [rows]);
  const readList = useCallback(async () => {
    const mine = ++fetchSeq.current;
    const epoch = writeEpoch.current;
    const res = await fetchInventory<MeIngresoRow>("me_ingresos", { includeAnulado: true });
    // Vigente = no hay otro listado más nuevo ya aplicado. Un listado que salió ANTES de un guardado ya confirmado no pisa esas filas
    // (se conserva la versión confirmada que trajo la respuesta del guardado); el resto del listado (filas nuevas de otras personas,
    // filas en blanco agregadas) sí se aplica: tipear sin parar no frena la sincronización.
    const fresh = mine > appliedSeq.current;
    if (fresh && res.persistence) {
      appliedSeq.current = mine;
      setListLoaded(true);
      if (touched.current.size > 0) {
        const local = new Map(rowsRef.current.map((r) => [r.id, r] as const));
        res.data = res.data.map((r) => ((touched.current.get(r.id) ?? 0) > epoch && local.has(r.id) ? local.get(r.id)! : r));
        for (const [id, n] of touched.current) if (n <= epoch) touched.current.delete(id);
      }
    }
    return { res, fresh };
  }, []);
  const reload = useCallback(async () => {
    const { res, fresh } = await readList();
    // Sin conexión con la base el servidor responde vacío: eso NO es «no hay ingresos». Se conserva lo que ya se ve.
    if (!res.persistence) {
      setPersistence(false);
      setBanner(res.message ?? null);
      return;
    }
    setPersistence(true);
    if (fresh) {
      lastSig.current = listSignature(res.data);
      setRows(res.data);
      setBanner(res.message ?? null);
    }
    void dif.reload();
    markSyncedRef.current();
  }, []);
  /** Sincronización automática (SOLO LECTURA): trae el listado y las fotos; actualiza el estado solo si algo cambió. Nunca pisa datos con una respuesta vacía por falla. */
  const syncRows = useCallback(async () => {
    const { res, fresh } = await readList();
    if (!res.persistence) throw new Error(res.message ?? "Sin conexión con la base de datos: se reintenta solo.");
    const sig = listSignature(res.data);
    if (fresh && sig !== lastSig.current) {
      lastSig.current = sig;
      setRows(res.data);
      setBanner(res.message ?? null);
      void difRef.current.reload();
    }
    fotos.reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- fotos.reload es estable
  }, []);
  const autoSync = useAutoSync({ run: syncRows });
  useEffect(() => {
    markSyncedRef.current = autoSync.markSynced;
  }, [autoSync.markSynced]);

  const [historyFor, setHistoryFor] = useState<{ id: string; label: string } | null>(null);
  const onWritten = useCallback((items: Array<Record<string, unknown> & { id?: string }>) => {
    writeEpoch.current += 1;
    for (const i of items) if (typeof i.id === "string") touched.current.set(i.id, writeEpoch.current);
    // La respuesta del guardado trae las filas YA confirmadas: se aplican en el acto (no se espera ni se depende de un listado nuevo).
    if (items.length === 0) return;
    const byId = new Map(items.filter((i) => typeof i.id === "string").map((i) => [i.id as string, i] as const));
    setRows((prev) => prev.map((r) => (byId.has(r.id) ? ({ ...r, ...byId.get(r.id)! } as MeIngresoRow) : r)));
  }, []);
  const sheet = useMeSheetEditing<MeIngresoRow>("me_ingresos", sectorId, canWrite, ME_INGRESO_SHEET_FIELD_OF, reload, onWritten);
  // Filas en blanco al final: son filas REALES de la planilla (como en Ingresos MP): se escribe directo, se guardan al cambiar de celda,
  // aunque estén incompletas, y solo desaparecen cuando alguien las elimina. Una fila sin código ni cantidad no suma ni descuenta stock.
  const ensuring = useRef(false);
  const ensureFailedAt = useRef(0);
  const ensureBlank = useCallback(
    async (count: number, append = false) => {
      if (ensuring.current) return;
      ensuring.current = true;
      try {
        const { added } = await ensureBlankIngresoRows(count, append);
        if (added > 0) await reload();
      } catch {
        ensureFailedAt.current = Date.now();
      } finally {
        ensuring.current = false;
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      void (async () => {
        try {
          const { res, fresh } = await readList();
          if (cancelled) return;
          if (fresh) {
            lastSig.current = listSignature(res.data);
            setRows(res.data);
          }
          setPersistence(res.persistence);
          setBanner(res.message ?? null);
        } catch (e) {
          if (!cancelled) setBanner(e instanceof Error ? e.message : "Error");
        }
      })();
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const BLANK_MIN = 10;
  const isBlankIngreso = (r: MeIngresoRow) => !(r.fecha || r.ingresoNro || r.proveedor || r.cliente || r.producto || r.remitoNro || r.codigo || r.descripcionInsumo || r.ubicacion) && !r.bultos && !r.cantidad && !r.total;
  const trailingBlank = useMemo(() => {
    let n = 0;
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i]!;
      if (r.anulado) continue;
      if (!isBlankIngreso(r)) break;
      n += 1;
    }
    return n;
  }, [rows]);
  // Mantiene siempre filas en blanco REALES al final (idempotente en el servidor; con reintento espaciado si falla).
  useEffect(() => {
    if (!canWrite || !persistence || !listLoaded) return;
    if (trailingBlank >= BLANK_MIN) return;
    if (Date.now() - ensureFailedAt.current < 15_000) return;
    void ensureBlank(20);
  }, [canWrite, persistence, listLoaded, trailingBlank, ensureBlank]);

  const [sort, setSort] = useSortPreference("me-ingresos-v2", "orden_hoja", ME_INGRESO_SORT_KEYS);
  const rowOps = useSheetRowOps("me_ingresos", reload, sort === "orden_hoja", canWrite);
  const rowDelete = useMeRowDelete("me_ingresos", reload, canWrite);
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const base = rows.filter((r) => {
      if (r.anulado && !showAnulados) return false;
      if (!q) return true;
      const dmy = /^\d{4}-\d{2}-\d{2}$/.test(r.fecha) ? `${r.fecha.slice(8, 10)}/${r.fecha.slice(5, 7)}/${r.fecha.slice(0, 4)}` : "";
      return [r.ingresoNro, r.proveedor, r.cliente, r.producto ?? "", r.remitoNro, r.codigo, r.descripcionInsumo, r.fecha, dmy, r.createdBy]
        .join(" ")
        .toLowerCase()
        .includes(q);
    });
    return applySort(base, ME_INGRESO_SORT_OPTIONS, sort);
  }, [rows, search, sort, showAnulados]);

  // Las filas en blanco de la planilla no son «registros»: no cuentan ni se eliminan con «todas las visibles / toda la tabla».
  const visibleIds = useMemo(() => filtered.filter((r) => !isBlankIngreso(r)).map((r) => r.id), [filtered]);
  const del = useDepositoDelete({
    canWrite,
    visibleIds,
    tableCount: rows.filter((r) => !r.anulado && !isBlankIngreso(r)).length,
    noun: "ingresos",
    deleteIds: (ids) => bulkDeleteInventory("me_ingresos", { ids }),
    deleteAll: () => bulkDeleteInventory("me_ingresos", { all: true }),
    afterDelete: reload,
    onMessage: (m) => showToast(m),
    historyResource: "me_ingresos",
  });

  const ME_INGRESO_PRIMARY = new Set(["CÓDIGO", "DESCRIPCIÓN INSUMO", "PRODUCTO"]);
  const columns: OperationalTableColumn<MeIngresoRow>[] = ME_INGRESO_COLUMNS.map((label) => {
    const keyMap: Record<string, keyof MeIngresoRow> = {
      FECHA: "fecha",
      "INGRESO Nº": "ingresoNro",
      PROVEEDOR: "proveedor",
      CLIENTE: "cliente",
      PRODUCTO: "producto",
      "REMITO Nº": "remitoNro",
      CÓDIGO: "codigo",
      "DESCRIPCIÓN INSUMO": "descripcionInsumo",
      BULTOS: "bultos",
      CANTIDAD: "cantidad",
      TOTAL: "total",
      UBICACIÓN: "ubicacion",
    };
    const key = keyMap[label];
    return {
      key: label,
      header: label,
      hideOnMobile: ME_INGRESO_PRIMARY.has(label) ? false : ("xl" as const),
      render: (row) => displayCell(row[key]),
      text: (row) => (row[key] == null ? "" : String(row[key])),
      cellClassName: (row: MeIngresoRow) => (row.anulado ? "genus-cell-anulado" : undefined),
      // Planilla editable (Depósito): todas las columnas se corrigen en la celda (TOTAL corrige la cantidad por bulto).
      edit: sheet.edit(label),
      readOnlyReason: readOnlyReason("me_ingresos", label),
      // Un ingreso anulado no se escribe (ni se manda un guardado que el servidor rechazaría): se recupera primero.
      protection: (row: MeIngresoRow) => (row.anulado ? "Ingreso anulado: recuperalo para editarlo." : null),
    };
  });

  // DIFERENCIA = total acumulado ingresado para ese pedido y material − lo que pide el pedido. NO usa el saldo de Stock ME.
  columns.push({
    key: "DIFERENCIA",
    header: "DIFERENCIA",
    minWidth: 168,
    hideOnMobile: false,
    text: (row) => (row.anulado ? "" : ingresoDifText(dif.data.ingresos[row.id])),
    cellClassName: (row) => (row.anulado ? undefined : ingresoDifClass(dif.data.ingresos[row.id])),
    render: (row) => (row.anulado ? "—" : <MeDiferenciaCell row={dif.data.ingresos[row.id]} />),
  } as OperationalTableColumn<MeIngresoRow>);
  // Junto a la cantidad (después de TOTAL): al final de la fila quedaba fuera de pantalla en tablet.
  columns.splice(columns.findIndex((c) => c.key === "TOTAL") + 1, 0, columns.pop()!);
  // Historial: unidad de medida (del material), estado del ingreso y quién lo registró. SOLO LECTURA: no son datos editables del ingreso.
  columns.splice(columns.findIndex((c) => c.key === "TOTAL") + 1, 0, {
    key: "UNIDAD",
    header: "UNIDAD",
    hideOnMobile: "xl" as const,
    text: (row: MeIngresoRow) => row.unidad ?? "",
    render: (row: MeIngresoRow) => (row.unidad ? row.unidad : "—"),
    cellClassName: (row: MeIngresoRow) => (row.anulado ? "genus-cell-anulado" : undefined),
  } as OperationalTableColumn<MeIngresoRow>);
  const fmtWhen = (iso?: string | null) => (iso ? new Date(iso).toLocaleDateString("es-AR") : "");
  if (showAnulados)
    columns.push({
      key: "ESTADO",
      header: "ESTADO",
      minWidth: 150,
      hideOnMobile: false,
      text: (row: MeIngresoRow) => (row.anulado ? `ANULADO${row.anuladoReason ? ` · ${row.anuladoReason}` : ""}` : "Registrado"),
      render: (row: MeIngresoRow) =>
        row.anulado ? (
          <span className="text-xs font-semibold text-rose-700 dark:text-rose-300" data-testid="ingreso-anulado" title={row.anuladoReason ?? ""}>
            ANULADO{row.anuladoAt ? ` ${fmtWhen(row.anuladoAt)}` : ""}{row.anuladoReason ? ` · ${row.anuladoReason}` : ""}
          </span>
        ) : (
          <span className="text-xs text-[var(--os-text-muted)]" data-testid="ingreso-registrado">Registrado</span>
        ),
    } as OperationalTableColumn<MeIngresoRow>);
  columns.push(
    {
      key: "REGISTRO",
      header: "REGISTRÓ",
      hideOnMobile: "xl" as const,
      text: (row: MeIngresoRow) => row.createdBy ?? "",
      render: (row: MeIngresoRow) => (row.createdBy ? row.createdBy.split("@")[0] : "—"),
      cellClassName: (row: MeIngresoRow) => (row.anulado ? "genus-cell-anulado" : undefined),
    } as OperationalTableColumn<MeIngresoRow>
  );

  async function saveForm() {
    if (!form || !canWrite || savingRef.current) return;
    savingRef.current = true;
    if (!form.codigo.trim()) {
      setBanner("El código es obligatorio. Cada producto se identifica solo por su código.");
      savingRef.current = false;
      return;
    }
    try {
      const saved = await mutateInventory<{
        stockSummary?: {
          codigo: string;
          ingresoRegistrado: number;
          consumoAcumulado: number;
          stockActual: number;
          negativo: boolean;
          ingresoTardio: boolean;
        };
      }>({
        action: "upsert",
        resource: "me_ingresos",
        payload: {
          id: form.id ?? form.requestId,
          fecha: form.fecha,
          ingresoNro: form.ingresoNro,
          proveedor: form.proveedor,
          cliente: form.cliente,
          remitoNro: form.remitoNro,
          codigo: form.codigo,
          descripcionInsumo: form.descripcionInsumo,
          bultos: parseOptionalNumber(form.bultos),
          cantidad: parseOptionalNumber(form.cantidad),
          ubicacion: form.ubicacion,
        },
      });
      // Ubicación física opcional: se suma al mapa DESPUÉS de crear el ingreso (idempotente por id de ingreso). Si falla, el ingreso queda igual.
      let ubicNote = "";
      if (ubicacionId) {
        try {
          const placed = await opIngresoMe({ ingresoId: form.id ?? form.requestId, locationId: ubicacionId });
          ubicNote = placed.replayed ? `Este ingreso ya estaba ubicado en ${placed.placedIn ?? "el mapa"} (no se sumó de nuevo).` : `Ubicado en ${placed.placedIn ?? placed.locations[0]?.code ?? "el mapa"}.`;
        } catch (e) {
          ubicNote = `El ingreso se guardó, pero no se pudo ubicar en el mapa: ${e instanceof Error ? e.message : "error"} (ubicalo después desde Depósito › Ubicaciones › «Ingresos ME sin ubicar»: no se duplica).`;
        }
      }
      setForm(null);
      setUbicacionId("");
      await reload();
      if (ubicNote) setBanner(ubicNote);
      const s = saved.data?.stockSummary;
      if (s) {
        const fmt = (n: number) => n.toLocaleString("es-AR");
        const lines = [`INGRESO REGISTRADO +${fmt(s.ingresoRegistrado)} un.`];
        if (s.consumoAcumulado > 0) {
          lines.push(
            `${s.negativo ? "Consumo acumulado" : "Consumo registrado previamente"}: -${fmt(s.consumoAcumulado)} un.`
          );
        }
        lines.push(
          s.negativo
            ? `🔴 STOCK ACTUAL: ${fmt(s.stockActual)} un. Revisar movimientos pendientes de carga.`
            : `Stock actual: ${fmt(s.stockActual)} un.`
        );
        setBanner([...lines, ubicNote].filter(Boolean).join(" · "));
      }
    } catch (e) {
      setBanner(e instanceof InventoryClientError ? e.message : "No se pudo guardar");
    } finally {
      savingRef.current = false;
    }
  }

  const liveTotal = form
    ? meIngresoTotal(parseOptionalNumber(form.bultos), parseOptionalNumber(form.cantidad))
    : null;

  return (
    <TwinShell title="INGRESOS DE MATERIAL DE EMPAQUE">
      {banner && <CompactAlertBar items={[{ id: "banner", summary: banner + (persistence ? "" : " · Tablas vacías; sin simulación de persistencia."), critical: true }]} testId="view-alert-bar" />}
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <IngresoConRemitoButtons module="ME" canWrite={canWrite} onChanged={() => { void reload(); fotos.reload(); }} />
        <SyncStatus lastSyncAt={autoSync.lastSyncAt} error={autoSync.error} deferred={autoSync.deferred} />
        {canWrite && (
          <>
            <Button type="button" variant="secondary" onClick={() => setForm(emptyForm())}>
              <Plus className="mr-1 size-4" /> Nuevo ingreso
            </Button>
            <Button type="button" variant="secondary" onClick={() => setPasteOpen(true)}>
              <ClipboardPaste className="mr-1 size-4" /> Pegar desde Excel
            </Button>
          </>
        )}
        <input
          className="rounded border border-[var(--os-border)] px-3 py-1.5 text-sm"
          placeholder="Buscar…"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
          }}
        />
        <SortSelect
          value={sort}
          onChange={(key) => {
            setSort(key);
          }}
          options={ME_INGRESO_SORT_OPTIONS}
          testId="me-ingresos-sort"
        />
        {canWrite && (
          <button type="button" className="min-h-9 rounded border border-[var(--os-border)] px-3 text-sm font-medium" onClick={() => void ensureBlank(10, true)} data-testid="me-ingresos-add-rows">
            + 10 filas
          </button>
        )}
        {rows.some((r) => r.anulado) && (
          <label className="inline-flex items-center gap-2 text-sm">
            <input type="checkbox" checked={showAnulados} onChange={(e) => setShowAnulados(e.target.checked)} data-testid="me-ingresos-show-anulados" />
            Ver anulados ({rows.filter((r) => r.anulado).length})
          </label>
        )}
      </div>

      {del.bar}

      <OperationalTable
        columns={[
          ...columns,
          {
            key: "remitoFotos",
            header: "Remito",
            // En la planilla va junto a las acciones de la fila (siempre visible, también en celular).
            action: true,
            render: (row: MeIngresoRow) => (
              <IngresoRemitoFotosButton
                module="ME"
                ingresoId={row.id}
                label={`Ingreso ${row.ingresoNro || "s/n"} · Remito ${row.remitoNro || "s/n"} · ${row.proveedor || row.descripcionInsumo || ""}`}
                canManage={canManageFotos && !row.anulado}
                onChanged={fotos.reload}
              />
            ),
          },
          ...(canWrite
            ? [
                {
                  key: "acciones",
                  header: "",
                  render: (row: MeIngresoRow) => (
                    <div className="flex flex-wrap gap-1">
                      {row.anulado && (
                        <button
                          type="button"
                          aria-label="Recuperar ingreso"
                          title="Recuperar ingreso: vuelve a estar vigente y a sumar al stock (queda en la auditoría)"
                          className="inline-flex h-8 items-center gap-1 rounded border border-[var(--os-teal)] px-2 text-xs font-semibold text-[var(--os-teal)]"
                          onClick={() => setPendingRecover({ id: row.id, label: `Ingreso ${row.ingresoNro || "s/n"} · ${row.codigo || "sin código"}` })}
                          data-testid="me-ingreso-recuperar"
                        >
                          <RotateCcw className="size-3.5" /> Recuperar ingreso
                        </button>
                      )}
                      {!row.anulado && (
                        <>
                      <MePedidoPicker ingresoId={row.id} row={dif.data.ingresos[row.id]} onChanged={() => void dif.reload()} />
                      <button type="button" aria-label="Historial" title="Historial de cambios" onClick={() => setHistoryFor({ id: row.id, label: `Ingreso ${row.ingresoNro} · ${row.codigo}` })} data-testid="me-history-open">
                        <History className="size-4" />
                      </button>
                        </>
                      )}
                    </div>
                  ),
                } as OperationalTableColumn<MeIngresoRow>,
              ]
            : []),
        ]}
        rows={filtered}
        continuous
        rowOps={rowOps}
        rowDelete={rowDelete}
        rowKey={(r) => r.id}
        tableId="me-ingresos"
        canEditCells={sheet.canEditCells}
        onCellsCommit={sheet.onCellsCommit}
        rowVersion={sheet.rowVersion}
        emptyMessage="Sin ingresos ME. Las tablas comienzan vacías (sin datos históricos)."
        rowCheck={del.rowCheck}
      />

      {form && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded bg-[var(--os-surface)] p-5 shadow">
            <h3 className="mb-3 text-lg font-semibold">
              {form.id ? "Editar ingreso ME" : "Nuevo ingreso ME"}
            </h3>
            <p className="mb-3 text-xs text-[var(--os-text-muted)]">
              Se permiten filas incompletas: quedan guardadas. TOTAL = BULTOS × CANTIDAD (solo lectura).
            </p>
            <div className="grid grid-cols-2 gap-3 text-sm">
              {(
                [
                  ["fecha", "FECHA"],
                  ["ingresoNro", "INGRESO Nº"],
                  ["proveedor", "PROVEEDOR"],
                  ["cliente", "CLIENTE"],
                  ["remitoNro", "REMITO Nº"],
                  ["codigo", "CÓDIGO"],
                  ["descripcionInsumo", "DESCRIPCIÓN INSUMO"],
                  ["bultos", "BULTOS"],
                  ["cantidad", "CANTIDAD"],
                  ["ubicacion", "UBICACIÓN"],
                ] as const
              ).map(([key, label]) => (
                <label key={key} className="flex flex-col gap-1">
                  <span>{label}</span>
                  <input
                    className="rounded border border-[var(--os-border)] px-2 py-1"
                    value={form[key]}
                    onChange={(e) => setForm({ ...form, [key]: e.target.value })}
                  />
                </label>
              ))}
              <label className="flex flex-col gap-1">
                <span>TOTAL (auto)</span>
                <input
                  className="rounded border border-[var(--os-border)] bg-[var(--os-bg)] px-2 py-1"
                  readOnly
                  value={liveTotal == null ? "" : String(liveTotal)}
                />
              </label>
            </div>
            <IngresoUbicacionSelect value={ubicacionId} onChange={setUbicacionId} />
            <div className="mt-4 flex justify-end gap-2">
              <Button type="button" variant="secondary" onClick={() => { setForm(null); setUbicacionId(""); }}>
                Cancelar
              </Button>
              <Button type="button" onClick={() => void saveForm()}>
                Guardar
              </Button>
            </div>
          </div>
        </div>
      )}

      <ExcelPasteDialog
        open={pasteOpen}
        onOpenChange={setPasteOpen}
        fields={[
          { key: "fecha", label: "FECHA" },
          { key: "ingresoNro", label: "INGRESO Nº" },
          { key: "proveedor", label: "PROVEEDOR" },
          { key: "cliente", label: "CLIENTE" },
          { key: "remitoNro", label: "REMITO Nº" },
          { key: "codigo", label: "CÓDIGO" },
          { key: "descripcionInsumo", label: "DESCRIPCIÓN INSUMO" },
          { key: "bultos", label: "BULTOS" },
          { key: "cantidad", label: "CANTIDAD" },
          { key: "total", label: "TOTAL", calculated: true },
          { key: "ubicacion", label: "UBICACIÓN" },
        ]}
        fieldAliases={ALIASES}
        ignoreKeys={["total"]}
        onToast={(message) => showToast(message)}
        onConfirm={async (mappedRows) => {
          let ok = 0;
          let skipped = 0;
          for (const m of mappedRows) {
            if (!(m.codigo ?? "").trim()) {
              skipped += 1;
              continue;
            }
            await mutateInventory({
              action: "upsert",
              resource: "me_ingresos",
              payload: {
                fecha: m.fecha ?? "",
                ingresoNro: m.ingresoNro ?? "",
                proveedor: m.proveedor ?? "",
                cliente: m.cliente ?? "",
                remitoNro: m.remitoNro ?? "",
                codigo: m.codigo ?? "",
                descripcionInsumo: m.descripcionInsumo ?? "",
                bultos: parseOptionalNumber(m.bultos),
                cantidad: parseOptionalNumber(m.cantidad),
                ubicacion: m.ubicacion ?? "",
              },
            });
            ok += 1;
          }
          if (skipped) {
            showToast(
              `${ok} importado(s) · ${skipped} omitido(s) sin código (el código es obligatorio)`
            );
          }
          await reload();
        }}
      />
      <RecoverIngresoDialog
        target={pendingRecover}
        stockNote="El ingreso vuelve a estar vigente y su cantidad se suma de nuevo al stock del código (una sola vez). Después se puede corregir normalmente."
        onClose={() => setPendingRecover(null)}
        onConfirm={async (id, reason) => {
          const res = await mutateInventory<{ replayed: boolean; ubicacion: "UBICADO" | "RETIRADO" | null; stock: number }>({ action: "recover", resource: "me_ingresos", id, reason });
          await reload();
          const d = res.data;
          showToast(
            d.replayed
              ? "Ese ingreso ya estaba vigente: no se sumó de nuevo."
              : `Ingreso recuperado. Stock del código: ${d.stock.toLocaleString("es-AR")}.${d.ubicacion === "RETIRADO" ? " Su cantidad se había retirado del mapa: ubicala de nuevo desde Ubicaciones." : ""}`
          );
        }}
      />
      <MeHistoryDialog target={historyFor} onClose={() => setHistoryFor(null)} />
    </TwinShell>
  );
}
