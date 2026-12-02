/**
 * REGLAS DE DOMINIO ÚNICAS del circuito productivo (Bloque A del plan de estabilización). PURO: sin E/S, sin DB, sin reloj.
 *
 * Una sola implementación por regla de negocio. La usan el derivado del Portal (`portal/stage-rules`, `portal/quantities`), el
 * cierre persistido del pedido (`planning/circuit/delivery-core`), la cantidad objetivo de la entrega (`delivery-math`), el
 * calendario de Entregas y la facturación (solo la aritmética del «pendiente»). Ver docs/circuito-reglas-unicas.md.
 *
 *  - parseQuantity / parseQuantityByUnit : lectura de cantidades es-AR (D5)
 *  - workTarget                          : cantidad objetivo de un trabajo (D4)
 *  - isTransit / isPlanningStub          : trabajos que no cuentan como «último sector» (D2, D3)
 *  - finalWorks / closureState           : ¿todo lo final está entregado? (D1; lo usa el derivado Y el cierre persistido)
 *  - finalDeliveries / duplicateFinal... : entregas finales sin duplicados (D9)
 *  - remaining / availableToPickUp       : «pendiente» y «disponible» (D6, D10)
 */
import { isIntegerUnit, parseArDecimal, parseArInteger } from "@/lib/utils/ar-number-parsing";

export const EPS = 1e-6;

// ───────────────────────────── Cantidades (D5) ─────────────────────────────

/**
 * Cantidad con formato es-AR sin conocer la unidad («1.200» → 1200, «1200,5» → 1200.5, «12.5» → 12.5).
 * null si está vacía; undefined si es inválida. Es la lectura del Portal y del calendario de Entregas.
 */
export function parseQuantity(raw: string | null | undefined): number | null | undefined {
  const text = (raw ?? "").trim().replace(/\s| /g, "");
  if (!text) return null;
  let normalized: string;
  if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(text)) normalized = text.replace(/\./g, "").replace(",", ".");
  else if (/^\d+(,\d+)?$/.test(text)) normalized = text.replace(",", ".");
  else if (/^\d+(\.\d+)?$/.test(text)) normalized = text;
  else return undefined;
  const n = Number(normalized);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/**
 * Cantidad leída según la UNIDAD (enteros: el punto es siempre miles; kg/litros: un solo punto es decimal). Es la lectura del
 * circuito de entregas (las cantidades se escribieron con ella). Para unidades enteras coincide con `parseQuantity`.
 */
export function parseQuantityByUnit(raw: string | number | null | undefined, unit: string | null | undefined): number | null {
  if (raw == null || raw === "") return null;
  const parsed = isIntegerUnit(unit) ? parseArInteger(raw) : parseArDecimal(raw);
  if (!parsed.ok || parsed.value == null || !Number.isFinite(parsed.value)) return null;
  return parsed.value;
}

/** Lector de cantidades inyectable (la regla de negocio es la misma; solo cambia cómo se lee el texto). */
export type QuantityReader = (raw: string | null | undefined, unit: string | null | undefined) => number | null;
export const readLoose: QuantityReader = (raw) => {
  const n = parseQuantity(raw);
  return typeof n === "number" ? n : null;
};
export const readByUnit: QuantityReader = (raw, unit) => parseQuantityByUnit(raw, unit);

// ───────────────────────────── Hechos mínimos de un trabajo ─────────────────────────────

export type RuleDelivery = { key: string; at: string; quantity: number | null };

/** Subconjunto de `WorkFact` que usan las reglas (estructural: `WorkFact` lo cumple; `delivery-core` arma el suyo). */
export type RuleWork = {
  id?: string;
  sector: string;
  /** operational_status del trabajo. */
  status: string;
  viaCodificado: boolean;
  sentToCodificadoAt: string | null;
  progressUpdatedAt: string | null;
  /** Existe un trabajo vivo de Codificado vinculado a este (traspasos parciales de Envasado a Codificado). */
  hasCodificadoChild?: boolean;
  plannedQuantity: string | null;
  unit: string | null;
  finishedQty: string | null;
  deliverableUnits: number | null;
  packagingTotalUnits: number | null;
  /** Entregas finales vigentes (no anuladas) del trabajo. */
  deliveries: readonly RuleDelivery[];
};

export const FINISHED_STATUSES: ReadonlySet<string> = new Set(["completo", "revision", "entregado"]);

// ───────────────────────────── Cantidad objetivo (D4) ─────────────────────────────

export type TargetInput = {
  deliverableUnits?: number | null;
  packagingTotalUnits?: number | null;
  finishedQty?: string | null;
  plannedQuantity?: string | null;
  unit?: string | null;
  status?: string;
};

const positive = (n: number | null | undefined): number | null => (n != null && Number.isFinite(Number(n)) && Number(n) > 0 ? Number(n) : null);

/**
 * Cantidad total a entregar de un trabajo = lo físicamente entregable:
 *   unidades entregables (embaladas en cajas) → MAYOR entre total declarado (embalaje) y lo realizado → planificada.
 * La planificada es referencia, nunca tope. Con `status` (Portal) y el trabajo todavía EN CURSO, lo PEDIDO (planificada) manda: «Guardar
 * avance» informa lo hecho hasta ahora, no el total. Misma regla para la entrega (`resolveDeliveryTarget`) y para el derivado.
 */
export function workTarget(input: TargetInput, read: QuantityReader = readLoose): number | null {
  const planned = positive(read(input.plannedQuantity, input.unit ?? null));
  if (input.status != null && !FINISHED_STATUSES.has(input.status) && planned != null) return planned;
  const deliverable = positive(input.deliverableUnits);
  if (deliverable != null) return deliverable;
  const declared = positive(input.packagingTotalUnits);
  const finished = positive(read(input.finishedQty, input.unit ?? null));
  if (declared != null || finished != null) return Math.max(declared ?? 0, finished ?? 0);
  return planned;
}

// ───────────────────────────── Tránsito y stub (D2, D3) ─────────────────────────────

export const hasDelivery = (w: Pick<RuleWork, "deliveries">): boolean => w.deliveries.length > 0;
export const sumDelivered = (w: Pick<RuleWork, "deliveries">): number => w.deliveries.reduce((s, d) => s + (d.quantity ?? 0), 0);

/**
 * Trabajo de Envasado cuyo total ya pasó a Codificado por traspasos parciales (existe un trabajo de Codificado vinculado y el
 * propio trabajo terminó: completo o entregado): es de TRÁNSITO. No cuenta como pendiente ni como cantidad.
 */
export const isTransit = (w: Pick<RuleWork, "hasCodificadoChild" | "status">): boolean =>
  w.hasCodificadoChild === true && (w.status === "completo" || w.status === "entregado");

/**
 * Trabajo de Codificado que es SOLO planificación (sin vía Codificado, sin traspaso, pendiente, sin avance, sin entregas) mientras otro
 * trabajo de Codificado del mismo producto ya recibió el traspaso real (vía Codificado o traspaso enviado): duplicado de planificación.
 */
export const isPlanningStub = (w: RuleWork, all: readonly RuleWork[]): boolean =>
  w.sector === "CODIFICADO" && !w.viaCodificado && w.sentToCodificadoAt == null && w.status === "pendiente" && w.progressUpdatedAt == null && !hasDelivery(w) &&
  all.some((o) => o !== w && o.sector === "CODIFICADO" && (o.viaCodificado || o.sentToCodificadoAt != null));

/** Trabajos del ÚLTIMO sector: Envasado/Codificado, sin tránsitos internos ni stubs de planificación. */
export function finalWorks<W extends RuleWork>(works: readonly W[]): W[] {
  const down = works.filter((w) => w.sector !== "ELABORACION");
  return down.filter((w) => !isTransit(w) && !isPlanningStub(w, down));
}

// ───────────────────────────── Cierre (D1) ─────────────────────────────

/**
 * Un trabajo final está ENTREGADO COMPLETO si su estado es `entregado`, tiene entregas reales registradas y cubrió su cantidad objetivo.
 * (Marcado «entregado» sin ninguna entrega registrada no prueba nada; entregado por menos del objetivo es entrega parcial.)
 */
export function isDeliveredComplete(w: RuleWork): boolean {
  if (w.status !== "entregado") return false;
  if (!hasDelivery(w)) return false;
  const target = workTarget(w);
  return target == null || sumDelivered(w) + EPS >= target || w.deliveries.every((d) => d.quantity == null);
}

export type ClosureState = {
  /** Trabajos del último sector. */
  final: RuleWork[];
  /** Todo el último sector entregó lo que le corresponde. */
  allFinalDelivered: boolean;
  /** Trabajos finales que todavía tienen algo por entregar. */
  open: RuleWork[];
};

/**
 * «Todo entregado por el último sector»: LA función del cierre. La usan `deriveProductStage` (LISTO/ENTREGADO) y
 * `closePedidoIfAllDelivered` (LISTO persistido). `adjusted` = hay regularización de producción terminada: declara que Producción terminó
 * lo que los registros no reflejan, así que alcanza con que cada trabajo final esté `entregado` con entregas reales.
 */
export function closureState<W extends RuleWork>(works: readonly W[], opts: { adjusted?: boolean } = {}): ClosureState & { final: W[]; open: W[] } {
  const final = finalWorks(works);
  const allFinalDelivered = final.length > 0 && (final.every(isDeliveredComplete) || (opts.adjusted === true && final.every((w) => w.status === "entregado" && hasDelivery(w))));
  return { final, allFinalDelivered, open: final.filter((w) => !isDeliveredComplete(w)) };
}

// ───────────────────────────── Entregas finales (D9) ─────────────────────────────

const signature = (d: RuleDelivery) => `${d.at}|${d.quantity ?? ""}`;

/**
 * Entregas finales vigentes de un producto (finalización productiva del último sector): solo trabajos finales, sin duplicados.
 * Duplicado = misma clave, o MISMO (trabajo, instante, cantidad) con claves distintas (reintento con otra clave), o entrada sin cantidad
 * cuando el trabajo ya tiene entregas con cantidad. Se conserva la primera. Solo lectura.
 */
export function finalDeliveries<W extends RuleWork, D extends RuleDelivery = W["deliveries"][number]>(works: readonly W[]): D[] {
  const out: D[] = [];
  const keys = new Set<string>();
  for (const w of finalWorks(works)) {
    const withQty = w.deliveries.some((d) => (d.quantity ?? 0) > 0);
    const seen = new Set<string>();
    for (const d of w.deliveries as readonly D[]) {
      if (keys.has(d.key)) continue;
      const empty = !((d.quantity ?? 0) > 0);
      if (empty && withQty) continue;
      const sig = signature(d);
      if (seen.has(sig)) continue;
      seen.add(sig);
      keys.add(d.key);
      out.push(d);
    }
  }
  return out;
}

export type DuplicateFinalDelivery = { workItemId: string | null; at: string; quantity: number | null; keptKey: string; duplicateKeys: string[] };

/** Líneas finales ACTIVAS duplicadas (mismo trabajo, instante y cantidad con claves distintas): insumo de la alerta R05a (Bloque B). */
export function duplicateFinalDeliveries(works: readonly RuleWork[]): DuplicateFinalDelivery[] {
  const out: DuplicateFinalDelivery[] = [];
  for (const w of finalWorks(works)) {
    const bySig = new Map<string, RuleDelivery[]>();
    for (const d of w.deliveries) {
      if (!((d.quantity ?? 0) > 0)) continue;
      const k = signature(d);
      const list = bySig.get(k);
      if (list) list.push(d);
      else bySig.set(k, [d]);
    }
    for (const list of bySig.values()) {
      const distinct = Array.from(new Set(list.map((d) => d.key)));
      if (distinct.length > 1) out.push({ workItemId: w.id ?? null, at: list[0]!.at, quantity: list[0]!.quantity, keptKey: distinct[0]!, duplicateKeys: distinct.slice(1) });
    }
  }
  return out;
}

export const sumDeliveries = (ds: readonly Pick<RuleDelivery, "quantity">[]): number => ds.reduce((s, d) => s + (d.quantity ?? 0), 0);

// ───────────────────────────── Pendiente / disponible (D6, D10) ─────────────────────────────

/** Lo que falta de `requested` una vez cubierto `done`: nunca negativo (la fórmula única de «pendiente»). */
export const remaining = (requested: number, done: number): number => Math.max(0, requested - done);

/**
 * Disponible para retirar = finalizado productivo − entregado al cliente (nunca negativo). El piso en 0 NO debe ocultar
 * `entregado al cliente > producido`: ese caso lo expone `overDelivered` (insumo del detector, Bloque B).
 */
export const availableToPickUp = (produced: number, delivered: number): number => remaining(produced, delivered);
export const overDelivered = (produced: number, delivered: number): number => Math.max(0, delivered - produced);

// ───────────────────────────── Evidencia de entrega al cliente (veracidad del Portal) ─────────────────────────────

/** Datos guardados de un pedido que permiten decidir si su «ENTREGADO» tiene evidencia de entrega al cliente. */
export type ClosureEvidenceInput = {
  /** `production_pedidos.estado` guardado. */
  estado: string | null;
  /** `production_pedidos.updated_at` (ISO). */
  updatedAt: string | null;
  /** Instante del último evento automático «todo entregado» (`ALL_WORK_DELIVERED`) que dejó el pedido en ENTREGADO; null = no hubo. */
  autoClosedAt: string | null;
  /** Entregas al cliente vigentes (no anuladas), regularizaciones vigentes y cierres con merma autorizados (evento PEDIDO_CERRADO_CON_MERMA). */
  clientDeliveries: number;
  adjustments: number;
  authorizedClosures: number;
};

/** Ventana tras el evento automático dentro de la cual el pedido se considera «sin tocar por una persona». */
export const AUTO_CLOSURE_UNTOUCHED_MS = 5_000;

/**
 * «ENTREGADO» SIN evidencia de entrega al cliente: el pedido quedó ENTREGADO únicamente por el cierre AUTOMÁTICO histórico
 * (antes de separar «Listo» de «Entregado», `closePedidoIfAllDelivered` lo marcaba ENTREGADO al registrar la entrega final del último
 * sector, que es un movimiento INTERNO). Sin entregas al cliente, sin regularización, sin cierre con merma autorizado y sin que nadie
 * lo haya editado después, no hay evidencia de que el cliente lo haya recibido: no se muestra como entregado ni se le inventa fecha.
 * Un cierre manual de Producción (estado editado a mano) o cualquier registro de entrega al cliente SÍ es evidencia.
 */
export function isClosureWithoutEvidence(e: ClosureEvidenceInput): boolean {
  if (String(e.estado ?? "").trim().toUpperCase() !== "ENTREGADO") return false;
  if (!e.autoClosedAt) return false;
  if (e.clientDeliveries > 0 || e.adjustments > 0 || e.authorizedClosures > 0) return false;
  const auto = Date.parse(e.autoClosedAt);
  const upd = e.updatedAt ? Date.parse(e.updatedAt) : NaN;
  if (!Number.isFinite(auto)) return false;
  if (Number.isFinite(upd) && upd > auto + AUTO_CLOSURE_UNTOUCHED_MS) return false; // alguien lo tocó después: decisión humana
  return true;
}
