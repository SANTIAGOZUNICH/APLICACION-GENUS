/**
 * Consumo de materias primas de una OE — reglas PURAS (cliente y servidor, sin base de datos).
 *
 * Qué se descuenta al entregar una OE: los KG REAL UTILIZADO de cada fila (nunca los kg teóricos), del CÓDIGO MP
 * (código de Stock MP) y del LOTE MP indicados. Una MP usada desde varios lotes tiene filas de «lote adicional»; una
 * MP repetida en varias fases suma por (código, lote) sin duplicar.
 *
 * Antes de descontar, cada fila con consumo debe tener CÓDIGO MP existente (e inequívoco) en Stock MP y KG REAL. El LOTE MP
 * es OPCIONAL. Si algo falta se informa la fila exacta y no se descuenta NADA.
 *
 * Fila de Stock MP que se descuenta (nunca se adivina):
 *  - LOTE indicado: el lote tiene su propia fila en Stock MP para ese código → esa fila; el código tiene UNA sola fila
 *    (Ingresos MP acumula todos los lotes de un código en esa fila) → esa fila, con el lote real registrado igual; el
 *    código tiene varias filas y ninguna es de ese lote → se pide corregir el lote (no se elige una al azar).
 *  - LOTE vacío: SOLO se admite si el código tiene UNA sola fila en Stock MP (queda su lote como trazabilidad). Con varias
 *    filas se exige que Elaboración ingrese el lote a mano: NO se reparte ni se elige un lote por FEFO/FIFO (evita descontar
 *    de un lote distinto al realmente usado).
 *  - Nunca se sugiere ni se completa solo el CÓDIGO MP ni el LOTE: lo ingresa la persona y se valida contra Stock MP.
 */
import type { OeMaterialRow } from "@/lib/orders/types";
import { calcDiasAlVence } from "@/lib/inventory/calcs";

/** Lote de la planilla Stock MP (catálogo con lotes y kg). */
export type MpCatalogLot = {
  id: string;
  codigo: string;
  codigosAnteriores?: string[];
  descripcion: string;
  lote: string;
  cantidadKg: number | null;
  archived?: boolean;
  /** Vencimiento del lote (ISO) y fecha de ingreso, para FEFO / FIFO. */
  vencimiento?: string;
  createdAt?: string;
  /** Estados fijados a mano en Stock MP (texto libre): «Cuarentena», «Bloqueado», «Rechazado», «Vencido»… */
  estadoManual?: string;
  vencimientoEstadoManual?: string;
};

export const normMpCode = (c: string | null | undefined) => String(c ?? "").trim().replace(/\s+/g, " ").toUpperCase();
export const normMpLote = (l: string | null | undefined) => String(l ?? "").trim().replace(/\s+/g, " ").toUpperCase();

const BLOCKED_RE = /cuarentena|bloquead|rechazad/i;

/** Motivo por el que un lote NO se consume automáticamente (null = apto). Solo datos reales de Stock MP: nada inventado. */
export function mpLotBlockReason(l: MpCatalogLot, today = new Date()): string | null {
  if (BLOCKED_RE.test(`${l.estadoManual ?? ""} ${l.vencimientoEstadoManual ?? ""}`)) return "en cuarentena / bloqueado / rechazado";
  if (/vencid/i.test(l.vencimientoEstadoManual ?? "")) return "vencido";
  const dias = calcDiasAlVence(l.vencimiento, today);
  if (dias != null && dias < 0) return "vencido";
  return null;
}

/** Clave de posición consumida por una OE (código normalizado | lote normalizado). */
export const oePositionKey = (codigo: string, lote: string | null | undefined) => `${normMpCode(codigo)}|${normMpLote(lote)}`;

/** FEFO (vencimiento más próximo) y, sin vencimiento, FIFO por fecha de ingreso; los que no tienen vencimiento van después. */
const r4 = (n: number) => Number(n.toFixed(4));

/**
 * Fila SIN lote: solo si el código tiene UNA única fila en Stock MP se descuenta de esa fila. Con varias NO se elige ninguna
 * (ni FEFO ni FIFO): se pide ingresar el lote.
 */
export function allocateWithoutLote(
  code: string,
  total: number,
  codeLots: MpCatalogLot[],
  today = new Date()
): { parts: Array<{ lot: MpCatalogLot; kg: number }>; error?: string } {
  if (codeLots.length !== 1) {
    return { parts: [], error: `el código ${code} tiene ${codeLots.length} lotes en Stock MP: ingresá el LOTE MP a mano (no se elige uno automáticamente).` };
  }
  const only = codeLots[0]!;
  const why = mpLotBlockReason(only, today);
  return why ? { parts: [], error: `el stock del código ${code} está ${why}: no se consume.` } : { parts: [{ lot: only, kg: r4(total) }] };
}

export type ConsumptionIssue = {
  rowId: string;
  /** Número de fila tal como se ve en la tabla de la OE (1, 2, 3…). */
  rowNumber: number;
  materiaPrima: string;
  field: "codigoMp" | "kgReal" | "lote" | "fila";
  message: string;
};

/** Un consumo a descontar: (código, lote real) con la suma de kg reales de las filas que lo usan. */
export type ConsumptionLine = {
  codigo: string;
  /** Lote real informado por Elaboración. */
  lote: string;
  /** Fila de Stock MP que se descuenta. */
  lotId: string;
  /** true si el lote no tiene fila propia y se descuenta de la única fila del código. */
  viaCodigo: boolean;
  kg: number;
  materiaPrima: string;
  rowIds: string[];
};

const activeLots = (catalog: MpCatalogLot[]) => catalog.filter((l) => !l.archived);

function lotsForCode(catalog: MpCatalogLot[], code: string): MpCatalogLot[] {
  return activeLots(catalog).filter(
    (l) => normMpCode(l.codigo) === code || (l.codigosAnteriores ?? []).some((c) => normMpCode(c) === code)
  );
}

export function codeExistsInCatalog(catalog: MpCatalogLot[], codigo: string): boolean {
  const code = normMpCode(codigo);
  return Boolean(code) && lotsForCode(catalog, code).length > 0;
}

/** Fila completamente vacía (sin MP, código, % ni datos): no participa. */
function isBlankRow(m: OeMaterialRow): boolean {
  return (
    !m.materiaPrima.trim() &&
    !m.codigo.trim() &&
    !m.codigoMp.trim() &&
    m.formulaPct == null &&
    m.kgReal == null &&
    !m.lote.trim()
  );
}

export function buildOeConsumptionPlan(
  materials: OeMaterialRow[],
  catalog: MpCatalogLot[],
  /** `progress`: «Guardar avance». Una fila sin KG REAL UTILIZADO todavía NO se consumió: se ignora (no es un faltante).
   *  `consumedBefore`: kg que la OE ya tiene consumidos por (código|lote) (sin uso: ya no se reparte entre lotes). */
  opts: { progress?: boolean; consumedBefore?: Map<string, number>; today?: Date } = {}
): { lines: ConsumptionLine[]; issues: ConsumptionIssue[] } {
  const issues: ConsumptionIssue[] = [];
  const grouped = new Map<string, ConsumptionLine>();
  const parentOf = new Map(materials.map((m) => [m.id, m]));
  /** Filas SIN lote: se reparten por código al final (después de conocer lo pedido explícitamente por lote). */
  const unassigned = new Map<string, { code: string; kg: number; rowIds: string[]; materiaPrima: string; firstRow: { id: string; n: number } }>();

  materials.forEach((m, i) => {
    if (isBlankRow(m)) return;
    const parent = m.parentRowId ? parentOf.get(m.parentRowId) : undefined;
    const materiaPrima = (parent?.materiaPrima || m.materiaPrima || m.codigo || "MP").trim();
    const where = `Fila ${i + 1}${m.parentRowId ? " (lote adicional)" : ""} — ${materiaPrima}`;
    const issue = (field: ConsumptionIssue["field"], message: string) =>
      issues.push({ rowId: m.id, rowNumber: i + 1, materiaPrima, field, message: `${where}: ${message}` });

    if (m.kgReal == null) {
      if (!opts.progress) issue("kgReal", "falta KG REAL UTILIZADO.");
      return;
    }
    if (!(m.kgReal >= 0)) {
      issue("kgReal", "KG REAL UTILIZADO no puede ser negativo.");
      return;
    }
    if (m.kgReal === 0) return; // se informó que no se usó: no hay consumo
    const code = normMpCode(m.codigoMp || parent?.codigoMp);
    if (!code) {
      issue("codigoMp", "falta CÓDIGO MP (el código de Stock MP).");
      return;
    }
    const codeLots = lotsForCode(catalog, code);
    if (codeLots.length === 0) {
      issue("codigoMp", `el CÓDIGO MP «${code}» no existe en Stock MP.`);
      return;
    }
    if (new Set(codeLots.map((l) => normMpCode(l.codigo))).size > 1) {
      issue("codigoMp", `el CÓDIGO MP «${code}» es ambiguo: coincide con varias materias primas de Stock MP (${[...new Set(codeLots.map((l) => normMpCode(l.codigo)))].join(", ")}).`);
      return;
    }
    const lote = normMpLote(m.lote);
    if (!lote) {
      // LOTE MP vacío: solo se admite con UNA fila del código en Stock MP. Con varias, la persona debe ingresarlo (sin FEFO/FIFO automático).
      if (codeLots.length > 1) {
        issue("lote", `falta LOTE MP: el código ${code} tiene ${codeLots.length} lotes en Stock MP y hay que ingresar a mano el lote realmente usado.`);
        return;
      }
      const prevU = unassigned.get(code);
      if (prevU) {
        prevU.kg = Number((prevU.kg + m.kgReal).toFixed(4));
        prevU.rowIds.push(m.id);
      } else unassigned.set(code, { code, kg: Number(m.kgReal.toFixed(4)), rowIds: [m.id], materiaPrima, firstRow: { id: m.id, n: i + 1 } });
      return;
    }
    const matches = codeLots.filter((l) => normMpLote(l.lote) === lote);
    if (matches.length > 1) {
      issue("lote", `hay ${matches.length} lotes «${m.lote.trim()}» del código ${code} en Stock MP: Materia Prima debe unificarlos.`);
      return;
    }
    if (matches.length === 0 && codeLots.length > 1) {
      issue(
        "lote",
        `el lote «${m.lote.trim()}» no está en Stock MP para el código ${code} (lotes: ${codeLots.map((l) => l.lote.trim() || "sin lote").join(", ")}).`
      );
      return;
    }
    const lot = matches[0] ?? codeLots[0]!;
    const realLote = m.lote.trim().replace(/\s+/g, " ");
    const key = `${code}|${lote}`;
    const prev = grouped.get(key);
    if (prev) {
      prev.kg = Number((prev.kg + m.kgReal).toFixed(4));
      prev.rowIds.push(m.id);
    } else {
      grouped.set(key, {
        codigo: code,
        lote: matches[0] ? lot.lote.trim() : realLote,
        lotId: lot.id,
        viaCodigo: !matches[0],
        kg: Number(m.kgReal.toFixed(4)),
        materiaPrima,
        rowIds: [m.id],
      });
    }
  });

  // Reparto de las filas sin lote (por código).
  for (const u of unassigned.values()) {
    const codeLots = lotsForCode(catalog, u.code);
    const { parts, error } = allocateWithoutLote(u.code, u.kg, codeLots, opts.today);
    if (error) {
      issues.push({ rowId: u.firstRow.id, rowNumber: u.firstRow.n, materiaPrima: u.materiaPrima, field: "codigoMp", message: `Fila ${u.firstRow.n} — ${u.materiaPrima}: ${error}` });
      continue;
    }
    for (const { lot, kg } of parts) {
      const key = `${u.code}|${normMpLote(lot.lote)}`;
      const prev = grouped.get(key);
      if (prev) {
        prev.kg = Number((prev.kg + kg).toFixed(4));
        for (const id of u.rowIds) if (!prev.rowIds.includes(id)) prev.rowIds.push(id);
      } else {
        grouped.set(key, { codigo: u.code, lote: lot.lote.trim(), lotId: lot.id, viaCodigo: codeLots.length === 1, kg, materiaPrima: u.materiaPrima, rowIds: [...u.rowIds] });
      }
    }
  }

  return { lines: [...grouped.values()], issues };
}

export type LotShortage = { codigo: string; lote: string; disponible: number; requerido: number; faltante: number; tipo: "lote" | "codigo" };

/** Stock de la fila de Stock MP insuficiente para lo que se le va a descontar (suma de todas las líneas que la usan;
 * sin conciliar con el stock por código). */
export function lotShortages(lines: Array<{ codigo: string; lote: string; lotId: string; delta: number }>, catalog: MpCatalogLot[]): LotShortage[] {
  const byLot = new Map<string, { codigo: string; lotes: string[]; delta: number }>();
  for (const l of lines) {
    const prev = byLot.get(l.lotId) ?? { codigo: l.codigo, lotes: [], delta: 0 };
    prev.delta = Number((prev.delta + l.delta).toFixed(4));
    if (!prev.lotes.includes(l.lote)) prev.lotes.push(l.lote);
    byLot.set(l.lotId, prev);
  }
  const out: LotShortage[] = [];
  for (const [lotId, l] of byLot) {
    if (l.delta >= 0) continue;
    const lot = catalog.find((x) => x.id === lotId);
    const disponible = Number((lot?.cantidadKg ?? 0).toFixed(4));
    const requerido = Number((-l.delta).toFixed(4));
    if (disponible < requerido) {
      out.push({ codigo: l.codigo, lote: l.lotes.join(" + "), disponible, requerido, faltante: Number((requerido - disponible).toFixed(4)), tipo: "lote" });
    }
  }
  return out;
}

export const MP_CONSUMO_PENDIENTE = "Descuento de materias primas";

/** ¿La OE entregada tiene el descuento de MP todavía pendiente? (marca puesta y sin resolver) */
export function hasMpConsumoPendiente(content: { kind?: string; completion?: { pendingAtCompletion: string[]; resolved: Array<{ field: string }> } | null } | null | undefined): boolean {
  const c = content?.completion;
  return Boolean(content?.kind === "OE" && c?.pendingAtCompletion.includes(MP_CONSUMO_PENDIENTE) && !c.resolved.some((r) => r.field === MP_CONSUMO_PENDIENTE));
}
