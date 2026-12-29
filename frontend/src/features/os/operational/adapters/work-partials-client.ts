/**
 * Cliente de «Entregas parciales». Una sola lectura por lote para todas las tarjetas visibles, refresco periódico (otras sesiones)
 * e inmediato tras cualquier acción propia.
 */
import { ACTOR_EMAIL_HEADER, ACTOR_SECTOR_HEADER } from "@/lib/auth/header-names";
import type { PartialDestination, WorkPartialsView } from "@/lib/planning/work-partials-service";

export type { PartialDestination, WorkPartialsView };
type Session = { email?: string | null; sector?: string | null };

export const PARTIALS_POLL_MS = 10_000;

const headers = (s: Session): Record<string, string> => ({
  "Content-Type": "application/json",
  ...(s.email ? { [ACTOR_EMAIL_HEADER]: s.email } : {}),
  ...(s.sector ? { [ACTOR_SECTOR_HEADER]: s.sector } : {}),
});

const listeners = new Map<string, Set<(v: WorkPartialsView) => void>>();
let session: Session = {};
let queued = false;
let timer: ReturnType<typeof setInterval> | null = null;

async function fetchAll() {
  queued = false;
  const ids = [...listeners.keys()];
  if (!ids.length) return;
  for (let i = 0; i < ids.length; i += 100) {
    try {
      const res = await fetch(`/api/v1/work-partials?ids=${ids.slice(i, i + 100).join(",")}`, { credentials: "include", headers: headers(session), cache: "no-store" });
      if (!res.ok) continue;
      const json = (await res.json()) as { views?: WorkPartialsView[] };
      for (const v of json.views ?? []) listeners.get(v.workItemId)?.forEach((fn) => fn(v));
    } catch {
      // sin conexión: la próxima vuelta reintenta
    }
  }
}

export function refreshPartials() {
  if (queued) return;
  queued = true;
  setTimeout(() => void fetchAll(), 30);
}

export function subscribePartials(who: Session, workItemId: string, onView: (v: WorkPartialsView) => void): () => void {
  session = who;
  const set = listeners.get(workItemId) ?? new Set();
  set.add(onView);
  listeners.set(workItemId, set);
  refreshPartials();
  timer ??= setInterval(() => {
    if (document.visibilityState === "visible") refreshPartials();
  }, PARTIALS_POLL_MS);
  return () => {
    set.delete(onView);
    if (!set.size) listeners.delete(workItemId);
    if (!listeners.size && timer) {
      clearInterval(timer);
      timer = null;
    }
  };
}

async function post(url: string, who: Session, body: Record<string, unknown>) {
  const res = await fetch(url, { method: "POST", credentials: "include", headers: headers(who), body: JSON.stringify(body) });
  const json = (await res.json().catch(() => null)) as { error?: string } | null;
  refreshPartials();
  if (!res.ok) throw new Error(json?.error || `No se pudo completar la operación (${res.status}).`);
}

export const partialsAction = (who: Session, workItemId: string, body: Record<string, unknown>) => post(`/api/v1/work-items/${workItemId}/partials`, who, body);
export const correctPartial = (who: Session, body: Record<string, unknown>) => post("/api/v1/internal-deliveries", who, body);
