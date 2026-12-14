import { normalizeClientId } from "./grouping";

/** Período de «entregas pendientes» al armar un remito consolidado: 20/25/30 días corridos desde que la mercadería quedó disponible, o todas. */
export type ConsolidatedPeriod = 20 | 25 | 30 | "all";
export const DEFAULT_CONSOLIDATED_PERIOD: ConsolidatedPeriod = 25;
export const CONSOLIDATED_PERIODS: ConsolidatedPeriod[] = [20, 25, 30, "all"];

/** Días corridos entre la fecha de disponibilidad (YYYY-MM-DD) y hoy (YYYY-MM-DD). Nunca negativo. */
export function ageInDays(availableDate: string, today: string): number {
  const a = Date.parse(`${availableDate}T00:00:00Z`);
  const t = Date.parse(`${today}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(t)) return 0;
  return Math.max(0, Math.round((t - a) / 86_400_000));
}

export type PeriodItem = { client: string; deliveryDate: string };

/** Separa lo que cae dentro del período de lo más antiguo (que se avisa pero no se ofrece por defecto). Nada se oculta de forma definitiva. */
export function splitByPeriod<T extends PeriodItem>(items: T[], period: ConsolidatedPeriod, today: string): { inPeriod: T[]; older: T[] } {
  if (period === "all") return { inPeriod: items, older: [] };
  const inPeriod: T[] = [];
  const older: T[] = [];
  for (const it of items) (ageInDays(it.deliveryDate, today) <= period ? inPeriod : older).push(it);
  return { inPeriod, older };
}

export type ClientSummary = { client: string; lines: number; units: number; oldestDate: string };

/** Clientes con entregas pendientes de remito (un cliente = un nombre normalizado). */
export function summarizeClients<T extends PeriodItem & { quantity: number }>(items: T[]): ClientSummary[] {
  const map = new Map<string, ClientSummary>();
  for (const it of items) {
    const k = normalizeClientId(it.client);
    const cur = map.get(k) ?? { client: it.client, lines: 0, units: 0, oldestDate: it.deliveryDate };
    cur.lines += 1;
    cur.units += it.quantity;
    if (it.deliveryDate < cur.oldestDate) cur.oldestDate = it.deliveryDate;
    map.set(k, cur);
  }
  return [...map.values()].sort((a, b) => a.client.localeCompare(b.client));
}
