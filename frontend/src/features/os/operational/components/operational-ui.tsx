"use client";

import { SheetViewBar } from "./sheet-view-bar";
import { downloadCsv, downloadXlsx, exportFileName } from "@/lib/sheet-io";
import type { GridViewState } from "@/components/data-grid/grid-view";
import { EMPTY_PREFS, applySheetView, parsePrefs, prefsKey, type SheetViewPrefs } from "./sheet-view-prefs";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Rows3, Table2 } from "lucide-react";
import {
  GenusGrid,
  type GenusGridCellChange,
  type GenusGridColumn,
  type GenusGridCommitResult,
  type GenusGridRowDelete,
  type GenusGridRowOps,
  type GenusGridRowCheck,
  type GenusGridDraftRows,
} from "@/components/data-grid/genus-grid";
import { nodeToText } from "@/lib/utils/node-text";
import {
  SelectionCheckbox,
  selectedRowClassName,
} from "@/features/os/operational/components/list-selection-mode";
import { usePreviewSession } from "@/features/os/session/preview-context";
import { isWorkTransferredStatus, WORK_TRANSFER } from "../lib/work-transfer-labels";

export interface OperationalTab {
  id: string;
  label: string;
  count?: number;
}

interface OperationalTabsProps {
  tabs: OperationalTab[];
  activeId: string;
  onChange: (id: string) => void;
}

/** Pestañas operativas — Industrial Glass, indicador animado. */
export function OperationalTabs({ tabs, activeId, onChange }: OperationalTabsProps) {
  return (
    <div
      role="tablist"
      className="flex flex-wrap gap-1 border-b border-[var(--os-border)]"
    >
      {tabs.map((tab) => {
        const active = tab.id === activeId;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(tab.id)}
            className={`relative -mb-px rounded-t-[var(--os-radius-sm)] px-4 py-2.5 text-sm font-medium transition-[color,background-color,border-color] duration-[var(--genus-duration-hover,140ms)] ${
              active
                ? "border border-b-[var(--os-surface)] border-[var(--os-border)] bg-[var(--os-surface-glass)] text-[var(--os-text)] shadow-[var(--os-shadow-sm)]"
                : "text-[var(--os-text-muted)] hover:text-[var(--os-text)]"
            }`}
          >
            {tab.label}
            {tab.count !== undefined && (
              <span className="ml-1.5 text-xs text-[var(--os-text-muted)]">({tab.count})</span>
            )}
            <span
              aria-hidden="true"
              className={`pointer-events-none absolute inset-x-3 -bottom-px h-0.5 rounded-full bg-[var(--os-teal)] transition-opacity duration-[var(--genus-duration-hover,140ms)] ${
                active ? "opacity-100" : "opacity-0"
              }`}
            />
          </button>
        );
      })}
    </div>
  );
}

export interface OperationalTableColumn<T> {
  key: string;
  header: string;
  headerTitle?: string;
  render: (row: T) => ReactNode;
  className?: string;
  /**
   * Columna secundaria: se oculta bajo el breakpoint y pasa a “Más datos”.
   * true ≡ collapseBelow "md".
   * Usar "lg"/"xl"/"2xl" en tablas anchas (laptop → desktop amplio).
   */
  hideOnMobile?: boolean | "md" | "lg" | "xl" | "2xl";
  /** Texto plano de la celda para la planilla (selección/copia estilo Excel). Si falta se deriva de `render`. */
  text?: (row: T) => string;
  /** Ancho mínimo (px) en la planilla, para textos que el muestreo de filas no anticipa (p. ej. «ELEGIR PEDIDO»). */
  minWidth?: number;
  /** Solo se muestra en la planilla (p. ej. la «Unidad» que en la lista va dentro de la cantidad). */
  excelOnly?: boolean;
  /** Columna de botones/acciones: en la planilla va fija a la derecha con su render real (no se copia). */
  action?: boolean;
  /**
   * Edición directa de la celda en la planilla (opt-in por columna). Sin esto la columna es de solo lectura
   * (seleccionable y copiable). Requiere `onCellsCommit` y `canEditCells` en la tabla.
   */
  edit?: {
    kind?: "text" | "number" | "date" | "bool";
    /** Motivo por el que NO es editable para esta fila (permisos/estados/registros cerrados). null = editable. */
    protection?: (row: T) => string | null;
    validate?: (raw: string, row: T) => string | null;
    /** Identidad/trazabilidad: la edición siempre pide confirmación. */
    sensitive?: boolean;
    /** Hoja continua (planilla): por qué el relleno arrastrando NO escribe en esta columna (calculada, mueve stock…). */
    noFill?: string;
    /** Con `noFill`: el relleno arrastrando escribe igual, pero pide confirmación y motivo (mueve stock). */
    fillWithReason?: boolean;
    /**
     * Columna cuyo valor asigna el SERVIDOR (ID único, correlativo, código generado): queda protegida con este motivo y
     * nunca se pisa al pegar, rellenar arrastrando, cortar ni borrar.
     */
    serverManaged?: string;
  };
  /**
   * Por qué esta columna NO se edita en la planilla (p. ej. «TOTAL = bultos × cantidad: se calcula»). Se muestra en
   * la celda (candado + texto) y al intentar editarla. Sin esto: «Columna de solo lectura.».
   */
  readOnlyReason?: string;
  /** Nota de trazabilidad por celda en la planilla (marca + texto al pasar el mouse). No bloquea la edición. */
  cellNote?: (row: T) => string | null;
  /** Clase extra por celda en la planilla (p. ej. semáforo de disponibilidad). Aditivo: sin esto no cambia nada. */
  cellClassName?: (row: T) => string | undefined;
  /** Columna calculada que ocupa su lugar al pegar filas completas sin encabezados (ver GenusGridColumn.pasteSkip). */
  pasteSkip?: boolean;
}

type CollapseBelow = "md" | "lg" | "xl" | "2xl";

function resolveCollapse(hideOnMobile?: boolean | CollapseBelow): CollapseBelow | null {
  if (!hideOnMobile) return null;
  if (hideOnMobile === true) return "md";
  return hideOnMobile;
}

function hideColClass(bp: CollapseBelow): string {
  if (bp === "2xl") return "hidden 2xl:table-cell";
  if (bp === "xl") return "hidden xl:table-cell";
  if (bp === "lg") return "hidden lg:table-cell";
  return "hidden md:table-cell";
}

function moreToggleClass(bp: CollapseBelow): string {
  if (bp === "2xl") return "2xl:hidden";
  if (bp === "xl") return "xl:hidden";
  if (bp === "lg") return "lg:hidden";
  return "md:hidden";
}

export type OperationalRowCheck = GenusGridRowCheck;

interface OperationalTableSelection {
  active: boolean;
  isSelected: (id: string) => boolean;
  onToggle: (id: string) => void;
}

interface OperationalTableProps<T> {
  columns: OperationalTableColumn<T>[];
  rows: T[];
  rowKey: (row: T) => string;
  emptyMessage?: string;
  /** Modo selección explícito (checkboxes solo si active). */
  selection?: OperationalTableSelection;
  /**
   * Planilla tipo Excel (GenusGrid): selección de celdas/rangos, Ctrl+C a Excel/Sheets, navegación con teclado.
   * Activa por defecto (salvo modo selección múltiple y tests); `false` la desactiva. El usuario puede volver
   * a la lista con «Ver como lista».
   */
  excel?: boolean;
  /** Identificador estable de la tabla (testids). */
  tableId?: string;
  /** Edición de celdas (solo columnas con `edit`): persiste SOLO las celdas modificadas y resuelve al confirmar el servidor. */
  onCellsCommit?: (changes: GenusGridCellChange[]) => Promise<GenusGridCommitResult>;
  canEditCells?: boolean;
  /** Versión de concurrencia por fila (p. ej. updatedAt). */
  rowVersion?: (row: T) => string;
  reasonRequired?: (changes: GenusGridCellChange[]) => string | null;
  /** Motivo de una celda pedido dentro de la planilla (sin ventana modal). */
  reasonInline?: boolean;
  /** Clase CSS opcional por fila en la planilla (p. ej. borde de prioridad). */
  rowClassName?: (row: T) => string | undefined;
  /**
   * Hoja continua (Materias Primas): SIN paginación; todos los registros en una sola hoja con encabezados fijos que se
   * desplaza dentro de su marco (alto = el de la ventana) y, si hace falta, también en horizontal. La planilla virtualiza
   * las filas; la lista clásica las dibuja de a tandas mientras se baja (carga progresiva). El orden es el de `rows`.
   */
  continuous?: boolean;
  /** Hoja continua: eliminar filas completas desde la planilla (sin motivo ni confirmación, con Deshacer). */
  rowDelete?: GenusGridRowDelete;
  rowOps?: GenusGridRowOps;
  /** Casillas de selección de filas (Depósito): checkbox por fila + «seleccionar todas las visibles». */
  rowCheck?: GenusGridRowCheck;
  /** Hoja continua: filas en blanco al final para crear registros escribiendo directamente (se crean al completarse). */
  draftRows?: GenusGridDraftRows;
  /** Modo planilla: las columnas `sensitive` (identidad/trazabilidad) siguen pidiendo confirmación (una sola por acción). */
  confirmSensitive?: boolean;
}

/**
 * Alto de una hoja continua: lo que queda de la ventana debajo del lugar donde empieza (mín. 360 px), para que la hoja
 * entre en pantalla y se desplace dentro de su marco. Se recalcula al girar/redimensionar y cuando cambia el contenido.
 */
export function useViewportSheetHeight(enabled: boolean, extra: number, deps: ReadonlyArray<unknown> = []) {
  const [height, setHeight] = useState(560);
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const calc = () => {
      // El temporizador de 400 ms puede dispararse ya desmontado el entorno (pruebas lentas): no hay ventana, no se calcula.
      if (typeof window === "undefined") return;
      const top = ref.current?.getBoundingClientRect().top ?? 200;
      // Una hoja que empieza bajo el primer pantallazo (detalle de un día bajo el calendario) se va a ver desplazando la página:
      // se le da casi todo el alto de la ventana (no el poco que le queda a esa altura).
      const at = top > window.innerHeight * 0.5 ? 120 : Math.max(0, top);
      setHeight(Math.max(360, Math.round(window.innerHeight - at - extra)));
    };
    calc();
    const t = window.setTimeout(calc, 400);
    window.addEventListener("resize", calc);
    return () => {
      window.clearTimeout(t);
      window.removeEventListener("resize", calc);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, extra, ...deps]);
  return { height, ref };
}

/** Filas que la lista clásica dibuja de entrada y cuántas suma cada vez que se llega al final (carga progresiva). */
export const LIST_CHUNK = 250;

/**
 * Preferencia planilla/lista.
 *
 * Bug de Production (Etapas 2 y 3): la preferencia era UNA sola clave para TODAS las tablas. Quien alguna vez tocó
 * «Ver como lista» en cualquier tabla veía después todas las tablas de inventario como lista (botones y formularios,
 * sin edición en la celda), aunque la planilla editable existiera. Los E2E usaban un navegador limpio (sin esa
 * preferencia) y por eso daban verde. Ahora:
 *  - la preferencia es POR TABLA (`genus_os_table_mode:<tableId>`);
 *  - una tabla editable abre SIEMPRE como planilla salvo que el usuario elija la lista en ESA tabla; la clave global
 *    vieja solo se respeta en tablas de solo lectura.
 */
const LEGACY_TABLE_MODE_KEY = "genus_os_table_mode";
const tableModeKey = (tableId: string) => `${LEGACY_TABLE_MODE_KEY}:${tableId}`;
const ACTION_KEYS = new Set(["acciones", "accion", "acción", "actions", "action"]);
const isActionColumn = <T,>(c: OperationalTableColumn<T>): boolean =>
  c.action ?? (ACTION_KEYS.has(c.key.toLowerCase()) || c.header.trim() === "");

export function readTableMode(tableId: string | undefined, editable: boolean): "excel" | "list" {
  try {
    const own = tableId ? window.localStorage.getItem(tableModeKey(tableId)) : null;
    if (own === "list" || own === "excel") return own;
    if (editable) return "excel";
    return window.localStorage.getItem(LEGACY_TABLE_MODE_KEY) === "list" ? "list" : "excel";
  } catch {
    return "excel";
  }
}

/** Preferencia lista/planilla de UNA tabla (se recuerda por usuario/navegador). */
function useTableMode(tableId: string | undefined, editable: boolean) {
  // Planilla por defecto; en tests se mantiene la lista clásica (la grilla virtualizada necesita layout real).
  const [mode, setMode] = useState<"excel" | "list">(process.env.NODE_ENV === "test" ? "list" : "excel");
  useEffect(() => {
    if (process.env.NODE_ENV !== "test") {
      // Preferencia guardada del usuario (solo disponible en el cliente).
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setMode(readTableMode(tableId, editable));
    }
  }, [tableId, editable]);
  const persist = (next: "excel" | "list") => {
    try {
      window.localStorage.setItem(tableId ? tableModeKey(tableId) : LEGACY_TABLE_MODE_KEY, next);
    } catch {
      // sin persistencia: solo esta sesión
    }
  };
  const toggle = () =>
    setMode((m) => {
      const next = m === "excel" ? "list" : "excel";
      persist(next);
      return next;
    });
  return { mode, toggle };
}

/**
 * Selector PERMANENTE de vista (planilla / lista), siempre visible en AMBAS vistas (también con la tabla vacía o filtrada sin resultados) y táctil:
 * dos botones, el activo resaltado. Cambiar de vista solo cambia cómo se dibujan los mismos datos (no escribe nada, no reordena).
 * El botón de la vista que NO está activa lleva `data-testid="os-table-mode-toggle"` (la acción «cambiar»).
 */
function ViewModeSwitch({ mode, onToggle }: { mode: "excel" | "list"; onToggle: () => void }) {
  const btn = (target: "excel" | "list", label: string, Icon: typeof Table2) => {
    const active = mode === target;
    return (
      <button
        type="button"
        onClick={active ? undefined : onToggle}
        aria-pressed={active}
        className={`inline-flex min-h-9 items-center gap-1 px-3 py-1 text-xs font-medium ${active ? "bg-[var(--os-teal)] text-[var(--os-navy)]" : "text-[var(--os-text-muted)] hover:bg-[var(--os-teal-soft)]/50"}`}
        data-testid={active ? `os-table-mode-${target}-active` : "os-table-mode-toggle"}
      >
        <Icon className="size-3.5" aria-hidden="true" />
        {label}
      </button>
    );
  };
  return (
    <div className="flex justify-end" data-testid="os-table-view-switch">
      <div className="inline-flex overflow-hidden rounded-[var(--os-radius-sm)] border border-[var(--os-border)]" role="group" aria-label="Vista de la tabla">
        {btn("excel", "Ver como planilla", Table2)}
        {btn("list", "Ver como lista", Rows3)}
      </div>
    </div>
  );
}

/** En modo lista de una tabla EDITABLE: aviso visible de que la edición es en las celdas de la planilla. */
function EditInSheetHint({ onClick }: { onClick: () => void }) {
  return (
    <div
      className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--os-radius-sm)] border border-[var(--os-teal)]/40 bg-[var(--os-teal-soft)]/30 px-3 py-2 text-xs text-[var(--os-text)]"
      data-testid="os-table-edit-in-sheet-hint"
    >
      <span>Esta tabla se edita directamente en las celdas (doble clic) en el modo planilla.</span>
      <button
        type="button"
        onClick={onClick}
        className="inline-flex items-center gap-1 rounded bg-[var(--os-teal)] px-2 py-1 font-medium text-[var(--os-navy)]"
        data-testid="os-table-edit-in-sheet"
      >
        <Table2 className="size-3.5" aria-hidden="true" />
        Editar en la planilla
      </button>
    </div>
  );
}

/** Columna de texto para la planilla (copiable); `action` = botones (columna fija a la derecha). */
export function excelCol<T>(
  key: string,
  header: string,
  text: (row: T) => string,
  extra: Partial<OperationalTableColumn<T>> = {}
): OperationalTableColumn<T> {
  return { key, header, text, render: (row) => text(row), ...extra };
}

/**
 * Para tablas con marcado propio (listados con filas expandibles, botones, etc.): muestra la planilla
 * tipo Excel (GenusGrid, solo lectura salvo columnas con `edit`) y deja el marcado existente como
 * «lista». Misma preferencia y mismo botón que OperationalTable.
 */
export function ExcelOrList<T>({
  columns,
  rows,
  rowKey,
  tableId,
  children,
  disabled = false,
  onCellsCommit,
  canEditCells,
  rowVersion,
  reasonRequired,
  reasonInline,
  rowClassName,
  rowCheck,
  continuous = false,
  confirmSensitive,
}: Pick<OperationalTableProps<T>, "columns" | "rows" | "rowKey" | "tableId" | "onCellsCommit" | "canEditCells" | "rowVersion" | "reasonRequired" | "reasonInline" | "rowClassName" | "rowCheck" | "continuous" | "confirmSensitive"> & {
  /** Lista clásica (el marcado existente) como hijo. */
  children: ReactNode;
  /** true = fuerza la lista (p. ej. modo selección múltiple). */
  disabled?: boolean;
}) {
  const editable = Boolean(canEditCells && onCellsCommit && columns.some((c) => c.edit));
  const { mode, toggle } = useTableMode(tableId, editable);
  const sheetOn = continuous && editable;
  const { height: sheetHeight, ref: sheetRef } = useViewportSheetHeight(sheetOn, 132, [rows.length]);
  if (disabled || mode !== "excel" || rows.length === 0) {
    return (
      <div className="space-y-1">
        {!disabled && editable && rows.length > 0 && process.env.NODE_ENV !== "test" ? <EditInSheetHint onClick={toggle} /> : null}
        {!disabled && rows.length > 0 && process.env.NODE_ENV !== "test" ? <ViewModeSwitch mode={mode} onToggle={toggle} /> : null}
        {children}
      </div>
    );
  }
  return (
    <div className="space-y-1" data-testid={tableId ? `${tableId}-excel` : "os-table-excel"} ref={sheetRef}>
      <ViewModeSwitch mode={mode} onToggle={toggle} />
      <ExcelView columns={columns} rows={rows} rowKey={rowKey} tableId={tableId} onCellsCommit={onCellsCommit} canEditCells={canEditCells} rowVersion={rowVersion} reasonRequired={reasonRequired} reasonInline={reasonInline} rowClassName={rowClassName} rowCheck={rowCheck} sheet={sheetOn} maxHeight={sheetOn ? sheetHeight : undefined} confirmSensitive={confirmSensitive} />
    </div>
  );
}

/** Planilla de solo lectura/edición opt-in sobre las mismas columnas de la tabla. */
function ExcelView<T>({
  columns,
  rows,
  rowKey,
  tableId,
  onCellsCommit,
  canEditCells,
  rowVersion,
  reasonRequired,
  reasonInline,
  rowClassName,
  rowDelete,
  rowOps,
  draftRows,
  rowCheck,
  maxHeight,
  sheet,
  confirmSensitive,
}: Pick<OperationalTableProps<T>, "columns" | "rows" | "rowKey" | "tableId" | "onCellsCommit" | "canEditCells" | "rowVersion" | "reasonRequired" | "reasonInline" | "rowClassName" | "rowDelete" | "rowOps" | "draftRows" | "rowCheck"> & { maxHeight?: number; sheet?: boolean; confirmSensitive?: boolean }) {
  const { email } = usePreviewSession();
  const storageKey = prefsKey(email, tableId ?? "tabla");
  const [prefs, setPrefsState] = useState<SheetViewPrefs>(() => {
    try {
      return typeof window === "undefined" || !sheet ? EMPTY_PREFS : parsePrefs(window.localStorage.getItem(storageKey));
    } catch {
      return EMPTY_PREFS;
    }
  });
  const setPrefs = (next: SheetViewPrefs) => {
    setPrefsState(next);
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      /* solo esta sesión */
    }
  };
  const allDataColumns = useMemo(() => columns.filter((c) => !isActionColumn(c)), [columns]);
  // Columnas ocultas por el usuario (solo planillas continuas); las obligatorias para crear filas nunca se ocultan.
  const lockedKeys = useMemo(() => draftRows?.requiredKeys ?? [], [draftRows]);
  const dataColumns = useMemo(
    () => (sheet ? allDataColumns.filter((c) => !prefs.hidden.includes(c.key) || lockedKeys.includes(c.key)) : allDataColumns),
    [allDataColumns, prefs.hidden, sheet, lockedKeys]
  );
  const actionColumns = useMemo(() => columns.filter((c) => isActionColumn(c)), [columns]);
  const textOf = (c: OperationalTableColumn<T>, row: T) => (c.text ? c.text(row) : nodeToText(c.render(row)));
  // Ancho según el contenido (como «autoajustar» en Excel): encabezado y textos de las primeras filas, entre 96 y
  // 340 px. Antes todas las columnas medían 150 px y se cortaban «Producto», «Afecta a», descripciones, etc.
  const widths = useMemo(() => {
    const sample = rows.slice(0, 60);
    return new Map(
      dataColumns.map((c) => {
        const lens = sample.map((r) => textOf(c, r).length).sort((a, b) => a - b);
        const p90 = lens.length ? lens[Math.min(lens.length - 1, Math.floor(lens.length * 0.9))]! : 0;
        const chars = Math.max(c.header.length + 2, p90);
        return [c.key, Math.round(Math.min(340, Math.max(c.minWidth ?? 96, chars * 7.6 + 30)))] as const;
      })
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dataColumns, rows]);
  const gridColumns = useMemo<GenusGridColumn<T>[]>(
    () =>
      dataColumns.map((c) => ({
        key: c.key,
        title: c.header,
        kind: c.edit?.kind ?? "text",
        pasteSkip: c.pasteSkip,
        basis: (sheet ? prefs.widths[c.key] : undefined) ?? widths.get(c.key) ?? 150,
        fixedWidth: sheet && prefs.widths[c.key] != null,
        sensitive: c.edit?.sensitive,
        noFill: c.edit ? c.edit.noFill : c.readOnlyReason ?? "Columna de solo lectura.",
        fillWithReason: c.edit?.fillWithReason,
        serverManaged: c.edit?.serverManaged,
        getValue: (row: T) => textOf(c, row),
        protection: (row: T) => (c.edit ? (c.edit.protection?.(row) ?? null) : (c.readOnlyReason ?? "Columna de solo lectura.")),
        validate: c.edit?.validate,
        cellNote: c.cellNote,
        cellClassName: c.cellClassName,
      })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [dataColumns, widths, prefs.widths]
  );
  // UNA sola vista: la barra de la pantalla y los encabezados de la grilla comparten orden, filtros y anchos (`prefs`). La grilla
  // es la que filtra/ordena (vista, no datos); acá solo se cuenta lo que queda para el «Mostrando N de M» de la barra.
  const view = useMemo<GridViewState>(
    () => ({ sort: prefs.sortKey ? { key: prefs.sortKey, dir: prefs.sortDir } : null, filters: prefs.filters }),
    [prefs.sortKey, prefs.sortDir, prefs.filters]
  );
  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;
  const onViewChange = useCallback(
    (next: GridViewState) => setPrefs({ ...prefsRef.current, sortKey: next.sort?.key ?? null, sortDir: next.sort?.dir ?? "asc", filters: next.filters }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [storageKey]
  );
  const onWidthsChange = useCallback(
    (next: Record<string, number>) => setPrefs({ ...prefsRef.current, widths: next }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [storageKey]
  );
  const shownCount = useMemo(() => {
    if (!sheet) return rows.length;
    const byKey = new Map(allDataColumns.map((c) => [c.key, c] as const));
    return applySheetView(rows, (key, row) => (byKey.has(key) ? textOf(byKey.get(key)!, row) : ""), prefs).length;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, prefs, sheet, allDataColumns]);
  const gridTestId = tableId ? `${tableId}-grid` : "os-table-grid";
  // Exportar = lo que se ve (orden y filtros de la vista aplicados).
  const exportRows = () => {
    const byKey = new Map(allDataColumns.map((c) => [c.key, c] as const));
    return applySheetView(rows, (key, row) => (byKey.has(key) ? textOf(byKey.get(key)!, row) : ""), prefs);
  };
  return (
    <>
    {sheet ? (
      <SheetViewBar
        testId={gridTestId}
        columns={allDataColumns.map((c) => ({ key: c.key, title: c.header, width: prefs.widths[c.key] ?? widths.get(c.key) ?? 150 }))}
        prefs={prefs}
        setPrefs={setPrefs}
        locked={lockedKeys}
        total={rows.length}
        shown={shownCount}
        onExport={async (kind) => {
          const headers = dataColumns.map((c) => c.header);
          const body = exportRows().map((r) => dataColumns.map((c) => textOf(c, r)));
          const base = tableId ?? "planilla";
          if (kind === "csv") downloadCsv(exportFileName(base, "csv"), headers, body);
          else await downloadXlsx(exportFileName(base, "xlsx"), base, headers, body);
        }}
      />
    ) : null}
    <GenusGrid<T>
      rows={rows}
      view={sheet ? view : undefined}
      onViewChange={sheet ? onViewChange : undefined}
      widths={sheet ? prefs.widths : undefined}
      onWidthsChange={sheet ? onWidthsChange : undefined}
      confirmSensitive={sheet ? confirmSensitive : undefined}
      rowId={rowKey}
      rowVersion={rowVersion ?? (() => "")}
      rowLabel={(row) => textOf(allDataColumns[0]!, row) || rowKey(row)}
      columns={gridColumns}
      canEdit={Boolean(canEditCells && onCellsCommit)}
      onCommit={onCellsCommit ?? (async () => ({ ok: false, message: "Esta tabla es de solo lectura." }))}
      reasonRequired={reasonRequired}
      reasonInline={reasonInline}
      renderRowActions={
        actionColumns.length
          ? (row) => (
              <div className="flex items-center gap-1">
                {actionColumns.map((c) => (
                  <Fragment key={c.key}>{c.render(row)}</Fragment>
                ))}
              </div>
            )
          : undefined
      }
      rowActionsWidth={actionColumns.length ? 128 : undefined}
      maxHeight={maxHeight ?? 560}
      testId={tableId ? `${tableId}-grid` : "os-table-grid"}
      rowClassName={rowClassName}
      sheet={sheet}
      rowDelete={rowDelete}
      rowOps={rowOps}
      rowCheck={rowCheck}
      draftRows={draftRows}
      queueKey={sheet ? `genus-queue:${email ?? "anon"}:${tableId ?? "tabla"}` : undefined}
    />
    </>
  );
}

/** Tabla funcional — sin scroll horizontal; secundarios en “Más datos”. */
export function OperationalTable<T>({
  columns: allColumns,
  rows,
  rowKey,
  emptyMessage = "Sin registros.",
  selection: selectionProp,
  excel = true,
  tableId,
  onCellsCommit,
  canEditCells,
  rowVersion,
  reasonRequired,
  reasonInline,
  rowClassName,
  continuous = false,
  rowDelete,
  rowOps,
  draftRows,
  rowCheck,
  confirmSensitive,
}: OperationalTableProps<T>) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [shown, setShown] = useState(LIST_CHUNK);
  // Carga progresiva (solo lista clásica continua): al acercarse al final se suma otra tanda; nunca se oculta nada.
  const shownRows = continuous ? Math.min(rows.length, Math.max(shown, LIST_CHUNK)) : rows.length;
  const editableTable = Boolean(canEditCells && onCellsCommit && allColumns.some((c) => c.edit));
  const { mode, toggle: toggleMode } = useTableMode(tableId, editableTable);
  // Casilla por fila siempre visible: en planilla va en la columna de numeración; en lista, como columna de selección.
  const selection = useMemo<OperationalTableSelection | undefined>(
    () => (selectionProp ? selectionProp : rowCheck && mode === "list" ? { active: true, isSelected: (id) => rowCheck.checked.has(id), onToggle: rowCheck.onToggle } : undefined),
    [selectionProp, rowCheck, mode]
  );
  // Hoja continua: alto = lo que queda de la ventana (la planilla agrega ~100 px de barra de estado y avisos sobre la grilla).
  const { height: sheetHeight, ref: sheetRef } = useViewportSheetHeight(continuous, mode === "excel" && !selection?.active ? 132 : 24, [rows.length]);
  // Las columnas `excelOnly` existen solo en la planilla; la lista clásica queda exactamente como antes.
  const columns = useMemo(() => allColumns.filter((c) => !c.excelOnly), [allColumns]);
  const secondaryMeta = columns
    .map((c) => ({ col: c, bp: resolveCollapse(c.hideOnMobile) }))
    .filter((x): x is { col: OperationalTableColumn<T>; bp: CollapseBelow } => x.bp != null);
  const hasSecondary = secondaryMeta.length > 0;
  const selectionActive = Boolean(selection?.active);
  /** Breakpoint más amplio entre secundarias → el chevron se muestra hasta ahí. */
  const expanderBp: CollapseBelow = secondaryMeta.reduce<CollapseBelow>((acc, x) => {
    const order = { md: 0, lg: 1, xl: 2, "2xl": 3 } as const;
    return order[x.bp] > order[acc] ? x.bp : acc;
  }, "md");
  const primaryCount = columns.filter((c) => !resolveCollapse(c.hideOnMobile)).length;
  const visibleColCount =
    primaryCount + (hasSecondary ? 1 : 0) + (selectionActive ? 1 : 0);

  if (rows.length === 0 && !(draftRows && editableTable)) {
    return (
      <div className="space-y-1">
        {excel && editableTable && process.env.NODE_ENV !== "test" ? <ViewModeSwitch mode={mode} onToggle={toggleMode} /> : null}
        <p className="rounded-[var(--os-radius-sm)] border border-dashed border-[var(--os-border)] px-4 py-8 text-center text-sm text-[var(--os-text-muted)]">
          {emptyMessage}
        </p>
      </div>
    );
  }

  const showExcel = excel && mode === "excel" && !selectionActive;
  if (showExcel) {
    return (
      <div className="space-y-1" data-testid={tableId ? `${tableId}-excel` : "os-table-excel"} ref={sheetRef}>
        <ViewModeSwitch mode={mode} onToggle={toggleMode} />
        <ExcelView
          columns={allColumns}
          rows={rows}
          rowKey={rowKey}
          tableId={tableId}
          onCellsCommit={onCellsCommit}
          canEditCells={canEditCells}
          rowVersion={rowVersion}
          reasonRequired={reasonRequired}
      reasonInline={reasonInline}
          rowClassName={rowClassName}
          maxHeight={continuous ? sheetHeight : undefined}
          sheet={continuous}
          rowDelete={rowDelete}
          rowOps={rowOps}
          draftRows={draftRows}
          rowCheck={rowCheck}
          confirmSensitive={confirmSensitive}
        />
      </div>
    );
  }

  return (
    <div
      ref={sheetRef}
      className={`os-table-wrap max-w-full min-w-0 rounded-[var(--os-radius-sm)] border border-[var(--os-border)] bg-[var(--os-surface)] shadow-[var(--os-shadow-sm)] ${
        continuous ? "overflow-auto" : "overflow-x-clip"
      }`}
      style={continuous ? { maxHeight: sheetHeight } : undefined}
      data-testid={continuous && tableId ? `${tableId}-list-sheet` : undefined}
      onScroll={
        continuous
          ? (e) => {
              const el = e.currentTarget;
              if (el.scrollTop + el.clientHeight >= el.scrollHeight - 600) setShown((n) => (n < rows.length ? n + Math.max(LIST_CHUNK, n) : n));
            }
          : undefined
      }
    >
      {excel && !selectionProp && mode === "list" && editableTable && process.env.NODE_ENV !== "test" ? (
        <div className="border-b border-[var(--os-border)] p-2">
          <EditInSheetHint onClick={toggleMode} />
        </div>
      ) : null}
      {excel && !selectionProp && mode === "list" && process.env.NODE_ENV !== "test" ? (
        <div className="sticky left-0 top-0 z-[2] border-b border-[var(--os-border)] bg-[var(--os-surface)] px-2 py-1">
          <ViewModeSwitch mode={mode} onToggle={toggleMode} />
        </div>
      ) : null}
      <table className="os-table w-full max-w-full table-fixed border-collapse text-[length:var(--os-table-font,12.75px)]">
        <thead className="sticky top-0 z-[1]">
          <tr className="border-b border-[var(--os-border)] bg-[var(--os-surface-glass)] backdrop-blur-md">
            {selectionActive ? (
              <th
                className="w-10 px-2 py-[var(--os-density-table-padding-y)]"
                aria-label="Selección"
              >
                {rowCheck ? (
                  <SelectionCheckbox checked={rowCheck.allChecked} onChange={rowCheck.onToggleAll} label="Seleccionar todas las filas visibles" />
                ) : null}
              </th>
            ) : null}
            {hasSecondary ? (
              <th
                className={`w-8 px-1 py-[var(--os-density-table-padding-y)] ${moreToggleClass(expanderBp)}`}
                aria-label="Más datos"
              />
            ) : null}
            {columns.map((col) => {
              const bp = resolveCollapse(col.hideOnMobile);
              return (
                <th
                  key={col.key}
                  title={col.headerTitle ?? col.header}
                  className={`os-table-th min-w-0 ${bp ? hideColClass(bp) : ""} ${col.className ?? ""}`}
                >
                  <span className="block truncate">{col.header}</span>
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {(continuous ? rows.slice(0, shownRows) : rows).map((row) => {
            const id = rowKey(row);
            const isOpen = Boolean(expanded[id]);
            const rowSelected = Boolean(selectionActive && selection?.isSelected(id));
            return (
              <Fragment key={id}>
                <tr
                  className={`border-b border-[var(--os-border-subtle)] last:border-b-0 transition-colors hover:bg-[var(--os-teal-soft)]/40 hover:shadow-[inset_3px_0_0_0_rgb(18_191_183_/_0.45)] ${selectedRowClassName(rowSelected)}`}
                >
                  {selectionActive && selection ? (
                    <td className="w-10 px-2 py-[var(--os-density-table-padding-y)] align-middle">
                      <SelectionCheckbox
                        checked={rowSelected}
                        onChange={() => selection.onToggle(id)}
                        label={`Seleccionar fila ${id}`}
                      />
                    </td>
                  ) : null}
                  {hasSecondary ? (
                    <td
                      className={`w-8 px-1 py-[var(--os-density-table-padding-y)] align-middle ${moreToggleClass(expanderBp)}`}
                    >
                      <button
                        type="button"
                        className="inline-flex size-7 items-center justify-center rounded text-[var(--os-text-muted)] hover:bg-[var(--os-teal-soft)]/50"
                        aria-expanded={isOpen}
                        aria-label={isOpen ? "Ocultar más datos" : "Más datos"}
                        data-testid={`os-table-more-${id}`}
                        onClick={() =>
                          setExpanded((prev) => ({ ...prev, [id]: !prev[id] }))
                        }
                      >
                        {isOpen ? (
                          <ChevronDown className="size-4" />
                        ) : (
                          <ChevronRight className="size-4" />
                        )}
                      </button>
                    </td>
                  ) : null}
                  {columns.map((col) => {
                    const bp = resolveCollapse(col.hideOnMobile);
                    return (
                      <td
                        key={col.key}
                        className={`os-table-td ${bp ? hideColClass(bp) : ""} ${col.className ?? ""}`}
                      >
                        {col.render(row)}
                      </td>
                    );
                  })}
                </tr>
                {hasSecondary && isOpen ? (
                  <tr className={`border-b border-[var(--os-border-subtle)] ${moreToggleClass(expanderBp)}`}>
                    <td
                      colSpan={visibleColCount}
                      className="bg-[var(--os-surface-glass)] px-3 py-2"
                      data-testid={`os-table-more-panel-${id}`}
                    >
                      <dl className="grid gap-2 text-[length:var(--os-table-font-secondary,11.5px)] sm:grid-cols-2">
                        {secondaryMeta.map(({ col }) => (
                          <div key={col.key} className="min-w-0">
                            <dt className="font-semibold uppercase tracking-wide text-[var(--os-text-muted)]">
                              {col.headerTitle ?? col.header}
                            </dt>
                            <dd className="mt-0.5 text-[var(--os-text)]">{col.render(row)}</dd>
                          </div>
                        ))}
                      </dl>
                    </td>
                  </tr>
                ) : null}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

interface SyncStatusBarProps {
  source: "drive" | "demo" | "native";
  lastRefreshAt: Date | null;
  updatedAgoLabel?: string;
  liveConnected?: boolean;
  loading?: boolean;
  /** Mensaje diagnóstico de la API (modo demo, permisos, índice Drive). */
  detailMessage?: string | null;
  /** Actualización manual (poll / work-items). */
  onRefresh?: () => void;
}

function buildLabel(): string {
  const sha =
    process.env.NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA?.slice(0, 7) ??
    process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7);
  return sha ? `build ${sha}` : "build local";
}

export function SyncStatusBar({
  source,
  lastRefreshAt,
  updatedAgoLabel,
  liveConnected,
  loading,
  detailMessage,
  onRefresh,
}: SyncStatusBarProps) {
  const timeLabel = updatedAgoLabel ?? (lastRefreshAt
    ? lastRefreshAt.toLocaleTimeString("es-AR", { hour: "2-digit", minute: "2-digit" })
    : "—");

  const isNative = source === "native";
  const isSheets = source === "drive";

  const badgeClass = isNative || isSheets
    ? "bg-[var(--genus-success-soft)] text-[var(--genus-success)] ring-1 ring-[var(--genus-success)]/20"
    : "bg-[var(--genus-warning-soft)] text-[var(--genus-warning)] ring-1 ring-[var(--genus-warning)]/20";

  const badgeLabel = isNative
    ? "Genus OS"
    : isSheets
      ? "Datos reales"
      : "Demo / sin conexión";

  const sourceLabel = isNative
    ? "Planificación publicada"
    : isSheets
      ? "SEMANAS 2026 · Google Sheets"
      : "Sin datos de Sheets — revisar GENUS_DATA_MODE y Drive";

  // Native: nunca mostrar banners técnicos ni menciones a Sheets/Postgres.
  const showDetail =
    Boolean(detailMessage) &&
    !isNative &&
    !/sheets|postgres|database_url|genus_data_mode/i.test(detailMessage ?? "");

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-3 text-xs">
        <span
          className={`inline-flex items-center rounded-full px-2.5 py-0.5 font-medium ${badgeClass}`}
        >
          {badgeLabel}
        </span>
        <span className="text-[var(--os-text-muted)]">{sourceLabel}</span>
        <span className="font-mono text-[10px] text-[var(--os-text-muted)]">{buildLabel()}</span>
        <span className="text-[var(--os-text-muted)]">·</span>
        <span className="text-[var(--os-text-muted)]">
          Actualizado {timeLabel}
        </span>
        {(isSheets || isNative) && (
          <>
            <span className="text-[var(--os-text-muted)]">·</span>
            <span
              className={`inline-flex items-center gap-1 ${
                liveConnected || isNative
                  ? "text-[var(--genus-success)]"
                  : "text-[var(--os-text-muted)]"
              }`}
            >
              <span
                className={`inline-block h-1.5 w-1.5 rounded-full ${
                  liveConnected || isNative ? "bg-[var(--genus-success)]" : "bg-[var(--os-border)]"
                }`}
              />
              {isNative
                ? "En planta"
                : liveConnected
                  ? "En vivo"
                  : "Reconectando…"}
            </span>
          </>
        )}
        {loading && <span className="text-[var(--os-teal)]">Actualizando…</span>}
        {onRefresh ? (
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            className="rounded-[var(--os-radius-sm)] border border-[var(--os-border)] bg-[var(--os-surface)] px-2 py-0.5 font-medium text-[var(--os-text)] transition-colors hover:bg-[var(--os-bg)] disabled:opacity-50"
            data-testid="sync-status-refresh"
          >
            Actualizar
          </button>
        ) : null}
      </div>
      {showDetail && (
        <p className="rounded-[var(--os-radius-sm)] border border-[var(--genus-warning)]/25 bg-[var(--genus-warning-soft)] px-3 py-2 text-xs text-[var(--genus-warning)]">
          {detailMessage}
        </p>
      )}
      {isSheets && (
        <p className="text-[11px] leading-relaxed text-[var(--os-text-muted)]">
          Trabajo operativo desde SEMANAS 2026. Enriquecimiento PEDIDOS / Dashboard KPI
          pendiente: convertir PEDIDOS 2026 de Office .xlsx a Google Sheets nativo.
        </p>
      )}
    </div>
  );
}

interface ActionButtonProps {
  label: string;
  variant: "approve" | "reject" | "neutral";
  onClick: () => void;
  disabled?: boolean;
  title?: string;
}

export function ActionButton({ label, variant, onClick, disabled, title }: ActionButtonProps) {
  const styles =
    variant === "approve"
      ? "border-[var(--genus-success)]/35 text-[var(--genus-success)] hover:bg-[var(--genus-success-soft)]"
      : variant === "reject"
        ? "border-[var(--genus-error)]/35 text-[var(--genus-error)] hover:bg-[var(--genus-error-soft)]"
        : "border-[var(--os-border)] text-[var(--os-text-muted)] hover:border-[var(--os-teal)]";

  return (
    <button
      type="button"
      disabled={disabled}
      title={title}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className={`rounded-[var(--os-radius-sm)] border px-2.5 py-1 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${styles}`}
    >
      {label}
    </button>
  );
}

export function StatusChip({
  status,
}: {
  status: string;
  /** @deprecated Sin efecto: el circuito ya no tiene bandeja de Calidad. Se acepta por compatibilidad de llamadas. */
  transferredInbox?: boolean;
}) {
  const normalized = status.toLowerCase();
  let cls = "bg-[var(--os-bg)] text-[var(--os-text-muted)]";
  let label = status.replace(/_/g, " ");

  if (normalized === "en_codificado") {
    cls = "bg-[var(--genus-info-soft,var(--os-teal-soft))] text-[var(--genus-info,var(--os-teal))]";
    label = WORK_TRANSFER.inCodificado;
  } else if (normalized === "codificado_completo") {
    cls = "bg-[var(--os-teal-soft)] text-[var(--os-teal)]";
    label = "Codificado completo";
  } else if (normalized === "aprobado") {
    // Decisión histórica de Calidad (solo lectura).
    cls = "bg-[var(--genus-success-soft)] text-[var(--genus-success)]";
    label = "Aprobado (histórico)";
  } else if (normalized === "completo") {
    cls = "bg-[var(--os-teal-soft)] text-[var(--os-teal)]";
    label = WORK_TRANSFER.sentToEnvasado;
  } else if (isWorkTransferredStatus(normalized) || normalized === "revision") {
    cls = "bg-[var(--os-teal-soft)] text-[var(--os-teal)]";
    label = WORK_TRANSFER.pendingReview;
  } else if (normalized === "rechazado" || normalized === "bloqueado") {
    cls = "bg-[var(--genus-error-soft)] text-[var(--genus-error)]";
  } else if (normalized === "entregado" || normalized === "en_fecha") {
    cls = "bg-[var(--genus-success-soft)] text-[var(--genus-success)]";
    label = normalized === "en_fecha" ? "En fecha" : "Entregado";
  } else if (normalized === "fuera_fecha") {
    cls = "bg-[var(--genus-warning-soft)] text-[var(--genus-warning)]";
    label = "Fuera de fecha";
  } else if (normalized === "cancelado") {
    cls = "bg-[var(--os-surface-muted)] text-[var(--os-text-muted)]";
    label = "Cancelado";
  } else if (normalized === "pendiente" || normalized === "en_curso") {
    cls = "bg-[var(--genus-warning-soft)] text-[var(--genus-warning)]";
  }

  return (
    <span className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-medium capitalize ${cls}`}>
      {label}
    </span>
  );
}
