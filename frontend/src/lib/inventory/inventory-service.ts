import { freshAfterReset } from "./me-reset";
/**
 * Servicio de inventario ME/MP — reglas de negocio, stock y avisos.
 * Persistencia vía MemoryInventoryRepo (tests) o Drizzle (Neon).
 */

import { createHash, randomUUID } from "node:crypto";
import type { SectorId } from "@/types/operational/sector";
import {
  calcControlEstado,
  calcDiasAlVence,
  calcFalta,
  calcMeAlertLevel,
  calcMpEstadoStock,
  calcMpEstadoVencimiento,
  formatMeBultosDisplay,
  meIngresoTotal,
  multiplyTotal,
  parseOptionalNumber,
} from "./calcs";
import { normalizeOptionalReason, sanitizeOptionalReason } from "@/lib/lifecycle/reason";
import { ME_CODIGO_REQUIRED_MSG, normalizeMeCodigo } from "./me-codigo";
import { computeMeStock, meSalidaCantidad, meSalidaDescuentaStock, meSalidaOaKey, meOaBaseReinicio } from "./me-stock-calc";
import { manualSalidaStockError, meSalidaMotivo } from "./me-sheet-edit";
import {
  rebuildMeInventarioByCodigo,
  type MeInventarioRebuildReport,
} from "./me-inventario-rebuild";
import type { MemoryInventoryRepo, StockAjuste } from "./memory-repo";
import {
  ME_ALERT_NOTIFY_SECTORS,
  canReadInventory,
  canWriteInventory,
  canWriteOaMeSalida,
  type InventoryModule,
} from "./rbac";
import type {
  InventoryAudit,
  MeAlert,
  MeAlertStatus,
  MeIngresoRow,
  MeInventarioViewRow,
  MeMaterial,
  MeSalidaRow,
  MpCompraRow,
  MpControlRow,
  MpIngresoRow,
  MpIngresoStatus,
  MpStockRow,
} from "./types";
import {
  MP_INTERNAL_CODIGO_PREFIX,
  isMpInternalCodigo,
  mpInternalCodigoForIngreso,
} from "./types";
import {
  INVENTORY_AUTO_REASON,
  INVENTORY_REASON_FIELDS,
  MAX_INVENTORY_CELL_CHANGES,
  inventoryCellProtection,
  isInventoryCellField,
  parseDisplayedNumber,
  validateInventoryValue,
  type InventoryCellChange,
  type InventoryCellResource,
  type InventoryCellResult,
} from "./cell-edit";
import { hasDepositoRights } from "@/lib/sectors/deposito-general";


const DRAFT_NO_STOCK_MSG =
  "Guardado sin afectar Stock: falta Cantidad/Total > 0";

function normalizeMpCodigoLocal(codigo: string): string {
  return codigo.trim().replace(/\s+/g, " ").toUpperCase();
}

function isBusinessMpCodigo(codigo: string): boolean {
  const n = normalizeMpCodigoLocal(codigo);
  // «..», «-», «.»: no es un código (sin letras ni números) → se trata como ingreso sin código de proveedor.
  return /[\p{L}\p{N}]/u.test(n) && !n.startsWith(MP_INTERNAL_CODIGO_PREFIX);
}

/** Cantidad efectiva para stock: TOTAL si > 0, si no CANTIDAD. */
export function mpIngresoImpactQty(row: {
  total: number | null;
  cantidad: number | null;
}): number {
  if (row.total != null && Number.isFinite(row.total) && row.total > 0) {
    return row.total;
  }
  if (row.cantidad != null && Number.isFinite(row.cantidad) && row.cantidad > 0) {
    return row.cantidad;
  }
  return 0;
}

/** Confirmable con qty>0; el código de negocio es opcional (se asigna identidad interna). */
export function canConfirmMpIngreso(qty: number): boolean {
  return qty > 0;
}

export type InventoryActor = {
  email: string;
  sector: SectorId;
  displayName?: string;
  /** Superadmin allowlist (GENUS_SUPERADMIN_EMAIL): bypass de escritura sectorial. */
  isSuperadmin?: boolean;
};

export type InventoryNotificationPayload = {
  kind: "me_aviso";
  title: string;
  message: string;
  sectors: SectorId[];
  href?: string;
  alertId: string;
};

type OaMeShortageLite = {
  codigo: string;
  material: string;
  materialId: string | null;
  stockDisponible: number;
  cantidadSolicitada: number;
  diferencia: number;
};

function nowIso() {
  return new Date().toISOString();
}

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

/** Fecha (aaaa-mm-dd, hora local) dentro de `days` días: «Días al vence» editado → vencimiento. */
function addDaysIso(days: number, today = new Date()): string {
  const d = new Date(today);
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() + days);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** ISO estrictamente posterior a `prev` (la versión debe cambiar siempre, incluso dentro del mismo ms). */
function bumpIso(prev: string): string {
  return new Date(Math.max(Date.now(), new Date(prev).getTime() + 1)).toISOString();
}

export class InventoryForbiddenError extends Error {
  status = 403;
  code = "FORBIDDEN";
  constructor(message: string) {
    super(message);
    this.name = "InventoryForbiddenError";
  }
}

export class InventoryValidationError extends Error {
  status = 400;
  code = "VALIDATION";
  shortages?: OaMeShortageLite[];
  constructor(message: string, shortages?: OaMeShortageLite[]) {
    super(message);
    this.name = "InventoryValidationError";
    this.shortages = shortages;
  }
}

export class InventoryNotFoundError extends Error {
  status = 404;
  code = "NOT_FOUND";
  constructor(message: string) {
    super(message);
    this.name = "InventoryNotFoundError";
  }
}

export type MeIngresoStockSummary = {
  codigo: string;
  ingresoRegistrado: number;
  /** Consumo OA activo acumulado (positivo). */
  consumoAcumulado: number;
  stockActual: number;
  negativo: boolean;
  /** Ya existía consumo OA registrado antes de cargar este ingreso. */
  ingresoTardio: boolean;
};

export type MeLedgerEntry = {
  id: string;
  tipo: "INGRESO" | "CONSUMO" | "AJUSTE";
  /** Con signo: ingreso +, consumo −. */
  cantidad: number;
  /** Fecha efectiva del movimiento. */
  fecha: string;
  /** Cuándo se cargó en GENUS OS. */
  createdAt: string;
  usuario: string;
  origen: string;
  oaNumber: string | null;
  observacion: string;
  anulado: boolean;
  saldo: number;
};

type NotifyFn = (payload: InventoryNotificationPayload) => void | Promise<void>;

/** UUID estable (formato v5) derivado de una clave de idempotencia. */
function uuidFromKey(key: string): string {
  const h = createHash("sha1").update(`genus-me-oa:${key}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export class InventoryService {
  private notifyFn: NotifyFn | null = null;

  constructor(private readonly repo: MemoryInventoryRepo) {}

  onNotify(fn: NotifyFn) {
    this.notifyFn = fn;
  }

  private guard(actor: InventoryActor | null | undefined, module: InventoryModule, write: boolean) {
    if (!actor?.sector) {
      throw new InventoryForbiddenError("actorSectorId requerido");
    }
    if (write) {
      if (actor.isSuperadmin) return;
      if (!canWriteInventory(actor.sector, module)) {
        throw new InventoryForbiddenError(`Sector ${actor.sector} no puede escribir ${module}`);
      }
    } else if (!canReadInventory(actor.sector, module)) {
      throw new InventoryForbiddenError(`Sector ${actor.sector} no puede leer ${module}`);
    }
  }

  private audit(
    actor: InventoryActor,
    module: string,
    entityId: string,
    action: string,
    before: Record<string, unknown> | null,
    after: Record<string, unknown> | null,
    reason: string | null = null
  ) {
    const row: InventoryAudit = {
      id: randomUUID(),
      module,
      entityId,
      action,
      actor: actor.email,
      actorSector: actor.sector,
      reason,
      before,
      after,
      createdAt: nowIso(),
    };
    this.repo.addAudit(row);
    return row;
  }

  // ─── ME Ingresos ───────────────────────────────────────────

  listMeIngresos(actor: InventoryActor, options: { includeAnulado?: boolean } = {}) {
    this.guard(actor, "me_ingresos", false);
    const rows = this.repo.listMeIngresos();
    if (options.includeAnulado) return rows;
    return rows.filter((row) => !row.anulado);
  }

  /**
   * HISTORIAL PERMANENTE de recepciones (Depósito → Ingresos): TODOS los ingresos registrados, también los ya incorporados al stock
   * y los anulados (se muestran marcados; no suman). Cada fila trae la unidad del material (solo lectura). No modifica nada.
   */
  listMeIngresosHistorial(actor: InventoryActor): Array<MeIngresoRow & { unidad: string }> {
    this.guard(actor, "me_ingresos", false);
    return this.repo.listMeIngresos().map((row) => {
      const mat = (row.materialId ? this.repo.getMeMaterial(row.materialId) : null) ?? this.repo.findMeMaterialByCodigo(normalizeMeCodigo(row.codigo));
      return { ...row, unidad: mat?.unidad ?? "" };
    });
  }

  upsertMeIngreso(
    actor: InventoryActor,
    input: Partial<MeIngresoRow> & { id?: string; permitirDuplicado?: boolean }
  ) {
    this.guard(actor, "me_ingresos", true);
    const existing = input.id ? this.repo.getMeIngreso(input.id) : null;
    if (existing?.anulado) {
      throw new InventoryValidationError("No se puede editar un ingreso anulado.");
    }
    const bultos = parseOptionalNumber(input.bultos);
    const cantidad = parseOptionalNumber(input.cantidad);
    const total = meIngresoTotal(bultos, cantidad);
    const now = nowIso();
    const codigo = normalizeMeCodigo(input.codigo ?? existing?.codigo ?? "");
    if (!codigo) {
      throw new InventoryValidationError(ME_CODIGO_REQUIRED_MSG);
    }
    // Identidad solo por código (materialId es hint si coincide; no agrupa por nombre).
    // Corregir un ingreso ANTERIOR al reinicio no crea ni reactiva filas de inventario.
    const historic = existing?.reinicio && codigo === normalizeMeCodigo(existing.codigo) && existing.materialId ? this.repo.getMeMaterial(existing.materialId) : null;
    const material = historic ?? this.resolveOrCreateMeMaterial(actor, {
      materialId: input.materialId ?? existing?.materialId ?? null,
      codigo,
      descripcion: input.descripcionInsumo ?? existing?.descripcionInsumo ?? "",
      ubicacion: input.ubicacion ?? existing?.ubicacion ?? "",
      cliente: input.cliente ?? existing?.cliente ?? "",
    });

    const row: MeIngresoRow = {
      ...(existing?.reinicio ? { reinicio: existing.reinicio } : {}),
      id: existing?.id ?? input.id ?? randomUUID(),
      fecha: input.fecha ?? existing?.fecha ?? todayIso(),
      ingresoNro: input.ingresoNro ?? existing?.ingresoNro ?? this.nextMeIngresoNro(),
      proveedor: input.proveedor ?? existing?.proveedor ?? "",
      cliente: input.cliente ?? existing?.cliente ?? "",
      producto: (input.producto ?? existing?.producto ?? "").trim(),
      // El pedido y el snapshot de DIFERENCIA los resuelve el servidor (cliente + producto); acá solo se conservan si nada relevante cambió.
      pedidoId: existing && (input.producto ?? existing.producto ?? "").trim() === (existing.producto ?? "").trim() && (input.cliente ?? existing.cliente) === existing.cliente ? (existing.pedidoId ?? null) : null,
      difSnapshot: existing && total === existing.total && codigo === normalizeMeCodigo(existing.codigo) && (input.producto ?? existing.producto ?? "").trim() === (existing.producto ?? "").trim() && (input.cliente ?? existing.cliente) === existing.cliente ? (existing.difSnapshot ?? null) : null,
      remitoNro: input.remitoNro ?? existing?.remitoNro ?? "",
      codigo,
      descripcionInsumo: input.descripcionInsumo ?? existing?.descripcionInsumo ?? material.descripcion,
      bultos,
      cantidad,
      total,
      ubicacion: input.ubicacion ?? existing?.ubicacion ?? material.ubicacion,
      materialId: material.id,
      anulado: false,
      anuladoAt: null,
      anuladoReason: null,
      createdBy: existing?.createdBy ?? actor.email,
      updatedBy: actor.email,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    // Pegado repetido / doble carga: mismo remito + código + cantidad + fecha que un ingreso vigente → se rechaza
    // (sumaría stock dos veces), salvo que se confirme explícitamente que es otro ingreso.
    if (!existing && !input.permitirDuplicado && row.remitoNro.trim()) {
      const dup = this.repo.listMeIngresos().find((r) => !r.anulado && r.id !== row.id && r.remitoNro.trim().toUpperCase() === row.remitoNro.trim().toUpperCase() && normalizeMeCodigo(r.codigo) === codigo && (r.total ?? null) === (row.total ?? null) && r.fecha === row.fecha);
      if (dup) throw new InventoryValidationError(`Posible duplicado: ya existe el ingreso ${dup.ingresoNro} con el mismo remito, código, cantidad y fecha. No se sumó stock dos veces.`);
    }
    // INGRESO y CONSUMO son movimientos independientes: el ingreso se persiste siempre
    // (aunque exista consumo OA previo o el saldo resulte negativo) y el stock se
    // DERIVA del ledger. Nunca se toca ni se vuelve a generar un consumo.
    this.repo.upsertMeIngreso(row);
    this.recalculateMeStock(row.materialId!);
    if (existing?.materialId && existing.materialId !== row.materialId) {
      this.recalculateMeStock(existing.materialId);
    }
    this.audit(
      actor,
      "me_ingresos",
      row.id,
      existing ? "update" : "create",
      existing as unknown as Record<string, unknown> | null,
      row as unknown as Record<string, unknown>
    );
    this.syncMeAlerts(actor, row.materialId!);
    if (existing?.materialId && existing.materialId !== row.materialId) {
      this.syncMeAlerts(actor, existing.materialId);
    }
    return row;
  }

  /**
   * Igual que `upsertMeIngreso` + resumen de saldo para la UI de Depósito
   * (ingreso registrado, consumo previo, stock actual, alerta de stock negativo).
   */
  upsertMeIngresoWithSummary(
    actor: InventoryActor,
    input: Partial<MeIngresoRow> & { id?: string }
  ): MeIngresoRow & { stockSummary: MeIngresoStockSummary } {
    const row = this.upsertMeIngreso(actor, input);
    return { ...row, stockSummary: this.buildMeIngresoStockSummary(row) };
  }

  private buildMeIngresoStockSummary(row: MeIngresoRow): MeIngresoStockSummary {
    const mat = this.repo.getMeMaterial(row.materialId!)!;
    const codigo = normalizeMeCodigo(mat.codigo);
    const consumos = this.repo
      .listMeSalidas()
      .filter((r) => r.origen === "OA" && !r.reverted && normalizeMeCodigo(r.codigo) === codigo);
    const consumoAcumulado = consumos.reduce((acc, r) => acc + (r.total ?? r.cantidad ?? 0), 0);
    return {
      codigo,
      ingresoRegistrado: row.total ?? 0,
      consumoAcumulado,
      stockActual: mat.stockActual,
      negativo: mat.stockActual < 0,
      ingresoTardio: consumos.some((c) => c.createdAt <= row.createdAt),
    };
  }

  /**
   * Historial cronológico (fecha efectiva, luego createdAt) con saldo corrido.
   * Fuente: ledger persistido (ingresos, salidas OA, ajustes). Los anulados se
   * muestran pero no afectan el saldo.
   */
  getMeLedger(actor: InventoryActor, materialId: string): MeLedgerEntry[] {
    this.guard(actor, "me_stock", false);
    const mat = this.repo.getMeMaterial(materialId);
    if (!mat) throw new InventoryNotFoundError("Material ME no encontrado.");
    const codigo = normalizeMeCodigo(mat.codigo);
    const entries: Omit<MeLedgerEntry, "saldo">[] = [];
    for (const r of this.repo.listMeIngresos()) {
      if (normalizeMeCodigo(r.codigo) !== codigo) continue;
      entries.push({
        id: r.id,
        tipo: "INGRESO",
        cantidad: r.total ?? 0,
        fecha: r.fecha,
        createdAt: r.createdAt,
        usuario: r.createdBy,
        origen: r.ingresoNro,
        oaNumber: null,
        observacion: r.remitoNro ? `Remito ${r.remitoNro}` : "",
        anulado: Boolean(r.anulado),
      });
    }
    for (const r of this.repo.listMeSalidas()) {
      if ((r.origen !== "OA" && r.descuentaStock !== true) || normalizeMeCodigo(r.codigo) !== codigo) continue;
      entries.push({
        id: r.id,
        tipo: "CONSUMO",
        cantidad: -(r.total ?? r.cantidad ?? 0),
        fecha: r.fecha,
        createdAt: r.createdAt,
        usuario: r.createdBy,
        origen: r.oaNumber ?? r.egresoNro,
        oaNumber: r.oaNumber,
        observacion: r.comentarios,
        anulado: r.reverted,
      });
    }
    for (const a of this.repo.ajustes) {
      if (a.module !== "ME" || a.entityId !== materialId) continue;
      entries.push({
        id: a.id,
        tipo: "AJUSTE",
        cantidad: a.diferencia,
        fecha: a.createdAt.slice(0, 10),
        createdAt: a.createdAt,
        usuario: a.actor,
        origen: "AJUSTE",
        oaNumber: null,
        observacion: a.motivo,
        anulado: false,
      });
    }
    entries.sort((a, b) => a.fecha.localeCompare(b.fecha) || a.createdAt.localeCompare(b.createdAt));
    let saldo = 0;
    return entries.map((e) => {
      if (!e.anulado) saldo = Number((saldo + e.cantidad).toFixed(6));
      return { ...e, saldo };
    });
  }

  deleteMeIngreso(actor: InventoryActor, id: string, reason: string) {
    return this.anularMeIngreso(actor, id, reason);
  }

  /**
   * Anula ingreso ME: revierte stock, conserva la fila (no hard delete).
   * Idempotente si ya está anulado.
   */
  anularMeIngreso(actor: InventoryActor, id: string, reason: string) {
    this.guard(actor, "me_ingresos", true);
    return this.anularMeIngresoInternal(actor, id, reason);
  }

  /**
   * Igual que `anularMeIngreso` pero sin re-chequear el guard `me_ingresos`.
   * Uso interno: cascada de eliminación de material (`deleteMeMaterial`), donde
   * el permiso ya fue validado contra `me_stock`.
   */
  private anularMeIngresoInternal(actor: InventoryActor, id: string, reason: string) {
    const trimmed = normalizeOptionalReason(reason);
    const existing = this.repo.getMeIngreso(id);
    if (!existing) throw new InventoryNotFoundError("Ingreso ME no encontrado.");
    if (existing.anulado) return existing;

    const now = nowIso();
    const row: MeIngresoRow = {
      ...existing,
      anulado: true,
      anuladoAt: now,
      anuladoReason: trimmed,
      updatedBy: actor.email,
      updatedAt: now,
    };
    // Anular un ingreso no se bloquea por saldo negativo: queda visible, no oculto.
    this.repo.upsertMeIngreso(row);
    if (existing.materialId) this.recalculateMeStock(existing.materialId);
    this.audit(
      actor,
      "me_ingresos",
      id,
      "anular",
      existing as unknown as Record<string, unknown>,
      row as unknown as Record<string, unknown>,
      trimmed
    );
    if (existing.materialId) this.syncMeAlerts(actor, existing.materialId);
    return row;
  }

  private nextMeIngresoNro() {
    return `ME-I-${String(this.maxNro(this.repo.listMeIngresos().map((r) => r.ingresoNro), "ME-I-") + 1).padStart(5, "0")}`;
  }

  // ─── ME Salidas ────────────────────────────────────────────

  listMeSalidas(actor: InventoryActor, options: { includeAnulado?: boolean } = {}) {
    this.guard(actor, "me_salidas", false);
    const rows = this.repo.listMeSalidas();
    if (options.includeAnulado) return rows;
    return rows.filter((row) => !row.reverted);
  }

  upsertMeSalida(
    actor: InventoryActor,
    input: Partial<MeSalidaRow> & { id?: string },
    opts?: { allowNegativeStock?: boolean; negativeReason?: string }
  ) {
    void opts;
    this.guard(actor, "me_salidas", true);
    const existing = input.id ? this.repo.getMeSalida(input.id) : null;
    const bultos = parseOptionalNumber(input.bultos);
    const cantidad = parseOptionalNumber(input.cantidad);
    // Prefer cantidad as unidades when bultos empty (salidas OA)
    const total =
      multiplyTotal(bultos, cantidad) ??
      (cantidad != null ? cantidad : null);
    const now = nowIso();
    const origen = input.origen ?? existing?.origen ?? "MANUAL";

    let materialId = input.materialId ?? existing?.materialId ?? null;
    const codigo = normalizeMeCodigo(input.codigo ?? existing?.codigo ?? "");
    if (codigo) {
      const byCode = this.repo.findMeMaterialByCodigo(codigo);
      // Código gana sobre materialId: evita acumular stocks de códigos distintos en un id.
      if (byCode) {
        materialId = byCode.id;
      } else if (materialId) {
        const byId = this.repo.getMeMaterial(materialId);
        if (byId && normalizeMeCodigo(byId.codigo) !== codigo) {
          materialId = null;
        }
      }
    }

    const row: MeSalidaRow = {
      ...(existing?.reinicio ? { reinicio: existing.reinicio } : {}),
      id: existing?.id ?? input.id ?? randomUUID(),
      fecha: input.fecha ?? existing?.fecha ?? todayIso(),
      egresoNro: input.egresoNro ?? existing?.egresoNro ?? this.nextMeEgresoNro(),
      cliente: input.cliente ?? existing?.cliente ?? "",
      remitoNro: input.remitoNro ?? existing?.remitoNro ?? "",
      descripcion: input.descripcion ?? existing?.descripcion ?? "",
      bultos,
      cantidad,
      total,
      control: input.control ?? existing?.control ?? false,
      entregado: input.entregado ?? existing?.entregado ?? false,
      comentarios: input.comentarios ?? existing?.comentarios ?? "",
      materialId,
      codigo,
      unidad: input.unidad ?? existing?.unidad ?? "u",
      origen,
      oaId: input.oaId ?? existing?.oaId ?? null,
      oaNumber: input.oaNumber ?? existing?.oaNumber ?? null,
      oaVersion: input.oaVersion ?? existing?.oaVersion ?? null,
      materialLineId: input.materialLineId ?? existing?.materialLineId ?? null,
      idempotencyKey: input.idempotencyKey ?? existing?.idempotencyKey ?? null,
      reverted: input.reverted ?? existing?.reverted ?? false,
      revertedAt: input.revertedAt ?? existing?.revertedAt ?? null,
      revertReason: input.revertReason ?? existing?.revertReason ?? null,
      motivoSalida: input.motivoSalida !== undefined ? input.motivoSalida : (existing?.motivoSalida ?? null),
      descuentaStock: false,
      createdBy: existing?.createdBy ?? actor.email,
      updatedBy: actor.email,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    // Salidas MANUALES: descuentan solo si se eligió explícitamente (o el motivo lo implica) y NUNCA si son el
    // consumo de una OA (la OA descuenta sola al entregarla: no se resta dos veces).
    if (origen !== "OA") {
      const motivo = meSalidaMotivo(row.motivoSalida);
      // Salida NUEVA de Depósito: descuenta por defecto (solo no descuenta si se elige «Solo registro»). Las filas históricas (sin el campo) no cambian.
      row.descuentaStock = input.descuentaStock !== undefined ? Boolean(input.descuentaStock) : motivo ? motivo.descuenta : existing ? Boolean(existing.descuentaStock) : true;
      const err = manualSalidaStockError(row);
      if (err) throw new InventoryValidationError(err);
    } else {
      delete row.descuentaStock;
    }

    this.repo.upsertMeSalida(row);
    // Una salida manual que descuenta (antes o ahora) cambia el saldo de su código.
    if (origen !== "OA") {
      for (const mid of new Set([row.materialId, existing?.materialId].filter((x): x is string => Boolean(x)))) {
        if (this.repo.getMeMaterial(mid)) {
          this.recalculateMeStock(mid);
          this.syncMeAlerts(actor, mid);
        }
      }
    }
    this.audit(
      actor,
      "me_salidas",
      row.id,
      existing ? "update" : "create",
      existing as unknown as Record<string, unknown> | null,
      row as unknown as Record<string, unknown>
    );
    return row;
  }

  /**
   * Eliminación múltiple de Depósito ME (baja lógica con auditoría, igual que la individual). `ids` o `all` (todos los
   * registros ACTIVOS del recurso, estén o no a la vista). Cada registro es independiente: si uno falla se informa y los demás
   * se aplican; repetir la operación es seguro (lo ya eliminado se omite). Los saldos se recalculan por registro.
   */
  bulkDeleteMe(
    actor: InventoryActor,
    resource: "me_ingresos" | "me_salidas" | "me_stock",
    target: { ids?: string[]; all?: boolean },
    reason?: string
  ): { requested: number; deleted: string[]; skipped: string[]; failed: Array<{ id: string; message: string }> } {
    this.guard(actor, resource, true);
    const activeIds =
      resource === "me_ingresos"
        ? this.repo.listMeIngresos().filter((r) => !r.anulado).map((r) => r.id)
        : resource === "me_salidas"
          ? this.repo.listMeSalidas().filter((r) => !r.reverted).map((r) => r.id)
          : this.repo.listMeMaterials().filter((r) => !r.archived).map((r) => r.id);
    const ids = target.all ? activeIds : [...new Set(target.ids ?? [])];
    const active = new Set(activeIds);
    const deleted: string[] = [];
    const skipped: string[] = [];
    const failed: Array<{ id: string; message: string }> = [];
    for (const id of ids) {
      if (!active.has(id)) {
        skipped.push(id);
        continue;
      }
      try {
        if (resource === "me_ingresos") this.deleteMeIngreso(actor, id, reason ?? "");
        else if (resource === "me_salidas") this.deleteMeSalida(actor, id, reason ?? "");
        else this.deleteMeMaterial(actor, id, reason ?? "");
        deleted.push(id);
      } catch (e) {
        failed.push({ id, message: e instanceof Error ? e.message : "Error" });
      }
    }
    return { requested: ids.length, deleted, skipped, failed };
  }

  deleteMeSalida(actor: InventoryActor, id: string, reason: string) {
    return this.anularMeSalida(actor, id, reason);
  }

  /**
   * Anula salida ME: reintegra stock una sola vez (OA), conserva fila ANULADA (reverted).
   * Idempotente si ya estaba anulada.
   */
  anularMeSalida(actor: InventoryActor, id: string, reason: string) {
    this.guard(actor, "me_salidas", true);
    const trimmed = normalizeOptionalReason(reason);
    const existing = this.repo.getMeSalida(id);
    if (!existing) throw new InventoryNotFoundError("Salida ME no encontrada.");
    if (existing.reverted) {
      return existing;
    }
    if (existing.despachoId) {
      throw new InventoryValidationError("Esta salida viene de una entrega en «Entregas Producción»: se anula eliminando esa entrega (así stock y entrega no se desfasan).");
    }

    const now = nowIso();
    const row = {
      ...existing,
      reverted: true,
      revertedAt: now,
      revertReason: trimmed,
      updatedBy: actor.email,
      updatedAt: now,
    };
    this.repo.upsertMeSalida(row);
    if ((existing.origen === "OA" || existing.descuentaStock) && existing.materialId && this.repo.getMeMaterial(existing.materialId)) {
      // Reintegro = la salida deja de contar en el ledger (una sola vez).
      this.recalculateMeStock(existing.materialId);
      this.syncMeAlerts(actor, existing.materialId);
    }
    this.audit(
      actor,
      "me_salidas",
      id,
      "anular",
      existing as unknown as Record<string, unknown>,
      row as unknown as Record<string, unknown>,
      trimmed
    );
    return row;
  }

  private nextMeEgresoNro() {
    return `ME-E-${String(this.maxNro(this.repo.listMeSalidas().map((r) => r.egresoNro), "ME-E-") + 1).padStart(5, "0")}`;
  }

  /** Mayor número correlativo usado (no `length + 1`: con anulados o huecos repetía números). */
  private maxNro(values: string[], prefix: string): number {
    return values.reduce((max, v) => {
      const m = String(v ?? "").startsWith(prefix) ? Number(String(v).slice(prefix.length)) : NaN;
      return Number.isFinite(m) && m > max ? m : max;
    }, 0);
  }

  // ─── ME Stock / materiales ─────────────────────────────────

  listMeMaterials(actor: InventoryActor, options: { includeArchived?: boolean } = {}) {
    this.guard(actor, "me_stock", false);
    const rows = this.repo
      .listMeMaterials()
      .map((m) => (m.archived ? m : this.recalculateMeStock(m.id)));
    if (options.includeArchived) return rows;
    return rows.filter((r) => !r.archived);
  }

  /**
   * PATCH parcial por celda (Inventario ME / Stock MP). Valida todo primero (una celda inválida ⇒
   * no se guarda ninguna); luego aplica cada una con control de versión y auditoría `cell_edit`.
   * Los kg de MP pasan por `adjustMpStock` (servicio canónico, con motivo). El stock ME no es editable.
   */
  patchInventoryCells(
    actor: InventoryActor,
    resource: InventoryCellResource,
    changes: InventoryCellChange[]
  ): InventoryCellResult[] {
    this.guard(actor, resource === "me_inventario" ? "me_stock" : "mp_stock", true);
    if (changes.length === 0 || changes.length > MAX_INVENTORY_CELL_CHANGES) {
      throw new InventoryValidationError(`Entre 1 y ${MAX_INVENTORY_CELL_CHANGES} celdas por operación.`);
    }
    const load = (id: string) => (resource === "me_inventario" ? this.repo.getMeMaterial(id) : this.repo.getMpStock(id));
    const results: InventoryCellResult[] = [];
    const parsed: Array<{ c: InventoryCellChange; value: string | number | null }> = [];
    for (const c of changes) {
      const row = load(c.id) as (Record<string, unknown> & { archived?: boolean; origen?: string }) | null;
      if (!row) { results.push({ ok: false, code: "NOT_FOUND", message: "Registro no encontrado." }); continue; }
      if (!isInventoryCellField(resource, c.field)) { results.push({ ok: false, code: "INVALID", message: `Campo no editable: ${String(c.field)}.` }); continue; }
      const prot = inventoryCellProtection(resource, row, c.field, true);
      if (prot) { results.push({ ok: false, code: "PROTECTED", message: prot }); continue; }
      const v = validateInventoryValue(c.field, c.value);
      if (!v.ok) { results.push({ ok: false, code: "INVALID", message: v.message }); continue; }
      // Sin pedir motivo: si no viene uno, queda el automático (la auditoría guarda usuario, fecha, valor anterior y nuevo).
      const cc = INVENTORY_REASON_FIELDS.has(c.field) && sanitizeOptionalReason(c.reason).length < 8 ? { ...c, reason: INVENTORY_AUTO_REASON } : c;
      results.push({ ok: true });
      parsed.push({ c: cc, value: v.value });
    }
    if (results.some((r) => !r.ok)) return results;

    const out: InventoryCellResult[] = [];
    const versions = new Map<string, string>();
    for (const { c, value } of parsed) {
      if (resource === "me_inventario") {
        const current = this.recalculateMeStock(c.id);
        const expected = versions.get(c.id) ?? c.expectedVersion;
        if (current.updatedAt !== expected) {
          out.push({ ok: false, code: "CONFLICT", message: "Otro usuario modificó este material. Recargá y reintentá." });
          continue;
        }
        const before = { [c.field]: (current as Record<string, unknown>)[c.field] };
        const updated: MeMaterial = { ...current, [c.field]: value, updatedAt: bumpIso(current.updatedAt) } as MeMaterial;
        this.repo.upsertMeMaterial(updated);
        this.audit(actor, "me_stock", c.id, "cell_edit", before, { [c.field]: value });
        this.syncMeAlerts(actor, c.id);
        versions.set(c.id, updated.updatedAt);
      } else {
        const current = this.repo.getMpStock(c.id)!;
        // Stock MP se edita como una planilla: gana el último guardado (una versión vieja NO bloquea borrar ni corregir una celda;
        // cada celda toca solo su campo y queda auditada con valor anterior y nuevo).
        if (c.field === "cantidadKg") {
          this.adjustMpStock(actor, c.id, Number(value), sanitizeOptionalReason(c.reason));
        } else if (c.field === "codigo") {
          this.reclassifyMpLotCodigo(actor, current, String(value), sanitizeOptionalReason(c.reason));
        } else if (c.field === "stockLibroMayor") {
          // El saldo del código lo lleva el libro mayor: se registra la operación y se aplica en la misma transacción.
          const refId = randomUUID();
          const expected = parseDisplayedNumber(c.expectedValue);
          this.repo.mpLedgerOps.push({ kind: "saldo_codigo", refId, lotId: c.id, codigo: current.codigo, target: Number(value), expected, reason: sanitizeOptionalReason(c.reason) });
          this.audit(actor, "mp_stock", c.id, "saldo_codigo", { stockCodigo: expected, codigo: current.codigo }, { stockCodigo: Number(value), codigo: current.codigo }, sanitizeOptionalReason(c.reason));
          out.push({ ok: true });
          continue;
        } else {
          // Columnas que dependen de otros datos: se guarda el dato del que dependen (días → vencimiento) o un
          // estado fijado a mano (vacío = vuelve al cálculo). Nunca cambian kg ni libro mayor.
          // Vaciar una columna calculada es una corrección persistente: queda en blanco (`columnasVaciadas`) y no se recalcula;
          // escribir un valor la saca de esa lista. Nunca toca kg ni libro mayor.
          const clearing = value === null || value === "";
          const vaciadas = new Set(current.columnasVaciadas ?? []);
          if (clearing) vaciadas.add(c.field);
          else vaciadas.delete(c.field);
          const vaciadasPatch: Partial<MpStockRow> = { columnasVaciadas: [...vaciadas] };
          const patch: Partial<MpStockRow> =
            c.field === "diasAlVence"
              ? clearing ? { ...vaciadasPatch } : { vencimiento: addDaysIso(Number(value)), ...vaciadasPatch }
              : c.field === "estadoStock"
                ? { estadoStockManual: clearing ? "" : String(value), ...vaciadasPatch }
                : c.field === "estadoVencimiento"
                  ? { estadoVencimientoManual: clearing ? "" : String(value), ...vaciadasPatch }
                  : { [c.field]: value };
          const before = Object.fromEntries(
            Object.keys(patch).map((k) => [k, (current as Record<string, unknown>)[k] ?? ""])
          );
          const next = this.enrichMpStock({
            ...current,
            ...patch,
            updatedBy: actor.email,
            updatedAt: bumpIso(current.updatedAt),
          } as MpStockRow);
          this.repo.upsertMpStock(next);
          const derived = c.field === "diasAlVence" || c.field === "estadoStock" || c.field === "estadoVencimiento";
          this.audit(actor, "mp_stock", c.id, "cell_edit", derived ? { ...before, columna: c.field } : before, derived ? { ...patch, columna: c.field } : patch);
          versions.set(c.id, next.updatedAt);
          out.push({ ok: true });
          continue;
        }
        versions.set(c.id, this.repo.getMpStock(c.id)!.updatedAt);
      }
      out.push({ ok: true });
    }
    return out;
  }

  /**
   * Alta de un material de Depósito desde una fila nueva de la planilla (el stock arranca en 0: se carga con ingresos o con
   * un ajuste). El código identifica el inventario, así que no puede repetirse. Idempotente por `id` (reintento = mismo material).
   */
  createMeMaterial(
    actor: InventoryActor,
    input: { id?: string; codigo: string; descripcion?: string; cliente?: string; producto?: string; ubicacion?: string; unidad?: string; cantidadPorBulto?: number | null; stockMinimo?: number | null; puntoReposicion?: number | null }
  ): MeMaterial {
    this.guard(actor, "me_stock", true);
    const codigo = normalizeMeCodigo(input.codigo);
    if (!codigo) throw new InventoryValidationError(ME_CODIGO_REQUIRED_MSG);
    if (input.id) {
      const again = this.repo.getMeMaterial(input.id);
      if (again) return again;
    }
    const dup = this.repo.listMeMaterials().find((m) => !m.archived && normalizeMeCodigo(m.codigo) === codigo);
    if (dup) throw new InventoryValidationError(`Ya existe un material con el código ${codigo}: no se duplica.`);
    const now = nowIso();
    const mat: MeMaterial = {
      id: input.id ?? randomUUID(),
      codigo,
      descripcion: (input.descripcion ?? "").trim() || codigo,
      cliente: input.cliente ?? "",
      producto: (input.producto ?? "").trim(),
      pedidoId: null,
      ubicacion: input.ubicacion ?? "",
      unidad: input.unidad?.trim() || "u",
      cantidadPorBulto: input.cantidadPorBulto ?? null,
      stockActual: 0,
      stockMinimo: input.stockMinimo ?? null,
      puntoReposicion: input.puntoReposicion ?? null,
      responsable: "",
      observacion: "",
      updatedAt: now,
      archived: false,
      archivedAt: null,
      archivedBy: null,
      archivedReason: null,
    };
    this.repo.upsertMeMaterial(mat);
    this.audit(actor, "me_stock", mat.id, "create", null, { codigo, descripcion: mat.descripcion });
    return mat;
  }

  updateMeThresholds(
    actor: InventoryActor,
    materialId: string,
    patch: Partial<Pick<MeMaterial, "stockMinimo" | "puntoReposicion" | "unidad" | "responsable" | "observacion">>
  ) {
    this.guard(actor, "me_avisos", true);
    const mat = this.repo.getMeMaterial(materialId);
    if (!mat) throw new InventoryNotFoundError("Material ME no encontrado.");
    const updated: MeMaterial = {
      ...mat,
      ...patch,
      updatedAt: nowIso(),
    };
    this.repo.upsertMeMaterial(updated);
    this.syncMeAlerts(actor, materialId);
    return updated;
  }

  adjustMeStock(
    actor: InventoryActor,
    materialId: string,
    cantidadNueva: number,
    motivo: string
  ) {
    this.guard(actor, "me_ajustes", true);
    if (!motivo.trim()) throw new InventoryValidationError("Motivo obligatorio para ajuste de stock.");
    if (!this.repo.getMeMaterial(materialId)) throw new InventoryNotFoundError("Material ME no encontrado.");
    const mat = this.recalculateMeStock(materialId);
    const anterior = mat.stockActual;
    const diferencia = cantidadNueva - anterior;
    const ajuste: StockAjuste = {
      id: randomUUID(),
      module: "ME",
      entityId: materialId,
      cantidadAnterior: anterior,
      cantidadNueva,
      diferencia,
      motivo,
      actor: actor.email,
      actorSector: actor.sector,
      createdAt: nowIso(),
    };
    this.repo.addAjuste(ajuste);
    const updated = this.recalculateMeStock(materialId);
    this.audit(
      actor,
      "me_ajustes",
      materialId,
      "adjust",
      { stockActual: anterior },
      { stockActual: cantidadNueva },
      motivo
    );
    this.syncMeAlerts(actor, materialId);
    return { material: updated, ajuste };
  }

  /**
   * Archivo lógico de un material ME: anula ingresos activos ligados (revierte
   * stock una sola vez cada uno), fuerza stock final a 0 si quedan residuos, y
   * marca el material como archivado. No hard-delete (conserva historial).
   * Idempotente si ya está archivado. No se bloquea por salidas OA activas
   * (sin revertir) — deben revertirse desde su origen antes de eliminar.
   */
  deleteMeMaterial(actor: InventoryActor, id: string, reason: string) {
    this.guard(actor, "me_stock", true);
    const existing = this.repo.getMeMaterial(id);
    if (!existing) throw new InventoryNotFoundError("Material ME no encontrado.");
    if (existing.archived) return existing;

    // Las salidas de OA NO bloquean la baja del material: el material se archiva (no se borra), las salidas OA quedan intactas en el historial
    // y se corrigen desde su OA. Nada se destruye: el libro y la trazabilidad se conservan.
    const trimmed = normalizeOptionalReason(reason);

    const activeIngresos = this.repo
      .listMeIngresos()
      .filter((r) => r.materialId === id && !r.anulado && !r.reinicio);
    // Los ingresos NO se borran: quedan en el historial de Ingresos como ANULADOS, con el motivo explícito de la baja del material.
    const bajaReason = `Material dado de baja del inventario${trimmed ? `: ${trimmed}` : ""}`;
    for (const ingreso of activeIngresos) {
      this.anularMeIngresoInternal(actor, ingreso.id, bajaReason);
    }

    const recalculated = this.recalculateMeStock(id);
    if (recalculated.stockActual !== 0) {
      this.repo.addAjuste({
        id: randomUUID(),
        module: "ME",
        entityId: id,
        cantidadAnterior: recalculated.stockActual,
        cantidadNueva: 0,
        diferencia: -recalculated.stockActual,
        motivo: `Archivo de material: ${trimmed}`,
        actor: actor.email,
        actorSector: actor.sector,
        createdAt: nowIso(),
      });
      this.recalculateMeStock(id);
    }

    const now = nowIso();
    const mat = this.repo.getMeMaterial(id)!;
    const archived: MeMaterial = {
      ...mat,
      archived: true,
      archivedAt: now,
      archivedBy: actor.email,
      archivedReason: trimmed,
      updatedAt: now,
    };
    this.repo.upsertMeMaterial(archived);
    this.audit(
      actor,
      "me_stock",
      id,
      "archive",
      existing as unknown as Record<string, unknown>,
      archived as unknown as Record<string, unknown>,
      trimmed
    );
    return archived;
  }

  private resolveOrCreateMeMaterial(
    actor: InventoryActor,
    input: {
      materialId: string | null;
      codigo: string;
      descripcion: string;
      ubicacion: string;
      cliente?: string;
    }
  ): MeMaterial {
    const codigo = normalizeMeCodigo(input.codigo);
    if (!codigo) {
      throw new InventoryValidationError(ME_CODIGO_REQUIRED_MSG);
    }

    // materialId solo se acepta si su código normalizado coincide (nunca agrupar por nombre).
    if (input.materialId) {
      const byId = this.repo.getMeMaterial(input.materialId);
      if (byId && normalizeMeCodigo(byId.codigo) === codigo) {
        const patched = this.patchMeMaterialIdentity(byId, {
          codigo,
          descripcion: input.descripcion,
          ubicacion: input.ubicacion,
          cliente: input.cliente,
        });
        this.repo.upsertMeMaterial(patched);
        return patched;
      }
    }

    const byCode = this.repo.findMeMaterialByCodigo(codigo);
    if (byCode) {
      const patched = this.patchMeMaterialIdentity(byCode, {
        codigo,
        descripcion: input.descripcion,
        ubicacion: input.ubicacion,
        cliente: input.cliente,
      });
      this.repo.upsertMeMaterial(patched);
      return patched;
    }

    const created: MeMaterial = {
      id: randomUUID(),
      codigo,
      descripcion: input.descripcion.trim() || "Sin descripción",
      cliente: input.cliente?.trim() ?? "",
      ubicacion: input.ubicacion,
      unidad: "u",
      cantidadPorBulto: null,
      stockActual: 0,
      stockMinimo: null,
      puntoReposicion: null,
      responsable: "",
      observacion: "",
      updatedAt: nowIso(),
    };
    this.repo.upsertMeMaterial(created);
    this.audit(actor, "me_stock", created.id, "create", null, created as unknown as Record<string, unknown>);
    return created;
  }

  /** Actualiza metadatos sin cambiar stock; reactiva archivados; fuerza código normalizado. */
  private patchMeMaterialIdentity(
    base: MeMaterial,
    input: {
      codigo: string;
      descripcion: string;
      ubicacion: string;
      cliente?: string;
    }
  ): MeMaterial {
    if (base.archived && base.reinicio) return freshAfterReset({ ...base, codigo: input.codigo }, input);
    return {
      ...base,
      codigo: input.codigo,
      descripcion: base.descripcion || input.descripcion.trim() || base.descripcion,
      cliente: base.cliente || input.cliente?.trim() || base.cliente,
      ubicacion: base.ubicacion || input.ubicacion,
      archived: false,
      archivedAt: null,
      archivedBy: null,
      archivedReason: null,
      updatedAt: nowIso(),
    };
  }

  /**
   * STOCK por CÓDIGO — regla única en `me-stock-calc.ts`: ingresos − salidas que descuentan (OA + manuales marcadas)
   * + ajustes de cualquier material con ese código. Puede ser negativo (se muestra así; nunca se lleva a 0 solo).
   * El saldo es DERIVADO: cambiarlo no cambia la versión (`updatedAt`) del material, así una edición de sus datos no
   * choca con un movimiento de stock.
   */
  recalculateMeStock(materialId: string): MeMaterial {
    const mat = this.repo.getMeMaterial(materialId);
    if (!mat) throw new InventoryNotFoundError("Material ME no encontrado.");
    const codigo = normalizeMeCodigo(mat.codigo);
    if (!codigo) {
      if (mat.stockActual === 0) return mat;
      const updated: MeMaterial = { ...mat, stockActual: 0 };
      this.repo.upsertMeMaterial(updated);
      return updated;
    }
    const stockActual = computeMeStock(codigo, {
      ingresos: this.repo.listMeIngresos(),
      salidas: this.repo.listMeSalidas(),
      ajustes: this.repo.ajustes,
      materialIds: new Set(this.repo.listMeMaterials().filter((m) => normalizeMeCodigo(m.codigo) === codigo).map((m) => m.id)),
    });
    if (mat.codigo === codigo && mat.stockActual === stockActual) return mat;
    const updated: MeMaterial = { ...mat, codigo, stockActual };
    this.repo.upsertMeMaterial(updated);
    return updated;
  }

  /**
   * Reconstruye inventario ME desde movimientos históricos, agrupando solo por CÓDIGO.
   * Idempotente. No borra movimientos ni auditoría.
   */
  rebuildMeInventario(
    actor: InventoryActor,
    options: { dryRun?: boolean } = {}
  ): MeInventarioRebuildReport {
    this.guard(actor, "me_stock", true);
    const report = rebuildMeInventarioByCodigo(this.repo, {
      dryRun: options.dryRun,
      actorEmail: actor.email,
    });
    if (!options.dryRun) {
      this.audit(
        actor,
        "me_stock",
        "rebuild-by-codigo",
        "rebuild",
        null,
        {
          materialsCreated: report.materialsCreated,
          materialsUpdated: report.materialsUpdated,
          materialsUnchanged: report.materialsUnchanged,
          relinkedIngresos: report.relinkedIngresos,
          relinkedSalidas: report.relinkedSalidas,
          archived: report.archivedMaterials.length,
          skipped: report.skippedMovements.length,
          stocks: report.stocks.map((s) => ({
            codigo: s.codigo,
            stockActual: s.stockActual,
            action: s.action,
          })),
        }
      );
      // Re-sincronizar avisos de materiales activos con código.
      for (const s of report.stocks) {
        this.syncMeAlerts(actor, s.materialId);
      }
    }
    return report;
  }

  listMeInventario(
    actor: InventoryActor,
    options: { includeArchived?: boolean } = {}
  ): MeInventarioViewRow[] {
    this.guard(actor, "me_stock", false);
    const rows = this.repo
      .listMeMaterials()
      .filter((m) => options.includeArchived || !m.archived);
    // Una fila por código normalizado (defensa ante duplicados residuales). Las filas SIN código (en blanco, insertadas
    // en la planilla) se conservan todas: son filas de trabajo y no se pueden fusionar.
    const byCodigo = new Map<string, MeMaterial>();
    for (const m of rows) {
      const c = normalizeMeCodigo(m.codigo);
      const key = c || `__blank:${m.id}`;
      const prev = byCodigo.get(key);
      if (!prev || m.id.localeCompare(prev.id) < 0) {
        byCodigo.set(key, m);
      }
    }
    // Se mantiene el ORDEN DE LA HOJA (el del repositorio = load_seq): ya no se reordena por código en el servidor.
    return [...byCodigo.values()]
      .map((m) => {
        const fresh = this.recalculateMeStock(m.id);
        // Fila sin código con una cantidad ya escrita: se muestra (queda como ajuste auditado al asignar el código).
        const pendiente = !normalizeMeCodigo(fresh.codigo) && m.stockPendiente != null ? Number(m.stockPendiente) : null;
        return {
          materialId: fresh.id,
          codigo: normalizeMeCodigo(fresh.codigo) || fresh.codigo,
          cliente: fresh.cliente,
          producto: fresh.producto ?? "",
          insumo: fresh.descripcion,
          bultosDisplay: formatMeBultosDisplay(pendiente ?? fresh.stockActual, fresh.cantidadPorBulto),
          cantidadTotal: pendiente ?? fresh.stockActual,
          ubicacion: fresh.ubicacion,
          updatedAt: fresh.updatedAt,
          unidad: fresh.unidad,
          cantidadPorBulto: fresh.cantidadPorBulto,
          stockMinimo: fresh.stockMinimo,
          puntoReposicion: fresh.puntoReposicion,
        };
      });
  }

  getMeMaterialById(actor: InventoryActor, id: string) {
    this.guard(actor, "me_stock", false);
    return this.repo.getMeMaterial(id) ? this.recalculateMeStock(id) : null;
  }

  getMeMaterialByCodigo(actor: InventoryActor, codigo: string) {
    this.guard(actor, "me_stock", false);
    const mat = this.repo.findMeMaterialByCodigo(codigo);
    return mat ? this.recalculateMeStock(mat.id) : null;
  }

  /**
   * Material ME EXISTENTE para un consumo (OA). Identifica SOLO por código normalizado (el materialId se acepta únicamente si su
   * código coincide). NUNCA crea un material ni modifica sus metadatos: si el código no existe, informa el error.
   */
  requireMeMaterialForConsumption(
    actor: InventoryActor,
    input: { codigo: string; materialId?: string | null }
  ): MeMaterial {
    if (!canWriteOaMeSalida(actor.sector) && !canWriteInventory(actor.sector, "me_ingresos")) {
      throw new InventoryForbiddenError("Sector no puede resolver materiales ME.");
    }
    const codigo = normalizeMeCodigo(input.codigo);
    if (!codigo) throw new InventoryValidationError(ME_CODIGO_REQUIRED_MSG);
    if (input.materialId) {
      const byId = this.repo.getMeMaterial(input.materialId);
      if (byId && normalizeMeCodigo(byId.codigo) === codigo) return byId;
    }
    const activeSame = this.repo.listMeMaterials().filter((m) => !m.archived && normalizeMeCodigo(m.codigo) === codigo);
    if (activeSame.length > 1) {
      throw new InventoryValidationError(
        `El código ME «${codigo}» corresponde a ${activeSame.length} materiales del Inventario ME: elegí el material correcto en la OA (no se descuenta de ninguno hasta que se elija).`
      );
    }
    const byCode = this.repo.findMeMaterialByCodigo(codigo);
    if (!byCode) {
      throw new InventoryValidationError(
        `El código ME «${codigo}» no existe en Inventario ME. Cargá el ingreso de ese material (o corregí el código en la OA); no se crea ningún material automáticamente.`
      );
    }
    return byCode;
  }

  createOaMeSalida(
    actor: InventoryActor,
    input: {
      codigo: string;
      descripcion: string;
      cliente: string;
      unidad: string;
      cantidad: number;
      materialId: string;
      oaId: string;
      oaNumber: string;
      oaVersion: number;
      materialLineId: string;
      idempotencyKey: string;
    }
  ): MeSalidaRow {
    if (!canWriteOaMeSalida(actor.sector)) {
      throw new InventoryForbiddenError("Sector no puede generar salidas ME desde OA.");
    }
    const codigo = normalizeMeCodigo(input.codigo);
    if (!codigo) {
      throw new InventoryValidationError(ME_CODIGO_REQUIRED_MSG);
    }
    // Bypass guard me_salidas (solo DEPOSITO CRUD manual); OA es automática.
    const existing = this.repo.listMeSalidas().find((s) => s.idempotencyKey === input.idempotencyKey);
    const now = nowIso();
    const row: MeSalidaRow = {
      // Id DETERMINISTA por clave de idempotencia: dos sesiones que aplican la misma OA a la vez escriben la MISMA fila (upsert por id),
      // nunca dos descuentos (el saldo se deriva del ledger).
      id: existing?.id ?? uuidFromKey(input.idempotencyKey),
      fecha: todayIso(),
      egresoNro: existing?.egresoNro ?? this.nextMeEgresoNro(),
      cliente: input.cliente,
      remitoNro: input.oaNumber,
      descripcion: input.descripcion,
      bultos: 1,
      cantidad: input.cantidad,
      total: input.cantidad,
      control: true,
      entregado: true,
      comentarios: `Origen automático · OA ${input.oaNumber} · id ${input.oaId}`,
      materialId: input.materialId,
      codigo,
      unidad: input.unidad,
      origen: "OA",
      oaId: input.oaId,
      oaNumber: input.oaNumber,
      oaVersion: input.oaVersion,
      materialLineId: input.materialLineId,
      idempotencyKey: input.idempotencyKey,
      reverted: false,
      revertedAt: null,
      revertReason: null,
      createdBy: existing?.createdBy ?? actor.email,
      updatedBy: actor.email,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    // Consumo OA = movimiento del ledger; nunca se rechaza por stock insuficiente.
    this.repo.upsertMeSalida(row);
    this.recalculateMeStock(input.materialId);
    this.audit(
      actor,
      "me_salidas_oa",
      row.id,
      existing ? "update" : "create",
      existing as unknown as Record<string, unknown> | null,
      row as unknown as Record<string, unknown>
    );
    return row;
  }

  /** Unidades ya descontadas por salidas MANUALES vinculadas a esa OA y código (la OA solo descuenta la diferencia). */
  manualHandedForOa(oaNumber: string, codigo: string): number {
    const cod = normalizeMeCodigo(codigo);
    const key = meSalidaOaKey({ origen: "OA", oaNumber, comentarios: "", remitoNro: "" });
    if (!key || !cod) return 0;
    return this.repo.listMeSalidas().filter((r) => r.origen !== "OA" && meSalidaDescuentaStock(r) && normalizeMeCodigo(r.codigo) === cod && meSalidaOaKey(r) === key).reduce((s, r) => s + meSalidaCantidad(r), 0);
  }

  /** Lo que el inventario anterior al reinicio ya había descontado de esa OA y código: corregir la OA no lo descuenta otra vez. */
  oaBaseBeforeReset(oaNumber: string, codigo: string): number {
    const key = meSalidaOaKey({ origen: "OA", oaNumber, comentarios: "", remitoNro: "" });
    return key ? meOaBaseReinicio(this.repo.listMeSalidas(), codigo, key) : 0;
  }

  findMeSalidaByIdempotencyKey(key: string) {
    return this.repo.listMeSalidas().find((s) => s.idempotencyKey === key) ?? null;
  }

  findActiveMeSalidaForOaLine(oaId: string, materialLineId: string) {
    return (
      this.repo
        .listMeSalidas()
        .filter(
          (s) =>
            s.oaId === oaId &&
            s.materialLineId === materialLineId &&
            s.origen === "OA" &&
            !s.reverted
        )
        .sort((a, b) => (b.oaVersion ?? 0) - (a.oaVersion ?? 0))[0] ?? null
    );
  }

  listMeSalidasByOaId(oaId: string) {
    return this.repo.listMeSalidas().filter((s) => s.oaId === oaId);
  }

  markMeSalidaReverted(actor: InventoryActor, id: string, reason: string) {
    if (!canWriteOaMeSalida(actor.sector) && !canWriteInventory(actor.sector, "me_salidas")) {
      throw new InventoryForbiddenError("Sector no puede revertir salidas OA.");
    }
    const existing = this.repo.getMeSalida(id);
    if (!existing) return;
    this.repo.upsertMeSalida({
      ...existing,
      reverted: true,
      revertedAt: nowIso(),
      revertReason: reason,
      updatedBy: actor.email,
      updatedAt: nowIso(),
    });
    if (existing.materialId) this.recalculateMeStock(existing.materialId);
  }

  markMeSalidaReplaced(actor: InventoryActor, id: string, reason: string) {
    this.markMeSalidaReverted(actor, id, reason);
  }

  /** Expuesto para puente OA (avisos post-descuento). */
  syncMeAlertsPublic(actor: InventoryActor, materialId: string) {
    return this.syncMeAlerts(actor, materialId);
  }

  // ─── ME Avisos ─────────────────────────────────────────────

  listMeAlerts(actor: InventoryActor) {
    this.guard(actor, "me_avisos", false);
    return this.repo.listMeAlerts().filter((a) => a.status !== "ARCHIVADO");
  }

  createManualAlert(
    actor: InventoryActor,
    input: {
      materialId: string;
      observaciones?: string;
      cantidadSugerida?: number | null;
    }
  ) {
    this.guard(actor, "me_avisos", true);
    if (!hasDepositoRights(actor.sector)) {
      throw new InventoryForbiddenError("Solo Depósito o Depósito General pueden crear avisos manuales.");
    }
    const mat = this.repo.getMeMaterial(input.materialId);
    if (!mat) throw new InventoryNotFoundError("Material ME no encontrado.");
    const open = this.repo.findOpenAlert(mat.id);
    if (open) {
      const updated: MeAlert = {
        ...open,
        stockActual: mat.stockActual,
        stockMinimo: mat.stockMinimo,
        cantidadSugerida: input.cantidadSugerida ?? open.cantidadSugerida,
        observaciones: input.observaciones ?? open.observaciones,
        updatedAt: nowIso(),
      };
      this.repo.upsertMeAlert(updated);
      return updated;
    }
    const alert = this.buildAlert(mat, "STOCK_BAJO", false, input.observaciones ?? "", input.cantidadSugerida);
    this.repo.upsertMeAlert(alert);
    void this.emitAlertNotification(alert);
    return alert;
  }

  patchMeAlert(
    actor: InventoryActor,
    id: string,
    patch: { status?: MeAlertStatus; observaciones?: string }
  ) {
    this.guard(actor, "me_avisos", true);
    const alerts = this.repo.listMeAlerts();
    const existing = alerts.find((a) => a.id === id);
    if (!existing) throw new InventoryNotFoundError("Aviso no encontrado.");

    if (actor.sector === "PRODUCCION") {
      const allowed = ["COMPRA_SOLICITADA", "RESUELTO"] as MeAlertStatus[];
      if (patch.status && !allowed.includes(patch.status)) {
        throw new InventoryForbiddenError("PRODUCCION solo puede marcar compra solicitada o resuelto.");
      }
    }

    const updated: MeAlert = {
      ...existing,
      status: patch.status ?? existing.status,
      observaciones:
        patch.observaciones != null
          ? [existing.observaciones, patch.observaciones].filter(Boolean).join("\n")
          : existing.observaciones,
      updatedAt: nowIso(),
      resolvedAt:
        patch.status === "RESUELTO" || patch.status === "ARCHIVADO" ? nowIso() : existing.resolvedAt,
    };
    this.repo.upsertMeAlert(updated);
    this.audit(
      actor,
      "me_avisos",
      id,
      "patch",
      existing as unknown as Record<string, unknown>,
      updated as unknown as Record<string, unknown>
    );
    return updated;
  }

  markAlertRead(actor: InventoryActor, alertId: string) {
    if (!actor?.sector || !ME_ALERT_NOTIFY_SECTORS.includes(actor.sector)) {
      throw new InventoryForbiddenError("Sector no autorizado para lecturas de aviso.");
    }
    this.repo.upsertAlertRead({
      alertId,
      actorEmail: actor.email,
      readAt: nowIso(),
      dismissedAt: this.repo.getAlertRead(alertId, actor.email)?.dismissedAt ?? null,
    });
  }

  dismissAlertForUser(actor: InventoryActor, alertId: string) {
    if (!actor?.sector || !ME_ALERT_NOTIFY_SECTORS.includes(actor.sector)) {
      throw new InventoryForbiddenError("Sector no autorizado para descartar aviso de bandeja.");
    }
    const prev = this.repo.getAlertRead(alertId, actor.email);
    this.repo.upsertAlertRead({
      alertId,
      actorEmail: actor.email,
      readAt: prev?.readAt ?? nowIso(),
      dismissedAt: nowIso(),
    });
    // No elimina el aviso global
  }

  private buildAlert(
    mat: MeMaterial,
    status: MeAlertStatus,
    auto: boolean,
    observaciones: string,
    cantidadSugerida?: number | null
  ): MeAlert {
    const sugerida =
      cantidadSugerida ??
      (mat.puntoReposicion != null
        ? Math.max(mat.puntoReposicion - mat.stockActual, 0)
        : mat.stockMinimo != null
          ? Math.max(mat.stockMinimo - mat.stockActual, 0)
          : null);
    return {
      id: randomUUID(),
      materialId: mat.id,
      materialDescripcion: mat.descripcion,
      codigo: mat.codigo,
      stockActual: mat.stockActual,
      stockMinimo: mat.stockMinimo,
      cantidadSugerida: sugerida,
      ubicacion: mat.ubicacion,
      status,
      autoGenerated: auto,
      observaciones,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      resolvedAt: null,
    };
  }

  /** Crear/actualizar aviso al cruzar umbral; no duplicar. */
  syncMeAlerts(actor: InventoryActor, materialId: string) {
    if (!this.repo.getMeMaterial(materialId)) return null;
    const mat = this.recalculateMeStock(materialId);
    const level = calcMeAlertLevel(mat.stockActual, mat.stockMinimo, mat.puntoReposicion);
    const open = this.repo.findOpenAlert(materialId);

    if (level === "OK") {
      if (open && open.autoGenerated) {
        const recovered: MeAlert = {
          ...open,
          stockActual: mat.stockActual,
          status: "STOCK_RECUPERADO",
          updatedAt: nowIso(),
          resolvedAt: nowIso(),
        };
        this.repo.upsertMeAlert(recovered);
        return recovered;
      }
      return open;
    }

    const status: MeAlertStatus =
      level === "SIN_STOCK" ? "SIN_STOCK" : level === "CRITICO" ? "STOCK_CRITICO" : "STOCK_BAJO";

    if (open) {
      const updated: MeAlert = {
        ...open,
        stockActual: mat.stockActual,
        stockMinimo: mat.stockMinimo,
        status: open.status === "COMPRA_SOLICITADA" ? open.status : status,
        cantidadSugerida:
          mat.puntoReposicion != null
            ? Math.max(mat.puntoReposicion - mat.stockActual, 0)
            : mat.stockMinimo != null
              ? Math.max(mat.stockMinimo - mat.stockActual, 0)
              : open.cantidadSugerida,
        updatedAt: nowIso(),
      };
      this.repo.upsertMeAlert(updated);
      return updated;
    }

    const alert = this.buildAlert(mat, status, true, "");
    this.repo.upsertMeAlert(alert);
    void this.emitAlertNotification(alert);
    return alert;
  }

  private async emitAlertNotification(alert: MeAlert) {
    const title =
      alert.status === "SIN_STOCK"
        ? `Sin stock: ${alert.materialDescripcion}`
        : `Stock bajo de ${alert.materialDescripcion}`;
    const message = `Quedan ${alert.stockActual} unidades.${
      alert.stockMinimo != null ? ` El stock mínimo configurado es ${alert.stockMinimo}.` : ""
    }${
      alert.cantidadSugerida != null
        ? ` Depósito recomienda comprar ${alert.cantidadSugerida}.`
        : ""
    }`;
    if (this.notifyFn) {
      await this.notifyFn({
        kind: "me_aviso",
        title,
        message,
        sectors: ME_ALERT_NOTIFY_SECTORS,
        href: "/avisos",
        alertId: alert.id,
      });
    }
  }

  // ─── MP Stock ──────────────────────────────────────────────

  listMpStock(actor: InventoryActor) {
    this.guard(actor, "mp_stock", false);
    return this.repo
      .listMpStock()
      .filter((r) => !r.archived)
      .map((r) => this.enrichMpStock(r));
  }

  upsertMpStock(actor: InventoryActor, input: Partial<MpStockRow> & { id?: string }) {
    this.guard(actor, "mp_stock", true);
    const existing = input.id ? this.repo.getMpStock(input.id) : null;
    // Los kg de un lote EXISTENTE no se pisan desde el formulario: se corrigen con «Ajustar stock» (motivo, queda en
    // el libro mayor). Antes el formulario reescribía los kg sin ajuste ni libro mayor y los dos stocks se separaban.
    const requestedKg = input.cantidadKg === undefined ? undefined : parseOptionalNumber(input.cantidadKg);
    if (existing && requestedKg !== undefined && (requestedKg ?? 0) !== (existing.cantidadKg ?? 0)) {
      throw new InventoryValidationError(
        "Los kg de un lote existente se corrigen con «Ajustar stock» (con motivo): así quedan en el libro mayor."
      );
    }
    const cantidadKg = existing ? existing.cantidadKg : (requestedKg ?? null);
    const now = nowIso();
    const base: MpStockRow = {
      id: existing?.id ?? input.id ?? randomUUID(),
      proveedor: input.proveedor ?? existing?.proveedor ?? "",
      cliente: input.cliente ?? existing?.cliente ?? "",
      descripcion: input.descripcion ?? existing?.descripcion ?? "",
      cantidadKg,
      ubicacion: input.ubicacion ?? existing?.ubicacion ?? "",
      lote: input.lote ?? existing?.lote ?? "",
      vencimiento: input.vencimiento ?? existing?.vencimiento ?? "",
      estadoStock: "",
      diasAlVence: null,
      estadoVencimiento: "",
      origen: input.origen ?? existing?.origen ?? "manual",
      // "" explícito no debe borrar el código al editar desde UI incompleta
      codigo:
        input.codigo !== undefined && String(input.codigo).trim() !== ""
          ? String(input.codigo)
          : (existing?.codigo ?? ""),
      codigoPendiente:
        input.codigoPendiente !== undefined
          ? Boolean(input.codigoPendiente)
          : existing?.codigoPendiente,
      productosAsociados: existing?.productosAsociados ?? "",
      producto: input.producto ?? existing?.producto ?? "",
      archived: existing?.archived ?? false,
      archivedAt: existing?.archivedAt ?? null,
      archivedBy: existing?.archivedBy ?? null,
      archivedReason: existing?.archivedReason ?? null,
      createdBy: existing?.createdBy ?? actor.email,
      updatedBy: actor.email,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    const row = this.enrichMpStock(base);
    this.repo.upsertMpStock(row);
    this.audit(
      actor,
      "mp_stock",
      row.id,
      existing ? "update" : "create",
      existing as unknown as Record<string, unknown> | null,
      row as unknown as Record<string, unknown>
    );
    if (!existing && (cantidadKg ?? 0) !== 0) {
      // Alta manual de un lote con kg: queda como ajuste (y, con base de datos, como movimiento del libro mayor).
      this.repo.addAjuste({
        id: randomUUID(),
        module: "MP",
        entityId: row.id,
        cantidadAnterior: 0,
        cantidadNueva: cantidadKg ?? 0,
        diferencia: cantidadKg ?? 0,
        motivo: "Alta manual de lote MP",
        actor: actor.email,
        actorSector: actor.sector,
        createdAt: now,
      });
    }
    return row;
  }

  /**
   * Archivo lógico del saldo MP (se oculta de la planilla; ingresos, libro mayor y movimientos se conservan).
   * No hard-delete: conserva historial en JSONB. Con dependencias → error claro.
   */
  deleteMpStock(actor: InventoryActor, id: string, reason: string) {
    this.guard(actor, "mp_stock", true);
    const existing = this.repo.getMpStock(id);
    if (!existing) throw new InventoryNotFoundError("Stock MP no encontrado.");
    if (existing.archived) {
      return this.enrichMpStock(existing);
    }

    // Eliminar de la vista = archivo lógico: el lote, sus ingresos, el libro mayor y los movimientos se conservan tal cual
    // (no hay bloqueo por ingresos ni controles vinculados: no se borra nada del historial).
    const now = nowIso();
    const trimmed = normalizeOptionalReason(reason);
    const archived: MpStockRow = {
      ...existing,
      archived: true,
      archivedAt: now,
      archivedBy: actor.email,
      archivedReason: trimmed,
      updatedBy: actor.email,
      updatedAt: now,
    };
    const row = this.enrichMpStock(archived);
    this.repo.upsertMpStock(row);
    this.audit(
      actor,
      "mp_stock",
      row.id,
      "archive",
      existing as unknown as Record<string, unknown>,
      row as unknown as Record<string, unknown>,
      trimmed
    );
    return row;
  }

  /** Deshace «Eliminar fila» de Stock MP: vuelve a mostrar el lote archivado (nunca toca kg ni el libro mayor). */
  restoreMpStock(actor: InventoryActor, id: string) {
    this.guard(actor, "mp_stock", true);
    const existing = this.repo.getMpStock(id);
    if (!existing) throw new InventoryNotFoundError("Stock MP no encontrado.");
    if (!existing.archived) return this.enrichMpStock(existing);
    const now = nowIso();
    const restored: MpStockRow = {
      ...existing,
      archived: false,
      archivedAt: null,
      archivedBy: null,
      archivedReason: null,
      updatedBy: actor.email,
      updatedAt: now,
    };
    const row = this.enrichMpStock(restored);
    this.repo.upsertMpStock(row);
    this.audit(
      actor,
      "mp_stock",
      row.id,
      "restore",
      existing as unknown as Record<string, unknown>,
      row as unknown as Record<string, unknown>,
      "Eliminación deshecha"
    );
    return row;
  }

  adjustMpStock(actor: InventoryActor, id: string, cantidadNueva: number, motivo: string) {
    this.guard(actor, "mp_stock", true);
    if (!motivo.trim()) throw new InventoryValidationError("Motivo obligatorio para ajuste.");
    const existing = this.repo.getMpStock(id);
    if (!existing) throw new InventoryNotFoundError("Stock MP no encontrado.");
    const anterior = existing.cantidadKg ?? 0;
    const updated = this.enrichMpStock({
      ...existing,
      cantidadKg: cantidadNueva,
      updatedBy: actor.email,
      updatedAt: nowIso(),
    });
    this.repo.upsertMpStock(updated);
    this.repo.addAjuste({
      id: randomUUID(),
      module: "MP",
      entityId: id,
      cantidadAnterior: anterior,
      cantidadNueva,
      diferencia: cantidadNueva - anterior,
      motivo,
      actor: actor.email,
      actorSector: actor.sector,
      createdAt: nowIso(),
    });
    this.audit(
      actor,
      "mp_stock",
      id,
      "adjust",
      { cantidadKg: anterior },
      { cantidadKg: cantidadNueva },
      motivo
    );
    return updated;
  }

  /**
   * Corrección del CÓDIGO de un lote (reclasificación), todo en la operación de MP en curso:
   *  - el lote pasa al código nuevo;
   *  - los ingresos vinculados al lote pasan al código nuevo y conservan el recibido (`codigoRecibido`), así una
   *    corrección o anulación posterior del ingreso mueve el código correcto;
   *  - el libro mayor traspasa el saldo (par de movimientos RECLASIFICACION; la historia no se toca). Si el lote era
   *    el único del código viejo se traspasa todo el saldo del código y queda un alias viejo → nuevo (OE y control
   *    semanal que todavía usan el código viejo caen en el nuevo); si hay otros lotes, solo los kg de este lote.
   */
  reclassifyMpLotCodigo(actor: InventoryActor, lot: MpStockRow, nuevo: string, reason: string) {
    const from = normalizeMpCodigoLocal(lot.codigo);
    const to = normalizeMpCodigoLocal(nuevo);
    if (from === to) return lot;
    if (!to) {
      // Borrar el código de la fila: queda SIN código (pendiente) y su saldo sale del código anterior para que el libro
      // mayor siga siendo la suma de sus lotes. Al asignarle un código después, el saldo entra al nuevo.
      const cleared = this.enrichMpStock({ ...lot, codigo: "", codigoPendiente: true, updatedBy: actor.email, updatedAt: bumpIso(lot.updatedAt) });
      this.repo.upsertMpStock(cleared);
      if (from && (lot.cantidadKg ?? 0) !== 0) {
        this.repo.mpLedgerOps.push({ kind: "codigo_delta", refId: randomUUID(), lotId: lot.id, codigo: from, quantity: -(lot.cantidadKg ?? 0), reason: reason || INVENTORY_AUTO_REASON, lote: lot.lote, descripcion: lot.descripcion });
      }
      if (from) this.refreshProductosAsociadosForCodigo(from);
      this.audit(actor, "mp_stock", lot.id, "codigo_borrado", { codigo: lot.codigo }, { codigo: "", saldoRetirado: lot.cantidadKg ?? 0 }, reason || INVENTORY_AUTO_REASON);
      return this.repo.getMpStock(lot.id) ?? cleared;
    }
    const others = this.repo
      .listMpStock()
      .filter((l) => l.id !== lot.id && !l.archived && normalizeMpCodigoLocal(l.codigo) === from);
    const mode: "all" | "quantity" = others.length === 0 ? "all" : "quantity";
    const refId = randomUUID();
    const updatedLot = this.enrichMpStock({
      ...lot,
      codigo: to,
      codigosAnteriores: mode === "all" && from ? [...new Set([...(lot.codigosAnteriores ?? []), from])].filter((c) => c !== to) : lot.codigosAnteriores,
      codigoPendiente: false,
      updatedBy: actor.email,
      updatedAt: bumpIso(lot.updatedAt),
    });
    this.repo.upsertMpStock(updatedLot);
    for (const ing of this.repo.listMpIngresos()) {
      if (ing.stockLotId !== lot.id || ing.status === "ANULADO" || normalizeMpCodigoLocal(ing.codigo) === to) continue;
      const nextIng: MpIngresoRow = {
        ...ing,
        codigoRecibido: ing.codigoRecibido || ing.codigo,
        codigo: to,
        codigoPendiente: false,
        updatedBy: actor.email,
        updatedAt: bumpIso(ing.updatedAt),
      };
      this.repo.upsertMpIngreso(nextIng);
      this.audit(actor, "mp_ingresos", ing.id, "reclasificacion_codigo", { codigo: ing.codigo }, { codigo: to, codigoRecibido: nextIng.codigoRecibido, lote: lot.id }, reason);
    }
    if (from) {
      this.repo.mpLedgerOps.push({
        kind: "reclasificacion",
        refId,
        lotId: lot.id,
        from,
        to,
        mode,
        quantity: lot.cantidadKg ?? 0,
        reason,
        lote: lot.lote,
        descripcion: lot.descripcion,
      });
    }
    if (!from && (lot.cantidadKg ?? 0) !== 0) {
      // La fila no tenía código (su saldo no estaba en ningún código): al asignarlo, sus kg entran al código nuevo.
      this.repo.mpLedgerOps.push({ kind: "codigo_delta", refId, lotId: lot.id, codigo: to, quantity: lot.cantidadKg ?? 0, reason: reason || INVENTORY_AUTO_REASON, lote: lot.lote, descripcion: lot.descripcion });
    }
    // PRODUCTO (de los ingresos confirmados del código) se recalcula con los ingresos ya en el código nuevo.
    this.refreshProductosAsociadosForCodigo(to);
    if (from) this.refreshProductosAsociadosForCodigo(from);
    this.audit(actor, "mp_stock", lot.id, "reclasificacion_codigo", { codigo: lot.codigo }, { codigo: to, traspaso: mode === "all" ? "saldo completo del código" : `${lot.cantidadKg ?? 0} kg del lote` }, reason);
    return this.repo.getMpStock(lot.id) ?? updatedLot;
  }

  private enrichMpStock(row: MpStockRow): MpStockRow {
    const dias = calcDiasAlVence(row.vencimiento || null);
    const vaciadas = new Set(row.columnasVaciadas ?? []);
    const productosAsociados = this.aggregateProductosAsociados(row.codigo);
    return {
      ...row,
      // Estado fijado a mano en la planilla (si hay); si no, el calculado.
      estadoStock: vaciadas.has("estadoStock") ? "" : row.estadoStockManual?.trim() || calcMpEstadoStock(row.cantidadKg),
      diasAlVence: vaciadas.has("diasAlVence") ? null : dias,
      estadoVencimiento: vaciadas.has("estadoVencimiento") ? "" : row.estadoVencimientoManual?.trim() || calcMpEstadoVencimiento(dias),
      productosAsociados,
    };
  }

  /** Productos de ingresos CONFIRMADO del mismo código (sin partir saldos). */
  private aggregateProductosAsociados(codigo: string): string {
    const code = normalizeMpCodigoLocal(codigo);
    if (!code) return "";
    const seen = new Set<string>();
    const ordered: string[] = [];
    for (const ing of this.repo.listMpIngresos()) {
      if (ing.status !== "CONFIRMADO") continue;
      if (normalizeMpCodigoLocal(ing.codigo) !== code) continue;
      const p = (ing.producto ?? "").trim();
      if (!p) continue;
      const key = p.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      ordered.push(p);
    }
    return ordered.join(" · ");
  }

  private refreshProductosAsociadosForCodigo(codigo: string) {
    const code = normalizeMpCodigoLocal(codigo);
    if (!code) return;
    for (const lot of this.repo.listMpStock()) {
      if (normalizeMpCodigoLocal(lot.codigo) !== code) continue;
      this.repo.upsertMpStock(this.enrichMpStock(lot));
    }
  }

  // ─── MP Ingresos ───────────────────────────────────────────

  listMpIngresos(actor: InventoryActor) {
    this.guard(actor, "mp_ingresos", false);
    return this.repo.listMpIngresos();
  }

  async upsertMpIngreso(
    actor: InventoryActor,
    input: Partial<MpIngresoRow> & {
      id?: string;
      confirm?: boolean;
      confirmDemote?: boolean;
      confirmadoPrevio?: boolean;
      /** Motivo de la corrección (queda en la auditoría). Obligatorio en la planilla para ingresos confirmados. */
      auditReason?: string;
      /** Pasar a la planilla desde una foto: no se rechaza por «duplicado» (se avisa y se corrige en la tabla). */
      skipDuplicateCheck?: boolean;
      /** Borrador desde foto: sin código de negocio NO se inventa la identidad interna INT-MP-…: el código queda vacío. */
      keepBlankCodigo?: boolean;
    }
  ) {
    this.guard(actor, "mp_ingresos", true);
    const existing = input.id ? this.repo.getMpIngreso(input.id) : null;
    if (existing?.status === "ANULADO") {
      throw new InventoryValidationError("No se puede editar un ingreso anulado.");
    }

    const bultos =
      input.bultos !== undefined ? parseOptionalNumber(input.bultos) : (existing?.bultos ?? null);
    const cantidad =
      input.cantidad !== undefined
        ? parseOptionalNumber(input.cantidad)
        : (existing?.cantidad ?? null);
    const total = multiplyTotal(bultos, cantidad);
    const now = nowIso();
    const ingresoId = existing?.id ?? input.id ?? randomUUID();
    const codigoRaw = input.codigo ?? existing?.codigo ?? "";
    let codigo =
      normalizeMpCodigoLocal(codigoRaw) || (codigoRaw.trim() ? codigoRaw.trim() : "");
    // Si el usuario vacía el código pero ya había uno de negocio, se trata abajo.
    // Sin código de negocio y con qty: identidad interna estable INT-MP-{id}.
    const qty = mpIngresoImpactQty({ total, cantidad });
    let codigoPendiente =
      Boolean(existing?.codigoPendiente) || isMpInternalCodigo(codigo);
    if (!isBusinessMpCodigo(codigo) && qty > 0 && !(input.keepBlankCodigo && input.status === "BORRADOR")) {
      if (!codigo || isMpInternalCodigo(codigo)) {
        codigo = mpInternalCodigoForIngreso(ingresoId);
        codigoPendiente = true;
      }
    } else if (isBusinessMpCodigo(codigo)) {
      codigoPendiente = false;
    }
    const ready = canConfirmMpIngreso(qty);

    let status: MpIngresoStatus;
    if (input.status === "ANULADO") {
      throw new InventoryValidationError("Usá anular para cancelar el ingreso.");
    } else if (input.confirm === true && ready) {
      status = "CONFIRMADO";
    } else if (input.status === "CONFIRMADO") {
      if (!ready) {
        throw new InventoryValidationError(
          "No se puede confirmar: falta Cantidad/Total > 0."
        );
      }
      status = "CONFIRMADO";
    } else if (input.status === "BORRADOR") {
      if (existing?.status === "CONFIRMADO" && existing.stockImpacted && !input.confirmDemote) {
        throw new InventoryValidationError(
          "Para pasar a borrador y revertir stock enviá confirmDemote=true."
        );
      }
      status = "BORRADOR";
    } else if (ready) {
      // UX default: cantidad válida → CONFIRMADO (código de negocio opcional)
      status = "CONFIRMADO";
    } else if (existing?.status === "CONFIRMADO" && existing.stockImpacted && !input.confirmDemote) {
      // Evitar demote implícito al vaciar campos sin confirmación
      throw new InventoryValidationError(
        "Para pasar a borrador y revertir stock enviá confirmDemote=true."
      );
    } else {
      status = "BORRADOR";
    }

    // Duplicado: mismo remito, código, lote, cantidad total y fecha que otro ingreso vigente (pegar dos veces el
    // mismo remito duplicaba el stock). Varias líneas de un remito con distinto código/lote/cantidad siguen permitidas.
    const dupRemito = (input.remitoNro ?? existing?.remitoNro ?? "").trim().toUpperCase();
    if (dupRemito && !input.skipDuplicateCheck) {
      const dupFecha = input.fecha ?? existing?.fecha ?? todayIso();
      const dupLote = (input.lote ?? existing?.lote ?? "").trim().toUpperCase();
      const dup = this.repo.listMpIngresos().find(
        (r) =>
          r.id !== ingresoId &&
          r.status !== "ANULADO" &&
          r.remitoNro.trim().toUpperCase() === dupRemito &&
          normalizeMpCodigoLocal(r.codigo) === normalizeMpCodigoLocal(codigo) &&
          (r.lote ?? "").trim().toUpperCase() === dupLote &&
          (r.total ?? r.cantidad ?? null) === (total ?? cantidad ?? null) &&
          r.fecha === dupFecha
      );
      if (dup) {
        throw new InventoryValidationError(
          `Duplicado del ingreso ${dup.ingresoNro}: mismo remito, código, lote, cantidad y fecha. No se cargó de nuevo.`
        );
      }
    }

    const willImpact = status === "CONFIRMADO" && ready;
    const stockMessage = willImpact
      ? codigoPendiente
        ? "Confirmado con identidad interna (sin código de proveedor). Completá el código cuando esté disponible."
        : undefined
      : status === "BORRADOR"
        ? DRAFT_NO_STOCK_MSG
        : undefined;

    const oldImpacted = Boolean(existing?.stockImpacted && existing.status === "CONFIRMADO");
    const oldQty = oldImpacted ? mpIngresoImpactQty(existing!) : 0;
    const oldCodigo = existing ? normalizeMpCodigoLocal(existing.codigo) : "";
    const oldLotId = existing?.stockLotId ?? null;

    // Revert previous lot impact (delta model)
    if (oldImpacted && oldLotId && oldQty > 0) {
      this.applyMpIngresoDelta(oldLotId, -oldQty);
    }

    const row: MpIngresoRow = {
      id: ingresoId,
      fecha: input.fecha ?? existing?.fecha ?? todayIso(),
      ingresoNro: input.ingresoNro ?? existing?.ingresoNro ?? this.nextMpIngresoNro(),
      proveedor: input.proveedor ?? existing?.proveedor ?? "",
      cliente: input.cliente ?? existing?.cliente ?? "",
      remitoNro: input.remitoNro ?? existing?.remitoNro ?? "",
      pccMeNro: input.pccMeNro ?? existing?.pccMeNro ?? "",
      codigo,
      codigoPendiente,
      producto: input.producto ?? existing?.producto ?? "",
      descripcion: input.descripcion ?? existing?.descripcion ?? "",
      bultos,
      cantidad,
      total,
      ubicacion: input.ubicacion ?? existing?.ubicacion ?? "",
      lote: input.lote ?? existing?.lote ?? "",
      vencimiento: input.vencimiento ?? existing?.vencimiento ?? "",
      stockLotId: oldLotId,
      status,
      stockImpacted: false,
      stockMessage,
      ...(status === "BORRADOR" && (input.confirmadoPrevio ?? existing?.confirmadoPrevio) ? { confirmadoPrevio: true } : {}),
      createdBy: existing?.createdBy ?? actor.email,
      updatedBy: actor.email,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    if (willImpact) {
      const lot = this.resolveMpLot(actor, row);
      // Ingreso que llega con un código que se corrigió en Stock (reclasificado): entra con el código vigente del
      // lote y conserva el recibido. Antes habría devuelto el lote al código viejo.
      if (lot.codigosAnteriores?.includes(normalizeMpCodigoLocal(row.codigo)) && normalizeMpCodigoLocal(lot.codigo) !== normalizeMpCodigoLocal(row.codigo)) {
        row.codigoRecibido = row.codigoRecibido || row.codigo;
        row.codigo = lot.codigo;
        codigo = lot.codigo;
      }
      // Propagar flag de código pendiente al lote visible en Stock
      if (lot.codigoPendiente !== codigoPendiente || lot.codigo !== codigo) {
        this.repo.upsertMpStock(
          this.enrichMpStock({
            ...lot,
            codigo,
            codigoPendiente,
            updatedAt: nowIso(),
          })
        );
      }
      row.stockLotId = lot.id;
      this.applyMpIngresoDelta(lot.id, qty);
      row.stockImpacted = true;
      if (!codigoPendiente) row.stockMessage = undefined;
    } else {
      row.stockImpacted = false;
      if (!row.stockMessage) row.stockMessage = DRAFT_NO_STOCK_MSG;
    }

    this.repo.upsertMpIngreso(row);

    const newCodigo = normalizeMpCodigoLocal(row.codigo);
    if (oldCodigo && oldCodigo !== newCodigo) {
      this.refreshProductosAsociadosForCodigo(oldCodigo);
    }
    if (newCodigo) this.refreshProductosAsociadosForCodigo(newCodigo);

    this.audit(
      actor,
      "mp_ingresos",
      row.id,
      existing ? "update" : "create",
      existing as unknown as Record<string, unknown> | null,
      row as unknown as Record<string, unknown>,
      input.auditReason?.trim() || null
    );
    await this.syncMpIngresoLedger(actor, row, existing, {
      anular: false,
      oldQty,
      oldCodigo,
      newQty: willImpact ? qty : 0,
      newCodigo,
    });
    return row;
  }

  /**
   * Sync ledger only when CONFIRMADO with código+qty.
   * On anular / demote to BORRADOR: reverse previous impact.
   * Code change: reverse old código, apply new.
   */
  private async syncMpIngresoLedger(
    actor: InventoryActor,
    row: MpIngresoRow,
    existing: MpIngresoRow | null,
    opts: {
      anular?: boolean;
      oldQty: number;
      oldCodigo: string;
      newQty: number;
      newCodigo: string;
    }
  ) {
    const versionTag = row.updatedAt;
    const { getMpStockLedger } = await import("@/lib/mp-stock/mp-stock-ledger");
    const ledger = getMpStockLedger();
    const actorMp = { email: actor.email, sector: actor.sector };

    const applyDelta = async (
      codigo: string,
      quantity: number,
      previousQuantity: number,
      tag: string,
      anular = false
    ) => {
      if (!codigo) return;
      if (!anular && quantity === previousQuantity) return;
      await ledger.applyIngreso(actorMp, {
        ingresoId: row.id,
        versionTag: tag,
        codigo,
        quantity: anular ? previousQuantity : quantity,
        previousQuantity: anular ? previousQuantity : previousQuantity,
        lote: row.lote,
        proveedor: row.proveedor,
        documento: row.remitoNro,
        descripcion: row.descripcion,
        anular,
      });
    };

    if (opts.anular) {
      if (opts.oldCodigo && opts.oldQty > 0) {
        await applyDelta(opts.oldCodigo, 0, opts.oldQty, `${versionTag}:anular`);
      }
      return;
    }

    const codeChanged =
      Boolean(opts.oldCodigo) &&
      Boolean(opts.newCodigo) &&
      opts.oldCodigo !== opts.newCodigo;

    if (codeChanged) {
      if (opts.oldQty > 0) {
        await applyDelta(opts.oldCodigo, 0, opts.oldQty, `${versionTag}:rev-old`);
      }
      if (opts.newQty > 0) {
        await applyDelta(opts.newCodigo, opts.newQty, 0, `${versionTag}:new`);
      }
      return;
    }

    const codigo = opts.newCodigo || opts.oldCodigo;
    if (!codigo) return;

    if (opts.newQty <= 0 && opts.oldQty <= 0) return;
    if (row.status === "CONFIRMADO" && opts.newQty > 0) {
      await applyDelta(codigo, opts.newQty, opts.oldQty, versionTag);
      return;
    }
    if (opts.oldQty > 0 && opts.newQty <= 0) {
      await applyDelta(codigo, 0, opts.oldQty, `${versionTag}:demote`);
    }
  }

  /** Anula ingreso: revierte ledger/stock, status ANULADO, conserva la fila. */
  async anularMpIngreso(actor: InventoryActor, id: string, reason: string) {
    this.guard(actor, "mp_ingresos", true);
    const trimmed = normalizeOptionalReason(reason);
    const existing = this.repo.getMpIngreso(id);
    if (!existing) throw new InventoryNotFoundError("Ingreso MP no encontrado.");
    if (existing.status === "ANULADO") return existing;

    const oldImpacted = Boolean(existing.stockImpacted && existing.status === "CONFIRMADO");
    const oldQty = oldImpacted ? mpIngresoImpactQty(existing) : 0;
    const oldCodigo = normalizeMpCodigoLocal(existing.codigo);
    const now = nowIso();

    if (oldImpacted && existing.stockLotId && oldQty > 0) {
      this.applyMpIngresoDelta(existing.stockLotId, -oldQty);
    }

    const row: MpIngresoRow = {
      ...existing,
      status: "ANULADO",
      stockImpacted: false,
      anuladoDeConfirmado: oldImpacted,
      stockMessage: "Anulado — stock revertido",
      updatedBy: actor.email,
      updatedAt: now,
    };
    this.repo.upsertMpIngreso(row);
    if (oldCodigo) this.refreshProductosAsociadosForCodigo(oldCodigo);

    this.audit(
      actor,
      "mp_ingresos",
      id,
      "anular",
      existing as unknown as Record<string, unknown>,
      row as unknown as Record<string, unknown>,
      trimmed
    );
    await this.syncMpIngresoLedger(actor, row, existing, {
      anular: true,
      oldQty,
      oldCodigo,
      newQty: 0,
      newCodigo: oldCodigo,
    });
    return row;
  }

  /**
   * RECUPERAR un ingreso MP anulado. Anular revirtió el stock (lote + libro mayor); recuperar lo vuelve a aplicar por el MISMO camino
   * que una confirmación, UNA sola vez: el segundo intento (doble clic, otra sesión) lo encuentra vigente y no hace nada.
   * Si estaba CONFIRMADO al anularlo vuelve CONFIRMADO (re-suma al lote y al libro mayor); si era un borrador vuelve borrador.
   * Se rechaza si duplicaría otro ingreso vigente (misma regla de duplicados que el alta). Queda auditado (quién / cuándo / motivo).
   */
  async recoverMpIngreso(actor: InventoryActor, id: string, reason: string) {
    this.guard(actor, "mp_ingresos", true);
    const motivo = String(reason ?? "").trim();
    if (motivo.length < 5) throw new InventoryValidationError("Indicá el motivo de la recuperación (mín. 5 caracteres).");
    const existing = this.repo.getMpIngreso(id);
    if (!existing) throw new InventoryNotFoundError("Ingreso MP no encontrado.");
    if (existing.status !== "ANULADO") return existing;
    // Solo se re-aplica stock si al anular estaba CONFIRMADO con stock aplicado (queda marcado en la fila). Un ingreso anulado antes de
    // este control no tiene la marca: vuelve como BORRADOR (no mueve stock) y se confirma a propósito — nunca se suma stock por suposición.
    const wasConfirmed = existing.anuladoDeConfirmado === true;
    // El stock ya se revirtió al anular: se parte de un borrador SIN impacto y se re-aplica por el camino normal (lote + libro mayor).
    this.repo.upsertMpIngreso({ ...existing, status: "BORRADOR", stockImpacted: false, stockMessage: undefined, confirmadoPrevio: wasConfirmed });
    const row = await this.upsertMpIngreso(actor, { id, ...(wasConfirmed ? { confirm: true } : { status: "BORRADOR" as const }), auditReason: `Recuperado: ${motivo}` });
    const saved: MpIngresoRow = { ...row, anuladoDeConfirmado: undefined, recoveredAt: nowIso(), recoveredBy: actor.email, recoveredReason: motivo };
    this.repo.upsertMpIngreso(saved);
    this.audit(actor, "mp_ingresos", id, "recover", existing as unknown as Record<string, unknown>, saved as unknown as Record<string, unknown>, motivo);
    return saved;
  }

  /** @deprecated Preferí anularMpIngreso — conserva la fila. */
  deleteMpIngreso(actor: InventoryActor, id: string, reason: string) {
    return this.anularMpIngreso(actor, id, reason);
  }

  /** Próximo Nº: el mayor existente + 1 (con `cantidad + 1` se repetía tras anulaciones o altas concurrentes). */
  private nextMpIngresoNro() {
    const max = this.repo
      .listMpIngresos()
      .reduce((m, r) => Math.max(m, Number(/^MP-I-(\d+)$/.exec(r.ingresoNro ?? "")?.[1] ?? 0)), 0);
    return `MP-I-${String(max + 1).padStart(5, "0")}`;
  }

  private resolveMpLot(actor: InventoryActor, ingreso: MpIngresoRow): MpStockRow {
    const code = normalizeMpCodigoLocal(ingreso.codigo);
    if (ingreso.stockLotId) {
      const existing = this.repo.getMpStock(ingreso.stockLotId);
      if (existing) {
        const existingCode = normalizeMpCodigoLocal(existing.codigo);
        // Reutilizar lote solo si el código coincide (o el lote aún no tiene código)
        if (!code || !existingCode || existingCode === code) {
          if (code && !existingCode) {
            this.repo.upsertMpStock(
              this.enrichMpStock({ ...existing, codigo: code, updatedAt: nowIso() })
            );
            return this.repo.getMpStock(existing.id)!;
          }
          return existing;
        }
      }
    }
    // Mismo código con LOTE distinto = otro lote de Stock MP (no se mezclan en una sola fila): si el ingreso trae un lote
    // que no existe todavía para ese código se crea un registro nuevo; si trae el mismo lote, suma a ese; sin lote, al primero.
    let newLoteForKnownCode = false;
    if (code) {
      const loteKey = (v: string | undefined) => String(v ?? "").trim().toUpperCase();
      const sameCode = this.repo.listMpStock().filter((l) => !l.archived && normalizeMpCodigoLocal(l.codigo) === code);
      const want = loteKey(ingreso.lote);
      if (sameCode.length > 0 && want) {
        const exact = sameCode.find((l) => loteKey(l.lote) === want);
        if (exact) return exact;
        const blank = sameCode.find((l) => !loteKey(l.lote));
        if (blank) {
          this.repo.upsertMpStock(this.enrichMpStock({ ...blank, lote: ingreso.lote.trim(), updatedAt: nowIso() }));
          return this.repo.getMpStock(blank.id)!;
        }
        newLoteForKnownCode = true;
      }
    }
    if (code && !newLoteForKnownCode) {
      const byCode = this.repo.findMpStockByCodigo(code);
      if (byCode) return byCode;
      const renamed = this.repo.listMpStock().find((l) => !l.archived && (l.codigosAnteriores ?? []).includes(code));
      if (renamed) return renamed;
    }
    if (ingreso.lote.trim() && !newLoteForKnownCode) {
      const byLot = this.repo.findMpStockByDescLote(ingreso.descripcion, ingreso.lote);
      if (byLot) {
        const lotCode = normalizeMpCodigoLocal(byLot.codigo);
        if (!code || !lotCode || lotCode === code) return byLot;
      }
    }
    const created = this.enrichMpStock({
      id: randomUUID(),
      proveedor: ingreso.proveedor,
      cliente: ingreso.cliente,
      descripcion: ingreso.descripcion,
      cantidadKg: 0,
      ubicacion: ingreso.ubicacion,
      lote: ingreso.lote,
      vencimiento: ingreso.vencimiento,
      estadoStock: "Sin stock",
      diasAlVence: null,
      estadoVencimiento: "",
      origen: "ingreso",
      codigo: code || ingreso.codigo,
      codigoPendiente: Boolean(ingreso.codigoPendiente) || isMpInternalCodigo(code || ingreso.codigo),
      productosAsociados: "",
      createdBy: actor.email,
      updatedBy: actor.email,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    });
    this.repo.upsertMpStock(created);
    return created;
  }

  private applyMpIngresoDelta(stockLotId: string, delta: number) {
    const lot = this.repo.getMpStock(stockLotId);
    if (!lot) throw new InventoryNotFoundError("Lote MP no encontrado.");
    const next = (lot.cantidadKg ?? 0) + delta;
    this.repo.upsertMpStock(
      this.enrichMpStock({
        ...lot,
        cantidadKg: next,
        updatedAt: nowIso(),
      })
    );
  }

  /**
   * Consumo (o reverso) de una OE sobre los LOTES de Stock MP: suma `delta` kg a cada lote y deja auditoría con la OE.
   * Lo llama la entrega/anulación/devolución de la OE (los permisos los valida OrdersService); el libro mayor por
   * código lo escribe el mismo flujo con el mismo delta — por eso NO se registra como «ajuste» (sería doble).
   */
  applyOeLotDeltas(
    actor: InventoryActor,
    params: { oeId: string; orderNumber: string; reason: string; deltas: Array<{ lotId: string; delta: number }> }
  ): Array<{ lotId: string; codigo: string; lote: string; antes: number; despues: number }> {
    const out: Array<{ lotId: string; codigo: string; lote: string; antes: number; despues: number }> = [];
    for (const d of params.deltas) {
      if (!d.delta) continue;
      const lot = this.repo.getMpStock(d.lotId);
      if (!lot) throw new InventoryNotFoundError("Lote MP no encontrado.");
      const antes = Number((lot.cantidadKg ?? 0).toFixed(4));
      const despues = Number((antes + d.delta).toFixed(4));
      this.repo.upsertMpStock(this.enrichMpStock({ ...lot, cantidadKg: despues, updatedAt: nowIso() }));
      this.audit(
        actor,
        "mp_stock",
        lot.id,
        d.delta < 0 ? "consumo_oe" : "reverso_consumo_oe",
        { cantidadKg: antes },
        { cantidadKg: despues, oeId: params.oeId, orderNumber: params.orderNumber, delta: d.delta },
        params.reason
      );
      out.push({ lotId: lot.id, codigo: lot.codigo, lote: lot.lote, antes, despues });
    }
    return out;
  }

  // ─── MP Control ────────────────────────────────────────────

  listMpControl(actor: InventoryActor) {
    this.guard(actor, "mp_control", false);
    return this.repo
      .listMpControl()
      .filter((r) => !r.archived)
      .map((r) => this.enrichControl(r));
  }

  upsertMpControl(actor: InventoryActor, input: Partial<MpControlRow> & { id?: string }) {
    this.guard(actor, "mp_control", true);
    const existing = input.id
      ? this.repo.listMpControl().find((r) => r.id === input.id) ?? null
      : null;
    const now = nowIso();
    let enInventario = parseOptionalNumber(input.enInventario);
    let inventarioOrigen: MpControlRow["inventarioOrigen"] = input.inventarioOrigen ?? "MANUAL";
    let stockLotId = input.stockLotId ?? existing?.stockLotId ?? null;

    const materiaPrima = input.materiaPrima ?? existing?.materiaPrima ?? "";
    if (materiaPrima.trim()) {
      const match = stockLotId
        ? this.repo.getMpStock(stockLotId)
        : this.repo.findMpStockByDescripcion(materiaPrima);
      if (match) {
        enInventario = match.cantidadKg;
        inventarioOrigen = "STOCK";
        stockLotId = match.id;
      }
    }

    const cantNecesaria = parseOptionalNumber(input.cantNecesaria ?? existing?.cantNecesaria);
    const falta = calcFalta(cantNecesaria, enInventario);
    const estado = calcControlEstado(falta);

    const row: MpControlRow = {
      id: existing?.id ?? input.id ?? randomUUID(),
      semanaLabel: input.semanaLabel ?? existing?.semanaLabel ?? "",
      productoElaborar: input.productoElaborar ?? existing?.productoElaborar ?? "",
      materiaPrima,
      cantNecesaria,
      enInventario,
      falta,
      estado,
      observacion: input.observacion ?? existing?.observacion ?? "",
      inventarioOrigen,
      stockLotId,
      archived: input.archived ?? existing?.archived ?? false,
      createdBy: existing?.createdBy ?? actor.email,
      updatedBy: actor.email,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.repo.upsertMpControl(row);
    return row;
  }

  deleteMpControl(actor: InventoryActor, id: string) {
    this.guard(actor, "mp_control", true);
    const existing = this.repo.listMpControl().find((r) => r.id === id);
    if (!existing) return;
    // Soft-archive: no hard-delete (stock impact via linked lots stays auditable)
    const now = nowIso();
    this.repo.upsertMpControl({
      ...existing,
      archived: true,
      updatedBy: actor.email,
      updatedAt: now,
    });
    this.audit(
      actor,
      "mp_control",
      id,
      "archive",
      existing as unknown as Record<string, unknown>,
      { archived: true },
      "Archivar control semanal (inventory)"
    );
  }

  restoreMpControl(actor: InventoryActor, id: string) {
    this.guard(actor, "mp_control", true);
    const existing = this.repo.listMpControl().find((r) => r.id === id);
    if (!existing) throw new InventoryNotFoundError("Control MP no encontrado.");
    const now = nowIso();
    const row = {
      ...existing,
      archived: false,
      updatedBy: actor.email,
      updatedAt: now,
    };
    this.repo.upsertMpControl(row);
    this.audit(
      actor,
      "mp_control",
      id,
      "restore",
      existing as unknown as Record<string, unknown>,
      row as unknown as Record<string, unknown>,
      "Restaurar control semanal (inventory)"
    );
    return row;
  }

  private enrichControl(row: MpControlRow): MpControlRow {
    let enInventario = row.enInventario;
    let inventarioOrigen = row.inventarioOrigen;
    if (row.stockLotId) {
      const lot = this.repo.getMpStock(row.stockLotId);
      if (lot) {
        enInventario = lot.cantidadKg;
        inventarioOrigen = "STOCK";
      }
    } else if (row.materiaPrima.trim()) {
      const match = this.repo.findMpStockByDescripcion(row.materiaPrima);
      if (match) {
        enInventario = match.cantidadKg;
        inventarioOrigen = "STOCK";
      }
    }
    const falta = calcFalta(row.cantNecesaria, enInventario);
    return {
      ...row,
      enInventario,
      inventarioOrigen,
      falta,
      estado: calcControlEstado(falta),
    };
  }

  // ─── MP Compras ────────────────────────────────────────────

  listMpCompras(actor: InventoryActor, options: { includeCancelada?: boolean } = {}) {
    this.guard(actor, "mp_compras", false);
    const rows = this.repo.listMpCompras();
    if (options.includeCancelada) return rows;
    return rows.filter((row) => String(row.estado).toLowerCase() !== "cancelada");
  }

  upsertMpCompra(actor: InventoryActor, input: Partial<MpCompraRow> & { id?: string }) {
    this.guard(actor, "mp_compras", true);
    const existing = input.id ? this.repo.getMpCompra(input.id) : null;
    const now = nowIso();
    const row: MpCompraRow = {
      id: existing?.id ?? input.id ?? randomUUID(),
      fecha: input.fecha ?? existing?.fecha ?? todayIso(),
      materiaPrima: input.materiaPrima ?? existing?.materiaPrima ?? "",
      cantidad: parseOptionalNumber(input.cantidad ?? existing?.cantidad),
      unidad: input.unidad ?? existing?.unidad ?? "",
      proveedor: input.proveedor ?? existing?.proveedor ?? "",
      fechaEntrega: input.fechaEntrega ?? existing?.fechaEntrega ?? "",
      produccionesAfecta: input.produccionesAfecta ?? existing?.produccionesAfecta ?? "",
      estado: input.estado ?? existing?.estado ?? "",
      nota: input.nota ?? existing?.nota ?? "",
      linkedIngresoId: input.linkedIngresoId ?? existing?.linkedIngresoId ?? null,
      createdBy: existing?.createdBy ?? actor.email,
      updatedBy: actor.email,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.repo.upsertMpCompra(row);
    this.audit(
      actor,
      "mp_compras",
      row.id,
      existing ? "update" : "create",
      existing as unknown as Record<string, unknown> | null,
      row as unknown as Record<string, unknown>
    );
    return {
      compra: row,
      offerCreateIngreso: row.estado === "En planta" && !row.linkedIngresoId,
      ingresoPrefill:
        row.estado === "En planta" && !row.linkedIngresoId
          ? {
              descripcion: row.materiaPrima,
              cantidad: row.cantidad,
              proveedor: row.proveedor,
              compraId: row.id,
            }
          : null,
    };
  }

  linkCompraToIngreso(actor: InventoryActor, compraId: string, ingresoId: string) {
    this.guard(actor, "mp_compras", true);
    const compra = this.repo.getMpCompra(compraId);
    if (!compra) throw new InventoryNotFoundError("Compra no encontrada.");
    if (compra.linkedIngresoId) {
      throw new InventoryValidationError("La compra ya tiene un ingreso vinculado.");
    }
    const updated: MpCompraRow = {
      ...compra,
      linkedIngresoId: ingresoId,
      updatedBy: actor.email,
      updatedAt: nowIso(),
    };
    this.repo.upsertMpCompra(updated);
    return updated;
  }

  deleteMpCompra(actor: InventoryActor, id: string, reason?: string) {
    this.guard(actor, "mp_compras", true);
    const existing = this.repo.getMpCompra(id);
    if (!existing) throw new InventoryNotFoundError("Compra no encontrada.");
    if (String(existing.estado).toLowerCase() === "cancelada") {
      return existing;
    }
    const trimmed = normalizeOptionalReason(reason);
    // No hard delete: marcar Cancelada (anulación operativa).
    const updated: MpCompraRow = {
      ...existing,
      estado: "Cancelada",
      nota: existing.nota?.trim()
        ? existing.nota
        : trimmed,
      updatedBy: actor.email,
      updatedAt: nowIso(),
    };
    this.repo.upsertMpCompra(updated);
    this.audit(
      actor,
      "mp_compras",
      id,
      "anular",
      existing as unknown as Record<string, unknown>,
      updated as unknown as Record<string, unknown>,
      trimmed
    );
    return updated;
  }

  /**
   * Semanas operativas: DEPOSITO puede leer; cualquier intento de escritura se rechaza.
   * PRODUCCION escribe vía planning API, no por este módulo.
   */
  assertCanMutateSemanas(actor: InventoryActor): never {
    this.guard(actor, "semanas_ro", false);
    throw new InventoryForbiddenError(
      "Semanas operativas en solo lectura para este acceso (sin crear/editar/eliminar)."
    );
  }

  canMutateSemanas(): boolean {
    return false;
  }

  getAudit() {
    return this.repo.listAudit();
  }
}

export function createInventoryService(repo: MemoryInventoryRepo) {
  return new InventoryService(repo);
}
