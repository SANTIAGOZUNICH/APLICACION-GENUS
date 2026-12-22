"use client";

/**
 * GenusGrid — grilla editable tipo Excel, reutilizable en todo GENUS OS.
 *
 * Motor: react-datasheet-grid (MIT, DOM + virtualización, React 19). Ver
 * docss/38-grilla-excel-asignacion-lotes.md para la evaluación contra AG Grid
 * Community (selección de rango = Enterprise/pago), Glide Data Grid (canvas,
 * sin soporte React 19) y TanStack Table (headless, sin rangos).
 *
 * Esta capa agrega lo que el motor no trae y que GENUS exige:
 * - guardado POR CELDA (nunca la fila entera) vía `onCommit(changes)`;
 * - estados Guardando… / ✓ Guardado / 🔴 Error + reintentar / descartar;
 * - rollback: si falla, la celda vuelve al valor anterior;
 * - celdas protegidas por política/permiso (solo lectura + motivo);
 * - preview antes de pegados masivos, borrados múltiples o columnas sensibles;
 * - deshacer (Ctrl+Z) del último guardado, re-guardando el valor anterior;
 * - sin éxito "falso": el check aparece recién cuando el servidor confirma.
 *
 * El adaptador de cada pantalla aporta: columnas, permisos (`protection`),
 * validación y `onCommit` (que llama al PATCH específico de su módulo).
 */
import "react-datasheet-grid/dist/style.css";
import "./genus-grid.css";
import {
  DataSheetGrid,
  createTextColumn,
  type CellProps,
  type Column,
  type DataSheetGridRef,
} from "react-datasheet-grid";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
import { createPortal, flushSync } from "react-dom";
import { ArrowDown, ArrowUp, ChevronDown, ChevronUp, ClipboardPaste, Copy, Eraser, Filter, Lock, Redo2, Replace, Rows3, Trash2, Undo2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { friendlySaveError } from "@/lib/ui/friendly-error";
import { diffGridRows, previewValue, type CellDiff, type GenusGridRow } from "./grid-changes";
import { defaultFillMode, fillValues, formatSheetNumber, parseSheetNumber, type FillMode } from "./fill-series";
import { isBlankMatrix, parseHtmlTable, parseTsv, serializeTsv, type Matrix } from "./clipboard-tsv";
import { planPaste } from "./paste-plan";
import { describeOmitted, planBatch, type BatchCell } from "./batch-plan";
import { SheetHScrollbar, SheetVScrollbar, SHEET_BAR_SIZE } from "./sheet-scrollbars";
import { ScrollGuard } from "./scroll-guard";
import { EditSessionGuard, PENDING_GRACE_MS, relocateActiveRow, sameIdOrder } from "./edit-session";
import { classifyKey } from "./keyboard";
import { describeConflicts, reverseForUndo, sameCellValue, splitByExpected } from "./cell-conflict";
import { findMatches as findAllMatches, planReplace, stepMatch, type FindCell } from "./find-replace";
import { applyView, EMPTY_VIEW, isViewActive, nextSort, type GridViewState } from "./grid-view";
import { autofitWidth, clampWidth, parseWidths } from "./column-width";
import { planEdgeFill } from "./fill-edge";
import { jumpToEdge, movingCorner } from "./selection";
import { planSheetAction } from "./sheet-action";
import { useSheetGestures, type FillPlan, type SheetRange } from "./sheet-gestures";
import { DRAFT_PREFIX, applyPastedToDrafts, isDraftRowId, mapPastedToDrafts, missingRequired, newDraft, parseClipboardMatrix, parseDrafts, serializeDrafts, topUpDrafts, type DraftRow } from "./draft-rows";
import { needsLocalCopy, type DraftRemote } from "./draft-sync";
import { useDraftRemote } from "./use-draft-remote";

export interface GenusGridColumn<T> {
  key: string;
  title: string;
  /** "bool" = casilla (se copia/pega como TRUE/FALSE, igual que Google Sheets; nunca como texto libre). */
  kind?: "text" | "number" | "date" | "bool";
  /**
   * Columna calculada que OCUPA su lugar al pegar filas completas desde Excel/Sheets sin encabezados (su valor pegado se descarta,
   * pero no corre las demás columnas).
   */
  pasteSkip?: boolean;
  /** Ancho base en px. */
  basis?: number;
  minWidth?: number;
  /** Texto que se muestra y se copia al portapapeles (lo que ve el usuario). */
  getValue: (row: T) => string;
  /** Motivo por el que la celda NO es editable para este registro (null = editable). */
  protection?: (row: T) => string | null;
  /** Validación inmediata del valor crudo (null = válido). El servidor revalida siempre. */
  validate?: (raw: string, row: T) => string | null;
  /** Columna sensible (identidad/trazabilidad): su edición siempre pide confirmación. */
  sensitive?: boolean;
  /** Ancho elegido por el usuario: la columna mide exactamente `basis` (no se estira para llenar la hoja). */
  fixedWidth?: boolean;
  /** Clase extra por celda (p. ej. «editado en GENUS» / conflicto). Opcional y aditivo. */
  cellClassName?: (row: T) => string | undefined;
  /** Nota de trazabilidad de la celda (null = sin nota): marca visible y texto al pasar el mouse. No bloquea. */
  cellNote?: (row: T) => string | null;
  /**
   * Motivo por el que el relleno arrastrando, el pegado y el cortado NO escriben en esta columna (calculada, mueve stock…).
   * Suprimir sigue pudiendo vaciarla (corrección persistente), como siempre.
   */
  noFill?: string;
  /**
   * Columna cuyo valor lo asigna el SERVIDOR (ID único, número correlativo, código generado): la celda queda protegida
   * con este motivo — no se escribe, ni se pega, rellena, corta o borra encima, aunque el usuario tenga permiso de edición.
   */
  serverManaged?: string;
  /**
   * Con `noFill`: el relleno arrastrando SÍ escribe en esta columna, pero pasa por la confirmación con motivo (mueve
   * stock). Borrar (Delete) sigue bloqueado. Sin esto una serie 1, 2 → 3, 4… sobre kg se descartaba sin explicación.
   */
  fillWithReason?: boolean;
}

/** Motivo que queda registrado cuando el relleno arrastrando corrige kg (no se le pide al usuario). */
const FILL_AUTO_REASON = "Autocompletar arrastrando en la planilla";

export interface GenusGridCellChange {
  rowId: string;
  columnKey: string;
  columnTitle: string;
  rowLabel: string;
  oldValue: string;
  newValue: string;
  /** Versión del registro que el usuario tenía al editar. */
  rowVersion: string;
  /** Motivo declarado por el usuario (ediciones que lo exigen, p. ej. históricas). */
  reason?: string;
}

export interface GenusGridCommitResult {
  ok: boolean;
  message?: string;
  /**
   * El rechazo es PERMANENTE (validación, celda protegida, duplicado, registro inexistente, conflicto con el valor que otra
   * persona cambió): reintentar con lo mismo falla igual. Se muestra una vez, con el motivo, y solo ofrece Descartar.
   * Sin esto (o `false`) el error se trata como transitorio (red, 5xx, versión re-sincronizable) y ofrece Reintentar.
   */
  permanent?: boolean;
  failures?: { rowId: string; columnKey: string; message: string; permanent?: boolean }[];
}

export interface GenusGridProps<T> {
  rows: T[];
  rowId: (row: T) => string;
  /** Versión de concurrencia del registro (updatedAt). */
  rowVersion: (row: T) => string;
  /** Etiqueta legible del registro para previews y mensajes (p. ej. el N° de lote). */
  rowLabel: (row: T) => string;
  columns: GenusGridColumn<T>[];
  /** Persiste las celdas. Debe resolver recién cuando el servidor CONFIRMÓ (y actualizar `rows`). */
  onCommit: (changes: GenusGridCellChange[]) => Promise<GenusGridCommitResult>;
  /** false = grilla de solo lectura (sector sin permiso de edición). */
  canEdit?: boolean;
  /** Motivo que se muestra en las celdas cuando `canEdit` es false (por defecto: falta de permiso del sector). */
  readOnlyReason?: string;
  /** Más de N celdas en una operación → preview antes de aplicar. */
  previewThreshold?: number;
  height?: number;
  maxHeight?: number;
  rowHeight?: number;
  /** Contenido de la columna fija a la derecha (acciones por fila). */
  renderRowActions?: (row: T) => ReactNode;
  rowActionsWidth?: number;
  /** Pide recargar datos del servidor (tras un conflicto de concurrencia). */
  onReload?: () => void;
  /**
   * Si devuelve un texto, esas ediciones piden un MOTIVO antes de guardarse (trazabilidad de
   * ediciones históricas / que alimentan indicadores). El motivo viaja en `change.reason`.
   */
  reasonRequired?: (changes: GenusGridCellChange[]) => string | null;
  /** El motivo de UNA celda se pide en una barra dentro de la planilla (sin ventana modal). */
  reasonInline?: boolean;
  minReasonLength?: number;
  testId?: string;
  /** Clase CSS opcional por fila (p. ej. borde de prioridad). No afecta edición ni selección. */
  rowClassName?: (row: T) => string | undefined;
  /** Texto de ayuda en el pie. */
  hint?: ReactNode;
  /**
   * MODO PLANILLA (Materias Primas): se comporta como Excel — sin vistas previas ni confirmaciones para ediciones
   * normales (pegar rangos, borrar varias celdas, rellenar); el motivo se pide SOLO para lo que mueve stock; barras de
   * desplazamiento fijas y gruesas; controlador de relleno (mouse y táctil); Deshacer/Rehacer.
   */
  sheet?: boolean;
  /** Modo planilla: eliminación de filas completas sin motivo ni confirmación (con Deshacer). */
  rowDelete?: GenusGridRowDelete;
  /** Modo planilla: insertar filas en blanco en cualquier lugar y mover filas (orden manual persistente). */
  rowOps?: GenusGridRowOps;
  /** Modo planilla: casillas de selección de filas (borrado múltiple desde fuera de la grilla). */
  rowCheck?: GenusGridRowCheck;
  /** Modo planilla: filas en blanco al final para crear registros escribiendo directamente. */
  draftRows?: GenusGridDraftRows;
  /**
   * Clave de almacenamiento local de los cambios que NO se pudieron guardar (sin conexión, error): se conservan al
   * recargar, se reintentan solos al volver la conexión y se avisa antes de cerrar la pestaña con cambios sin guardar.
   */
  queueKey?: string;
  /**
   * Vista (orden y filtros de columna) CONTROLADA por el contenedor: así la barra de la pantalla y los encabezados de la
   * grilla comparten UN solo estado. Sin esto la grilla la maneja sola.
   */
  view?: GridViewState;
  onViewChange?: (next: GridViewState) => void;
  /** Anchos de columna (px) controlados por el contenedor (persistencia incluida). Sin esto se guardan por navegador. */
  widths?: Record<string, number>;
  onWidthsChange?: (next: Record<string, number>) => void;
  /**
   * Modo planilla: una acción que mezcla celdas normales con celdas que piden confirmación (motivo / existencias) se
   * confirma y se guarda JUNTA (un solo lote, un solo Deshacer). También exige esa confirmación para columnas `sensitive`.
   */
  confirmSensitive?: boolean;
}

/**
 * Filas en blanco al final (como Excel): se escribe directo en ellas y el registro se CREA recién cuando la fila tiene
 * todos los datos obligatorios (nunca se guarda una fila incompleta). Mientras tanto vive en el navegador.
 */
export interface GenusGridDraftRows {
  /** Columnas que se pueden escribir en una fila nueva (el resto se calcula al crear y queda bloqueado). */
  createKeys: string[];
  /** Columnas obligatorias para crear el registro. */
  requiredKeys: string[];
  /** Clave de almacenamiento local (incluir el usuario y la planilla) para no perder lo escrito si se corta la conexión. */
  storageKey: string;
  /** Cantidad de filas vacías que se mantienen siempre al final (por defecto 8). */
  minBlank?: number;
  /** Columnas calculadas que se muestran (solo lectura) en la fila nueva a partir de lo escrito, p. ej. una diferencia prevista. */
  computed?: Record<string, (values: Record<string, string>) => string>;
  /** Validación de la fila completa antes de crear (null = válida). */
  validate?: (values: Record<string, string>) => string | null;
  /** Crea el registro. `draftId` es el id definitivo: reintentar con el mismo id NUNCA duplica. */
  onCreate: (draftId: string, values: Record<string, string>) => Promise<{ ok: boolean; message?: string; permanent?: boolean }>;
  /**
   * Borradores en PostgreSQL: lo escrito en filas incompletas se guarda solo en el servidor (visible para los demás sectores con acceso,
   * sobrevive a recargar / cerrar sesión / cambiar de equipo) y NO afecta stock. Sin esto, viven solo en el navegador.
   */
  remote?: DraftRemote;
  /** Etiqueta de la fila guardada (por defecto «Borrador»). */
  draftLabel?: string;
}

const MIN_SHEET_HEIGHT = 240;
const SHEET_BOTTOM_RESERVE = 48;

/** Casillas por fila en la columna de numeración (selección no consecutiva) + «seleccionar todas las visibles» en el encabezado. */
export interface GenusGridRowCheck {
  checked: ReadonlySet<string>;
  onToggle: (rowId: string) => void;
  onToggleAll: () => void;
  allChecked: boolean;
}

const ROW_CHECK_GUTTER = 72;
/** Ancho extra de la columna de numeración cuando hay borradores (la etiqueta «Borrador» es compacta: no se ensancha la hoja). */
const DRAFT_GUTTER_EXTRA = 0;

/** Encabezado de columna: orden (▲▼), filtro y borde para redimensionar. Lee su estado de un contexto (no remonta el motor). */
interface HeaderCtxValue {
  view: GridViewState;
  onSort: (key: string) => void;
  onFilter: (key: string, text: string) => void;
  onResizeStart: (key: string, e: React.MouseEvent) => void;
  onAutofit: (key: string) => void;
}
const HeaderContext = createContext<HeaderCtxValue | null>(null);

function GridHeaderTitle({ colKey, title }: { colKey: string; title: string }) {
  const h = useContext(HeaderContext);
  const [filtering, setFiltering] = useState(false);
  if (!h) return <>{title}</>;
  const sort = h.view.sort?.key === colKey ? h.view.sort.dir : null;
  const filter = h.view.filters[colKey] ?? "";
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();
  return (
    <div className="genus-head" data-testid={`genus-head-${colKey}`}>
      {filtering ? (
        <input
          autoFocus
          value={filter}
          placeholder="Filtrar…"
          className="genus-head-filter"
          data-testid={`genus-head-filter-${colKey}`}
          onMouseDown={stop}
          onClick={stop}
          onChange={(e) => h.onFilter(colKey, e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter" || e.key === "Escape") setFiltering(false);
          }}
          onBlur={() => setFiltering(false)}
        />
      ) : (
        <span className="genus-head-title" title={title}>{title}</span>
      )}
      <button type="button" className={`genus-head-btn ${sort ? "is-on" : ""}`} aria-label={`Ordenar por ${title}`} title="Ordenar (clic: ascendente, descendente, sin orden)" data-testid={`genus-head-sort-${colKey}`} onMouseDown={stop} onClick={(e) => { e.stopPropagation(); h.onSort(colKey); }}>
        {sort === "desc" ? <ChevronDown className="size-3" aria-hidden="true" /> : <ChevronUp className="size-3" aria-hidden="true" />}
      </button>
      <button type="button" className={`genus-head-btn ${filter ? "is-on" : ""}`} aria-label={`Filtrar ${title}`} title="Filtrar esta columna" data-testid={`genus-head-filterbtn-${colKey}`} onMouseDown={stop} onClick={(e) => { e.stopPropagation(); setFiltering((f) => !f); }}>
        <Filter className="size-3" aria-hidden="true" />
      </button>
      <span
        className="genus-resize-grip"
        role="separator"
        aria-orientation="vertical"
        aria-label={`Ancho de ${title}`}
        title="Arrastrá para cambiar el ancho; doble clic para autoajustar"
        data-testid={`genus-grip-${colKey}`}
        onMouseDown={(e) => h.onResizeStart(colKey, e)}
        onClick={stop}
        onDoubleClick={(e) => { e.stopPropagation(); h.onAutofit(colKey); }}
      />
    </div>
  );
}

// Contexto (no `columnData`): la grilla reutiliza sus celdas y no vuelve a leer `columnData` al cambiar la selección.
const RowCheckContext = createContext<GenusGridRowCheck | null>(null);

function RowCheckGutterCell({ rowData, rowIndex }: { rowData: GenusGridRow; rowIndex: number }) {
  const rc = useContext(RowCheckContext);
  const id = rowData.__id;
  if (!rc || isDraftRowId(id)) return <span className="px-2 text-xs text-[var(--os-text-muted)]">{rowIndex + 1}</span>;
  return (
    <label className="flex size-full cursor-pointer items-center gap-1.5 px-2 text-xs text-[var(--os-text-muted)]" onMouseDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}>
      <input type="checkbox" className="size-4 accent-[var(--os-teal)]" checked={rc.checked.has(id)} onChange={() => rc.onToggle(id)} aria-label={`Seleccionar fila ${rowIndex + 1}`} data-testid="row-check" />
      {rowIndex + 1}
    </label>
  );
}

function RowCheckHeader() {
  const rc = useContext(RowCheckContext);
  return (
    <label className="flex size-full cursor-pointer items-center gap-1.5 px-2 text-xs" onMouseDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}>
      <input type="checkbox" className="size-4 accent-[var(--os-teal)]" checked={rc?.allChecked ?? false} onChange={() => rc?.onToggleAll()} aria-label="Seleccionar todas las filas visibles" data-testid="row-check-all" />
      #
    </label>
  );
}

export interface GenusGridRowDelete {
  /** Motivo por el que NO se puede eliminar esa fila (null = se puede). */
  check: (rowId: string) => string | null;
  /** Elimina las filas (ya filtradas por `check`). Resuelve con el resumen y, si se puede, cómo deshacerlo. */
  onDelete: (rowIds: string[]) => Promise<{ ok: boolean; message: string; undo?: () => Promise<void> }>;
}

/**
 * Filas como en Excel (modo planilla): insertar una fila en blanco en cualquier lugar y mover filas, con orden manual
 * persistente en el servidor. Los handlers deben resolver recién cuando la lista ya se recargó.
 */
export interface GenusGridRowOps {
  /** false = el orden visible no es el de la hoja (hay otro orden elegido): las acciones de orden se desactivan. */
  enabled?: boolean;
  /** Inserta una fila en blanco antes de `beforeId` (null = al final). */
  onInsert: (beforeId: string | null) => Promise<{ ok: boolean; message?: string }>;
  /** Mueve la fila `id` para que quede antes de `beforeId` (null = al final). */
  onMove: (id: string, beforeId: string | null) => Promise<{ ok: boolean; message?: string }>;
}

type SaveState = "idle" | "saving" | "saved" | "error";
/**
 * Valor mostrado por encima de la lista mientras se guarda. `seq` identifica la edición dueña de la celda: una confirmación vieja
 * nunca borra lo que el usuario escribió después. `held` = ya confirmado por la base; se muestra hasta que la lista lo refleje
 * (así una lista que llega tarde no hace «parpadear» el valor anterior).
 */
type OverlayEntry = { value: string; status: "saving" | "error" | "held"; seq?: number; at?: number };

interface PreviewState {
  /** Pide motivo (texto de la pregunta) antes de aplicar. */
  reasonPrompt?: string | null;
  /** Con motivo: solo estas celdas (`fila|columna`) lo llevan; el resto de la acción se guarda igual, en el mismo lote. */
  reasonOnly?: Set<string>;
  changes: GenusGridCellChange[];
  invalid: { change: GenusGridCellChange; message: string }[];
  skipped: { rowLabel: string; columnTitle: string; reason: string }[];
  /** Aviso (existencias reales) que se muestra en la confirmación conjunta. */
  stockNote?: string;
  /** Avisos del pegado/relleno (celdas calculadas omitidas, filas que no entraron…). */
  notes?: string[];
}

interface FailedBatch {
  id: number;
  changes: GenusGridCellChange[];
  message: string;
  /** Rechazo permanente: no se ofrece Reintentar ni se conserva tras recargar (solo Descartar / corregir el valor). */
  permanent?: boolean;
  /** Celdas rechazadas con su motivo (para mostrar el detalle de un pegado/relleno grande). */
  details?: { label: string; message: string }[];
}

interface CellCtx {
  noteSkip: (rowLabel: string, columnTitle: string, reason: string) => void;
  noteTouch: (reason: string) => void;
}

/** UUID v4: también es el id definitivo del registro que se crea desde una fila en blanco. */
function makeDraftId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

/** Celdas que el servidor rechazó solo porque OTRA celda del mismo lote falló (el lote es todo-o-nada). */
const COLLATERAL_RE = /otra celda del mismo|otro trabajo del mismo|no se guard[óo]: .*mismo (pegado|lote)/i;
const cellKey = (rowId: string, columnKey: string) => `${rowId}\u0000${columnKey}`;
/** Celdas por solicitud al guardar (el servidor acepta hasta 1000). */
const COMMIT_CHUNK = 400;

/** TRUE / VERDADERO / SI / 1 → marcado (Google Sheets exporta las casillas como TRUE/FALSE). */
export const isTrueText = (v: unknown): boolean => /^(true|verdadero|si|sí|1|x|✓|✔)$/i.test(String(v ?? "").trim());
const isFalseText = (v: string): boolean => /^(false|falso|no|0)?$/i.test(v.trim());
/** Valor pegado en una columna de casillas: TRUE / FALSE (lo que no se reconoce se conserva para que la validación lo rechace). */
export const normalizeBoolText = (v: unknown): string => {
  const t = String(v ?? "").trim();
  return isTrueText(t) ? "TRUE" : isFalseText(t) ? "FALSE" : t;
};

/**
 * Cómo se abrió la edición de la celda (la fija el manejador de teclado/mouse de la grilla justo antes de que el motor la
 * abra): escribir sobre la celda REEMPLAZA el contenido (el motor deja el texto seleccionado), mientras que F2 / Enter /
 * doble clic editan lo que ya hay con el cursor al final, como Google Sheets.
 */
const editTrigger: { mode: "type" | "edit"; at: number } = { mode: "type", at: 0 };
const EDIT_TRIGGER_TTL_MS = 1000;

/** Cambia el valor de un <input> de forma que React lo registre como escrito por el usuario. */
function setNativeInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

type CellComponent = Column<GenusGridRow, unknown, string>["component"];
/**
 * Un componente de celda ESTABLE por grilla y columna: si el padre recrea `columns` en cada recarga, React no ve un tipo
 * de componente nuevo (que desmontaría todas las celdas, incluida la que se está editando) sino el mismo.
 */
const cellComponentCache = new WeakMap<object, Map<string, CellComponent>>();
function stableCellComponent(
  ctxKey: object,
  colKey: string,
  kind: "text" | "number" | "date" | "bool",
  make: () => CellComponent
): CellComponent {
  let byCol = cellComponentCache.get(ctxKey);
  if (!byCol) {
    byCol = new Map();
    cellComponentCache.set(ctxKey, byCol);
  }
  const id = `${colKey}\u0000${kind}`;
  let comp = byCol.get(id);
  if (!comp) {
    comp = make();
    byCol.set(id, comp);
  }
  return comp;
}

/** Celda: texto del motor + bloqueo visual/funcional si el registro/columna está protegido. */
function GenusCell({
  base,
  colKey,
  kind,
  ctx,
  ...props
}: CellProps<GenusGridRow, unknown> & {
  base: Column<string, unknown, string>;
  colKey: string;
  kind: "text" | "number" | "date" | "bool";
  ctx: { current: CellCtx };
}) {
  const { rowData, setRowData, focus, stopEditing } = props;
  const reason = rowData.__prot[colKey] ?? null;
  const note = reason ? null : (rowData.__note?.[colKey] ?? null);
  const wrapRef = useRef<HTMLDivElement>(null);

  // Teclado apropiado en celular (numérico para cantidades, etc.).
  useLayoutEffect(() => {
    const input = wrapRef.current?.querySelector("input");
    if (input) input.inputMode = kind === "number" ? "decimal" : kind === "date" ? "numeric" : "text";
  }, [kind]);

  // F2 / Enter / doble clic: se edita lo que ya hay, con el cursor al final (el motor deja todo seleccionado para que escribir reemplace).
  useLayoutEffect(() => {
    if (!focus || reason || kind === "bool") return;
    if (editTrigger.mode !== "edit" || Date.now() - editTrigger.at > EDIT_TRIGGER_TTL_MS) return;
    const input = wrapRef.current?.querySelector("input");
    if (input) {
      const end = input.value.length;
      input.setSelectionRange(end, end);
    }
  }, [focus, reason, kind]);

  // Enter/escribir sobre una celda protegida: se cancela la edición y se avisa el motivo.
  useEffect(() => {
    if (reason && focus) {
      stopEditing();
      ctx.current.noteTouch(reason);
    }
  }, [reason, focus, stopEditing, ctx]);

  // Casilla (CONTROL / ENTREGADO…): se tilda con un toque o con Espacio; el valor viaja como TRUE/FALSE por el mismo guardado de cualquier celda.
  const checked = isTrueText(rowData[colKey]);
  const toggle = useCallback(() => {
    if (reason) {
      ctx.current.noteTouch(reason);
      return;
    }
    setRowData({ ...rowData, [colKey]: checked ? "FALSE" : "TRUE" });
  }, [reason, checked, rowData, colKey, setRowData, ctx]);
  useEffect(() => {
    if (kind !== "bool" || !focus) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.key === " " || e.key === "Enter") && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        toggle();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [kind, focus, toggle]);

  if (kind === "bool") {
    return (
      <div ref={wrapRef} className="genus-cell-wrap genus-cell-wrap-bool" title={reason ?? note ?? undefined}>
        <input
          type="checkbox"
          className="size-4 cursor-pointer accent-[var(--os-teal)] disabled:cursor-not-allowed"
          checked={checked}
          disabled={Boolean(reason)}
          onChange={toggle}
          onMouseDown={(e) => e.stopPropagation()}
          aria-label={colKey}
          data-testid={`cell-bool-${colKey}`}
        />
        {note ? <span className="genus-cell-note" aria-label={note} data-genus-note="1" /> : null}
      </div>
    );
  }
  const Base = base.component as unknown as ComponentType<CellProps<string, unknown>>;
  return (
    <div ref={wrapRef} className="genus-cell-wrap" title={reason ?? note ?? undefined}>
      <Base
        {...props}
        rowData={String(rowData[colKey] ?? "")}
        focus={reason ? false : focus}
        columnData={base.columnData}
        setRowData={(value: string) => setRowData({ ...rowData, [colKey]: value })}
      />
      {reason ? (
        <span className="genus-cell-lock" aria-label="Celda protegida">
          <Lock className="size-3" aria-hidden="true" />
        </span>
      ) : null}
      {note ? <span className="genus-cell-note" aria-label={note} data-genus-note="1" /> : null}
    </div>
  );
}

/** Resumen de las filas nuevas en preparación: qué falta, errores con reintento y «agregar filas». */
function DraftInfo({
  drafts,
  requiredKeys,
  titleOf,
  testId,
  onAddRows,
  onRetry,
  remote,
  onConfirm,
}: {
  remote?: boolean;
  onConfirm?: (ids: string[]) => void;
  drafts: DraftRow[];
  requiredKeys: string[];
  titleOf: (key: string) => string;
  testId: string;
  onAddRows: () => void;
  onRetry: (id: string) => void;
}) {
  const used = drafts.filter((d) => Object.values(d.values).some((v) => v.trim() !== ""));
  const failed = used.filter((d) => d.status === "error");
  const syncFailed = remote ? used.filter((d) => d.syncError) : [];
  const completePending = used.filter((d) => d.status === "editing" && !d.confirming && missingRequired(d, requiredKeys).length === 0);
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--os-text-muted)]" data-testid={`${testId}-drafts-info`}>
      <span>
        {requiredKeys.length === 0
          ? "Filas en blanco al final: escribí o pegá directo; cada fila se guarda sola (se puede completar después)."
          : remote
            ? `Filas en blanco al final: se guardan solas en el servidor y se pueden completar después. Impactan el stock solas, una única vez, cuando tienen ${requiredKeys.map(titleOf).join(", ")}.`
            : `Filas en blanco al final: escribí directo y la fila se crea sola cuando tiene ${requiredKeys.map(titleOf).join(", ")}.`}
      </span>
      {syncFailed.length > 0 ? (
        <span className="rounded bg-red-500/20 px-2 py-0.5 text-red-200" data-testid={`${testId}-drafts-syncerror`}>
          {syncFailed.length} fila{syncFailed.length === 1 ? "" : "s"} sin guardar en el servidor ({syncFailed[0]!.syncError}): se conserva{syncFailed.length === 1 ? "" : "n"} en este navegador y se reintenta solo.
        </span>
      ) : null}
      {remote && completePending.length > 0 && onConfirm ? (
        <button type="button" className="min-h-8 rounded border border-[var(--os-border)] px-2 font-medium text-[var(--os-text)]" onClick={() => onConfirm(completePending.map((d) => d.id))} data-testid={`${testId}-drafts-confirm`}>
          Confirmar ingreso{completePending.length === 1 ? "" : `s (${completePending.length})`}
        </button>
      ) : null}
      {failed.map((d) => (
        <span key={d.id} className="inline-flex items-center gap-1 rounded bg-red-500/20 px-2 py-0.5 text-red-200" data-testid={`${testId}-drafts-error`}>
          No se creó: {d.error ?? "error"}
          {d.permanent ? " Corregí la fila (al cambiar una celda se vuelve a intentar)." : (
            <button type="button" className="min-h-8 rounded border border-current px-2 font-medium" onClick={() => onRetry(d.id)}>
              Reintentar
            </button>
          )}
        </span>
      ))}
      <button type="button" className="min-h-11 rounded border border-[var(--os-border)] px-3 font-medium text-[var(--os-text)]" onClick={onAddRows} data-testid={`${testId}-drafts-add`}>
        + 10 filas
      </button>
    </div>
  );
}

/**
 * Primera columna fija al desplazar a los costados (como «inmovilizar paneles» de Excel). El motor virtualiza las
 * columnas (la primera se desmonta al salir de la vista), así que la columna identificadora se refleja en un panel
 * fijo, de solo lectura; tocarla selecciona la fila completa.
 */
function FrozenFirstColumn({
  scroller,
  rows,
  columnKey,
  title,
  rowHeight,
  onSelectRow,
  testId,
  gutterWidth = 44,
}: {
  gutterWidth?: number;
  scroller: HTMLElement | null;
  rows: GenusGridRow[];
  columnKey: string | undefined;
  title: string;
  rowHeight: number;
  onSelectRow: (row: number) => void;
  testId: string;
}) {
  const [view, setView] = useState({ left: 0, top: 0, height: 0, width: 140 });
  useEffect(() => {
    if (!scroller) return;
    const read = () => {
      const h = scroller.querySelector(".dsg-row-header .genus-col-0");
      setView((p) => {
        const width = h ? Math.round(h.getBoundingClientRect().width) : p.width;
        return p.left === scroller.scrollLeft && p.top === scroller.scrollTop && p.height === scroller.clientHeight && p.width === width
          ? p
          : { left: scroller.scrollLeft, top: scroller.scrollTop, height: scroller.clientHeight, width };
      });
    };
    read();
    scroller.addEventListener("scroll", read, { passive: true });
    const ro = new ResizeObserver(read);
    ro.observe(scroller);
    return () => {
      scroller.removeEventListener("scroll", read);
      ro.disconnect();
    };
  }, [scroller]);
  if (!scroller || !columnKey || view.left < 8) return null;
  const first = Math.max(0, Math.floor(view.top / rowHeight) - 1);
  const last = Math.min(rows.length - 1, Math.ceil((view.top + view.height) / rowHeight));
  const items = Array.from({ length: Math.max(0, last - first + 1) }, (_, i) => first + i).map((r) => (
    <div
      key={rows[r]!.__id}
      className="genus-frozen-cell"
      style={{ top: rowHeight * (r + 1) - view.top, height: rowHeight }}
      onClick={() => onSelectRow(r)}
      title={String(rows[r]![columnKey] ?? "")}
    >
      <span className="truncate">{String(rows[r]![columnKey] ?? "")}</span>
    </div>
  ));
  return (
    <div className="genus-frozen-col" style={{ left: gutterWidth, width: view.width, height: view.height }} data-testid={`${testId}-frozen-col`}>
      <div className="genus-frozen-head" style={{ height: rowHeight }}>
        <span className="truncate">{title}</span>
      </div>
      {items}
    </div>
  );
}

export function GenusGrid<T>({
  rows,
  rowId,
  rowVersion,
  rowLabel,
  columns,
  onCommit,
  canEdit = true,
  readOnlyReason,
  previewThreshold = 5,
  height,
  maxHeight = 560,
  rowHeight = 36,
  renderRowActions,
  rowActionsWidth = 96,
  onReload,
  reasonRequired,
  reasonInline = false,
  minReasonLength = 8,
  testId = "genus-grid",
  hint,
  rowClassName,
  sheet = false,
  rowDelete,
  rowOps,
  rowCheck,
  draftRows,
  queueKey,
  view: viewProp,
  onViewChange,
  widths: widthsProp,
  onWidthsChange,
  confirmSensitive = false,
}: GenusGridProps<T>) {
  const [reasonText, setReasonText] = useState("");
  const gridRef = useRef<DataSheetGridRef>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  /** Guardia de la edición en curso: una recarga del servidor no puede mover/pisar la celda que se está escribiendo. */
  const [editGuard] = useState(() => new EditSessionGuard());
  /** Filas «sostenidas» mientras se edita: si la recarga cambia la estructura (altas/bajas/orden) la edición sigue sobre su registro. */
  const [heldRows, setHeldRows] = useState<GenusGridRow[] | null>(null);
  /** Registro (id) de la celda activa: tras una recarga que mueve filas la selección lo sigue. */
  const activeIdRef = useRef<string | null>(null);
  const syntheticKey = useRef(false);
  /** La hoja solo se mueve cuando la mueve el usuario: durante guardados/recargas se revierte cualquier salto ajeno. */
  const guardRef = useRef<ScrollGuard | null>(null);
  // Cambios pendientes de una sesión anterior (se cortó la conexión o se recargó): vuelven a la barra roja para reintentar.
  const restored = useMemo<FailedBatch[]>(() => {
    if (!queueKey || typeof window === "undefined") return [];
    try {
      const parsed = JSON.parse(window.localStorage.getItem(queueKey) ?? "[]") as FailedBatch[];
      return Array.isArray(parsed) ? parsed.filter((b) => b && !b.permanent && Array.isArray(b.changes) && b.changes.length > 0) : [];
    } catch {
      return [];
    }
    // solo al montar
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [overlay, setOverlay] = useState<Record<string, OverlayEntry>>(() => {
    const init: Record<string, OverlayEntry> = {};
    for (const b of restored) for (const c of b.changes) init[cellKey(c.rowId, c.columnKey)] = { value: c.oldValue, status: "error" };
    return init;
  });
  const overlaySeq = useRef(0);
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [savedCount, setSavedCount] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [failed, setFailedState] = useState<FailedBatch[]>(restored);
  // Espejo síncrono: la cola de guardados decide con lo ya fallado, sin esperar al siguiente render.
  const failedRef = useRef<FailedBatch[]>(restored);
  const setFailed = useCallback((upd: FailedBatch[] | ((prev: FailedBatch[]) => FailedBatch[])) => {
    const next = typeof upd === "function" ? upd(failedRef.current) : upd;
    failedRef.current = next;
    setFailedState(next);
  }, []);
  const [preview, setPreview] = useState<PreviewState | null>(null);
  /** Motivo pedido EN LA PLANILLA (una celda que mueve saldo): barra en línea, sin ventana modal. */
  const [inlineReason, setInlineReason] = useState<{ changes: GenusGridCellChange[]; prompt: string } | null>(null);
  const [inlineText, setInlineText] = useState("");
  const [undoDepth, setUndoDepth] = useState(0);
  const [redoDepth, setRedoDepth] = useState(0);
  const redoStack = useRef<GenusGridCellChange[][]>([]);
  const wrapRef = useRef<HTMLDivElement>(null);
  const selectionRef = useRef<SheetRange | null>(null);
  const activeRef = useRef<{ col: number; row: number } | null>(null);
  /** Última selección/celda no vacía: la barra táctil actúa sobre ella aunque tocar un botón desactive la celda. */
  const lastRangeRef = useRef<SheetRange | null>(null);
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  // Menú «Rellenar» (barra de celdas): orden numérico o igual, con vista previa si pisa datos existentes.
  const [fillMenu, setFillMenu] = useState<{ seriesReason: string | null; rangeReason: string | null; preview: { mode: "series" | "copy"; diffs: CellDiff[]; skipped: PreviewState["skipped"]; notes: string[]; overwrites: number; samples: string[] } | null } | null>(null);
  const [fillChip, setFillChip] = useState<{ plan: FillPlan; mode: FillMode; sourceIds: string[]; note: string } | null>(null);
  const [rowDeleteResult, setRowDeleteResult] = useState<{ message: string; undo?: () => Promise<void> } | null>(null);
  const [selectedRowCount, setSelectedRowCount] = useState(0);
  const [selectionLabel, setSelectionLabel] = useState("");
  const minBlank = draftRows?.minBlank ?? 8;
  const gutterW = (rowCheck ? ROW_CHECK_GUTTER : 44) + (draftRows ? DRAFT_GUTTER_EXTRA : 0);
  const [drafts, setDrafts] = useState<DraftRow[]>(() => {
    if (!draftRows) return [];
    let stored: DraftRow[] = [];
    try {
      if (typeof window !== "undefined") stored = parseDrafts(window.localStorage.getItem(draftRows.storageKey), Boolean(draftRows.remote));
    } catch {
      /* sin almacenamiento local: arranca vacío */
    }
    return topUpDrafts(stored, minBlank, makeDraftId);
  });
  const [findOpen, setFindOpen] = useState(false);
  const [findText, setFindText] = useState("");
  const [replaceText, setReplaceText] = useState("");
  /** Alcance: "" = toda la tabla, FIND_SELECTION = el rango que estaba seleccionado, otro valor = esa columna. */
  const [findCol, setFindCol] = useState("");
  const [findRange, setFindRange] = useState<SheetRange | null>(null);
  const [findCase, setFindCase] = useState(false);
  const [findWhole, setFindWhole] = useState(false);
  // Posición de la coincidencia actual y confirmación del reemplazo masivo: valen solo para la búsqueda en que se hicieron.
  const [findPos, setFindPos] = useState({ sig: "", idx: 0 });
  const [confirmSig, setConfirmSig] = useState<string | null>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  // Ancho de columnas elegido por el usuario (arrastrando el borde o con doble clic): se recuerda en este navegador.
  const widthsKey = `genus-grid-widths:${testId}`;
  const [colWidthsOwn, setColWidthsOwn] = useState<Record<string, number>>(() => {
    try {
      return typeof window === "undefined" ? {} : parseWidths(window.localStorage.getItem(widthsKey));
    } catch {
      return {};
    }
  });
  const widthsControlled = widthsProp !== undefined && onWidthsChange !== undefined;
  const colWidths = widthsControlled ? widthsProp : colWidthsOwn;
  const colWidthsRef = useRef(colWidths);
  colWidthsRef.current = colWidths;
  const setColWidths = useCallback(
    (update: (prev: Record<string, number>) => Record<string, number>) => {
      if (widthsControlled) onWidthsChange!(update(colWidthsRef.current));
      else setColWidthsOwn(update);
    },
    [widthsControlled, onWidthsChange]
  );
  const [viewOwn, setViewOwn] = useState<GridViewState>(EMPTY_VIEW);
  const viewControlled = viewProp !== undefined && onViewChange !== undefined;
  const view = viewControlled ? viewProp : viewOwn;
  const viewRef = useRef(view);
  viewRef.current = view;
  const setView = useCallback(
    (update: GridViewState | ((prev: GridViewState) => GridViewState)) => {
      const next = typeof update === "function" ? update(viewRef.current) : update;
      if (viewControlled) onViewChange!(next);
      else setViewOwn(next);
    },
    [viewControlled, onViewChange]
  );
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; range: SheetRange } | null>(null);
  // Barra de contenido: la última celda activa (sigue ahí aunque el foco pase a la barra).
  const [barCell, setBarCell] = useState<{ rowId: string; columnKey: string; row: number; col: number } | null>(null);
  const [barDraft, setBarDraft] = useState<string | null>(null);
  /** Valor que la barra mostraba al empezar a escribir (el «valor esperado» de esa edición). */
  const [barBase, setBarBase] = useState("");
  /** Valor guardado por nosotros por celda (para no confundir la lista que aún no se refrescó con un cambio ajeno). */
  const lastOwn = useRef(new Map<string, { oldValue: string; newValue: string }>());
  const draftsRef = useRef(drafts);
  const draftTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const applyDraftDiffsRef = useRef<(diffs: CellDiff[]) => void>(() => {});

  const undoStack = useRef<GenusGridCellChange[][]>([]);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const batchSeq = useRef(restored.reduce((m, b) => Math.max(m, b.id), 0));
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Valores recién enviados por celda: el motor puede «devolver» el mismo valor al soltar el foco (eco) y no debe guardarse dos veces. */
  const recentSent = useRef(new Map<string, { value: string; at: number }>());
  const skips = useRef<{ rowLabel: string; columnTitle: string; reason: string }[]>([]);
  const skipTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const rowById = useMemo(() => new Map(rows.map((row) => [rowId(row), row] as const)), [rows, rowId]);
  const rowByIdRef = useRef(rowById);

  const columnByKey = useMemo(() => new Map(columns.map((c) => [c.key, c] as const)), [columns]);
  const columnKeys = useMemo(() => columns.map((c) => c.key), [columns]);

  // ---- filas del motor (valores en texto + overlay optimista) ----
  // Orden/filtro de la VISTA (no cambia datos): índices de `rows` a mostrar.
  const viewOrder = useMemo(() => {
    if (!isViewActive(view)) return null;
    return applyView(
      rows.length,
      (i, key) => columnByKey.get(key)?.getValue(rows[i]!) ?? "",
      (key) => columnByKey.get(key)?.kind ?? "text",
      view
    );
  }, [rows, view, columnByKey]);
  // Valores ya confirmados que la lista aún no refleja: se sueltan cuando la lista los trae (o a los 8 s, para no quedar pegados).
  useEffect(() => {
    const held = Object.entries(overlay).filter(([, o]) => o.status === "held");
    if (held.length === 0) return;
    const byId = new Map(rows.map((r) => [rowId(r), r] as const));
    const drop = (expired: boolean) =>
      setOverlay((prev) => {
        const next = { ...prev };
        let changed = false;
        for (const [k, o] of Object.entries(prev)) {
          if (o.status !== "held") continue;
          const [id, key] = k.split("\u0000");
          const row = id ? byId.get(id) : undefined;
          const col = key ? columnByKey.get(key) : undefined;
          const shown = row && col ? col.getValue(row) : null;
          const reached = shown === null || sameCellValue(shown, o.value, col?.kind ?? "text");
          if (reached || expired || Date.now() - (o.at ?? 0) > 8000) {
            delete next[k];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    drop(false);
    const t = window.setTimeout(() => drop(true), 8000);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- solo cuando cambian la lista o los valores retenidos
  }, [rows, overlay]);
  const plainRows = useMemo<GenusGridRow[]>(
    () =>
      (viewOrder ? viewOrder.map((i) => rows[i]!) : rows).map((row) => {
        const id = rowId(row);
        const out: GenusGridRow = { __id: id, __version: rowVersion(row), __prot: {}, __st: {}, __note: {}, __cls: {} };
        for (const col of columns) {
          if (col.cellNote) out.__note![col.key] = col.cellNote(row);
          if (col.cellClassName) out.__cls![col.key] = col.cellClassName(row);
          const ov = overlay[cellKey(id, col.key)];
          out[col.key] = ov ? ov.value : col.getValue(row);
          out.__prot[col.key] = canEdit ? (col.serverManaged ?? col.protection?.(row) ?? null) : (readOnlyReason ?? "Tu sector no puede editar esta tabla.");
          if (ov && ov.status !== "held") out.__st[col.key] = ov.status;
        }
        return out;
      }).concat(
        draftRows
          ? drafts.map((d) => {
              const out: GenusGridRow = { __id: `${DRAFT_PREFIX}${d.id}`, __version: "", __prot: {}, __st: {}, __note: {}, __cls: {} };
              for (const col of columns) {
                out[col.key] = draftRows.computed?.[col.key]?.(d.values) ?? d.values[col.key] ?? "";
                out.__prot[col.key] = !canEdit
                  ? (readOnlyReason ?? "Tu sector no puede editar esta tabla.")
                  : draftRows.createKeys.includes(col.key)
                    ? null
                    : draftRows.computed?.[col.key] ? "Calculada: se actualiza sola." : "Se completa solo al crear el registro.";
                if (d.status !== "editing") out.__st[col.key] = d.status === "saving" ? "saving" : "error";
              }
              return out;
            })
          : []
      ),
    [rows, viewOrder, columns, overlay, rowId, rowVersion, canEdit, readOnlyReason, draftRows, drafts]
  );
  const FIND_SELECTION = "__selection__";
  const findSig = `${findText}\u0000${findCase}\u0000${findWhole}\u0000${findCol}`;
  const findIdx = findPos.sig === findSig ? findPos.idx : 0;
  const setFindIdx = (idx: number) => setFindPos({ sig: findSig, idx });
  const replaceConfirm = confirmSig === `${findSig}\u0000${replaceText}`;
  const setReplaceConfirm = (on: boolean) => setConfirmSig(on ? `${findSig}\u0000${replaceText}` : null);
  const findCells = useMemo<FindCell[]>(() => {
    if (!findOpen || !findText) return [];
    const out: FindCell[] = [];
    plainRows.forEach((row, r) => {
      columns.forEach((col, c) => {
        out.push({
          row: r,
          col: c,
          rowId: row.__id,
          columnKey: col.key,
          value: String(row[col.key] ?? ""),
          protectedReason: row.__prot[col.key] ?? null,
          noFill: Boolean(col.noFill && !col.fillWithReason),
          real: !isDraftRowId(row.__id),
        });
      });
    });
    return out;
  }, [findOpen, findText, plainRows, columns]);
  const findOpts = useMemo(() => ({ needle: findText, matchCase: findCase, wholeCell: findWhole }), [findText, findCase, findWhole]);
  const findScope = useMemo(
    () => (findCol === FIND_SELECTION && findRange ? { range: findRange } : findCol && findCol !== FIND_SELECTION ? { columnKey: findCol } : {}),
    [findCol, findRange]
  );
  const matches = useMemo(() => (findOpen ? findAllMatches(findCells, findOpts, findScope) : []), [findOpen, findCells, findOpts, findScope]);
  const curIdx = matches.length ? Math.min(Math.max(findIdx, 0), matches.length - 1) : -1;
  // Resaltado de coincidencias (solo las filas con coincidencia se clonan).
  const gridRows = useMemo<GenusGridRow[]>(() => {
    if (matches.length === 0) return plainRows;
    const byRow = new Map<number, Record<string, "m" | "cur">>();
    matches.forEach((m, i) => {
      const cur = byRow.get(m.row) ?? {};
      cur[m.columnKey] = i === curIdx ? "cur" : "m";
      byRow.set(m.row, cur);
    });
    return plainRows.map((row, r) => (byRow.has(r) ? { ...row, __find: byRow.get(r) } : row));
  }, [plainRows, matches, curIdx]);
  // Si hay una edición en curso y la recarga cambió la estructura de la hoja, el motor sigue viendo las filas de antes.
  const displayRows = useMemo(
    () => (heldRows && !sameIdOrder(heldRows, gridRows) ? heldRows : gridRows),
    [heldRows, gridRows]
  );
  const gridRowsRef = useRef(displayRows);

  // ---- avisos de celdas protegidas tocadas (pegar / suprimir / editar) ----
  const ctx = useRef<CellCtx>({ noteSkip: () => {}, noteTouch: () => {} });
  /** Clave (estable) de los componentes de celda de ESTA grilla (ver stableCellComponent). */
  const [cellCacheKey] = useState(() => ({}));
  const flushSkips = useCallback(() => {
    if (skipTimer.current) clearTimeout(skipTimer.current);
    skipTimer.current = null;
    const pending = skips.current;
    skips.current = [];
    return pending;
  }, []);
  // Refs sincronizados tras cada render (los handlers del motor leen siempre lo último).
  useLayoutEffect(() => {
    rowByIdRef.current = rowById;
    gridRowsRef.current = displayRows;
    draftsRef.current = drafts;
  });
  useLayoutEffect(() => {
  ctx.current = {
    noteSkip: (rowLabelText, columnTitle, reason) => {
      skips.current.push({ rowLabel: rowLabelText, columnTitle, reason });
      if (!skipTimer.current) {
        // Si el motor no dispara onChange (todo el pegado cayó en celdas protegidas), avisamos igual.
        skipTimer.current = setTimeout(() => {
          const pending = flushSkips();
          if (pending.length) {
            setPreview({ changes: [], invalid: [], skipped: pending });
          }
        }, 120);
      }
    },
    noteTouch: (reason) => setNotice(`Celda protegida: ${reason}`),
  };
  }, [flushSkips]);

  // ---- columnas del motor (estáticas: dependen solo de las definiciones) ----
  const gridColumns = useMemo<Partial<Column<GenusGridRow, unknown, string>>[]>(() => {
    return columns.map((col, colIndex) => {
      const kind = col.kind ?? "text";
      const base = createTextColumn({
        continuousUpdates: false,
        deletedValue: "",
        alignRight: kind === "number",
        parseUserInput: (value) => value,
        parsePastedValue: (value) => value.replace(/[\r\n]+/g, " ").trim(),
        formatBlurredInput: (value) => String(value ?? ""),
        formatInputOnFocus: (value) => String(value ?? ""),
        formatForCopy: (value) => String(value ?? ""),
      }) as Column<string, unknown, string>;
      const touch = (rowData: GenusGridRow, reason: string) => {
        const source = rowByIdRef.current.get(rowData.__id);
        ctx.current.noteSkip(source ? rowLabel(source) : rowData.__id, col.title, reason);
      };
      return {
        id: col.key,
        title: <GridHeaderTitle colKey={col.key} title={col.title} />,
        headerClassName: `genus-col-${colIndex}`,
        basis: colWidths[col.key] ?? col.basis ?? 140,
        minWidth: colWidths[col.key] ?? (col.fixedWidth ? (col.basis ?? 140) : (col.minWidth ?? 80)),
        grow: colWidths[col.key] != null || col.fixedWidth ? 0 : 1,
        // shrink 0: en pantallas angostas la grilla hace scroll horizontal interno (no rompe el layout).
        shrink: 0,
        keepFocus: false,
        disableKeys: false,
        disabled: false,
        columnData: undefined,
        component: stableCellComponent(
          cellCacheKey,
          col.key,
          kind,
          () =>
            ((props: CellProps<GenusGridRow, unknown>) => (
              <GenusCell {...props} base={base} colKey={col.key} kind={kind} ctx={ctx} />
            )) as CellComponent
        ),
        copyValue: ({ rowData }) => (kind === "bool" ? (isTrueText(rowData[col.key]) ? "TRUE" : "FALSE") : String(rowData[col.key] ?? "")),
        deleteValue: ({ rowData }) => {
          const reason = rowData.__prot[col.key];
          if (reason) {
            touch(rowData, reason);
            return rowData;
          }
          return { ...rowData, [col.key]: kind === "bool" ? "FALSE" : "" };
        },
        pasteValue: ({ rowData, value }) => {
          const reason = rowData.__prot[col.key];
          if (reason) {
            touch(rowData, reason);
            return rowData;
          }
          const cleaned = String(value ?? "").replace(/[\r\n]+/g, " ").trim();
          return { ...rowData, [col.key]: kind === "bool" ? normalizeBoolText(cleaned) : cleaned };
        },
        isCellEmpty: ({ rowData }) => (kind === "bool" ? !isTrueText(rowData[col.key]) : !String(rowData[col.key] ?? "")),
        cellClassName: ({ rowData, columnId }) => {
          const key = columnId ?? col.key;
          const classes: string[] = [`genus-col-${colIndex}`];
          if (rowData.__prot[key]) classes.push("genus-cell-protected");
          if (rowData.__st[key] === "saving") classes.push("genus-cell-saving");
          if (rowData.__st[key] === "error") classes.push("genus-cell-error");
          if (kind === "number") classes.push("genus-cell-num");
          if (kind === "bool") classes.push("genus-cell-bool");
          const extra = rowData.__cls?.[key];
          if (extra) classes.push(extra);
          const found = rowData.__find?.[key];
          if (found) classes.push(found === "cur" ? "genus-cell-match genus-cell-match-cur" : "genus-cell-match");
          return classes.join(" ") || undefined;
        },
      };
    });
  }, [columns, rowLabel, cellCacheKey, colWidths]);

  const stickyRight = useMemo(
    () =>
      renderRowActions
        ? {
            basis: rowActionsWidth,
            minWidth: rowActionsWidth,
            grow: 0,
            shrink: 0,
            title: "",
            component: (({ rowData }: CellProps<GenusGridRow, unknown>) => {
              const source = rowByIdRef.current.get(rowData.__id);
              return <div className="flex items-center px-2">{source ? renderRowActions(source) : null}</div>;
            }) as Column<GenusGridRow, unknown, string>["component"],
          }
        : undefined,
    [renderRowActions, rowActionsWidth]
  );

  // ---- guardado ----
  const markSaved = useCallback((count: number) => {
    setSaveState("saved");
    setSavedCount(count);
    if (savedTimer.current) clearTimeout(savedTimer.current);
    savedTimer.current = setTimeout(() => setSaveState((s) => (s === "saved" ? "idle" : s)), 4000);
  }, []);

  useEffect(
    () => () => {
      if (savedTimer.current) clearTimeout(savedTimer.current);
      if (skipTimer.current) clearTimeout(skipTimer.current);
    },
    []
  );

  const runCommit = useCallback(
    (
      changes: GenusGridCellChange[],
      opts: { useLatestVersion: boolean; recordUndo: boolean; retryOf?: number; recordRedo?: boolean; keepRedo?: boolean; conflictMode?: "fail" | "skip" }
    ) => {
      setNotice(null);
      setSaveState("saving");
      // Volver a escribir una celda con rechazo permanente es corregirla: el aviso viejo deja de tener sentido.
      // Lo que quedó SIN GUARDAR por red/servidor (transitorio) para estas mismas celdas: escribir encima de eso no es un conflicto con otra persona
      // (el valor «anterior» que se ve es el propio intento fallido) y esa edición vieja queda reemplazada por la nueva (no se reintenta después de ella).
      const pendingOwn = new Map<string, { oldValue: string; newValue: string }>();
      const supersedePending = () => {
        if (opts.retryOf == null) {
          const touched = new Set(changes.map((c) => cellKey(c.rowId, c.columnKey)));
          for (const b of failedRef.current) {
            if (b.permanent) continue;
            for (const c of b.changes) if (touched.has(cellKey(c.rowId, c.columnKey))) pendingOwn.set(cellKey(c.rowId, c.columnKey), { oldValue: c.oldValue, newValue: c.newValue });
          }
          setFailed((prev) => {
            let changed = false;
            const rest: FailedBatch[] = [];
            for (const b of prev) {
              const hits = b.changes.some((c) => touched.has(cellKey(c.rowId, c.columnKey)));
              if (!hits) {
                rest.push(b);
                continue;
              }
              changed = true;
              if (b.permanent) continue;
              const keep = b.changes.filter((c) => !touched.has(cellKey(c.rowId, c.columnKey)));
              if (keep.length > 0) rest.push({ ...b, changes: keep });
            }
            return changed ? rest : prev;
          });
        }
      };
      const seq = ++overlaySeq.current;
      guardRef.current?.lock(3000);
      {
        const at = Date.now();
        for (const c of changes) recentSent.current.set(cellKey(c.rowId, c.columnKey), { value: c.newValue.trim(), at });
      }
      if (!opts.keepRedo) {
        redoStack.current = [];
        setRedoDepth(0);
      }
      setOverlay((prev) => {
        const next = { ...prev };
        for (const c of changes) next[cellKey(c.rowId, c.columnKey)] = { value: c.newValue, status: "saving", seq };
        return next;
      });
      const job = queue.current.then(async () => {
        // Recién ahora (el guardado anterior ya terminó o falló) se sabe qué quedó pendiente de estas mismas celdas.
        supersedePending();
        // Un reintento ya encolado cuyo lote fue reemplazado por una edición más nueva de esas celdas: no se envía (pisaría lo nuevo).
        if (opts.retryOf != null && !failedRef.current.some((b) => b.id === opts.retryOf)) {
          setOverlay((prev) => {
            const next = { ...prev };
            for (const c of changes) {
              const k = cellKey(c.rowId, c.columnKey);
              if (next[k]?.seq === seq) delete next[k];
            }
            return next;
          });
          return;
        }
        // Deja que el re-render del guardado anterior termine: así las versiones leídas son las confirmadas por la base.
        if (opts.useLatestVersion) await new Promise((resolve) => window.setTimeout(resolve, 80));
        // Valor esperado por celda: si otra persona cambió la celda desde que se vio (la lista ya trae su cambio), NO se
        // pisa. Las ediciones normales la dejan en rojo (conflicto); deshacer/rehacer la omite y lo avisa.
        const currentOf = (rowId: string, columnKey: string): string | null => {
          const row = rowByIdRef.current.get(rowId);
          const col = columnByKey.get(columnKey);
          return row && col ? col.getValue(row) : null;
        };
        const { ok: expectedOk, conflicts } = splitByExpected(changes, currentOf, (k) => columnByKey.get(k)?.kind ?? "text", pendingOwn.size ? new Map([...lastOwn.current, ...pendingOwn]) : lastOwn.current);
        const conflictKeys = new Set(conflicts.map((c) => cellKey(c.change.rowId, c.change.columnKey)));
        const skipMode = opts.conflictMode === "skip";
        const toSend = expectedOk.map((c0) => {
          // El servidor todavía tiene el valor previo a nuestro intento fallido: ese es el «anterior» real que se manda.
          const pend = pendingOwn.get(cellKey(c0.rowId, c0.columnKey));
          const c = pend ? { ...c0, oldValue: pend.oldValue } : c0;
          const latest = opts.useLatestVersion ? rowByIdRef.current.get(c.rowId) : undefined;
          return latest ? { ...c, rowVersion: rowVersion(latest) } : c;
        });
        if (conflicts.length > 0 && skipMode) {
          setOverlay((prev) => {
            const next = { ...prev };
            for (const k of conflictKeys) if (next[k]?.seq === seq) delete next[k];
            return next;
          });
          setNotice(`Deshacer/rehacer parcial: ${describeConflicts(conflicts)}. No se pisó el cambio ajeno.`);
        }
        // Guardado por LOTES: todas las celdas de una fila viajan juntas (comparten versión); un lote no supera CHUNK celdas.
        const chunks: GenusGridCellChange[][] = [];
        {
          const byRow = new Map<string, GenusGridCellChange[]>();
          for (const c of toSend) byRow.set(c.rowId, [...(byRow.get(c.rowId) ?? []), c]);
          let cur: GenusGridCellChange[] = [];
          for (const group of byRow.values()) {
            if (cur.length > 0 && cur.length + group.length > COMMIT_CHUNK) {
              chunks.push(cur);
              cur = [];
            }
            cur.push(...group);
          }
          if (cur.length) chunks.push(cur);
        }
        let result: GenusGridCommitResult = { ok: true };
        const failures: NonNullable<GenusGridCommitResult["failures"]> = [];
        const okChunks = new Set<GenusGridCellChange[]>();
        const conflictFailures = skipMode
          ? []
          : conflicts.map((c) => ({
              rowId: c.change.rowId,
              columnKey: c.change.columnKey,
              message: `Conflicto (409): otra persona cambió esta celda${c.current === null ? " (el registro ya no existe)" : ` (ahora dice «${c.current}»)`}. No se pisó. Recargá los datos y volvé a aplicar tu cambio.`,
              permanent: true,
            }));
        if (conflictFailures.length > 0) result = { ok: false, message: conflictFailures[0]!.message };
        failures.push(...conflictFailures);
        for (const chunk of chunks) {
          let r: GenusGridCommitResult;
          try {
            r = await onCommit(chunk);
          } catch (err) {
            // Sin conexión / error técnico: mensaje simple. El valor escrito queda en la barra roja con «Reintentar».
            r = { ok: false, message: friendlySaveError(err) };
          }
          if (r.ok) okChunks.add(chunk);
          else {
            if (result.ok) result = { ok: false, message: r.message };
            if (r.failures?.length) failures.push(...r.failures.map((f) => ({ ...f, permanent: f.permanent ?? r.permanent })));
            else failures.push(...chunk.map((c) => ({ rowId: c.rowId, columnKey: c.columnKey, message: r.message ?? "", permanent: r.permanent })));
          }
        }
        if (!result.ok) result = { ...result, failures };
        // Fallo PARCIAL (filas de Google / lotes): solo las celdas rechazadas quedan en error; las confirmadas se limpian.
        const failedKeys = new Set((result.failures ?? []).map((f) => cellKey(f.rowId, f.columnKey)));
        const failedChanges = result.ok ? [] : changes.filter((c) => failedKeys.has(cellKey(c.rowId, c.columnKey)));
        const failedSet = new Set(failedChanges.map((c) => cellKey(c.rowId, c.columnKey)));
        setOverlay((prev) => {
          const next = { ...prev };
          const now = Date.now();
          for (const c of changes) {
            const k = cellKey(c.rowId, c.columnKey);
            // Otra edición posterior de la misma celda es la dueña del valor mostrado: esta confirmación no la toca.
            if (next[k] && next[k]!.seq !== seq) continue;
            if (failedSet.has(k)) {
              // El valor mostrado vuelve al anterior; la celda queda marcada en rojo hasta reintentar/descartar.
              // Rechazo permanente: vuelve el valor anterior. Falla de red/servidor (se reintenta solo): lo escrito SIGUE VISIBLE (en rojo, «sin guardar»).
              const perm = (result.failures ?? []).find((f) => cellKey(f.rowId, f.columnKey) === k)?.permanent ?? result.permanent ?? false;
              next[k] = { value: perm ? c.oldValue : c.newValue, status: "error", seq };
            } else next[k] = { value: c.newValue, status: "held", at: now };
          }
          return next;
        });
        const savedChanges = result.ok ? toSend : toSend.filter((c) => !failedSet.has(cellKey(c.rowId, c.columnKey)));
        if (savedChanges.length > 0) {
          if (opts.retryOf != null && result.ok) setFailed((prev) => prev.filter((b) => b.id !== opts.retryOf));
          for (const c of savedChanges) lastOwn.current.set(cellKey(c.rowId, c.columnKey), { oldValue: c.oldValue, newValue: c.newValue });
          if (lastOwn.current.size > 5000) lastOwn.current.clear();
          // Deshacer espera lo que la hoja MUESTRA tras guardar (el servidor puede normalizar el valor).
          if (opts.recordUndo || opts.recordRedo) await new Promise((resolve) => window.setTimeout(resolve, 120));
          const reversed = reverseForUndo(savedChanges, currentOf);
          if (opts.recordUndo) {
            undoStack.current.push(reversed);
            undoStack.current = undoStack.current.slice(-50);
            setUndoDepth(undoStack.current.length);
          }
          if (opts.recordRedo) {
            redoStack.current.push(reversed);
            setRedoDepth(redoStack.current.length);
          }
          markSaved(savedChanges.length);
        } else if (result.ok) setSaveState("idle");
        if (!result.ok) {
          // Detalle por celda rechazada: primero los motivos propios, al final las celdas arrastradas por otra rechazada del mismo lote.
          const msgByCell = new Map((result.failures ?? []).map((f) => [cellKey(f.rowId, f.columnKey), f.message] as const));
          const details = failedChanges
            .map((c) => ({ label: `${c.rowLabel} · ${c.columnTitle}`, message: friendlySaveError({ message: msgByCell.get(cellKey(c.rowId, c.columnKey)) ?? result.message ?? "" }, "No se pudo guardar.") }))
            .sort((a, b) => Number(COLLATERAL_RE.test(a.message)) - Number(COLLATERAL_RE.test(b.message)));
          const message = details.find((d) => !COLLATERAL_RE.test(d.message))?.message ?? friendlySaveError({ message: result.failures?.[0]?.message ?? result.message ?? "" }, "No se pudo guardar.");
          setSaveState("error");
          // Permanente = TODAS las celdas rechazadas por motivo propio lo son (las arrastradas por otra del mismo lote no cuentan).
          const permByCell = new Map((result.failures ?? []).map((f) => [cellKey(f.rowId, f.columnKey), f.permanent ?? result.permanent ?? false] as const));
          const own = failedChanges.filter((c) => !COLLATERAL_RE.test(msgByCell.get(cellKey(c.rowId, c.columnKey)) ?? result.message ?? ""));
          const permanent = (own.length > 0 ? own : failedChanges).every((c) => permByCell.get(cellKey(c.rowId, c.columnKey)) ?? result.permanent ?? false);
          setFailed((prev) => {
            const id = opts.retryOf ?? ++batchSeq.current;
            const entry = { id, changes: failedChanges, message, permanent: permanent || undefined, details: details.length > 1 ? details.slice(0, 200) : undefined };
            return prev.some((b) => b.id === id) ? prev.map((b) => (b.id === id ? entry : b)) : [...prev, entry];
          });
        }
      });
      queue.current = job.catch(() => undefined);
      void job.finally(() => guardRef.current?.lock(3000));
      return job;
    },
    [onCommit, rowVersion, markSaved, columnByKey]
  );

  const discardFailed = useCallback((batch: FailedBatch) => {
    setOverlay((prev) => {
      const next = { ...prev };
      for (const c of batch.changes) delete next[cellKey(c.rowId, c.columnKey)];
      return next;
    });
    setFailed((prev) => {
      const rest = prev.filter((b) => b.id !== batch.id);
      if (rest.length === 0) setSaveState("idle");
      return rest;
    });
  }, []);

  const retryFailed = useCallback(
    (batch: FailedBatch) => void runCommit(batch.changes, { useLatestVersion: true, recordUndo: true, retryOf: batch.id }),
    [runCommit]
  );

  // Cola persistente: los cambios fallidos sobreviven a una recarga y se reintentan solos al volver la conexión.
  useEffect(() => {
    if (!queueKey) return;
    try {
      // Solo se conserva lo transitorio: un rechazo permanente (validación, protegida…) volvería a aparecer sin poder resolverse.
      const keep = failed.filter((b) => !b.permanent);
      if (keep.length === 0) window.localStorage.removeItem(queueKey);
      else window.localStorage.setItem(queueKey, JSON.stringify(keep));
    } catch {
      /* sin almacenamiento local */
    }
  }, [failed, queueKey]);
  useEffect(() => {
    if (!queueKey) return;
    const onOnline = () => failedRef.current.filter((b) => !b.permanent).forEach((b) => void runCommit(b.changes, { useLatestVersion: true, recordUndo: true, retryOf: b.id }));
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (failedRef.current.some((b) => !b.permanent)) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    // Reintento automático cada 6 s de lo que falló por red/servidor; una sola tanda a la vez (nunca duplica un guardado en curso).
    let busy = false;
    const timer = window.setInterval(() => {
      const next = failedRef.current.find((b) => !b.permanent);
      if (!next || busy) return;
      busy = true;
      void runCommit(next.changes, { useLatestVersion: true, recordUndo: false, retryOf: next.id }).finally(() => {
        busy = false;
      });
    }, 6000);
    window.addEventListener("online", onOnline);
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, [queueKey, runCommit]);

  const undoLast = useCallback(() => {
    const batch = undoStack.current.pop();
    setUndoDepth(undoStack.current.length);
    if (batch) void runCommit(batch, { useLatestVersion: true, recordUndo: false, recordRedo: true, keepRedo: true, conflictMode: "skip" });
  }, [runCommit]);

  const redoLast = useCallback(() => {
    const batch = redoStack.current.pop();
    setRedoDepth(redoStack.current.length);
    if (batch) void runCommit(batch, { useLatestVersion: true, recordUndo: true, keepRedo: true, conflictMode: "skip" });
  }, [runCommit]);

  // ---- filas en blanco: borradores guardados en PostgreSQL (si hay `remote`); se crean recién cuando están completas ----
  const draftRemote = useDraftRemote({
    remote: draftRows?.remote,
    setDrafts,
    draftsRef,
    hasRealRow: (id) => rowByIdRef.current.has(id),
    makeId: makeDraftId,
    minBlank,
    notify: (m) => setNotice(m),
    onSettledElsewhere: () => onReload?.(),
  });
  const submitDraft = useCallback(
    async (id: string) => {
      if (!draftRows) return;
      const d = draftsRef.current.find((x) => x.id === id);
      if (!d || d.status === "saving") return;
      if (missingRequired(d, draftRows.requiredKeys).length > 0) return;
      const invalid = draftRows.validate?.(d.values) ?? null;
      const patch = (p: Partial<DraftRow>) => setDrafts((prev) => prev.map((x) => (x.id === id ? { ...x, ...p } : x)));
      if (invalid) {
        patch({ status: "error", error: invalid, permanent: true });
        setNotice(`Fila nueva no creada — ${invalid}`);
        return;
      }
      patch({ status: "saving", error: undefined, permanent: undefined });
      setSaveState("saving");
      const remote = draftRows.remote;
      const done = (message: string | null) => {
        setDrafts((prev) => topUpDrafts(prev.filter((x) => x.id !== id), minBlank, makeDraftId));
        setSaveState("saved");
        setSavedCount((n) => n + 1);
        setNotice(message);
        onReload?.();
      };
      const fail = (message: string, permanent?: boolean) => {
        patch({ status: "error", error: message, permanent });
        setSaveState("error");
        setNotice(`Fila nueva no creada — ${message}. Lo escrito se conserva: corregí la fila o tocá una celda para reintentar.`);
      };
      let values = d.values;
      if (remote) {
        // 1) El borrador tiene que estar guardado en el servidor; 2) una sola sesión lo reserva (el resto recibe «en curso»).
        const out = await draftRemote.flush();
        if (out.failed.has(id)) return fail("no se pudo guardar el borrador en el servidor (sin conexión). Se reintenta solo");
        if (out.settled.has(id)) return done("Esa fila ya fue confirmada o eliminada desde otra sesión.");
        if (rowByIdRef.current.has(id)) {
          await remote.finish(id).catch(() => undefined);
          return done(null);
        }
        let claim = await remote.claim(id).catch((e: unknown) => ({ ok: false as const, code: "NET" as const, message: friendlySaveError(e, "No se pudo reservar el borrador.") }));
        if (!claim.ok && claim.code === "NOT_FOUND") {
          await draftRemote.flush();
          claim = await remote.claim(id).catch((e: unknown) => ({ ok: false as const, code: "NET" as const, message: friendlySaveError(e, "No se pudo reservar el borrador.") }));
        }
        if (!claim.ok) {
          if (claim.code === "ALREADY_CONFIRMED" || claim.code === "DELETED") return done("Esa fila ya fue confirmada o eliminada desde otra sesión: no se duplicó.");
          patch({ status: "editing", error: undefined });
          setSaveState("idle");
          setNotice(claim.code === "IN_PROGRESS" ? "Otra sesión (o un doble clic) ya está confirmando esta fila: no se duplica." : claim.message);
          return;
        }
        values = claim.values; // los valores vigentes del servidor mandan
      }
      let res: { ok: boolean; message?: string; permanent?: boolean };
      try {
        res = await draftRows.onCreate(d.id, values);
      } catch (e) {
        res = { ok: false, message: friendlySaveError(e, "No se pudo crear la fila.") };
      }
      if (res.ok) {
        if (remote) {
          let finished = false;
          for (let i = 0; i < 3 && !finished; i += 1) finished = await remote.finish(id).then(() => true, () => false);
        }
        done(res.message ?? null);
      } else {
        if (remote) await remote.release(id).catch(() => undefined);
        fail(res.message ?? "No se pudo crear la fila.", res.permanent);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- draftRemote.flush es estable
    [draftRows, minBlank, onReload, draftRemote.flush]
  );
  const scheduleDraftSubmit = useCallback(
    (id: string) => {
      const old = draftTimers.current.get(id);
      if (old) clearTimeout(old);
      // Pequeña espera: el usuario suele seguir escribiendo las celdas de la misma fila (ubicación, observaciones…).
      draftTimers.current.set(id, setTimeout(() => void submitDraft(id), 1200));
      draftRemote.touch();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- draftRemote.touch es estable
    [submitDraft, draftRemote.touch]
  );
  useLayoutEffect(() => {
    applyDraftDiffsRef.current = (diffs) => {
      const touched = new Set<string>();
      setDrafts((prev) =>
        topUpDrafts(
          prev.map((d) => {
            const mine = diffs.filter((x) => x.rowId === `${DRAFT_PREFIX}${d.id}`);
            if (mine.length === 0) return d;
            touched.add(d.id);
            const values = { ...d.values };
            for (const x of mine) values[x.columnKey] = x.newValue;
            return { ...d, values, status: d.status === "saving" ? d.status : "editing", error: undefined };
          }),
          minBlank,
          makeDraftId
        )
      );
      // setDrafts es asíncrono: los ids tocados se calculan a partir de los diffs.
      for (const x of diffs) touched.add(x.rowId.slice(DRAFT_PREFIX.length));
      touched.forEach((id) => scheduleDraftSubmit(id));
    };
  }, [minBlank, scheduleDraftSubmit]);
  // Conserva en el navegador lo escrito en filas todavía no creadas (corte de conexión, recarga).
  useEffect(() => {
    if (!draftRows) return;
    try {
      const raw = serializeDrafts(drafts, draftRows.remote ? needsLocalCopy : undefined);
      if (raw === "[]") window.localStorage.removeItem(draftRows.storageKey);
      else window.localStorage.setItem(draftRows.storageKey, raw);
    } catch {
      /* sin almacenamiento local */
    }
  }, [drafts, draftRows]);
  // Al volver la conexión se reintentan las filas completas que habían fallado.
  useEffect(() => {
    if (!draftRows) return;
    const onOnline = () => draftsRef.current.filter((d) => d.status === "error").forEach((d) => void submitDraft(d.id));
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [draftRows, submitDraft]);
  useEffect(() => {
    const timers = draftTimers.current;
    return () => timers.forEach((t) => clearTimeout(t));
  }, []);

  // ---- cambios (edición, pegado, suprimir, relleno): validación + decisión de cómo guardarlos ----
  const processDiffs = useCallback(
    (allDiffs: CellDiff[], skipped: PreviewState["skipped"], extraNotes: string[] = [], autoReason?: string) => {
      // Las filas en blanco del final son locales: se actualizan aparte y se crean recién al estar completas.
      const draftDiffs = allDiffs.filter((d) => isDraftRowId(d.rowId));
      const diffs = draftDiffs.length ? allDiffs.filter((d) => !isDraftRowId(d.rowId)) : allDiffs;
      if (draftDiffs.length) applyDraftDiffsRef.current(draftDiffs);
      if (diffs.length === 0 && skipped.length === 0 && extraNotes.length === 0) return;

      const changes: GenusGridCellChange[] = [];
      const invalid: PreviewState["invalid"] = [];
      let notCleared = 0;
      for (const d of diffs) {
        const source = rowByIdRef.current.get(d.rowId);
        const col = columnByKey.get(d.columnKey);
        if (!source || !col) continue;
        // Vaciar (Backspace/Delete) funciona en TODAS las columnas: las calculadas quedan en blanco como corrección persistente
        // y las que mueven stock se corrigen con ajuste automático auditado. Solo el RELLENO arrastrando omite esas columnas.
        const change: GenusGridCellChange = {
          rowId: d.rowId,
          columnKey: d.columnKey,
          columnTitle: col.title,
          rowLabel: rowLabel(source),
          oldValue: d.oldValue,
          newValue: d.newValue,
          rowVersion: rowVersion(source),
        };
        const problem = col.validate?.(d.newValue, source) ?? null;
        if (problem) invalid.push({ change, message: problem });
        else changes.push(change);
      }

      const total = changes.length + invalid.length;
      if (total === 0 && skipped.length === 0 && extraNotes.length === 0 && notCleared === 0) return;

      // ---- MODO PLANILLA: como Excel — se guarda directo; solo lo que mueve stock pide motivo ----
      if (sheet) {
        // Autocompletar arrastrando: lo que mueve existencias reales (Kg lote) se confirma TODO JUNTO, sin pedir un motivo
        // por celda: el motivo queda automático en la auditoría del ajuste (usuario, fecha, valor anterior y nuevo).
        const plan = planSheetAction(changes, {
          isStockFill: (c) => Boolean(columnByKey.get(c.columnKey)?.fillWithReason),
          needsReason: (c) => Boolean(reasonRequired?.([c])),
          isSensitive: (c) => confirmSensitive && Boolean(columnByKey.get(c.columnKey)?.sensitive),
          autoReason,
        });
        if (plan.mode === "direct") {
          if (plan.changes.length > 0) void runCommit(plan.changes, { useLatestVersion: true, recordUndo: true });
        } else {
          const { moving, plain, stockFill: fillStock, sensitiveHit } = plan;
          const prompt = moving.length > 0 ? (reasonRequired?.(moving) ?? null) : null;
          if (reasonInline && prompt && moving.length === 1 && plain.length === 0 && fillStock.length === 0 && !sensitiveHit) {
            setInlineText("");
            setInlineReason({ changes: moving, prompt });
          } else {
            // UNA acción = UNA confirmación = UN lote = UN Deshacer (ver sheet-action.ts).
            const extra = plain.length > 0 ? ` Las otras ${plain.length} celda${plain.length === 1 ? "" : "s"} de la misma acción se guardan juntas, en un solo paso.` : "";
            setReasonText("");
            setPreview({
              changes: plan.changes,
              invalid: [],
              skipped: [],
              reasonPrompt: prompt,
              reasonOnly: prompt ? plan.reasonKeys : undefined,
              stockNote: fillStock.length > 0
                ? `Este autocompletado modifica EXISTENCIAS REALES de ${fillStock.length} lote${fillStock.length === 1 ? "" : "s"}. Queda registrado en el libro mayor y en la auditoría (usuario, fecha, valor anterior y nuevo). Se puede deshacer con Ctrl+Z / Deshacer.${extra}`
                : undefined,
              notes: fillStock.length === 0 && plain.length > 0 && (moving.length > 0 || sensitiveHit) ? [extra.trim()] : undefined,
            });
          }
        }
        const notes = [...extraNotes];
        if (notCleared > 0) notes.push(`${notCleared} celda${notCleared === 1 ? "" : "s"} no se vacía${notCleared === 1 ? "" : "n"} (columna calculada o que mueve stock)`);
        if (invalid.length > 0) {
          const first = invalid
            .slice(0, 2)
            .map(({ change, message }) => `${change.columnTitle} “${change.newValue}”: ${message}`)
            .join(" · ");
          notes.push(`No se guardó${invalid.length > 1 ? ` ${invalid.length} valores` : ""} — ${first}${invalid.length > 2 ? ` · y ${invalid.length - 2} más` : ""}`);
        }
        if (skipped.length > 0) {
          notes.push(`${skipped.length} celda${skipped.length === 1 ? "" : "s"} protegida${skipped.length === 1 ? "" : "s"} sin modificar (${skipped[0]!.reason})`);
        }
        if (notes.length > 0) setNotice(notes.join(" · "));
        return;
      }

      const touchesSensitive = changes.some((c) => columnByKey.get(c.columnKey)?.sensitive);
      const bulkDelete = changes.filter((c) => c.newValue === "" && c.oldValue !== "").length > 1;
      const reasonPrompt = changes.length > 0 ? (reasonRequired?.(changes) ?? null) : null;
      const needsPreview =
        Boolean(reasonPrompt) ||
        skipped.length > 0 || invalid.length > 1 || (invalid.length > 0 && changes.length > 0) ||
        changes.length > previewThreshold || bulkDelete || touchesSensitive;

      if (!needsPreview) {
        if (invalid.length === 1) {
          setNotice(`No se guardó: ${invalid[0]!.change.columnTitle} · ${invalid[0]!.message}`);
          return;
        }
        void runCommit(changes, { useLatestVersion: true, recordUndo: true });
        if (extraNotes.length > 0) setNotice(extraNotes.join(" · "));
        return;
      }
      // Una sola celda que solo necesita motivo: se pide en la misma planilla (Enter guarda, Escape cancela).
      if (reasonInline && reasonPrompt && changes.length === 1 && invalid.length === 0 && skipped.length === 0 && !bulkDelete && !touchesSensitive) {
        setInlineText("");
        setInlineReason({ changes, prompt: reasonPrompt });
        return;
      }
      setReasonText("");
      setPreview({ changes, invalid, skipped, reasonPrompt, notes: extraNotes.length ? extraNotes : undefined });
    },
    [columnByKey, rowLabel, rowVersion, runCommit, reasonRequired, reasonInline, previewThreshold, sheet, confirmSensitive]
  );

  const handleChange = useCallback(
    (next: GenusGridRow[]) => {
      const nowMs = Date.now();
      const diffs = diffGridRows(gridRowsRef.current, next, columnKeys).filter((d) => {
        const sent = recentSent.current.get(cellKey(d.rowId, d.columnKey));
        return !(sent && sent.value === d.newValue.trim() && nowMs - sent.at < 2000);
      });
      const skipped = flushSkips();
      setFillChip(null);
      processDiffs(diffs, skipped);
    },
    [columnKeys, flushSkips, processDiffs]
  );

  // ---- celda → información para planificar un lote (pegar / cortar / rellenar / borrar un rango) ----
  const cellInfoAt = useCallback(
    (r: number, c: number): BatchCell | null => {
      const row = gridRowsRef.current[r];
      const key = columnKeys[c];
      const col = key ? columnByKey.get(key) : undefined;
      if (!row || !key || !col) return null;
      const source = rowByIdRef.current.get(row.__id);
      const kind = col.kind ?? "text";
      const raw = String(row[key] ?? "");
      return {
        rowId: row.__id,
        rowLabel: source ? rowLabel(source) : isDraftRowId(row.__id) ? "Fila nueva" : row.__id,
        columnKey: key,
        columnTitle: col.title,
        kind,
        current: kind === "bool" ? (isTrueText(raw) ? "TRUE" : "FALSE") : raw,
        protectedReason: row.__prot[key] ?? null,
        noFill: col.noFill && !col.fillWithReason ? col.noFill : null,
      };
    },
    [columnKeys, columnByKey, rowLabel]
  );

  // ---- relleno arrastrando (controlador de la esquina de la selección) ----
  const applyFill = useCallback(
    (plan: FillPlan, forceMode?: FillMode) => {
      const rowsNow = gridRowsRef.current;
      const { source } = plan;
      const srcColKeys = columnKeys.slice(source.min.col, source.max.col + 1);
      const rowsSrc = rowsNow.slice(source.min.row, source.max.row + 1);
      if (rowsSrc.length === 0 || srcColKeys.length === 0) return;
      const sourceIds = rowsSrc.map((r) => r.__id);
      const candidates: Array<{ row: number; col: number; value: string }> = [];
      let usedMode: FillMode = "copy";
      const kindOf = (key: string): "text" | "number" | "date" => { const k = columnByKey.get(key)?.kind ?? "text"; return k === "bool" ? "text" : k; };
      if (plan.axis === "v") {
        const count = plan.target.max.row - plan.target.min.row + 1;
        srcColKeys.forEach((key, i) => {
          const srcVals = rowsSrc.map((r) => String(r[key] ?? ""));
          const base = defaultFillMode(srcVals, kindOf(key));
          const mode: FillMode = forceMode ?? (plan.invert ? (base === "series" ? "copy" : "series") : base);
          if (mode === "series") usedMode = "series";
          const vals = fillValues(srcVals, count, plan.direction, mode, kindOf(key));
          vals.forEach((value, k) => {
            const row = plan.direction === 1 ? source.max.row + 1 + k : source.min.row - 1 - k;
            candidates.push({ row, col: source.min.col + i, value });
          });
        });
      } else {
        const count = plan.target.max.col - plan.target.min.col + 1;
        const kinds = new Set(srcColKeys.map(kindOf));
        const kind = kinds.size === 1 ? [...kinds][0]! : "text";
        rowsSrc.forEach((r, i) => {
          const srcVals = srcColKeys.map((key) => String(r[key] ?? ""));
          const base = defaultFillMode(srcVals, kind);
          const mode: FillMode = forceMode ?? (plan.invert ? (base === "series" ? "copy" : "series") : base);
          if (mode === "series") usedMode = "series";
          const vals = fillValues(srcVals, count, plan.direction, mode, kind);
          vals.forEach((value, k) => {
            const colIdx = plan.direction === 1 ? source.max.col + 1 + k : source.min.col - 1 - k;
            if (columnKeys[colIdx]) candidates.push({ row: source.min.row + i, col: colIdx, value });
          });
        });
      }
      // Lo que mueve stock con motivo propio no se rellena arrastrando (se edita la celda con su motivo).
      let stockOmitted = 0;
      const writes = candidates.filter((cand) => {
        const info = cellInfoAt(cand.row, cand.col);
        if (!info || info.protectedReason || info.current.trim() === cand.value.trim()) return true; // lo resuelve planBatch
        const col = columnByKey.get(info.columnKey);
        const probe: GenusGridCellChange = { rowId: info.rowId, columnKey: info.columnKey, columnTitle: info.columnTitle, rowLabel: info.rowLabel, oldValue: info.current, newValue: cand.value, rowVersion: "" };
        if (!info.noFill && reasonRequired?.([probe]) && !col?.fillWithReason) {
          stockOmitted += 1;
          return false;
        }
        return true;
      });
      const batch = planBatch(writes, cellInfoAt, { coerce: false, skipNoFill: true });
      const rowsTouched = new Set(candidates.map((c) => c.row)).size;
      const notes: string[] = [];
      const omittedNote = describeOmitted(batch.omitted);
      if (omittedNote) notes.push(omittedNote);
      if (stockOmitted > 0) notes.push(`${stockOmitted} celda${stockOmitted === 1 ? "" : "s"} omitida${stockOmitted === 1 ? "" : "s"}: mueve${stockOmitted === 1 ? "" : "n"} stock (se edita con su motivo)`);
      processDiffs(batch.diffs, batch.skipped, notes, FILL_AUTO_REASON);
      const diffs = batch.diffs;
      setFillChip({
        plan,
        mode: usedMode,
        sourceIds,
        note: `${diffs.length} celda${diffs.length === 1 ? "" : "s"} en ${rowsTouched} fila${rowsTouched === 1 ? "" : "s"} visible${rowsTouched === 1 ? "" : "s"}`,
      });
    },
    [columnKeys, columnByKey, processDiffs, reasonRequired, cellInfoAt]
  );

  // ---- eliminar filas (modo planilla): sin motivo ni confirmación, con Deshacer ----
  const deleteSelectedRows = useCallback(async () => {
    if (!rowDelete && !draftRows) return;
    const sel = selectionRef.current ?? lastRangeRef.current;
    if (!sel) return;
    const rowsNow = gridRowsRef.current;
    const selectedIds = rowsNow.slice(sel.min.row, sel.max.row + 1).map((r) => r.__id);
    // Filas en blanco / borradores seleccionados: se borran a mano (individual o varias). Las guardadas en el servidor se eliminan allá (borrado lógico).
    const draftIds = new Set(selectedIds.filter((id) => isDraftRowId(id)).map((id) => id.slice(DRAFT_PREFIX.length)));
    let draftsRemoved = 0;
    if (draftIds.size > 0 && draftRows) {
      const remote = draftRows.remote;
      const gone: string[] = [];
      let remoteFailed = 0;
      for (const d of draftsRef.current.filter((x) => draftIds.has(x.id))) {
        if (remote && d.version !== undefined) {
          try {
            await remote.remove(d.id);
          } catch {
            remoteFailed += 1;
            continue;
          }
        }
        gone.push(d.id);
      }
      if (gone.length) {
        const goneSet = new Set(gone);
        setDrafts((prev) => topUpDrafts(prev.filter((x) => !goneSet.has(x.id)), minBlank, makeDraftId));
        draftsRemoved = gone.length;
      }
      if (remoteFailed) setNotice(`No se pudieron eliminar ${remoteFailed} fila${remoteFailed === 1 ? "" : "s"} nueva${remoteFailed === 1 ? "" : "s"} (sin conexión). Se conservan: reintentá.`);
    }
    const ids = rowDelete ? selectedIds.filter((id) => !isDraftRowId(id)) : [];
    const ok: string[] = [];
    const blocked: string[] = [];
    for (const id of ids) {
      const why = rowDelete!.check(id);
      if (why) blocked.push(`${rowLabel(rowByIdRef.current.get(id)!)}: ${why}`);
      else ok.push(id);
    }
    if (ok.length === 0) {
      if (draftsRemoved > 0) {
        setNotice(`${draftsRemoved} fila${draftsRemoved === 1 ? "" : "s"} nueva${draftsRemoved === 1 ? "" : "s"} eliminada${draftsRemoved === 1 ? "" : "s"}.`);
        setSaveState("saved");
      } else if (blocked.length) setNotice(`No se eliminó nada — ${blocked.slice(0, 2).join(" · ")}`);
      return;
    }
    setNotice(null);
    setSaveState("saving");
    try {
      const res = await rowDelete!.onDelete(ok);
      setSaveState(res.ok ? "saved" : "error");
      if (res.ok) markSaved(ok.length);
      setRowDeleteResult({ message: res.message + (blocked.length ? ` · ${blocked.length} no se pudieron eliminar (${blocked[0]})` : ""), undo: res.undo });
    } catch (err) {
      setSaveState("error");
      setNotice(friendlySaveError(err, "No se pudo eliminar."));
    }
  }, [rowDelete, draftRows, rowLabel, markSaved, minBlank]);

  // Al cerrar la revisión de cambios (guardar o cancelar) la selección vuelve a donde estaba: el clic sobre el diálogo le
  // quita el foco a la grilla (el motor suelta la celda activa), y quien pegó/rellenó/borró sigue trabajando desde ahí.
  const hadPreviewRef = useRef(false);
  useEffect(() => {
    if (preview) {
      hadPreviewRef.current = true;
      return;
    }
    if (!hadPreviewRef.current) return;
    hadPreviewRef.current = false;
    const r = lastRangeRef.current;
    if (!r) return;
    const release = () => {
      // El foco que devuelve el diálogo a un botón impediría las teclas de la grilla (solo atiende con el foco en la página).
      const ae = document.activeElement;
      if (ae instanceof HTMLElement && ae.tagName === "BUTTON" && !ae.closest('[role="dialog"]')) ae.blur();
    };
    const t = window.setTimeout(() => {
      const g = gridRef.current;
      if (!g) return;
      release();
      if (r.min.row === r.max.row && r.min.col === r.max.col) g.setActiveCell(r.min);
      else g.setSelection({ min: r.min, max: r.max });
    }, 60);
    // Radix devuelve el foco al terminar la animación de cierre: se suelta otra vez después.
    const t2 = window.setTimeout(release, 400);
    return () => {
      window.clearTimeout(t);
      window.clearTimeout(t2);
    };
  }, [preview]);

  const MIN_INLINE_REASON = 8;
  const applyInlineReason = (text: string) => {
    if (!inlineReason) return;
    const reason = text.trim();
    if (reason.length < MIN_INLINE_REASON) {
      setNotice(`Escribí el motivo (mín. ${MIN_INLINE_REASON} caracteres) o elegí uno de la lista.`);
      return;
    }
    const toApply = inlineReason.changes.map((c) => ({ ...c, reason }));
    setInlineReason(null);
    setNotice(null);
    void runCommit(toApply, { useLatestVersion: true, recordUndo: true });
  };
  const cancelInlineReason = () => {
    setInlineReason(null);
    setNotice("Cambio cancelado: no se guardó nada.");
  };

  const applyPreview = () => {
    if (!preview) return;
    const toApply = preview.reasonPrompt
      ? preview.changes.map((c) => (!preview.reasonOnly || preview.reasonOnly.has(`${c.rowId}|${c.columnKey}`) ? { ...c, reason: reasonText.trim() } : c))
      : preview.changes;
    setPreview(null);
    if (toApply.length) void runCommit(toApply, { useLatestVersion: true, recordUndo: true });
  };

  // ---- Tab / Shift+Tab: saltan a la siguiente celda EDITABLE (como en una planilla con celdas bloqueadas) ----
  const tabDir = useRef<0 | 1 | -1>(0);
  const onActiveCellChange = useCallback(
    ({ cell }: { cell: { col: number; row: number } | null }) => {
      const dir = tabDir.current;
      tabDir.current = 0;
      if (!dir || !cell) return;
      const rowsNow = gridRowsRef.current;
      const isProtected = (r: number, c: number) => {
        const key = columnKeys[c];
        const row = rowsNow[r];
        return !row || !key || Boolean(row.__prot[key]);
      };
      if (!isProtected(cell.row, cell.col)) return;
      let r = cell.row;
      let c = cell.col;
      for (let i = 0; i < rowsNow.length * columnKeys.length; i++) {
        c += dir;
        if (c >= columnKeys.length) {
          c = 0;
          r += 1;
        } else if (c < 0) {
          c = columnKeys.length - 1;
          r -= 1;
        }
        if (r < 0 || r >= rowsNow.length) return;
        if (!isProtected(r, c)) {
          gridRef.current?.setActiveCell({ col: c, row: r });
          return;
        }
      }
    },
    [columnKeys]
  );

  // ---- filas como en Excel: insertar en blanco y mover (el orden queda guardado en el servidor) ----
  const rowOpBusy = useRef(false);
  const runRowOp = useCallback(
    async (kind: "above" | "below" | "up" | "down") => {
      if (!rowOps || rowOpBusy.current) return;
      if (isViewActive(view)) {
        setNotice("Quitá el orden o los filtros de la vista para insertar o mover filas (el orden de la hoja no es el que ves).");
        return;
      }
      // Al tocar un botón de la barra el motor suelta la selección: se usa la última (como hace el resto de la barra).
      const sel = selectionRef.current ?? lastRangeRef.current;
      if (!sel) return;
      const list = gridRowsRef.current;
      const real = (i: number) => (i >= 0 && i < list.length && !isDraftRowId(list[i].__id) ? list[i].__id : null);
      let first = sel.min.row;
      let last = sel.max.row;
      while (first <= last && !real(first)) first += 1;
      while (last >= first && !real(last)) last -= 1;
      if (first > last) {
        setNotice("Elegí una fila ya cargada.");
        return;
      }
      rowOpBusy.current = true;
      setNotice(null);
      setSaveState("saving");
      guardRef.current?.lock(3000);
      const col = activeRef.current?.col ?? sel.min.col;
      try {
        let res: { ok: boolean; message?: string };
        let target = first;
        let targetEnd = last;
        if (kind === "above" || kind === "below") {
          const beforeIdx = kind === "above" ? first : last + 1;
          res = await rowOps.onInsert(real(beforeIdx));
          target = beforeIdx;
          targetEnd = beforeIdx;
        } else if (kind === "up") {
          const neighbor = real(first - 1);
          if (!neighbor) { setSaveState("idle"); return; }
          res = await rowOps.onMove(neighbor, real(last + 1));
          target = first - 1;
          targetEnd = last - 1;
        } else {
          const neighbor = real(last + 1);
          if (!neighbor) { setSaveState("idle"); return; }
          res = await rowOps.onMove(neighbor, real(first));
          target = first + 1;
          targetEnd = last + 1;
        }
        setSaveState(res.ok ? "saved" : "error");
        if (!res.ok) setNotice(res.message ?? "No se pudo mover la fila.");
        else {
          markSaved(1);
          guardRef.current?.lock(3000);
          // La selección sigue a las filas movidas / a la fila nueva (la lista ya se recargó).
          window.requestAnimationFrame(() => gridRef.current?.setSelection({ min: { col, row: target }, max: { col, row: targetEnd } }));
        }
      } catch (err) {
        setSaveState("error");
        setNotice(friendlySaveError(err, "No se pudo completar la operación de filas."));
      } finally {
        rowOpBusy.current = false;
      }
    },
    [rowOps, markSaved, view]
  );
  const runRowOpRef = useRef(runRowOp);
  useEffect(() => {
    runRowOpRef.current = runRowOp;
  }, [runRowOp]);
  useEffect(() => {
    if (!sheet || !rowOps) return;
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
      const active = document.activeElement;
      const root = active?.closest(`[data-testid="${testId}"]`) ?? null;
      if (!root && active !== document.body) return;
      if (rowOps.enabled === false) return;
      e.preventDefault();
      e.stopPropagation();
      void runRowOpRef.current(e.key === "ArrowUp" ? "up" : "down");
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [sheet, rowOps, testId]);

  const onKeyDownCapture = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Tab") tabDir.current = event.shiftKey ? -1 : 1;
  };

  // ---- teclado y mouse «como Google Sheets» (edición directa, navegación y selección) ----
  // El motor deja el foco en <body> mientras hay una celda seleccionada, así que las teclas se interceptan en el documento
  // (fase de captura, antes que el motor) y SOLO cuando esta grilla tiene una celda activa y el foco no está en otro campo.
  const pointerKind = useRef<string>("mouse");
  useEffect(() => {
    const isEditingNow = () => {
      const el = document.activeElement;
      return !!el && el.tagName === "INPUT" && el.classList.contains("dsg-input") && !!rootRef.current?.contains(el);
    };
    const isProtectedAt = (row: number, col: number) => {
      const key = columnKeys[col];
      const r = gridRowsRef.current[row];
      return !r || !key || Boolean(r.__prot[key]);
    };
    const holdForEdit = (cell: { row: number; col: number }, mode: "type" | "edit") => {
      if (columns[cell.col]?.kind === "bool" || isProtectedAt(cell.row, cell.col)) return;
      editTrigger.mode = mode;
      editTrigger.at = Date.now();
      if (isEditingNow()) editGuard.confirm(cell);
      else editGuard.begin(cell, Date.now());
      setHeldRows((h) => h ?? gridRowsRef.current);
      // Si el motor no abre la edición (tecla sin efecto), la sesión se suelta sola.
      window.setTimeout(() => {
        const cur = editGuard.editingCell;
        if (editGuard.current !== "pending") return;
        if (isEditingNow() && cur) editGuard.confirm(cur);
        else if (editGuard.expire(Date.now())) setHeldRows(null);
      }, PENDING_GRACE_MS + 40);
    };
    /** Reenvía al motor una tecla sintética (F2 / Enter / Escape) y espera a que React termine de aplicarla. */
    const sendToEngine = (key: "F2" | "Enter" | "Escape") => {
      syntheticKey.current = true;
      try {
        flushSync(() => {
          document.dispatchEvent(new KeyboardEvent("keydown", { key, code: key, bubbles: true, cancelable: true }));
        });
      } finally {
        syntheticKey.current = false;
      }
    };
    const scrollIntoView = (cell: { row: number; col: number }) => {
      const sc = rootRef.current?.querySelector<HTMLElement>(".dsg-container");
      if (!sc) return;
      const top = cell.row * rowHeight;
      const bottom = top + rowHeight * 2; // + fila de encabezado fija
      if (top < sc.scrollTop) sc.scrollTop = top;
      else if (bottom > sc.scrollTop + sc.clientHeight) sc.scrollTop = bottom - sc.clientHeight;
    };

    let clickEditPending = false;
    const settleClickEdit = () => {
      if (!clickEditPending) return;
      clickEditPending = false;
      if (isEditingNow()) sendToEngine("Escape");
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (syntheticKey.current) return;
      settleClickEdit();
      const active = activeRef.current;
      if (!active) return;
      const target = event.target as HTMLElement | null;
      const neutral = !target || target === document.body || target === document.documentElement;
      const fromGridInput = !!target && target.classList?.contains("dsg-input") && !!rootRef.current?.contains(target);
      if (!neutral && !fromGridInput) return; // otro campo, botón o diálogo: no es de la grilla
      const editing = isEditingNow();
      const sel = selectionRef.current;
      const singleCell = !sel || (sel.min.row === sel.max.row && sel.min.col === sel.max.col);
      const intent = classifyKey(event, { editing, singleCell });
      switch (intent.kind) {
        case "tab":
          tabDir.current = intent.dir;
          return;
        case "begin-edit-type":
          holdForEdit(active, "type");
          return;
        case "begin-edit-caret":
          holdForEdit(active, "edit");
          return;
        case "backspace-edit": {
          if (columns[active.col]?.kind === "bool" || isProtectedAt(active.row, active.col)) return; // el motor lo resuelve (aviso/casilla)
          event.preventDefault();
          event.stopImmediatePropagation();
          holdForEdit(active, "edit");
          sendToEngine("F2");
          const input = document.activeElement;
          if (input instanceof HTMLInputElement && input.classList.contains("dsg-input")) setNativeInputValue(input, "");
          return;
        }
        case "move-up": {
          event.preventDefault();
          event.stopImmediatePropagation();
          const next = { col: active.col, row: Math.max(0, active.row - 1) };
          gridRef.current?.setActiveCell(next);
          scrollIntoView(next);
          return;
        }
        case "commit-up": {
          event.preventDefault();
          event.stopImmediatePropagation();
          const next = { col: active.col, row: Math.max(0, active.row - 1) };
          sendToEngine("Enter"); // confirma (y el motor baja)…
          gridRef.current?.setActiveCell(next); // …y se vuelve a la fila de arriba
          scrollIntoView(next);
          return;
        }
        case "jump": {
          const rowsNow = gridRowsRef.current;
          const isEmpty = (r: number, c: number) => {
            const key = columnKeys[c];
            const row = rowsNow[r];
            if (!row || !key) return true;
            return columnByKey.get(key)?.kind === "bool" ? !isTrueText(row[key]) : String(row[key] ?? "").trim() === "";
          };
          const cursor = intent.extend ? movingCorner(active, sel) : active;
          const to = jumpToEdge(cursor, intent.dir, isEmpty, rowsNow.length, columnKeys.length);
          event.preventDefault();
          event.stopImmediatePropagation();
          if (intent.extend) gridRef.current?.setSelection({ min: active, max: to });
          else gridRef.current?.setActiveCell(to);
          scrollIntoView(to);
          return;
        }
        default:
          return;
      }
    };

    // Un clic sobre la celda que YA está activa no abre la edición con el mouse (como Sheets): se edita con doble clic / F2 / Enter.
    // Con el dedo sí (no hay doble clic ni F2 en el celular).
    const onPointerDown = (event: PointerEvent) => {
      pointerKind.current = event.pointerType || "mouse";
    };
    const onMouseDown = (event: MouseEvent) => {
      const t = event.target as HTMLElement | null;
      if (event.button !== 0 || !t || !rootRef.current?.contains(t)) return;
      const cellEl = t.closest<HTMLElement>(".dsg-cell");
      if (!cellEl || cellEl.classList.contains("dsg-cell-gutter") || cellEl.classList.contains("dsg-cell-header") || cellEl.classList.contains("dsg-cell-sticky-right")) return;
      if (event.detail >= 2) {
        clickEditPending = false;
        editTrigger.mode = "edit";
        editTrigger.at = Date.now();
        return;
      }
      if (pointerKind.current !== "mouse" || event.shiftKey || event.ctrlKey || event.metaKey || isEditingNow()) return;
      const activeEl = rootRef.current.querySelector<HTMLElement>(".dsg-active-cell");
      if (!activeEl) return;
      const a = activeEl.getBoundingClientRect();
      const c = cellEl.getBoundingClientRect();
      if (Math.abs(a.left - c.left) > 3 || Math.abs(a.top - c.top) > 3) return;
      // el motor está por abrir la edición por este clic: se revierte apenas la abre (o antes de la próxima tecla)
      clickEditPending = true;
      window.setTimeout(settleClickEdit, 0);
    };
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("mousedown", onMouseDown, true);
    return () => {
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("mousedown", onMouseDown, true);
    };
  }, [columnKeys, columnByKey, columns, editGuard, rowHeight]);

  // Tras una recarga que MOVIÓ filas (altas/bajas/orden), la celda activa sigue sobre el mismo registro (no salta a otro).
  // Solo actúa si cambió el ORDEN: con las mismas filas no hay nada que corregir (y evita pelear con una navegación en curso).
  const prevRowsRef = useRef(displayRows);
  useLayoutEffect(() => {
    const prev = prevRowsRef.current;
    prevRowsRef.current = displayRows;
    if (sameIdOrder(prev, displayRows)) return;
    const a = activeRef.current;
    if (!a) return;
    const el = document.activeElement;
    if (el instanceof HTMLInputElement && el.classList.contains("dsg-input") && rootRef.current?.contains(el)) return; // editando: lo sostiene la guardia
    const idx = relocateActiveRow(displayRows, a.row, activeIdRef.current);
    if (idx != null) gridRef.current?.setActiveCell({ col: a.col, row: idx });
  }, [displayRows]);

  // ---- pegar varias filas (Excel/Sheets) sobre las filas en blanco: se mapea a las columnas editables y se crean al completarse ----
  const pasteTextIntoDrafts = useCallback(
    (text: string): boolean => {
      if (!draftRows || !canEdit) return false;
      const active = activeRef.current ?? selectionRef.current?.min ?? null;
      if (!active) return false;
      const rowsNow = gridRowsRef.current;
      if (!isDraftRowId(rowsNow[active.row]?.__id ?? "")) return false;
      const matrix = parseClipboardMatrix(text);
      if (matrix.length === 0 || (matrix.length === 1 && matrix[0]!.length === 1 && matrix[0]![0] === "")) return false;
      const realCount = rowsNow.length - draftsRef.current.length;
      const startIndex = active.row - realCount;
      const records = mapPastedToDrafts(
        matrix,
        columns.map((c) => ({ key: c.key, title: c.title, editable: draftRows.createKeys.includes(c.key), positional: c.pasteSkip === true })),
        active.col
      );
      if (records.every((r) => Object.keys(r).length === 0)) return false;
      const { drafts: next, touchedIds } = applyPastedToDrafts(draftsRef.current, startIndex, records, makeDraftId);
      setDrafts(topUpDrafts(next, minBlank, makeDraftId));
      touchedIds.forEach((id) => scheduleDraftSubmit(id));
      setNotice(`Pegado en filas nuevas: ${touchedIds.length} fila${touchedIds.length === 1 ? "" : "s"}. ${draftRows.requiredKeys.length === 0 ? "Se guardan solas." : "Se crean solas cuando tienen todos los datos obligatorios."}`);
      return true;
    },
    [draftRows, canEdit, columns, minBlank, scheduleDraftSubmit]
  );

  // ---- portapapeles: copiar / cortar / pegar rangos (TSV de Google Sheets y Excel) ----
  // Un solo listener en el documento (fase de captura, antes que el del motor): el motor copia sin comillas, no replica un
  // valor sobre un rango en ambas direcciones y pega celda por celda sin respetar el tipo de la columna.
  const currentSelection = useCallback((): SheetRange | null => {
    const sel = selectionRef.current;
    if (sel) return sel;
    const a = activeRef.current;
    // Sin celda activa (el clic en un menú o en la barra de contenido la suelta) se usa la última selección conocida.
    return a ? { min: a, max: a } : lastRangeRef.current;
  }, []);
  /** Texto de las celdas de un rango (lo que ve el usuario; las casillas como TRUE/FALSE). */
  const copyMatrix = useCallback(
    (r: SheetRange): Matrix => {
      const out: Matrix = [];
      for (let ri = r.min.row; ri <= r.max.row; ri += 1) {
        const line: string[] = [];
        for (let ci = r.min.col; ci <= r.max.col; ci += 1) line.push(cellInfoAt(ri, ci)?.current ?? "");
        out.push(line);
      }
      return out;
    },
    [cellInfoAt]
  );
  /** Lo último copiado desde la grilla: permite copiar y pegar celdas vacías (el portapapeles del navegador no distingue «vacío»). */
  const lastCopy = useRef<{ text: string; matrix: Matrix } | null>(null);
  const writeClipboard = useCallback(
    (matrix: Matrix, e?: ClipboardEvent) => {
      const text = serializeTsv(matrix);
      lastCopy.current = { text, matrix };
      const html = `<table>${matrix.map((row) => `<tr>${row.map((c) => `<td>${c.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/\r?\n/g, "<br/>")}</td>`).join("")}</tr>`).join("")}</table>`;
      if (e?.clipboardData) {
        e.clipboardData.setData("text/plain", text);
        e.clipboardData.setData("text/html", html);
        return Promise.resolve(true);
      }
      return navigator.clipboard.writeText(text).then(() => true, () => false);
    },
    []
  );
  /** Aplica una matriz pegada sobre la selección (o la celda activa): tipos, protegidas, un solo lote. */
  const applyPasteMatrix = useCallback(
    (matrix: Matrix, range: SheetRange) => {
      const rowsNow = gridRowsRef.current;
      const plan = planPaste(matrix, range, { rows: rowsNow.length, cols: columnKeys.length });
      if (!plan) return;
      const batch = planBatch(plan.writes, cellInfoAt, { coerce: true, skipNoFill: true });
      const notes: string[] = [];
      if (plan.clippedRows > 0) notes.push(`${plan.clippedRows} fila${plan.clippedRows === 1 ? "" : "s"} del pegado no entra${plan.clippedRows === 1 ? "" : "n"} en la tabla y se omiti${plan.clippedRows === 1 ? "ó" : "eron"}`);
      if (plan.clippedCols > 0) notes.push(`${plan.clippedCols} columna${plan.clippedCols === 1 ? "" : "s"} del pegado no entra${plan.clippedCols === 1 ? "" : "n"} en la tabla y se omiti${plan.clippedCols === 1 ? "ó" : "eron"}`);
      const omittedNote = describeOmitted(batch.omitted);
      if (omittedNote) notes.push(omittedNote);
      if (batch.diffs.length === 0 && batch.skipped.length === 0 && notes.length === 0) {
        setNotice(batch.unchanged > 0 ? "El pegado no cambia nada: las celdas ya tenían esos valores." : null);
      }
      setFillChip(null);
      processDiffs(batch.diffs, batch.skipped, notes);
      const { min, max } = plan.covered;
      if (max.row > min.row || max.col > min.col) window.setTimeout(() => gridRef.current?.setSelection({ min, max }), 0);
    },
    [columnKeys, cellInfoAt, processDiffs]
  );
  /** Texto del portapapeles → matriz (TSV entre comillas; si no hay texto, la tabla HTML). */
  const matrixFromClipboard = useCallback((text: string, html?: string): Matrix | null => {
    if (lastCopy.current && lastCopy.current.text === text) return lastCopy.current.matrix;
    if (text !== "") return parseTsv(text);
    const fromHtml = html ? parseHtmlTable(html) : null;
    return fromHtml && !isBlankMatrix(fromHtml) ? fromHtml : null;
  }, []);
  /** Pega texto (Ctrl+V o el botón «Pegar»). Devuelve false si no hay nada que pegar. */
  const pasteText = useCallback(
    (text: string, html?: string): boolean => {
      if (pasteTextIntoDrafts(text)) return true;
      const matrix = matrixFromClipboard(text, html);
      if (!matrix) {
        setNotice("El portapapeles no tiene texto para pegar.");
        return false;
      }
      const range = currentSelection();
      if (!range) {
        setNotice("Tocá la celda donde empieza el pegado y después pegá.");
        return false;
      }
      applyPasteMatrix(matrix, range);
      return true;
    },
    [pasteTextIntoDrafts, matrixFromClipboard, currentSelection, applyPasteMatrix]
  );
  /** Vacía un rango (Cortar): solo celdas editables y no calculadas; nunca elimina registros. */
  const clearRange = useCallback(
    (r: SheetRange) => {
      const writes: { row: number; col: number; value: string }[] = [];
      for (let ri = r.min.row; ri <= r.max.row; ri += 1) {
        for (let ci = r.min.col; ci <= r.max.col; ci += 1) writes.push({ row: ri, col: ci, value: cellInfoAt(ri, ci)?.kind === "bool" ? "FALSE" : "" });
      }
      const batch = planBatch(writes, cellInfoAt, { coerce: false, skipNoFill: true });
      const note = describeOmitted(batch.omitted);
      setFillChip(null);
      processDiffs(batch.diffs, batch.skipped, note ? [note] : []);
    },
    [cellInfoAt, processDiffs]
  );
  const clipboardRef = useRef<(e: ClipboardEvent) => void>(() => {});
  useLayoutEffect(() => {
    clipboardRef.current = (e) => {
      if (!activeRef.current) return;
      const t = e.target as HTMLElement | null;
      // Un campo de texto (celda en edición, buscador, diálogos) se queda con su portapapeles nativo.
      if (t && t !== document.body && (t as Node) !== (document as unknown as Node) && t.tagName) {
        const isField = /^(TEXTAREA|SELECT)$/.test(t.tagName) || (t.tagName === "INPUT" && (t as HTMLInputElement).type !== "checkbox") || t.isContentEditable;
        if (isField || t.closest('[role="dialog"]:not([data-testid$="-fill-menu"])')) return;
      }
      const range = currentSelection();
      if (!range) return;
      if (e.type === "copy" || e.type === "cut") {
        const matrix = copyMatrix(range);
        if (!e.clipboardData) return;
        void writeClipboard(matrix, e);
        e.preventDefault();
        e.stopImmediatePropagation();
        if (e.type === "cut") {
          if (canEdit) clearRange(range);
          else setNotice("Tu sector no puede editar esta tabla: se copió sin borrar nada.");
        }
        return;
      }
      if (e.type === "paste") {
        const text = e.clipboardData?.getData("text/plain") ?? "";
        const html = e.clipboardData?.getData("text/html") ?? "";
        e.preventDefault();
        e.stopImmediatePropagation();
        pasteText(text, html);
      }
    };
  });
  useEffect(() => {
    const on = (e: Event) => clipboardRef.current(e as ClipboardEvent);
    const types = ["copy", "cut", "paste"] as const;
    for (const t of types) document.addEventListener(t, on, true);
    return () => {
      for (const t of types) document.removeEventListener(t, on, true);
    };
  }, []);

  // ---- barra táctil: copiar / pegar / borrar / rellenar hacia abajo sin teclado físico ----
  const currentRange = useCallback((): SheetRange | null => {
    const sel = selectionRef.current;
    if (sel) return sel;
    const a = activeRef.current;
    return a ? { min: a, max: a } : lastRangeRef.current;
  }, []);
  const touchCopy = useCallback(async () => {
    const r = currentRange();
    if (!r) return setNotice("Tocá una celda (o mantené y arrastrá para elegir un rango) y después «Copiar».");
    const matrix = copyMatrix(r);
    const ok = await writeClipboard(matrix);
    setNotice(ok ? `Copiado: ${matrix.length} fila${matrix.length === 1 ? "" : "s"} × ${r.max.col - r.min.col + 1} columna${r.max.col === r.min.col ? "" : "s"}.` : "El navegador no permitió copiar. Probá con el teclado (Ctrl+C) o permití el portapapeles.");
  }, [currentRange, copyMatrix, writeClipboard]);
  const touchPaste = useCallback(async () => {
    if (!currentRange()) return setNotice("Tocá la celda donde empieza el pegado y después «Pegar».");
    let text = "";
    try {
      text = await navigator.clipboard.readText();
    } catch {
      return setNotice("El navegador no permitió leer el portapapeles. Permitilo o pegá con el teclado (Ctrl+V).");
    }
    pasteText(text);
  }, [currentRange, pasteText]);
  const touchClear = useCallback(() => {
    const r = currentRange();
    if (!r) return setNotice("Tocá una celda o un rango y después «Borrar».");
    const rowsNow = gridRowsRef.current;
    const diffs: CellDiff[] = [];
    const skipped: PreviewState["skipped"] = [];
    for (let ri = r.min.row; ri <= r.max.row; ri += 1) {
      const row = rowsNow[ri];
      if (!row) continue;
      for (let ci = r.min.col; ci <= r.max.col; ci += 1) {
        const key = columnKeys[ci];
        const col = key ? columnByKey.get(key) : undefined;
        if (!key || !col || String(row[key] ?? "").trim() === "") continue;
        const prot = row.__prot[key];
        if (prot) skipped.push({ rowLabel: row.__id, columnTitle: col.title, reason: prot });
        else diffs.push({ rowId: row.__id, columnKey: key, oldValue: String(row[key] ?? ""), newValue: "" });
      }
    }
    processDiffs(diffs, skipped);
  }, [columnKeys, columnByKey, currentRange, processDiffs]);
  /** Celdas que escribiría «Rellenar»: la primera celda de cada columna (o fila, si el rango es de una fila) hacia las siguientes del rango. */
  const planTouchFill = useCallback(
    (mode: "series" | "copy") => {
      const r = currentRange();
      const rowsNow = gridRowsRef.current;
      const vertical = !!r && r.max.row > r.min.row;
      const horizontal = !!r && !vertical && r.max.col > r.min.col;
      if (!r || (!vertical && !horizontal)) return null;
      const diffs: CellDiff[] = [];
      const skipped: PreviewState["skipped"] = [];
      const samples: string[] = [];
      let omitted = 0;
      let overwrites = 0;
      const put = (row: GenusGridRow | undefined, key: string | undefined, value: string) => {
        const col = key ? columnByKey.get(key) : undefined;
        if (!row || !key || !col) return;
        const current = String(row[key] ?? "");
        if (current.trim() === value.trim()) return;
        const prot = row.__prot[key];
        if (prot) return void skipped.push({ rowLabel: row.__id, columnTitle: col.title, reason: prot });
        if (col.noFill && !col.fillWithReason) return void (omitted += 1);
        if (current.trim() !== "") overwrites += 1;
        if (samples.length < 4) samples.push(`${col.title}: ${current.trim() || "(vacío)"} → ${value}`);
        diffs.push({ rowId: row.__id, columnKey: key, oldValue: current, newValue: value });
      };
      const valueAt = (v0: string, i: number) => (mode === "series" ? formatSheetNumber((parseSheetNumber(v0) ?? 0) + i) : v0);
      if (vertical) {
        const first = rowsNow[r.min.row];
        for (let ci = r.min.col; ci <= r.max.col; ci += 1) {
          const key = columnKeys[ci];
          if (!first || !key) continue;
          const v0 = String(first[key] ?? "");
          for (let ri = r.min.row + 1; ri <= r.max.row; ri += 1) put(rowsNow[ri], key, valueAt(v0, ri - r.min.row));
        }
      } else {
        for (let ri = r.min.row; ri <= r.max.row; ri += 1) {
          const row = rowsNow[ri];
          const k0 = columnKeys[r.min.col];
          if (!row || !k0) continue;
          const v0 = String(row[k0] ?? "");
          for (let ci = r.min.col + 1; ci <= r.max.col; ci += 1) put(row, columnKeys[ci], valueAt(v0, ci - r.min.col));
        }
      }
      const notes = [`Relleno ${mode === "series" ? "en orden numérico" : "igual"}: ${diffs.length} celda${diffs.length === 1 ? "" : "s"}`];
      if (omitted > 0) notes.push(`${omitted} celda${omitted === 1 ? "" : "s"} omitida${omitted === 1 ? "" : "s"}: columna calculada o que mueve stock (se edita con su motivo)`);
      return { mode, diffs, skipped, notes, overwrites, samples };
    },
    [columnKeys, columnByKey, currentRange]
  );
  const openFillMenu = useCallback(() => {
    if (fillMenu) return setFillMenu(null);
    const r = currentRange();
    if (!r || (r.max.row === r.min.row && r.max.col === r.min.col)) {
      return setNotice("Elegí la celda inicial y las celdas que querés completar (mantené y arrastrá, o Shift + flechas) y después «Rellenar».");
    }
    // La serie numérica solo se ofrece si TODAS las celdas iniciales son números.
    const vertical = r.max.row > r.min.row;
    const rowsNow = gridRowsRef.current;
    const starts: Array<{ title: string; value: string }> = [];
    if (vertical) {
      const first = rowsNow[r.min.row];
      for (let ci = r.min.col; ci <= r.max.col; ci += 1) starts.push({ title: columnByKey.get(columnKeys[ci] ?? "")?.title ?? "", value: String(first?.[columnKeys[ci] ?? ""] ?? "") });
    } else {
      for (let ri = r.min.row; ri <= r.max.row; ri += 1) starts.push({ title: columnByKey.get(columnKeys[r.min.col] ?? "")?.title ?? "", value: String(rowsNow[ri]?.[columnKeys[r.min.col] ?? ""] ?? "") });
    }
    const bad = starts.find((x) => parseSheetNumber(x.value) === null);
    setFillMenu({
      seriesReason: bad ? (bad.value.trim() === "" ? `La celda inicial de «${bad.title}» está vacía: la secuencia numérica necesita un número inicial.` : `El valor inicial «${bad.value}» (${bad.title}) no es numérico: la secuencia numérica solo funciona con números.`) : null,
      rangeReason: null,
      preview: null,
    });
  }, [fillMenu, currentRange, columnByKey, columnKeys]);
  const chooseFill = useCallback(
    (mode: "series" | "copy") => {
      const plan = planTouchFill(mode);
      if (!plan) return setFillMenu(null);
      if (plan.diffs.length === 0 && plan.skipped.length === 0) {
        setFillMenu(null);
        return setNotice("No hay nada para rellenar: las celdas ya tienen esos valores.");
      }
      // Si pisa datos existentes se muestra una vista previa antes de guardar; si solo completa celdas vacías, se guarda directo.
      if (plan.overwrites > 0) return setFillMenu((m) => (m ? { ...m, preview: plan } : m));
      setFillMenu(null);
      processDiffs(plan.diffs, plan.skipped, plan.notes);
    },
    [planTouchFill, processDiffs]
  );

  const baseHeight = height ?? Math.min(maxHeight, (gridRows.length + 1) * rowHeight + 24);
  // ---- PR 3: buscar y reemplazar (Ctrl+F / Ctrl+H), rellenar abajo/derecha, menú contextual, barra de contenido, ancho ----
  const scrollCellIntoView = useCallback(
    (cell: { row: number; col: number }) => {
      const sc = rootRef.current?.querySelector<HTMLElement>(".dsg-container");
      if (!sc) return;
      const top = cell.row * rowHeight;
      const bottom = top + rowHeight * 2; // + fila de encabezado fija
      if (top < sc.scrollTop) sc.scrollTop = top;
      else if (bottom > sc.scrollTop + sc.clientHeight) sc.scrollTop = bottom - sc.clientHeight;
      const head = sc.querySelector<HTMLElement>(`.dsg-cell-header.genus-col-${cell.col}`);
      if (head) {
        const h = head.getBoundingClientRect();
        const c = sc.getBoundingClientRect();
        if (h.left < c.left + 60) sc.scrollLeft -= c.left + 60 - h.left;
        else if (h.right > c.right) sc.scrollLeft += h.right - c.right;
      }
    },
    [rowHeight]
  );
  const replaceInputRef = useRef<HTMLInputElement>(null);
  const openFind = useCallback(
    (focusReplace = false) => {
      const r = selectionRef.current;
      const multi = !!r && (r.max.row > r.min.row || r.max.col > r.min.col);
      setFindRange(multi ? { min: { ...r!.min }, max: { ...r!.max } } : null);
      setFindCol((c) => (multi ? FIND_SELECTION : c === FIND_SELECTION ? "" : c));
      setConfirmSig(null);
      setFindOpen(true);
      // El motor atiende las teclas del documento mientras haya una celda activa (escribir empezaría a editarla): se suelta.
      gridRef.current?.setActiveCell(null);
      // El motor puede devolver el foco a la página justo después de la tecla: se reintenta hasta que el campo lo tenga.
      const want = focusReplace && canEdit ? "replace" : "find";
      [0, 60, 200, 450].forEach((ms) =>
        window.setTimeout(() => {
          const el = want === "replace" ? replaceInputRef.current : findInputRef.current;
          if (el && document.activeElement !== el) {
            el.focus();
            el.select();
          }
        }, ms)
      );
    },
    [canEdit]
  );
  const currentMatch = curIdx >= 0 ? matches[curIdx] : undefined;
  const closeFind = useCallback(() => {
    setFindOpen(false);
    setConfirmSig(null);
    const m = currentMatch;
    // El foco vuelve a la grilla, sobre la coincidencia actual (como Sheets).
    window.setTimeout(() => {
      if (m) gridRef.current?.setActiveCell({ col: m.col, row: m.row });
      else if (lastRangeRef.current) gridRef.current?.setActiveCell(lastRangeRef.current.min);
    }, 30);
  }, [currentMatch]);
  const goMatch = (dir: 1 | -1) => {
    setConfirmSig(null);
    setFindIdx(stepMatch(curIdx, matches.length, dir));
  };
  const curRow = currentMatch?.rowId;
  const curCol = currentMatch?.columnKey;
  useEffect(() => {
    if (findOpen && currentMatch) scrollCellIntoView(currentMatch);
    // solo cuando cambia la coincidencia actual
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [findOpen, curRow, curCol, scrollCellIntoView]);
  const replacePlan = useMemo(
    () => (findOpen && findText ? planReplace(findCells, findOpts, replaceText, findScope) : null),
    [findOpen, findText, findCells, findOpts, replaceText, findScope]
  );
  const replaceBlockedNote = (p: { blockedProtected: number; blockedCalculated: number }): string[] => {
    const out: string[] = [];
    if (p.blockedProtected > 0) out.push(`${p.blockedProtected} coincidencia${p.blockedProtected === 1 ? "" : "s"} en celdas protegidas / solo lectura no se modifica${p.blockedProtected === 1 ? "" : "n"}`);
    if (p.blockedCalculated > 0) out.push(`${p.blockedCalculated} en columnas calculadas no se modifica${p.blockedCalculated === 1 ? "" : "n"}`);
    return out;
  };
  const doReplaceAll = () => {
    const p = replacePlan;
    if (!p || p.diffs.length === 0) return;
    setReplaceConfirm(false);
    processDiffs(p.diffs, [], [`Reemplazo: ${p.diffs.length} celda${p.diffs.length === 1 ? "" : "s"} en ${p.rows} fila${p.rows === 1 ? "" : "s"} (un solo lote; se puede deshacer)`, ...replaceBlockedNote(p)]);
  };
  const doReplaceOne = () => {
    const m = currentMatch;
    if (!m) return;
    const p = planReplace(findCells, findOpts, replaceText, findScope, { rowId: m.rowId, columnKey: m.columnKey });
    if (p.diffs.length === 0) {
      setNotice(p.blockedProtected + p.blockedCalculated > 0 ? "Esa celda es protegida, de solo lectura o calculada: no se reemplaza." : "Esa celda ya tiene ese valor.");
      goMatch(1);
      return;
    }
    processDiffs(p.diffs, [], []);
  };

  const fillEdge = useCallback(
    (dir: "down" | "right", rangeArg?: SheetRange) => {
      if (!canEdit) return;
      const r = rangeArg ?? currentRange();
      if (!r) return;
      const writes = planEdgeFill(r, dir, (row, col) => cellInfoAt(row, col)?.current ?? "", { rows: gridRowsRef.current.length, cols: columnKeys.length });
      if (writes.length === 0) {
        setNotice(dir === "down" ? "No hay una celda de arriba para copiar." : "No hay una celda a la izquierda para copiar.");
        return;
      }
      const batch = planBatch(writes, cellInfoAt, { coerce: false, skipNoFill: true });
      const note = describeOmitted(batch.omitted);
      setFillChip(null);
      processDiffs(batch.diffs, batch.skipped, note ? [note] : []);
    },
    [canEdit, currentRange, cellInfoAt, columnKeys, processDiffs]
  );

  // Atajos: Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z, Ctrl+D / Ctrl+R, Ctrl+F / Ctrl+H. Solo con una celda activa de ESTA grilla (o con el foco en su
  // buscador / barra de contenido): con el foco en otro campo o en otra parte de la página no se secuestra nada.
  const shortcutRef = useRef<(e: KeyboardEvent) => void>(() => {});
  const findOpenRef = useRef(false);
  useLayoutEffect(() => {
    findOpenRef.current = findOpen;
    shortcutRef.current = (event) => {
      if (event.key === "Escape" && findOpen && !event.ctrlKey && !event.metaKey) {
        const t0 = event.target as HTMLElement | null;
        const neutral0 = !t0 || t0 === document.body || t0 === document.documentElement;
        if (!t0?.closest?.('[role="dialog"]') && !t0?.classList?.contains("dsg-input") && (neutral0 || !!(t0 && rootRef.current?.contains(t0)))) {
          event.preventDefault();
          closeFind();
        }
        return;
      }
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      const key = event.key.toLowerCase();
      if (!["z", "y", "f", "h", "d", "r"].includes(key)) return;
      const t = event.target as HTMLElement | null;
      if (t?.closest?.('[role="dialog"]')) return;
      const neutral = !t || t === document.body || t === document.documentElement;
      const inRoot = !!t && !!rootRef.current?.contains(t);
      const inPanel = inRoot && !!t?.closest?.("[data-grid-panel]");
      const editingCell = inRoot && !!t?.classList?.contains("dsg-input");
      if (key === "f" || key === "h") {
        if (!inPanel && (editingCell || !activeRef.current || !(neutral || inRoot))) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        openFind(key === "h");
        return;
      }
      if (t?.closest?.("input, textarea, select, [contenteditable='true']")) return; // el campo se queda con su propio deshacer
      // Con la búsqueda abierta la celda activa se soltó (para que escribir no la edite): deshacer/rehacer siguen valiendo.
      if (!activeRef.current && !(findOpen && (key === "z" || key === "y") && (neutral || inRoot))) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (key === "z" && !event.shiftKey) undoLast();
      else if (key === "y" || (key === "z" && event.shiftKey)) redoLast();
      else if (key === "d" && !event.shiftKey) fillEdge("down");
      else if (key === "r" && !event.shiftKey) fillEdge("right");
    };
  });
  useEffect(() => {
    const on = (e: KeyboardEvent) => shortcutRef.current(e);
    document.addEventListener("keydown", on, true);
    return () => document.removeEventListener("keydown", on, true);
  }, []);

  // ---- menú contextual (clic derecho / pulsación larga) ----
  const openCtxMenu = useCallback(
    (x: number, y: number) => {
      const r = currentRange();
      if (!r) return;
      setCtxMenu({ x, y, range: { min: { ...r.min }, max: { ...r.max } } });
    },
    [currentRange]
  );
  // El menú se dibuja en <body> (un ancestro con transform/filtro rompe `position: fixed`) y se acomoda por su tamaño REAL para
  // que entre siempre en la pantalla (teléfono / tablet: botones de 44 px).
  const placeCtxMenu = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    const m = 6;
    const r = el.getBoundingClientRect();
    const left = Math.max(m, Math.min(r.left, window.innerWidth - r.width - m));
    const top = Math.max(m, Math.min(r.top, window.innerHeight - r.height - m));
    if (Math.abs(left - r.left) > 0.5) el.style.left = `${left}px`;
    if (Math.abs(top - r.top) > 0.5) el.style.top = `${top}px`;
    el.style.maxHeight = `${window.innerHeight - 2 * m}px`;
    el.style.overflowY = "auto";
  }, []);
  const onContextMenuRoot = (e: React.MouseEvent) => {
    const t = e.target as HTMLElement;
    if (t.closest("input, textarea, select, [data-grid-panel]")) return; // menú nativo de los campos de texto
    const cellEl = t.closest(".dsg-cell");
    if (!cellEl || cellEl.classList.contains("dsg-cell-header") || cellEl.classList.contains("dsg-cell-sticky-right")) return;
    e.preventDefault();
    const { clientX, clientY } = e;
    window.setTimeout(() => openCtxMenu(clientX, clientY), 0); // el motor ya seleccionó la celda del clic
  };
  // Pulsación larga con el dedo (iOS no dispara «contextmenu»): abre el mismo menú.
  useEffect(() => {
    let timer: number | null = null;
    let origin: { x: number; y: number } | null = null;
    const clear = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
    };
    const down = (e: PointerEvent) => {
      clear();
      if (e.pointerType !== "touch" && e.pointerType !== "pen") return;
      const t = e.target as HTMLElement | null;
      const cellEl = t?.closest?.(".dsg-cell");
      if (!cellEl || !rootRef.current?.contains(cellEl) || cellEl.classList.contains("dsg-cell-header") || cellEl.classList.contains("dsg-cell-sticky-right")) return;
      origin = { x: e.clientX, y: e.clientY };
      timer = window.setTimeout(() => {
        timer = null;
        if (origin) openCtxMenu(origin.x, origin.y);
      }, 650);
    };
    const move = (e: PointerEvent) => {
      if (origin && Math.hypot(e.clientX - origin.x, e.clientY - origin.y) > 10) clear();
    };
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("pointermove", move, true);
    document.addEventListener("pointerup", clear, true);
    document.addEventListener("pointercancel", clear, true);
    return () => {
      clear();
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("pointermove", move, true);
      document.removeEventListener("pointerup", clear, true);
      document.removeEventListener("pointercancel", clear, true);
    };
  }, [openCtxMenu]);
  useEffect(() => {
    if (!ctxMenu) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== "Escape") return;
      if (e instanceof PointerEvent && (e.target as HTMLElement | null)?.closest?.(".genus-ctx-menu")) return;
      setCtxMenu(null);
    };
    document.addEventListener("pointerdown", close, true);
    document.addEventListener("keydown", close, true);
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("pointerdown", close, true);
      document.removeEventListener("keydown", close, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
    };
  }, [ctxMenu]);
  const runCtx = async (id: string) => {
    const menu = ctxMenu;
    setCtxMenu(null);
    if (!menu) return;
    const r = menu.range;
    // Que la selección siga siendo la del clic aunque el menú haya tomado el foco.
    lastRangeRef.current = { min: { ...r.min }, max: { ...r.max } };
    switch (id) {
      case "copy":
      case "cut": {
        const matrix = copyMatrix(r);
        const ok = await writeClipboard(matrix);
        if (!ok) return setNotice("El navegador no permitió copiar. Probá con el teclado (Ctrl+C) o permití el portapapeles.");
        if (id === "cut") clearRange(r);
        else setNotice(`Copiado: ${matrix.length} fila${matrix.length === 1 ? "" : "s"} × ${r.max.col - r.min.col + 1} columna${r.max.col === r.min.col ? "" : "s"}.`);
        return;
      }
      case "paste": {
        let text = "";
        try {
          text = await navigator.clipboard.readText();
        } catch {
          return setNotice("El navegador no permitió leer el portapapeles. Permitilo o pegá con el teclado (Ctrl+V).");
        }
        return void pasteText(text);
      }
      case "clear":
        return clearRange(r);
      case "filldown":
        return fillEdge("down", r);
      case "fillright":
        return fillEdge("right", r);
      case "row-above":
        return void runRowOp("above");
      case "row-below":
        return void runRowOp("below");
      case "row-delete":
        return void deleteSelectedRows();
      case "undo":
        return undoLast();
      case "redo":
        return redoLast();
      case "find":
        return openFind(false);
    }
  };

  // ---- barra de contenido de la celda activa (valor completo; se edita y se guarda al confirmar) ----
  const barRowIdx = barCell ? displayRows.findIndex((r) => r.__id === barCell.rowId) : -1;
  const barRow = barRowIdx >= 0 ? displayRows[barRowIdx] : undefined;
  const barCol = barCell ? columnByKey.get(barCell.columnKey) : undefined;
  const barShown = barRow && barCol ? String(barRow[barCol.key] ?? "") : "";
  const barProtected = barRow && barCol ? (barRow.__prot[barCol.key] ?? null) : null;
  const commitBar = () => {
    const draft = barDraft;
    setBarDraft(null);
    if (draft === null || !barRow || !barCol) return;
    const kind = barCol.kind ?? "text";
    const value = kind === "bool" ? normalizeBoolText(draft) : draft.trim();
    if (value === barBase.trim()) return;
    if (barProtected) {
      setNotice(`Celda protegida: ${barProtected}`);
      return;
    }
    processDiffs([{ rowId: barRow.__id, columnKey: barCol.key, oldValue: barBase, newValue: value }], []);
    window.setTimeout(() => gridRef.current?.setActiveCell({ col: columnKeys.indexOf(barCol.key), row: barRowIdx }), 30);
  };

  // ---- ancho de columnas: arrastrar el borde o doble clic para autoajustar ----
  useEffect(() => {
    if (widthsControlled) return;
    try {
      if (Object.keys(colWidths).length > 0 || window.localStorage.getItem(widthsKey) !== null) window.localStorage.setItem(widthsKey, JSON.stringify(colWidths));
    } catch {
      /* solo esta sesión */
    }
  }, [colWidths, widthsKey, widthsControlled]);
  // El motor mide las columnas una sola vez (las deja en caché por id): para que tome un ancho nuevo se vuelve a montar con otra
  // clave, y se restauran el desplazamiento y la celda activa. Por eso mientras se arrastra solo se dibuja una guía.
  const restoreRef = useRef<{ top: number; left: number; active: { col: number; row: number } | null } | null>(null);
  const applyWidths = useCallback((update: (prev: Record<string, number>) => Record<string, number>) => {
    const sc = rootRef.current?.querySelector<HTMLElement>(".dsg-container");
    restoreRef.current = { top: sc?.scrollTop ?? 0, left: sc?.scrollLeft ?? 0, active: activeRef.current ? { ...activeRef.current } : null };
    setColWidths(update);
  }, []);
  useEffect(() => {
    const r = restoreRef.current;
    if (!r) return;
    restoreRef.current = null;
    const id = window.requestAnimationFrame(() => {
      const sc = rootRef.current?.querySelector<HTMLElement>(".dsg-container");
      if (sc) {
        sc.scrollTop = r.top;
        sc.scrollLeft = r.left;
      }
      if (r.active) gridRef.current?.setActiveCell(r.active);
    });
    return () => window.cancelAnimationFrame(id);
  }, [colWidths]);
  const [resizeGuide, setResizeGuide] = useState<{ x: number; top: number; height: number } | null>(null);
  const onResizeStart = useCallback(
    (key: string, e: React.MouseEvent) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const headEl = (e.currentTarget as HTMLElement).closest<HTMLElement>(".dsg-cell-header");
      const startW = headEl?.getBoundingClientRect().width ?? 120;
      const startX = e.clientX;
      const box = rootRef.current?.querySelector<HTMLElement>(".dsg-container")?.getBoundingClientRect();
      let w = clampWidth(startW);
      const move = (ev: MouseEvent) => {
        w = clampWidth(startW + ev.clientX - startX);
        setResizeGuide({ x: startX + (w - startW), top: box?.top ?? 0, height: box?.height ?? 0 });
      };
      const up = () => {
        document.removeEventListener("mousemove", move, true);
        document.removeEventListener("mouseup", up, true);
        setResizeGuide(null);
        if (Math.abs(w - startW) >= 1) applyWidths((prev) => ({ ...prev, [key]: w }));
      };
      document.addEventListener("mousemove", move, true);
      document.addEventListener("mouseup", up, true);
    },
    [applyWidths]
  );
  const onAutofit = useCallback(
    (key: string) => {
      const col = columnByKey.get(key);
      if (!col) return;
      const sample = rootRef.current?.querySelector<HTMLElement>(".dsg-cell:not(.dsg-cell-header):not(.dsg-cell-gutter)");
      const font = sample ? getComputedStyle(sample).font : "14px sans-serif";
      const ctx2d = document.createElement("canvas").getContext("2d");
      const measure = (text: string) => {
        if (!ctx2d) return text.length * 8;
        ctx2d.font = font;
        return ctx2d.measureText(text).width;
      };
      const values = gridRowsRef.current.slice(0, 2000).map((r) => String(r[key] ?? ""));
      const w = autofitWidth(col.title, values, measure);
      applyWidths((prev) => ({ ...prev, [key]: w }));
    },
    [columnByKey, applyWidths]
  );
  const headerCtx = useMemo<HeaderCtxValue>(
    () => ({
      view,
      onSort: (key) => setView((v) => ({ ...v, sort: nextSort(v.sort, key) })),
      onFilter: (key, text) => setView((v) => ({ ...v, filters: { ...v.filters, [key]: text } })),
      onResizeStart,
      onAutofit,
    }),
    [view, onResizeStart, onAutofit]
  );

  // Hoja continua: la barra horizontal fija tiene que verse SIN bajar la página (escritorio y tablet). Lo que hay
  // arriba de la grilla (barra de vista, avisos, filas en blanco) cambia, así que se mide el pie real y se achica el
  // alto de la hoja lo que sobre; nunca por debajo de MIN_SHEET_HEIGHT ni por encima del alto calculado.
  const footRef = useRef<HTMLDivElement>(null);
  const [fitDelta, setFitDelta] = useState(0);
  const pointerDownRef = useRef(false);
  useEffect(() => {
    const down = () => { pointerDownRef.current = true; };
    const up = () => { pointerDownRef.current = false; };
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
    };
  }, []);
  const fitSheet = useCallback(() => {
    const foot = footRef.current;
    // Nunca se mueve la hoja en medio de un gesto (arrastre de relleno, selección con el dedo).
    if (!foot || pointerDownRef.current) return;
    // Una hoja que está más abajo del primer pantallazo (p. ej. el detalle de un día, debajo del calendario) NO se achica: no hay
    // forma de que entre entera, y quedaría de 240 px. Conserva su alto y la página se desplaza.
    const topAbs = (rootRef.current?.getBoundingClientRect().top ?? 0) + window.scrollY;
    if (topAbs + 200 + MIN_SHEET_HEIGHT + SHEET_BOTTOM_RESERVE > window.innerHeight) {
      setFitDelta((d) => (d === 0 ? d : 0));
      return;
    }
    const bottomAtTop = foot.getBoundingClientRect().bottom + window.scrollY;
    // Reserva: pie fijo de la aplicación (~34 px) + margen, para que la barra no quede tapada.
    const overflow = bottomAtTop - window.innerHeight + SHEET_BOTTOM_RESERVE;
    // Histéresis: solo se achica si la barra queda tapada (> 6 px) y solo se agranda si sobra mucho espacio (> 60 px).
    if (overflow <= 6 && overflow >= -60) return;
    setFitDelta((d) => Math.min(0, Math.max(MIN_SHEET_HEIGHT - baseHeight, d - Math.round(overflow))));
  }, [baseHeight]);
  // Al montar y al cambiar la ventana (con un segundo pase cuando termina de cargar el contenido de arriba).
  useEffect(() => {
    if (!sheet || height !== undefined) return;
    const raf = window.requestAnimationFrame(fitSheet);
    const t = window.setTimeout(fitSheet, 450);
    window.addEventListener("resize", fitSheet);
    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(t);
      window.removeEventListener("resize", fitSheet);
    };
  }, [sheet, height, fitSheet]);
  // Cuando aparece o desaparece una línea sobre la hoja (aviso, chip de relleno, selección), se reajusta en el acto.
  useEffect(() => {
    if (!sheet || height !== undefined) return;
    const raf = window.requestAnimationFrame(fitSheet);
    return () => window.cancelAnimationFrame(raf);
  }, [sheet, height, fitSheet, notice, fillChip, selectedRowCount, rowDeleteResult]);
  const computedHeight = sheet && height === undefined ? Math.max(MIN_SHEET_HEIGHT, baseHeight + fitDelta) : baseHeight;

  const syncSelection = (selection: SheetRange | null) => {
    const a = activeRef.current;
    selectionRef.current = selection ? { min: selection.min, max: selection.max } : a ? { min: a, max: a } : null;
    const cur = selectionRef.current;
    if (cur) lastRangeRef.current = { min: { ...cur.min }, max: { ...cur.max } };
    setSelectedRowCount(cur ? cur.max.row - cur.min.row + 1 : 0);
  };
  const describeSelection = (selection: { min: { col: number; row: number }; max: { col: number; row: number } } | null) => {
    syncSelection(selection);
    if (!selection) return setSelectionLabel("");
    const r = selection.max.row - selection.min.row + 1;
    const c = selection.max.col - selection.min.col + 1;
    setSelectionLabel(r * c > 1 ? `${r} fila${r === 1 ? "" : "s"} × ${c} columna${c === 1 ? "" : "s"} seleccionadas` : "");
  };

  // El marco de scroll del motor (para las barras propias y los gestos): se relee si el motor se remonta.
  useLayoutEffect(() => {
    const el = wrapRef.current?.querySelector<HTMLElement>(".dsg-container") ?? null;
    setScroller((prev) => (prev === el ? prev : el));
  });
  const { overlay: sheetOverlay } = useSheetGestures({
    wrapRef,
    gridRef,
    rowHeight,
    rowCount: displayRows.length,
    colCount: columns.length,
    selectionRef,
    canFill: canEdit,
    onFill: (plan) => applyFill(plan),
    testId,
  });
  // Limpia el aviso «Eliminadas N filas — Deshacer» al rato.
  useEffect(() => {
    if (!rowDeleteResult) return;
    const t = window.setTimeout(() => setRowDeleteResult(null), 15_000);
    return () => window.clearTimeout(t);
  }, [rowDeleteResult]);
  const fillChipValid = fillChip && fillChip.sourceIds.every((id, i) => gridRows[fillChip.plan.source.min.row + i]?.__id === id);

  useEffect(() => {
    if (!scroller || !sheet) return;
    const g = new ScrollGuard(scroller, window);
    guardRef.current = g;
    return () => {
      g.destroy();
      if (guardRef.current === g) guardRef.current = null;
    };
  }, [scroller, sheet]);
  // Llegaron datos nuevos (recarga tras guardar, filas nuevas, borradores): ventana de protección del scroll.
  useEffect(() => {
    guardRef.current?.lock(2500);
  }, [rows, drafts, columns]);

  const ctxItems: ({ id: string; label: string; hint?: string; disabled?: boolean } | "hr")[] = (() => {
    if (!ctxMenu) return [];
    const r = ctxMenu.range;
            const canRows = sheet && canEdit;
    const items: ({ id: string; label: string; hint?: string; disabled?: boolean } | "hr")[] = [
              { id: "copy", label: "Copiar", hint: "Ctrl+C" },
              ...(canEdit
                ? ([
                    { id: "cut", label: "Cortar", hint: "Ctrl+X" },
                    { id: "paste", label: "Pegar", hint: "Ctrl+V" },
                    { id: "clear", label: "Borrar contenido", hint: "Supr" },
                    "hr",
                    { id: "filldown", label: "Rellenar abajo", hint: "Ctrl+D", disabled: r.min.row === r.max.row && r.min.row === 0 },
                    { id: "fillright", label: "Rellenar a la derecha", hint: "Ctrl+R", disabled: r.min.col === r.max.col && r.min.col === 0 },
                  ] as const)
                : []),
              ...(canRows && rowOps ? (["hr", { id: "row-above", label: "Insertar fila arriba" }, { id: "row-below", label: "Insertar fila abajo" }] as const) : []),
              ...(canRows && (rowDelete || draftRows) ? ([{ id: "row-delete", label: r.max.row > r.min.row ? `Eliminar ${r.max.row - r.min.row + 1} filas` : "Eliminar fila" }] as const) : []),
              "hr",
              ...(canEdit ? ([{ id: "undo", label: "Deshacer", hint: "Ctrl+Z", disabled: undoDepth === 0 }, { id: "redo", label: "Rehacer", hint: "Ctrl+Y", disabled: redoDepth === 0 }] as const) : []),
              { id: "find", label: "Buscar y reemplazar…", hint: "Ctrl+F" },
            ];
    return items;
  })();
  const dsg = (
    <RowCheckContext.Provider value={rowCheck ?? null}>
    <HeaderContext.Provider value={headerCtx}>
    <DataSheetGrid<GenusGridRow>
      // Si cambian las columnas (otra pestaña/semana) el motor se remonta: sus encabezados no se actualizan en caliente.
      key={`${columns.map((c) => `${c.key}:${c.title}:${c.fixedWidth ? c.basis : ""}`).join("|")}#${JSON.stringify(colWidths)}`}
      ref={gridRef}
      value={displayRows}
      onChange={(next) => handleChange(next)}
      columns={gridColumns}
      rowKey="__id"
      lockRows
      addRowsComponent={false}
      disableContextMenu
      disableExpandSelection
      height={computedHeight}
      rowHeight={rowHeight}
      headerRowHeight={rowHeight}
      stickyRightColumn={stickyRight}
      gutterColumn={
        (rowCheck || draftRows
          ? { basis: gutterW, minWidth: gutterW, title: rowCheck ? <RowCheckHeader /> : "#", component: RowCheckGutterCell }
          : { basis: 44, minWidth: 44, title: "#" }) as never
      }
      rowClassName={
        rowClassName || draftRows
          ? ({ rowData }) => {
              if (isDraftRowId(rowData.__id)) return "genus-draft-row";
              const source = rowByIdRef.current.get(rowData.__id);
              return source && rowClassName ? rowClassName(source) : undefined;
            }
          : undefined
      }
      onSelectionChange={({ selection }) => describeSelection(selection)}
      onFocus={({ cell }) => {
        if (cell) editGuard.confirm({ row: cell.row, col: cell.col });
      }}
      onBlur={({ cell }) => {
        if (editGuard.end(cell ? { row: cell.row, col: cell.col } : null)) setHeldRows(null);
      }}
      onActiveCellChange={(arg) => {
        activeRef.current = arg.cell ? { col: arg.cell.col, row: arg.cell.row } : null;
        activeIdRef.current = arg.cell ? (gridRowsRef.current[arg.cell.row]?.__id ?? null) : null;
        if (arg.cell) {
          const rid = gridRowsRef.current[arg.cell.row]?.__id;
          const ck = columnKeys[arg.cell.col];
          if (rid && ck) setBarCell((prev) => (prev && prev.rowId === rid && prev.columnKey === ck && prev.row === arg.cell!.row && prev.col === arg.cell!.col ? prev : { rowId: rid, columnKey: ck, row: arg.cell!.row, col: arg.cell!.col }));
          setBarDraft(null);
        }
        if (arg.cell) lastRangeRef.current = { min: { col: arg.cell.col, row: arg.cell.row }, max: { col: arg.cell.col, row: arg.cell.row } };
        if (!arg.cell) syncSelection(null);
        else if (!selectionRef.current || (selectionRef.current.min.row === selectionRef.current.max.row && selectionRef.current.min.col === selectionRef.current.max.col)) syncSelection(null);
        onActiveCellChange(arg);
      }}
    />
    </HeaderContext.Provider>
    </RowCheckContext.Provider>
  );

  return (
    <div
      ref={rootRef}
      className="space-y-2"
      data-testid={testId}
      onKeyDownCapture={onKeyDownCapture}
      onContextMenu={onContextMenuRoot}
    >
      <div className="flex min-h-7 flex-wrap items-center gap-x-3 gap-y-1 text-xs" aria-live="polite">
        <span data-testid={`${testId}-status`} data-state={saveState} className="font-medium">
          {saveState === "saving" && <span className="text-[var(--os-text-muted)]">Guardando…</span>}
          {saveState === "saved" && (
            <span className="text-[var(--os-teal)]">Guardado</span>
          )}
          {saveState === "error" && (
            <span className="text-red-300">{failed.length > 0 && failed.every((f) => !f.permanent) ? "Sin conexión — cambios pendientes" : "No se pudo guardar"}</span>
          )}
        </span>
        {notice && (
          <span className="text-red-300" role="alert" data-testid={`${testId}-notice`}>
            {notice}
          </span>
        )}
        <span className="inline-block min-w-[14rem] text-[var(--os-text-muted)]" aria-live="polite">{selectionLabel}</span>
        <div className="ml-auto flex flex-wrap items-center gap-1">
          {sheet && rowOps && canEdit ? (
            <>
              {([
                ["above", "Insertar arriba", "Inserta una fila en blanco arriba de la selección", null],
                ["below", "Insertar abajo", "Inserta una fila en blanco debajo de la selección", null],
                ["up", "Subir", "Sube la selección una fila (Alt+↑). El orden queda guardado", ArrowUp],
                ["down", "Bajar", "Baja la selección una fila (Alt+↓). El orden queda guardado", ArrowDown],
              ] as const).map(([kind, label, title, Icon]) => (
                <Button
                  key={kind}
                  type="button"
                  variant="secondary"
                  size="sm"
                  className="h-7 px-2 text-xs"
                  onClick={() => void runRowOp(kind)}
                  disabled={rowOps.enabled === false && (kind === "up" || kind === "down")}
                  data-testid={`${testId}-row-${kind}`}
                  title={rowOps.enabled === false && (kind === "up" || kind === "down") ? "Elegí «Orden de la hoja» para mover filas" : title}
                >
                  {Icon ? <Icon className="size-3.5" aria-hidden="true" /> : null}
                  {label}
                </Button>
              ))}
            </>
          ) : null}
          {sheet && (rowDelete || draftRows) && canEdit ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="h-7 px-2 text-xs"
              onClick={() => void deleteSelectedRows()}
              data-testid={`${testId}-delete-rows`}
              title="Elimina las filas de la selección (sin motivo; se puede deshacer)"
            >
              <Trash2 className="size-3.5" aria-hidden="true" />
              Eliminar {selectedRowCount > 1 ? `${selectedRowCount} filas` : "fila"}
            </Button>
          ) : null}
          {canEdit ? (
            <>
              <Button type="button" variant="secondary" size="sm" className="h-7 px-2 text-xs" onClick={undoLast} disabled={undoDepth === 0} data-testid={`${testId}-undo`} title="Deshacer (Ctrl+Z): vuelve a guardar el valor anterior, salvo en celdas que otra persona cambió después">
                <Undo2 className="size-3.5" aria-hidden="true" />
                Deshacer
              </Button>
              <Button type="button" variant="secondary" size="sm" className="h-7 px-2 text-xs" onClick={redoLast} disabled={redoDepth === 0} data-testid={`${testId}-redo`} title="Rehacer (Ctrl+Y / Ctrl+Shift+Z)">
                <Redo2 className="size-3.5" aria-hidden="true" />
                Rehacer
              </Button>
            </>
          ) : null}
          <Button type="button" variant="secondary" size="sm" className="h-7 px-2 text-xs" onClick={() => openFind(false)} data-testid={`${testId}-find-btn`} title="Buscar y reemplazar (Ctrl+F / Ctrl+H)">
            <Replace className="size-3.5" aria-hidden="true" />
            Buscar y reemplazar
          </Button>
          {isViewActive(view) ? (
            <Button type="button" variant="secondary" size="sm" className="h-7 px-2 text-xs" onClick={() => setView(EMPTY_VIEW)} data-testid={`${testId}-clear-view`} title="Quita el orden y los filtros de las columnas (no cambia ningún dato)">
              <X className="size-3.5" aria-hidden="true" />
              Quitar orden / filtros
            </Button>
          ) : null}
          {Object.keys(colWidths).length > 0 ? (
            <Button type="button" variant="secondary" size="sm" className="h-7 px-2 text-xs" onClick={() => applyWidths(() => ({}))} data-testid={`${testId}-reset-widths`} title="Vuelve al ancho original de las columnas">
              Restablecer anchos
            </Button>
          ) : null}
        </div>
      </div>

      {findOpen ? (
        <div className="flex flex-wrap items-center gap-2 rounded border border-[var(--os-border)] bg-[var(--os-surface)] p-2 text-xs" role="search" data-grid-panel data-testid={`${testId}-find-panel`}
          onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); closeFind(); } }}>
          <input ref={findInputRef} value={findText} onChange={(e) => setFindText(e.target.value)} placeholder="Buscar" aria-label="Buscar" autoComplete="off"
            className="h-8 w-44 rounded border border-[var(--os-border)] bg-[var(--os-surface)] px-2" data-testid={`${testId}-find-text`}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); goMatch(e.shiftKey ? -1 : 1); } }} />
          <span className="min-w-20 text-[var(--os-text-muted)]" data-testid={`${testId}-find-count`} aria-live="polite">
            {findText ? `${matches.length ? `${curIdx + 1} de ${matches.length} · ` : "Sin resultados · "}${matches.length} celda${matches.length === 1 ? "" : "s"} en ${new Set(matches.map((m) => m.rowId)).size} fila${new Set(matches.map((m) => m.rowId)).size === 1 ? "" : "s"}` : "Escribí qué buscar."}
          </span>
          <Button type="button" variant="secondary" size="sm" className="h-7 px-2 text-xs" disabled={matches.length === 0} onClick={() => goMatch(-1)} data-testid={`${testId}-find-prev`} aria-label="Anterior"><ChevronUp className="size-3.5" aria-hidden="true" /></Button>
          <Button type="button" variant="secondary" size="sm" className="h-7 px-2 text-xs" disabled={matches.length === 0} onClick={() => goMatch(1)} data-testid={`${testId}-find-next`} aria-label="Siguiente"><ChevronDown className="size-3.5" aria-hidden="true" /></Button>
          <select value={findCol} onChange={(e) => setFindCol(e.target.value)} aria-label="Dónde buscar" className="h-8 rounded border border-[var(--os-border)] bg-[var(--os-surface)] px-1" data-testid={`${testId}-find-col`}>
            <option value="">Toda la tabla</option>
            {findRange ? <option value={FIND_SELECTION}>Solo la selección</option> : null}
            {columns.map((c) => (<option key={c.key} value={c.key}>Columna: {c.title}</option>))}
          </select>
          <label className="flex items-center gap-1"><input type="checkbox" checked={findCase} onChange={(e) => setFindCase(e.target.checked)} data-testid={`${testId}-find-case`} /> Mayúsculas</label>
          <label className="flex items-center gap-1"><input type="checkbox" checked={findWhole} onChange={(e) => setFindWhole(e.target.checked)} data-testid={`${testId}-find-whole`} /> Celda completa</label>
          {canEdit ? (
            <>
              <input ref={replaceInputRef} value={replaceText} onChange={(e) => { setReplaceText(e.target.value); setReplaceConfirm(false); }} placeholder="Reemplazar por" aria-label="Reemplazar por" autoComplete="off"
                className="h-8 w-40 rounded border border-[var(--os-border)] bg-[var(--os-surface)] px-2" data-testid={`${testId}-replace-text`}
                onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); doReplaceOne(); } }} />
              <Button type="button" variant="secondary" size="sm" className="h-7 px-2 text-xs" disabled={matches.length === 0} onClick={doReplaceOne} data-testid={`${testId}-replace-one`}>Reemplazar</Button>
              {replaceConfirm ? (
                <Button type="button" size="sm" className="h-7 px-2 text-xs" disabled={!replacePlan || replacePlan.diffs.length === 0} onClick={doReplaceAll} data-testid={`${testId}-replace-confirm`}>
                  Confirmar: reemplazar {replacePlan?.diffs.length ?? 0} celda{replacePlan?.diffs.length === 1 ? "" : "s"}
                </Button>
              ) : (
                <Button type="button" size="sm" className="h-7 px-2 text-xs" disabled={!replacePlan || replacePlan.diffs.length === 0} onClick={() => ((replacePlan?.diffs.length ?? 0) > 1 ? setReplaceConfirm(true) : doReplaceAll())} data-testid={`${testId}-replace-all`}>
                  Reemplazar todo
                </Button>
              )}
              {replacePlan && findText ? (
                <span className="w-full text-[11px] text-[var(--os-text-muted)]" data-testid={`${testId}-replace-preview`}>
                  Se reemplazarían {replacePlan.diffs.length} celda{replacePlan.diffs.length === 1 ? "" : "s"} en {replacePlan.rows} fila{replacePlan.rows === 1 ? "" : "s"}, en un solo lote y con Deshacer
                  {replaceBlockedNote(replacePlan).length ? ` · ${replaceBlockedNote(replacePlan).join(" · ")}` : ""}.
                </span>
              ) : null}
            </>
          ) : null}
          <Button type="button" variant="secondary" size="sm" className="ml-auto h-7 px-2 text-xs" onClick={closeFind} data-testid={`${testId}-find-close`}>Cerrar</Button>
        </div>
      ) : null}

      <div className="flex items-center gap-2 text-xs" data-grid-panel data-testid={`${testId}-formula-bar`}>
        <span className="min-w-24 max-w-64 shrink-0 truncate font-medium text-[var(--os-text-muted)]" data-testid={`${testId}-formula-label`} title={barRow && barCol ? `${barCol.title} · fila ${barRowIdx + 1}` : ""}>
          {barRow && barCol ? `${barCol.title} · ${barRowIdx + 1}` : "Celda"}
        </span>
        <input
          value={barDraft ?? barShown}
          readOnly={!barRow || !canEdit || Boolean(barProtected) || (barCol?.kind === "bool")}
          onChange={(e) => { if (barDraft === null) setBarBase(barShown); setBarDraft(e.target.value); }}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter") { e.preventDefault(); commitBar(); }
            else if (e.key === "Escape") { e.preventDefault(); setBarDraft(null); window.setTimeout(() => barCell && gridRef.current?.setActiveCell({ col: barCell.col, row: barCell.row }), 0); }
          }}
          onBlur={() => { if (barDraft !== null) commitBar(); }}
          aria-label="Contenido de la celda activa"
          title={barProtected ? `Protegida: ${barProtected}` : "Contenido completo de la celda activa (Enter guarda, Esc cancela)"}
          autoComplete="off"
          className="h-7 min-w-0 flex-1 rounded border border-[var(--os-border)] bg-[var(--os-surface)] px-2 read-only:text-[var(--os-text-muted)]"
          data-testid={`${testId}-formula-input`}
        />
        {barProtected ? <Lock className="size-3.5 shrink-0 text-[var(--os-text-muted)]" aria-label={barProtected} /> : null}
      </div>

      {sheet && canEdit ? (
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Acciones de celdas (táctil)" data-testid={`${testId}-touchbar`}>
          {([
            ["copy", "Copiar", Copy, touchCopy],
            ["paste", "Pegar", ClipboardPaste, touchPaste],
            ["clear", "Borrar", Eraser, touchClear],
            ["filldown", "Rellenar", Rows3, openFillMenu],
          ] as const).map(([id, label, Icon, fn]) => (
            <button
              key={id}
              type="button"
              className="inline-flex min-h-11 items-center gap-1 rounded border border-[var(--os-border)] bg-[var(--os-surface)] px-3 text-xs font-medium"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void fn()}
              data-testid={`${testId}-touch-${id}`}
            >
              <Icon className="size-4" aria-hidden="true" /> {label}
            </button>
          ))}
          <span className="text-[11px] text-[var(--os-text-muted)]">Con el dedo: tocá una celda; mantené y arrastrá para elegir un rango.</span>
        </div>
      ) : null}

      {sheet && canEdit && fillMenu ? (
        <div className="space-y-2 rounded border border-[var(--os-border)] bg-[var(--os-surface)] p-3 text-xs" role="dialog" aria-label="Rellenar" data-testid={`${testId}-fill-menu`} onKeyDown={(e) => e.key === "Escape" && setFillMenu(null)}>
          {fillMenu.preview ? (
            <div data-testid={`${testId}-fill-menu-preview`}>
              <p className="font-semibold">Vista previa — {fillMenu.preview.mode === "series" ? "Rellenar en orden numérico" : "Rellenar igual"}</p>
              <p>Se van a modificar {fillMenu.preview.diffs.length} celda{fillMenu.preview.diffs.length === 1 ? "" : "s"} ({fillMenu.preview.overwrites} con datos existentes).</p>
              <ul className="list-disc pl-5 text-[var(--os-text-muted)]">{fillMenu.preview.samples.map((x) => <li key={x}>{x}</li>)}</ul>
              <div className="mt-2 flex gap-2">
                <button type="button" className="min-h-11 rounded border border-[var(--os-teal)] bg-[var(--os-teal-soft)] px-3 font-semibold" onClick={() => { const pv = fillMenu.preview!; setFillMenu(null); processDiffs(pv.diffs, pv.skipped, pv.notes); }} data-testid={`${testId}-fill-menu-apply`}>Aplicar (se puede deshacer)</button>
                <button type="button" className="min-h-11 rounded border border-[var(--os-border)] px-3" onClick={() => setFillMenu(null)} data-testid={`${testId}-fill-menu-cancel`}>Cancelar</button>
              </div>
            </div>
          ) : (
            <>
              <p className="font-semibold">Rellenar las celdas seleccionadas a partir de la primera</p>
              <div className="flex flex-wrap gap-2">
                <button type="button" disabled={fillMenu.seriesReason !== null} className="min-h-11 rounded border border-[var(--os-border)] px-3 font-medium disabled:cursor-not-allowed disabled:opacity-50" onClick={() => chooseFill("series")} data-testid={`${testId}-fill-menu-series`} title={fillMenu.seriesReason ?? undefined}>
                  RELLENAR EN ORDEN NUMÉRICO <span className="block font-normal text-[var(--os-text-muted)]">1, 2, 3, 4…</span>
                </button>
                <button type="button" className="min-h-11 rounded border border-[var(--os-border)] px-3 font-medium" onClick={() => chooseFill("copy")} data-testid={`${testId}-fill-menu-copy`}>
                  RELLENAR IGUAL <span className="block font-normal text-[var(--os-text-muted)]">1, 1, 1, 1…</span>
                </button>
                <button type="button" className="min-h-11 rounded border border-[var(--os-border)] px-3 text-[var(--os-text-muted)]" onClick={() => setFillMenu(null)} data-testid={`${testId}-fill-menu-close`}>Cerrar</button>
              </div>
              {fillMenu.seriesReason ? <p className="text-amber-300" data-testid={`${testId}-fill-menu-series-reason`}>Orden numérico no disponible: {fillMenu.seriesReason}</p> : null}
            </>
          )}
        </div>
      ) : null}

      {/* Alto reservado: que aparezca o desaparezca la opción de relleno NO corre la hoja (ni a mitad de un arrastre con mouse o dedo). */}
      <div className={canEdit ? "min-h-7" : undefined}>
      {fillChipValid && fillChip ? (
        <div className="flex flex-wrap items-center gap-2 text-xs" data-testid={`${testId}-fill-chip`} role="group" aria-label="Opciones de relleno">
          <span className="text-[var(--os-text-muted)]">Relleno: {fillChip.note}</span>
          {(["series", "copy"] as const).map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => (fillChip.mode === m ? undefined : applyFill(fillChip.plan, m))}
              data-testid={`${testId}-fill-${m}`}
              aria-pressed={fillChip.mode === m}
              className={`rounded border px-2 py-0.5 ${
                fillChip.mode === m
                  ? "border-[var(--os-teal)] bg-[var(--os-teal-soft)] font-semibold text-[var(--os-text)]"
                  : "border-[var(--os-border)] text-[var(--os-text-muted)] hover:bg-[var(--os-teal-soft)]/50"
              }`}
            >
              {m === "series" ? "Rellenar en orden numérico" : "Rellenar igual"}
            </button>
          ))}
        </div>
      ) : null}
      </div>
      {sheet && rowDeleteResult ? (
        <div className="flex flex-wrap items-center gap-2 text-xs" data-testid={`${testId}-delete-result`} role="status">
          <span className="text-[var(--os-text)]">{rowDeleteResult.message}</span>
          {rowDeleteResult.undo ? (
            <button
              type="button"
              className="rounded border border-[var(--os-teal)] px-2 py-0.5 font-semibold text-[var(--os-teal)] hover:bg-[var(--os-teal-soft)]/50"
              onClick={() => {
                const undo = rowDeleteResult.undo;
                setRowDeleteResult(null);
                void undo?.();
              }}
              data-testid={`${testId}-delete-undo`}
            >
              Deshacer eliminación
            </button>
          ) : null}
        </div>
      ) : null}

      {failed.length > 0 && (
        <div
          className="space-y-1 rounded-[var(--os-radius-sm)] border border-red-400/50 bg-[color-mix(in_srgb,#ef4444_18%,var(--os-surface,#0f2634))] p-2 text-xs text-[var(--os-text)]"
          role="alert"
          data-testid={`${testId}-failed`}
        >
          {failed.map((batch) => (
            <div key={batch.id} className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-red-300">
                🔴 {batch.changes.length === 1
                  ? `${batch.changes[0]!.rowLabel} · ${batch.changes[0]!.columnTitle}: ${previewValue(batch.changes[0]!.oldValue)} → ${previewValue(batch.changes[0]!.newValue)}`
                  : `${batch.changes.length} cambios`}{" "}
                sin guardar — {batch.message}
                {batch.permanent ? " Corregí el valor o descartá el cambio." : ""}
              </span>
              {batch.permanent ? null : (
                <Button type="button" size="sm" variant="secondary" className="h-6 px-2 text-xs" onClick={() => retryFailed(batch)}>
                  Reintentar
                </Button>
              )}
              <Button type="button" size="sm" variant="secondary" className="h-6 px-2 text-xs" onClick={() => discardFailed(batch)}>
                Descartar
              </Button>
              {batch.details && batch.details.length > 1 ? (
                <details className="w-full text-[11px]" data-testid={`${testId}-failed-details`}>
                  <summary className="cursor-pointer font-medium">Ver las {batch.details.length} celdas rechazadas</summary>
                  <ul className="mt-1 max-h-40 list-disc overflow-y-auto pl-5">
                    {batch.details.slice(0, 60).map((d, i) => (
                      <li key={i}>
                        {d.label}: {d.message}
                      </li>
                    ))}
                  </ul>
                  {batch.details.length > 60 ? <p>… y {batch.details.length - 60} más.</p> : null}
                </details>
              ) : null}
              {onReload && /Recarg|modific/i.test(batch.message) && (
                <Button type="button" size="sm" variant="secondary" className="h-6 px-2 text-xs" onClick={onReload}>
                  Recargar datos
                </Button>
              )}
            </div>
          ))}
        </div>
      )}

      {inlineReason && (
        <div
          className={`flex flex-wrap items-center gap-2 rounded-[var(--os-radius-sm)] border px-2 py-1.5 text-xs ${sheet ? "border-amber-400/50 bg-amber-400/10 text-[var(--os-text)]" : "border-amber-400 bg-amber-50"}`}
          data-testid={`${testId}-inline-reason`}
          role="group"
          aria-label="Motivo del cambio"
        >
          <span className={`font-medium ${sheet ? "" : "text-amber-950"}`}>
            {inlineReason.changes[0]!.rowLabel} · {inlineReason.changes[0]!.columnTitle}: {previewValue(inlineReason.changes[0]!.oldValue)} →{" "}
            <strong>{previewValue(inlineReason.changes[0]!.newValue)}</strong>
          </span>
          <span className={sheet ? "text-amber-200" : "text-amber-900"}>{inlineReason.prompt}</span>
          <input
            autoFocus
            value={inlineText}
            onChange={(e) => setInlineText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                applyInlineReason(inlineText);
              } else if (e.key === "Escape") {
                e.preventDefault();
                cancelInlineReason();
              }
            }}
            placeholder="Motivo + Enter"
            className={`h-7 min-w-[14rem] flex-1 rounded border px-2 text-xs ${sheet ? "border-amber-400/50 bg-[var(--os-surface)] text-[var(--os-text)] placeholder:text-[var(--os-text-muted)]" : "border-amber-400 bg-white text-slate-900 placeholder:text-slate-500"}`}
            data-testid={`${testId}-inline-reason-input`}
          />
          {["Conteo físico", "Corrección de carga", "Merma o rotura", "Devolución a proveedor"].map((m) => (
            <Button key={m} type="button" size="sm" variant="secondary" className="h-6 px-2 text-xs" onClick={() => applyInlineReason(m)}>
              {m}
            </Button>
          ))}
          <Button type="button" size="sm" variant="secondary" className="h-6 px-2 text-xs" onClick={cancelInlineReason} data-testid={`${testId}-inline-reason-cancel`}>
            Cancelar
          </Button>
        </div>
      )}

      <div className={`genus-grid overflow-hidden rounded-[var(--os-radius-sm)] border border-[var(--os-border)] ${sheet ? "genus-sheet" : ""}`}>
        {sheet ? (
          <>
            <div className="genus-sheet-body">
              <div className="genus-sheet-frame" ref={wrapRef} data-testid={`${testId}-frame`}>
                {dsg}
                <FrozenFirstColumn
                  scroller={scroller}
                  rows={gridRows}
                  columnKey={columnKeys[0]}
                  title={columns[0]?.title ?? ""}
                  rowHeight={rowHeight}
                  onSelectRow={(row) => gridRef.current?.setSelection({ min: { col: 0, row }, max: { col: columns.length - 1, row } })}
                  testId={testId}
                  gutterWidth={gutterW}
                />
                {sheetOverlay}
              </div>
              <SheetVScrollbar scroller={scroller} testId={testId} />
            </div>
            <div className="genus-sheet-foot" ref={footRef} style={{ paddingRight: SHEET_BAR_SIZE }}>
              <SheetHScrollbar scroller={scroller} testId={testId} />
            </div>
          </>
        ) : (
          <div className="genus-grid-frame" ref={wrapRef} data-testid={`${testId}-frame`}>
            {dsg}
            {sheetOverlay}
          </div>
        )}
      </div>

      {draftRows && canEdit ? (
        <DraftInfo
          drafts={drafts}
          requiredKeys={draftRows.requiredKeys}
          titleOf={(k) => columnByKey.get(k)?.title ?? k}
          testId={testId}
          onAddRows={() => {
            // Filas FIJADAS: sobreviven a cualquier sincronización, se guardan como borradores vacíos en PostgreSQL y se borran solo a mano.
            setDrafts((prev) => [...prev, ...Array.from({ length: 10 }, () => newDraft(makeDraftId, true))]);
            draftRemote.touch();
          }}
          onRetry={(id) => void submitDraft(id)}
          remote={Boolean(draftRows.remote)}
          onConfirm={(ids) => ids.forEach((id) => void submitDraft(id))}
        />
      ) : null}
      {hint && <p className="text-[11px] text-[var(--os-text-muted)]">{hint}</p>}

      {resizeGuide ? <div aria-hidden="true" style={{ position: "fixed", left: resizeGuide.x, top: resizeGuide.top, height: resizeGuide.height, width: 2, background: "var(--os-teal, #0f766e)", zIndex: 70, pointerEvents: "none" }} data-testid={`${testId}-resize-guide`} /> : null}

      {ctxMenu && typeof document !== "undefined" ? createPortal(
        <div
          className="genus-ctx-menu"
          role="menu"
          aria-label="Menú de celdas"
          data-testid={`${testId}-ctx-menu`}
          ref={placeCtxMenu}
          style={{ left: ctxMenu.x, top: ctxMenu.y }}
          onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
          onPointerDown={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
        >
          {ctxItems.map((it, i) =>
            it === "hr" ? (
              <hr key={`hr${i}`} />
            ) : (
              <button key={it.id} type="button" role="menuitem" disabled={it.disabled} onClick={() => void runCtx(it.id)} data-testid={`${testId}-ctx-${it.id}`}>
                <span>{it.label}</span>
                {it.hint ? <kbd>{it.hint}</kbd> : null}
              </button>
            )
          )}
        </div>
        , document.body) : null}

      <Dialog open={preview !== null} onOpenChange={(open) => !open && setPreview(null)}>
        <DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto" data-testid={`${testId}-preview`}>
          <DialogHeader>
            <DialogTitle>
              {preview && preview.changes.length === 0 && preview.invalid.length === 0
                ? "Celdas protegidas"
                : "Revisar cambios antes de guardar"}
            </DialogTitle>
            <DialogDescription>
              {preview
                ? `${preview.changes.length} válido${preview.changes.length === 1 ? "" : "s"} · ${preview.invalid.length} con error · ${preview.skipped.length} en celdas protegidas`
                : ""}
            </DialogDescription>
          </DialogHeader>
          {preview && (
            <div className="space-y-3 text-sm">
              {preview.notes && preview.notes.length > 0 && (
                <p className="rounded border border-[var(--os-border)] px-3 py-2 text-xs text-[var(--os-text-muted)]" data-testid={`${testId}-preview-notes`}>
                  {preview.notes.join(" · ")}
                </p>
              )}
              {preview.stockNote && (
                <p className="rounded border border-amber-400/60 bg-amber-400/10 px-3 py-2 text-xs" data-testid={`${testId}-stock-note`}>
                  {preview.stockNote}
                </p>
              )}
              {preview.skipped.length > 0 && (
                <section>
                  <h4 className="font-semibold text-red-300">
                    {preview.skipped.length} celda(s) protegidas — NO se modifican
                  </h4>
                  <ul className="mt-1 max-h-32 overflow-y-auto text-xs">
                    {preview.skipped.slice(0, 30).map((s, i) => (
                      <li key={i}>
                        {s.rowLabel} · {s.columnTitle}: {s.reason}
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {preview.invalid.length > 0 && (
                <section>
                  <h4 className="font-semibold text-red-300">{preview.invalid.length} valor(es) inválidos — NO se guardan</h4>
                  <ul className="mt-1 max-h-32 overflow-y-auto text-xs">
                    {preview.invalid.slice(0, 30).map(({ change, message }, i) => (
                      <li key={i}>
                        {change.rowLabel} · {change.columnTitle} “{change.newValue}”: {message}
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              {preview.reasonPrompt && (
                <section>
                  <label className="block text-xs font-semibold" htmlFor={`${testId}-reason`}>
                    {preview.reasonPrompt}
                  </label>
                  <textarea
                    id={`${testId}-reason`}
                    data-testid={`${testId}-reason`}
                    value={reasonText}
                    onChange={(e) => setReasonText(e.target.value)}
                    rows={2}
                    className="mt-1 w-full rounded border border-[var(--os-border)] bg-[var(--os-surface)] px-2 py-1 text-sm"
                    placeholder={`Motivo (mín. ${minReasonLength} caracteres)`}
                  />
                </section>
              )}
              {preview.changes.length > 0 && (
                <section>
                  <h4 className="font-semibold">Se guardarán {preview.changes.length} celda(s)</h4>
                  <div className="mt-1 max-h-56 overflow-y-auto rounded border border-[var(--os-border)]">
                    <table className="w-full text-xs">
                      <thead className="sticky top-0 bg-[var(--os-bg)] text-left">
                        <tr>
                          <th className="px-2 py-1">Registro</th>
                          <th className="px-2 py-1">Columna</th>
                          <th className="px-2 py-1">Antes</th>
                          <th className="px-2 py-1">Después</th>
                        </tr>
                      </thead>
                      <tbody>
                        {preview.changes.slice(0, 100).map((c, i) => (
                          <tr key={i} className="border-t border-[var(--os-border)]">
                            <td className="px-2 py-1 font-mono">{c.rowLabel}</td>
                            <td className="px-2 py-1">{c.columnTitle}</td>
                            <td className="px-2 py-1 text-[var(--os-text-muted)]">{previewValue(c.oldValue)}</td>
                            <td className="px-2 py-1 font-medium">{previewValue(c.newValue)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  {preview.changes.length > 100 && (
                    <p className="mt-1 text-xs text-[var(--os-text-muted)]">… y {preview.changes.length - 100} más.</p>
                  )}
                </section>
              )}
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setPreview(null)}>
              {preview && preview.changes.length === 0 ? "Entendido" : "Cancelar (no guardar nada)"}
            </Button>
            {preview && preview.changes.length > 0 && (
              <Button
                type="button"
                variant="primary"
                onClick={applyPreview}
                disabled={Boolean(preview.reasonPrompt) && reasonText.trim().length < minReasonLength}
                data-testid={`${testId}-preview-apply`}
              >
                {preview.invalid.length + preview.skipped.length > 0
                  ? `Guardar solo las ${preview.changes.length} válidas`
                  : `Guardar ${preview.changes.length} cambio${preview.changes.length === 1 ? "" : "s"}`}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
