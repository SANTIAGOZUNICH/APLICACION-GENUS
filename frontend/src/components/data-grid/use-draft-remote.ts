"use client";
/**
 * Guardado automático de los borradores en PostgreSQL (autoguardado, importación desde el navegador, sincronización entre sesiones).
 * La lógica de combinación vive en `draft-sync.ts` (pura); acá solo se orquesta con React y la red.
 */
import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { topUpDrafts, type DraftRow } from "./draft-rows";
import { applyImportResult, applySaveResult, buildSaveItem, isEmptiedRemote, reconcileRemote, replaceWithBlank, type DraftRemote, type SaveItem } from "./draft-sync";

const SAVE_DEBOUNCE_MS = 700;
const POLL_MS = 12_000;

export interface UseDraftRemoteOptions {
  remote?: DraftRemote;
  setDrafts: Dispatch<SetStateAction<DraftRow[]>>;
  draftsRef: MutableRefObject<DraftRow[]>;
  hasRealRow: (id: string) => boolean;
  makeId: () => string;
  minBlank: number;
  notify: (message: string) => void;
  /** Otra sesión confirmó filas: conviene recargar la planilla. */
  onSettledElsewhere?: () => void;
}

export interface FlushOutcome {
  /** Borradores que NO quedaron guardados en el servidor en esta pasada (sin red, rechazo…). */
  failed: Set<string>;
  /** El servidor los dio por confirmados/eliminados por otra sesión. */
  settled: Set<string>;
}

const errMsg = (e: unknown) => (e instanceof Error && e.message ? e.message : "Sin conexión con el servidor.");

export function useDraftRemote(o: UseDraftRemoteOptions) {
  const { remote, setDrafts, draftsRef, hasRealRow, makeId, minBlank, notify, onSettledElsewhere } = o;
  const [loaded, setLoaded] = useState(!remote);
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const live = useRef({ hasRealRow, notify, onSettledElsewhere, minBlank, makeId });
  useEffect(() => {
    live.current = { hasRealRow, notify, onSettledElsewhere, minBlank, makeId };
  });

  const runFlush = useCallback(async (): Promise<FlushOutcome> => {
    const out: FlushOutcome = { failed: new Set(), settled: new Set() };
    if (!remote) return out;
    const markError = (ids: string[], message: string) => {
      for (const id of ids) out.failed.add(id);
      setDrafts((prev) => prev.map((d) => (ids.includes(d.id) ? { ...d, syncError: message } : d)));
    };
    // 1) Importar lo que venía solo del navegador (idempotente por id: nunca duplica ni pisa).
    const restored = draftsRef.current.filter((d) => d.restored && (d.pinned === true || Object.values(d.values).some((x) => x.trim() !== "")));
    if (restored.length) {
      const ids = restored.map((d) => d.id);
      try {
        const results = await remote.import(restored.map((d) => ({ id: d.id, values: d.values })));
        const byId = new Map(results.map((r) => [r.id, r] as const));
        const now = Date.now();
        setDrafts((prev) => topUpDrafts(prev.flatMap((d) => { const r = byId.get(d.id); return r && d.restored ? (applyImportResult(d, r, now) ?? []) : [d]; }), live.current.minBlank, live.current.makeId));
        for (const r of results) if (r.ok === false && r.settled !== "CONFIRMING") out.settled.add(r.id);
        if (out.settled.size) live.current.onSettledElsewhere?.();
      } catch (e) {
        markError(ids, errMsg(e));
      }
    }
    // 2) Guardar celdas modificadas (con valor esperado por celda).
    const sent = new Map<string, SaveItem>();
    for (const d of draftsRef.current) {
      if (isEmptiedRemote(d)) continue;
      const item = buildSaveItem(d);
      if (item && !out.failed.has(d.id)) sent.set(d.id, item);
    }
    if (sent.size) {
      try {
        const results = await remote.save([...sent.values()]);
        const byId = new Map(results.map((r) => [r.id, r] as const));
        const now = Date.now();
        const overwritten: string[] = [];
        for (const r of results) {
          if (r.ok === false && r.code === "CONFLICT") for (const c of r.conflicts) overwritten.push(`${c.key}: se muestra «${c.current || "(vacío)"}» (otro usuario lo cambió)`);
          if (r.ok === false && r.code === "SETTLED" && r.settled !== "CONFIRMING") out.settled.add(r.id);
        }
        setDrafts((prev) =>
          topUpDrafts(
            prev.flatMap((d) => {
              const r = byId.get(d.id);
              const item = sent.get(d.id);
              if (!r || !item) return [d];
              return applySaveResult(d, item, r, now).draft ?? [];
            }),
            live.current.minBlank,
            live.current.makeId
          )
        );
        if (overwritten.length) live.current.notify(`Otro usuario modificó celdas de una fila nueva: ${overwritten.slice(0, 3).join("; ")}.`);
        if (out.settled.size) live.current.onSettledElsewhere?.();
      } catch (e) {
        markError([...sent.keys()], errMsg(e));
      }
    }
    // 3) Filas que quedaron vacías: borrado lógico en el servidor y fila libre nueva.
    const emptied = draftsRef.current.filter(isEmptiedRemote);
    for (const d of emptied) {
      try {
        await remote.remove(d.id);
        setDrafts((prev) => topUpDrafts(replaceWithBlank(prev, d.id, live.current.makeId), live.current.minBlank, live.current.makeId));
      } catch (e) {
        markError([d.id], errMsg(e));
      }
    }
    return out;
  }, [remote, setDrafts, draftsRef]);

  const flush = useCallback((): Promise<FlushOutcome> => {
    const next = chain.current.then(runFlush, runFlush) as Promise<FlushOutcome>;
    chain.current = next.catch(() => undefined);
    return next;
  }, [runFlush]);

  const touch = useCallback(() => {
    if (!remote) return;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void flush(), SAVE_DEBOUNCE_MS);
  }, [remote, flush]);

  /** Trae los borradores del servidor (los de otras sesiones/dispositivos) y los combina sin pisar lo pendiente. */
  const pull = useCallback(async () => {
    if (!remote) return;
    const listStartedAt = Date.now();
    try {
      const list = await remote.list();
      const now = Date.now();
      const toFinish = list.filter((r) => live.current.hasRealRow(r.id)).map((r) => r.id);
      setDrafts((prev) => topUpDrafts(reconcileRemote(prev, list, { listStartedAt, now, hasRealRow: live.current.hasRealRow }).drafts, live.current.minBlank, live.current.makeId));
      // El registro real ya existe (la confirmación quedó a medias): se cierra el borrador, sin crear nada.
      for (const id of toFinish) void remote.finish(id).catch(() => undefined);
      setLoaded(true);
    } catch {
      setLoaded(true); // sin red: se sigue con lo local (copia en el navegador) y se reintenta solo
    }
  }, [remote, setDrafts]);

  const sync = useCallback(async () => {
    await flush();
    await pull();
  }, [flush, pull]);

  useEffect(() => {
    if (!remote) return;
    queueMicrotask(() => void sync());
    const iv = setInterval(() => {
      if (typeof document === "undefined" || document.visibilityState === "visible") void sync();
    }, POLL_MS);
    const wake = () => void sync();
    window.addEventListener("online", wake);
    window.addEventListener("focus", wake);
    return () => {
      clearInterval(iv);
      window.removeEventListener("online", wake);
      window.removeEventListener("focus", wake);
      if (timer.current) clearTimeout(timer.current);
    };
  }, [remote, sync]);

  return { touch, flush, pull, sync, loaded };
}
