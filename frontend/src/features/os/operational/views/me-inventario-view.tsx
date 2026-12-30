"use client";

import { CompactAlertBar } from "@/components/alerts/compact-alert-bar";
import { readOnlyReason } from "@/features/os/operational/lib/readonly-reasons";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listSignature, useAutoSync } from "../lib/use-auto-sync";
import { TwinShell } from "@/features/os/shell/twin-shell";
import {
  fetchInventory,
  bulkDeleteInventory,
  mutateInventory,
  InventoryClientError,
  ensureBlankMaterialRows,
  importMeInventario,
  undoMeImport,
} from "@/features/os/operational/adapters/inventory-client";
import {
  OperationalTable,
  type OperationalTableColumn,
} from "@/features/os/operational/components/operational-ui";
import { ExcelImportPreviewDialog } from "@/features/os/operational/components/excel-paste-dialog";
import { ClipboardPaste } from "lucide-react";
import { DeleteAction } from "@/features/os/operational/components/delete-action";
import { displayCell, formatMeBultosDisplay } from "@/lib/inventory/calcs";
import {
  ME_INVENTARIO_COLUMNS,
  type MeInventarioViewRow,
} from "@/lib/inventory/types";
import { canWriteInventory } from "@/lib/inventory/rbac";
import { useMeSheetEditing } from "@/features/os/operational/hooks/use-me-sheet-cells";
import { MeStockAviso } from "@/features/os/operational/components/me-stock-aviso";
import { MeStockDialog } from "@/features/os/operational/components/me-stock-dialog";
import { MeHistoryDialog } from "@/features/os/operational/components/me-history-dialog";
import { usePreviewSession, usePreviewContext } from "@/features/os/session/preview-context";
import { SortSelect } from "@/features/os/operational/components/sort-select";
import { useDepositoDelete } from "@/features/os/operational/components/deposito-delete/use-deposito-delete";
import { useMeRowDelete, useSheetRowOps } from "@/features/os/operational/lib/use-sheet-row-ops";
import { useSortPreference } from "@/features/os/operational/lib/use-sort-preference";
import { applySort, compareNumbers, compareStrings, type SortOption } from "@/lib/sorting/sort-contract";

/** Columnas de «Pegar desde Excel» y los encabezados que se reconocen solos (sin tildes ni mayúsculas). */
const IMPORT_FIELDS = [
  { key: "codigo", label: "CÓDIGO" },
  { key: "descripcion", label: "INSUMO / DESCRIPCIÓN" },
  { key: "cliente", label: "CLIENTE" },
  { key: "producto", label: "PRODUCTO" },
  { key: "cantidad", label: "CANTIDAD TOTAL (stock final)" },
  { key: "ubicacion", label: "UBICACIÓN" },
  { key: "unidad", label: "UNIDAD" },
  { key: "cantidadPorBulto", label: "CANT. POR BULTO" },
  { key: "stockMinimo", label: "STOCK MÍNIMO" },
  { key: "puntoReposicion", label: "PUNTO DE REPOSICIÓN" },
];
const IMPORT_ALIASES: Record<string, string[]> = {
  codigo: ["codigo", "código", "cod", "cod.", "sku", "material"],
  descripcion: ["insumo", "descripcion", "descripción", "descripcion insumo", "nombre", "detalle"],
  cliente: ["cliente", "marca"],
  producto: ["producto"],
  cantidad: ["cantidad total", "cantidad", "stock", "stock final", "existencia", "existencias", "total", "unidades"],
  ubicacion: ["ubicacion", "ubicación", "posicion", "posición", "pos"],
  unidad: ["unidad", "un", "u.m.", "um"],
  cantidadPorBulto: ["cant por bulto", "cant. por bulto", "cantidad por bulto", "unidades por bulto"],
  stockMinimo: ["stock minimo", "stock mínimo", "minimo", "mínimo"],
  puntoReposicion: ["punto de reposicion", "punto de reposición", "reposicion", "reposición"],
};

// TODAS las columnas se editan. CÓDIGO renombra el material y sus movimientos; CANTIDAD TOTAL y BULTOS generan un AJUSTE
// auditado por la diferencia (el stock sigue siendo ingresos − salidas ± ajustes: nunca se pisa sin movimiento).
const ME_CELL_FIELDS: Record<string, string> = {
  CÓDIGO: "codigo", BULTOS: "bultosStock", "CANTIDAD TOTAL": "stockTotal", CLIENTE: "cliente", PRODUCTO: "producto", INSUMO: "descripcion", UBICACIÓN: "ubicacion", UNIDAD: "unidad", "CANT. POR BULTO": "cantidadPorBulto", "STOCK MÍNIMO": "stockMinimo", "PUNTO DE REPOSICIÓN": "puntoReposicion",
};

export const ME_INVENTARIO_SORT_OPTIONS: SortOption<MeInventarioViewRow>[] = [
  { key: "orden_hoja", label: "Orden de la hoja (manual)", compare: () => 0 },
  { key: "codigo_asc", label: "Código A-Z", compare: (a, b) => compareStrings(a.codigo, b.codigo, "asc") },
  { key: "cliente_asc", label: "Cliente A-Z", compare: (a, b) => compareStrings(a.cliente, b.cliente, "asc") },
  { key: "insumo_asc", label: "Insumo A-Z", compare: (a, b) => compareStrings(a.insumo, b.insumo, "asc") },
  { key: "cantidad_desc", label: "Cantidad mayor a menor", compare: (a, b) => compareNumbers(a.cantidadTotal, b.cantidadTotal, "desc") },
  { key: "cantidad_asc", label: "Cantidad menor a mayor", compare: (a, b) => compareNumbers(a.cantidadTotal, b.cantidadTotal, "asc") },
];
const ME_INVENTARIO_SORT_KEYS = ME_INVENTARIO_SORT_OPTIONS.map((o) => o.key);

const DELETE_DESCRIPTION =
  "Se da de baja el material del inventario y su stock se pone en 0. Sus ingresos NO se borran: quedan en Ingresos, marcados como anulados, con el motivo de la baja. Motivo (opcional).";

/** Fila de la planilla a partir de un material confirmado por el servidor (respuesta del guardado). */
function rowFromMaterial(prev: MeInventarioViewRow, m: Record<string, unknown>): MeInventarioViewRow {
  const codigo = typeof m.codigo === "string" ? m.codigo : prev.codigo;
  const per = "cantidadPorBulto" in m ? ((m.cantidadPorBulto as number | null) ?? null) : (prev.cantidadPorBulto ?? null);
  const total = typeof m.stockActual === "number" ? m.stockActual : prev.cantidadTotal;
  const pend = !codigo && m.stockPendiente != null ? Number(m.stockPendiente) : null;
  const cant = pend ?? total;
  return {
    ...prev,
    codigo,
    cliente: typeof m.cliente === "string" ? m.cliente : prev.cliente,
    producto: typeof m.producto === "string" ? m.producto : prev.producto,
    insumo: typeof m.descripcion === "string" ? m.descripcion : prev.insumo,
    ubicacion: typeof m.ubicacion === "string" ? m.ubicacion : prev.ubicacion,
    unidad: typeof m.unidad === "string" ? m.unidad : prev.unidad,
    cantidadPorBulto: per,
    stockMinimo: "stockMinimo" in m ? ((m.stockMinimo as number | null) ?? null) : (prev.stockMinimo ?? null),
    puntoReposicion: "puntoReposicion" in m ? ((m.puntoReposicion as number | null) ?? null) : (prev.puntoReposicion ?? null),
    cantidadTotal: cant,
    bultosDisplay: formatMeBultosDisplay(cant, per),
    updatedAt: typeof m.updatedAt === "string" ? m.updatedAt : prev.updatedAt,
  };
}

const isBlankMaterial = (r: MeInventarioViewRow) => !(r.codigo || r.insumo || r.cliente || r.producto || r.ubicacion) && !r.cantidadTotal && !r.cantidadPorBulto && !r.stockMinimo && !r.puntoReposicion;
const BLANK_MIN = 10;

/**
 * Inventario ME consolidado. Se edita EXACTAMENTE como Ingresos ME: mismo editor (celdas, pegado, relleno, deshacer), mismo guardado por celda,
 * mismas filas en blanco REALES, mismo reordenado/eliminación de filas y misma mezcla de listados (lo que se está escribiendo nunca se pisa).
 * El stock sigue siendo ingresos − egresos − consumos de OA ± ajustes: escribir la CANTIDAD TOTAL deja un ajuste auditado por la diferencia.
 */
export function MeInventarioView() {
  const { sectorId } = usePreviewSession();
  const { showToast } = usePreviewContext();
  const canWrite = canWriteInventory(sectorId, "me_stock");
  const [rows, setRows] = useState<MeInventarioViewRow[]>([]);
  const [banner, setBanner] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [pasteOpen, setPasteOpen] = useState(false);
  const [lastImport, setLastImport] = useState<{ id: string; text: string } | null>(() => {
    try { const raw = typeof window === "undefined" ? null : window.sessionStorage.getItem("me-inventario-last-import"); return raw ? (JSON.parse(raw) as { id: string; text: string }) : null; } catch { return null; }
  });
  const [undoing, setUndoing] = useState(false);
  const rememberImport = (v: { id: string; text: string } | null) => {
    setLastImport(v);
    try { if (v) window.sessionStorage.setItem("me-inventario-last-import", JSON.stringify(v)); else window.sessionStorage.removeItem("me-inventario-last-import"); } catch { /* sin storage */ }
  };
  const [persistence, setPersistence] = useState(true);
  const [listLoaded, setListLoaded] = useState(false);

  // Todas las lecturas del listado pasan por acá (igual que Ingresos ME): una respuesta MÁS VIEJA que otra ya aplicada se descarta y una fila
  // guardada después de que salió el listado conserva su versión confirmada: tipear sin parar no hace «volver atrás» ni desaparecer filas.
  const lastSig = useRef("");
  const markSyncedRef = useRef<() => void>(() => undefined);
  const fetchSeq = useRef(0);
  const writeEpoch = useRef(0);
  const appliedSeq = useRef(0);
  const touched = useRef(new Map<string, number>());
  const rowsRef = useRef<MeInventarioViewRow[]>([]);
  useEffect(() => {
    rowsRef.current = rows;
  }, [rows]);
  const readList = useCallback(async () => {
    const mine = ++fetchSeq.current;
    const epoch = writeEpoch.current;
    const res = await fetchInventory<MeInventarioViewRow>("me_inventario" as never);
    const fresh = mine > appliedSeq.current;
    if (fresh && res.persistence) {
      appliedSeq.current = mine;
      setListLoaded(true);
      if (touched.current.size > 0) {
        const local = new Map(rowsRef.current.map((r) => [r.materialId, r] as const));
        res.data = res.data.map((r) => ((touched.current.get(r.materialId) ?? 0) > epoch && local.has(r.materialId) ? local.get(r.materialId)! : r));
        for (const [id, n] of touched.current) if (n <= epoch) touched.current.delete(id);
      }
    }
    return { res, fresh };
  }, []);
  const reload = useCallback(async () => {
    const { res, fresh } = await readList();
    // Sin conexión con la base el servidor responde vacío: eso NO es «inventario vacío». Se conserva lo que ya se ve.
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
    markSyncedRef.current();
  }, [readList]);
  /** Sincronización automática (SOLO LECTURA): trae lo que cambió en otros puestos / por ingresos, egresos y OA; nunca pisa con una respuesta vacía por falla. */
  const syncRows = useCallback(async () => {
    const { res, fresh } = await readList();
    if (!res.persistence) throw new Error(res.message ?? "Sin conexión con la base de datos: se reintenta solo.");
    const sig = listSignature(res.data);
    if (fresh && sig !== lastSig.current) {
      lastSig.current = sig;
      setRows(res.data);
      setBanner(res.message ?? null);
    }
  }, [readList]);
  const autoSync = useAutoSync({ run: syncRows });
  useEffect(() => {
    markSyncedRef.current = autoSync.markSynced;
  }, [autoSync.markSynced]);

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
  }, [readList]);

  const onWritten = useCallback((items: Array<Record<string, unknown> & { id?: string }>) => {
    writeEpoch.current += 1;
    for (const i of items) if (typeof i.id === "string") touched.current.set(i.id, writeEpoch.current);
    if (items.length === 0) return;
    const byId = new Map(items.filter((i) => typeof i.id === "string").map((i) => [i.id as string, i] as const));
    setRows((prev) => prev.map((r) => (byId.has(r.materialId) ? rowFromMaterial(r, byId.get(r.materialId)!) : r)));
  }, []);
  const cells = useMeSheetEditing<MeInventarioViewRow>("me_inventario", sectorId, canWrite, ME_CELL_FIELDS, reload, onWritten);

  // Filas en blanco al final: son filas REALES de la planilla (como en Ingresos ME): se escribe directo en cualquier orden, se guardan al
  // cambiar de celda aunque estén incompletas y solo desaparecen cuando alguien las elimina. Una fila sin código no suma ni descuenta stock.
  const ensuring = useRef(false);
  const ensureFailedAt = useRef(0);
  const ensureBlank = useCallback(
    async (count: number, append = false) => {
      if (ensuring.current) return;
      ensuring.current = true;
      try {
        const { added, compacted } = await ensureBlankMaterialRows(count, append);
        if (added > 0 || compacted > 0) await reload();
      } catch {
        ensureFailedAt.current = Date.now();
      } finally {
        ensuring.current = false;
      }
    },
    [reload]
  );
  const trailingBlank = useMemo(() => {
    let n = 0;
    for (let i = rows.length - 1; i >= 0; i--) {
      if (!isBlankMaterial(rows[i]!)) break;
      n += 1;
    }
    return n;
  }, [rows]);
  // Una vez por apertura: repara los bloques de filas vacías que dejó una importación anterior entre materiales (no borra ni modifica nada).
  const compactedOnce = useRef(false);
  useEffect(() => {
    if (!canWrite || !persistence || !listLoaded || compactedOnce.current) return;
    compactedOnce.current = true;
    void ensureBlank(BLANK_MIN);
  }, [canWrite, persistence, listLoaded, ensureBlank]);
  useEffect(() => {
    if (!canWrite || !persistence || !listLoaded) return;
    if (trailingBlank >= BLANK_MIN) return;
    if (Date.now() - ensureFailedAt.current < 15_000) return;
    void ensureBlank(20);
  }, [canWrite, persistence, listLoaded, trailingBlank, ensureBlank]);

  const [sort, setSort] = useSortPreference("me-inventario-v2", "orden_hoja", ME_INVENTARIO_SORT_KEYS);
  const rowOps = useSheetRowOps("me_inventario", reload, sort === "orden_hoja", canWrite);
  const rowDelete = useMeRowDelete("me_inventario", reload, canWrite);
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const base = !q
      ? rows
      : rows.filter((r) => [r.cliente, r.insumo, r.codigo, r.ubicacion].join(" ").toLowerCase().includes(q));
    return applySort(base, ME_INVENTARIO_SORT_OPTIONS, sort);
  }, [rows, search, sort]);

  // Las filas en blanco de la planilla no son «materiales»: no cuentan ni se dan de baja con «todas las visibles / toda la tabla».
  const visibleIds = useMemo(() => filtered.filter((r) => !isBlankMaterial(r)).map((r) => r.materialId), [filtered]);
  const del = useDepositoDelete({
    canWrite,
    visibleIds,
    tableCount: rows.filter((r) => !isBlankMaterial(r)).length,
    noun: "materiales",
    deleteIds: (ids) => bulkDeleteInventory("me_inventario", { ids }),
    deleteAll: () => bulkDeleteInventory("me_inventario", { all: true }),
    afterDelete: reload,
    onMessage: (m) => showToast(m),
    historyResource: "me_stock",
  });

  const deleteMaterial = useCallback(
    async (materialId: string, reason: string) => {
      await mutateInventory({
        action: "delete",
        resource: "me_stock",
        id: materialId,
        reason,
      });
      setRows((prev) => prev.filter((row) => row.materialId !== materialId));
      await reload();
    },
    [reload]
  );

  const canAdjust = canWriteInventory(sectorId, "me_ajustes");
  const [stockFor, setStockFor] = useState<{ materialId: string; codigo: string; insumo: string; stock: number } | null>(null);
  const [historyFor, setHistoryFor] = useState<{ id: string; label: string } | null>(null);
  const openStock = (row: MeInventarioViewRow) => setStockFor({ materialId: row.materialId, codigo: row.codigo, insumo: row.insumo, stock: row.cantidadTotal });

  const columns: OperationalTableColumn<MeInventarioViewRow>[] = [...ME_INVENTARIO_COLUMNS, "UNIDAD", "CANT. POR BULTO", "STOCK MÍNIMO", "PUNTO DE REPOSICIÓN"].map(
    (label) => {
      const map: Record<string, keyof MeInventarioViewRow> = {
        CÓDIGO: "codigo",
        CLIENTE: "cliente",
        PRODUCTO: "producto",
        INSUMO: "insumo",
        BULTOS: "bultosDisplay",
        "CANTIDAD TOTAL": "cantidadTotal",
        UBICACIÓN: "ubicacion",
        UNIDAD: "unidad",
        "CANT. POR BULTO": "cantidadPorBulto",
        "STOCK MÍNIMO": "stockMinimo",
        "PUNTO DE REPOSICIÓN": "puntoReposicion",
      };
      const key = map[label];
      const extra = ["UNIDAD", "CANT. POR BULTO", "STOCK MÍNIMO", "PUNTO DE REPOSICIÓN"].includes(label);
      return {
        key: label,
        header: label,
        // Los umbrales viven en la planilla; la lista conserva sus columnas de siempre.
        excelOnly: extra,
        text: (row: MeInventarioViewRow) => (row[key] == null ? "" : String(row[key])),
        render: (row) =>
          label === "CANTIDAD TOTAL" && row.cantidadTotal < 0 ? (
            <span className="font-semibold text-red-600">
              {`🔴 STOCK NEGATIVO: ${row.cantidadTotal.toLocaleString("es-AR")} UN.`}
            </span>
          ) : (
            displayCell(row[key])
          ),
      };
    }
  );

  return (
    <TwinShell title="Inventario ME">
      {banner && <CompactAlertBar items={[{ id: "banner", summary: banner, critical: true }]} testId="view-alert-bar" />}
      <p className="mb-3 text-xs text-[var(--os-text-muted)]">
        Se edita como una planilla: escribí la CANTIDAD TOTAL deseada (queda como ajuste auditado), agregá materiales en las filas en blanco y completá las columnas en cualquier orden. Los ingresos, egresos y consumos de OA siguen sumando y restando sobre el mismo stock.
      </p>
      <MeStockAviso onRepaired={() => void reload()} />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <input
          className="rounded border border-[var(--os-border)] px-3 py-1.5 text-sm"
          placeholder="Buscar por cliente, insumo, código o ubicación…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <SortSelect value={sort} onChange={setSort} options={ME_INVENTARIO_SORT_OPTIONS} testId="me-inventario-sort" />
        {canWrite && (
          <button type="button" className="inline-flex min-h-9 items-center rounded border border-[var(--os-border)] px-3 text-sm font-medium" onClick={() => setPasteOpen(true)} data-testid="me-inventario-paste-open">
            <ClipboardPaste className="mr-1 size-4" aria-hidden="true" /> Pegar desde Excel
          </button>
        )}
        {canWrite && lastImport && (
          <button
            type="button"
            disabled={undoing}
            className="min-h-9 rounded border border-[var(--os-border)] px-3 text-sm font-medium"
            title={lastImport.text}
            data-testid="me-inventario-import-undo"
            onClick={async () => {
              setUndoing(true);
              try {
                const r = await undoMeImport(lastImport.id);
                rememberImport(null);
                showToast(`Importación deshecha: ${r.revertidos} ajuste${r.revertidos === 1 ? "" : "s"} inverso${r.revertidos === 1 ? "" : "s"}${r.archivados ? `, ${r.archivados} material${r.archivados === 1 ? "" : "es"} nuevo${r.archivados === 1 ? "" : "s"} retirado${r.archivados === 1 ? "" : "s"}` : ""}.`, "success");
                await reload();
              } catch (e) {
                showToast(e instanceof Error ? e.message : "No se pudo deshacer la importación.", "info");
              } finally {
                setUndoing(false);
              }
            }}
          >
            {undoing ? "Deshaciendo…" : "Deshacer última importación"}
          </button>
        )}
      </div>
      {del.bar}
      <OperationalTable
        tableId="me-inventario"
        canEditCells={cells.canEditCells}
        onCellsCommit={cells.onCellsCommit}
        rowVersion={cells.rowVersion}
        columns={[
          ...columns.map((col) => ({ ...col, edit: cells.edit(String(col.key)), readOnlyReason: readOnlyReason("me_inventario", String(col.key)) })),
          ...(canWrite
            ? [
                {
                  key: "acciones",
                  header: "",
                  render: (row: MeInventarioViewRow) => (
                    <span className="inline-flex items-center gap-1">
                    <button type="button" onClick={() => openStock(row)} className={`rounded px-1.5 py-0.5 text-xs font-semibold ${row.cantidadTotal < 0 ? "bg-red-500/15 text-red-500" : "text-[var(--os-teal)] hover:underline"}`} data-testid="me-stock-open" title="Movimientos y ajuste de inventario">
                      {row.cantidadTotal < 0 ? "Corregir" : "Stock"}
                    </button>
                    <button type="button" onClick={() => setHistoryFor({ id: row.materialId, label: `${row.codigo} · ${row.insumo}` })} className="rounded px-1 text-xs text-[var(--os-text-muted)] hover:underline" title="Historial de cambios del material">
                      Historial
                    </button>
                    <DeleteAction
                      entityLabel={row.insumo || row.codigo || row.materialId}
                      title="Eliminar material ME"
                      description={DELETE_DESCRIPTION}
                      onConfirm={async (reason) => {
                        try {
                          await deleteMaterial(row.materialId, reason);
                          showToast("Material eliminado", "success");
                        } catch (e) {
                          throw e instanceof InventoryClientError
                            ? e
                            : new Error("No se pudo eliminar el material.");
                        }
                      }}
                    />
                    </span>
                  ),
                } as OperationalTableColumn<MeInventarioViewRow>,
              ]
            : []),
        ]}
        rows={filtered}
        continuous
        rowOps={rowOps}
        rowDelete={rowDelete}
        rowKey={(r) => r.materialId}
        rowClassName={(r) => (r.cantidadTotal < 0 ? "genus-row-stock-negativo" : undefined)}
        emptyMessage="Inventario ME vacío. Cargá ingresos y entregá OA para ver movimientos."
        rowCheck={del.rowCheck}
      />
      <ExcelImportPreviewDialog
        open={pasteOpen}
        onOpenChange={setPasteOpen}
        title="Pegar desde Excel — Inventario ME"
        description="Copiá filas y columnas desde Excel o Google Sheets y pegalas acá. Podés ajustar qué columna es cada dato. La CANTIDAD TOTAL pegada es el stock FINAL (se carga como ajuste auditado); un código existente se actualiza sin duplicarse y uno nuevo se crea. Con UBICACIÓN válida el material aparece en el mapa."
        fields={IMPORT_FIELDS}
        fieldAliases={IMPORT_ALIASES}
        maxPreviewRows={200}
        placeholder="Pegá aquí (Ctrl+V) las filas copiadas…"
        idempotencyPrefix="me-inventario-import"
        onToast={(message, type) => showToast(message, type)}
        onConfirm={async ({ rows: importRows }) => {
          const summary = await importMeInventario(importRows.map((r) => r.mapped));
          const text = `${summary.creados} creados, ${summary.actualizados} actualizados, ${summary.sinCambios} sin cambios${summary.incompletas ? `, ${summary.incompletas} incompletos` : ""} · ${summary.ajustes} ajuste${summary.ajustes === 1 ? "" : "s"} de stock`;
          rememberImport({ id: summary.importId, text });
          showToast(`Importación lista: ${text}${summary.errores.length ? ` · ${summary.errores.length} valores ignorados` : ""}.`, "success");
          await reload();
        }}
      />
      <MeStockDialog target={stockFor} canAdjust={canAdjust} onClose={() => setStockFor(null)} onAdjusted={() => void reload()} />
      <MeHistoryDialog target={historyFor} onClose={() => setHistoryFor(null)} />
    </TwinShell>
  );
}
