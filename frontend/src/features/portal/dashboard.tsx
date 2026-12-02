"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { isUserBusy } from "@/features/os/operational/lib/use-auto-sync";
import { PollScheduler, POLL_BASE_MS, type PollState } from "./poll-scheduler";
import type { PortalDeliveryView, PortalOverviewData, PortalProductView } from "@/lib/portal/overview";
import type { PortalNotificationView } from "@/lib/portal/data-service";
import { fmtDate, fmtDateTime, fmtQty } from "./format";
import { OrdersPanel, usePullToRefresh } from "./orders-panel";
import { ReceiptDialog } from "./receipt-dialog";
import { PortalHeader } from "./shell";
import { AppPanel } from "./pwa/app-panel";
import { PushPrompt } from "./pwa/push-prompt";
import { usePushState } from "./pwa/use-push-state";
import { cleanupOnLogout, type PushHistoryItem } from "./pwa/push-client";
import { usePushInbox } from "./pwa/use-push-inbox";
import { ICONS } from "./truck";

export type ClientPayload = Omit<PortalOverviewData, "ready"> & { client: { name: string; code: string }; notifications: PortalNotificationView[]; demo?: boolean; /** Ids opacos de los pedidos entregados que el cliente archivó (solo visual). */ archivedOrderIds?: string[] };
export type Contact = { email: string; whatsappUrl: string; whatsappLabel: string };

/** Banner discreto del modo demostración: avisa que los datos son ficticios y permite reiniciar la simulación. */
export function DemoBanner({ onReset }: { onReset: () => void }) {
  const [busy, setBusy] = useState(false);
  async function reset() {
    setBusy(true);
    try {
      await fetch("/entregas/api/demo/reset", { method: "POST", credentials: "same-origin" });
      onReset();
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="gp-demo-banner" role="note" data-testid="demo-banner">
      <span>Estás viendo datos <b>ficticios</b> de demostración. Nada de lo que hagas acá afecta a GENUS OS ni a clientes reales.</span>
      <button type="button" className="gp-link-btn" onClick={() => void reset()} disabled={busy} data-testid="demo-reset">Reiniciar demostración</button>
    </div>
  );
}

export async function logout() {
  try {
    await cleanupOnLogout();
    await fetch("/entregas/api/auth/logout", { method: "POST", credentials: "same-origin" });
  } finally {
    window.location.assign("/entregas");
  }
}

/** Cada cuántos segundos se consulta si hubo novedades (solo con la pestaña visible; al volver a ella se consulta en el acto). 5 s: la consulta es un 304 sin cuerpo si nada cambió. */
export const PORTAL_POLL_MS = POLL_BASE_MS;

/**
 * Hook compartido: datos del cliente SIN recargar la página (solo lectura). Usa `PollScheduler`: pausa con la pestaña oculta,
 * backoff exponencial ante errores (5→10→20→40→60 s), sin consultar sin red; al volver a primer plano, al evento `online`, al enfocar
 * o al reabrir desde la caché de ida/vuelta consulta en el acto. No pisa un diálogo abierto. Mientras no hay red (o falla) queda el
 * ÚLTIMO estado conocido en pantalla con la indicación «sin conexión», y se refresca solo al volver.
 * La consulta es liviana: manda `If-None-Match` con la firma de lo último recibido y el servidor responde 304 si nada cambió.
 * Solo se vuelve a renderizar si los datos cambiaron. Sesión vencida → login.
 */
export function usePortalData(initial: ClientPayload) {
  const [data, setData] = useState(initial);
  const [poll, setPoll] = useState<PollState>({ lastSyncAt: null, error: null, offline: false, syncing: false });
  const etag = useRef<string | null>(null);
  const run = useCallback(async () => {
    const res = await fetch("/entregas/api/overview", { credentials: "same-origin", cache: "no-store", headers: etag.current ? { "If-None-Match": etag.current } : {} });
    if (res.status === 304) return;
    if (res.status === 401 || res.status === 403) {
      window.location.assign("/entregas");
      return;
    }
    if (!res.ok) throw new Error("No se pudo actualizar: se reintenta solo.");
    etag.current = res.headers.get("ETag");
    const next = (await res.json()) as ClientPayload;
    setData((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
  }, []);
  const runRef = useRef(run);
  useEffect(() => {
    runRef.current = run;
  });
  const sched = useRef<PollScheduler | null>(null);
  useEffect(() => {
    const s = new PollScheduler(
      () => runRef.current(),
      {
        isVisible: () => document.visibilityState === "visible",
        isOnline: () => navigator.onLine !== false,
        isBusy: () => isUserBusy(),
        setTimer: (fn, ms) => window.setTimeout(fn, ms),
        clearTimer: (h) => window.clearTimeout(h as number),
      },
      setPoll
    );
    sched.current = s;
    s.start();
    const wake = () => s.wake();
    const off = () => s.markOffline();
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("focus", wake);
    window.addEventListener("online", wake);
    window.addEventListener("offline", off);
    window.addEventListener("pageshow", wake);
    return () => {
      s.stop();
      sched.current = null;
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("focus", wake);
      window.removeEventListener("online", wake);
      window.removeEventListener("offline", off);
      window.removeEventListener("pageshow", wake);
    };
  }, []);
  const refresh = useCallback(async () => {
    etag.current = null;
    await sched.current?.syncNow(true);
  }, []);
  return { data, refresh, lastSyncAt: poll.lastSyncAt, syncError: poll.error, offline: poll.offline };
}

/** Tipo de aviso → ícono (los mismos de las etapas del camión; «prueba» y los desconocidos usan una campana/destello). */
const NOTIF_STAGE: Record<string, number> = { RECIBIDO: 0, PROGRAMADO: 1, ELABORACION: 2, ENVASADO: 3, LISTO: 4, LISTO_PARA_ENTREGAR: 4, ENTREGADO: 5, RECEPCION: 5 };
const NOTIF_TONE: Record<number, string> = { 0: "t-recv", 1: "t-recv", 2: "t-elab", 3: "t-env", 4: "t-ready", 5: "t-done" };
const SPARK_ICON = "M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9zM18.5 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z";
function NotifIcon({ type }: { type: string }) {
  const idx = NOTIF_STAGE[type.toUpperCase()];
  const path = idx != null ? ICONS[idx]! : SPARK_ICON;
  return (
    <span className={`gp-notif-ico ${idx != null ? NOTIF_TONE[idx] : "t-test"}`} aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={path} /></svg>
    </span>
  );
}

function Bell({ notifications, onRead, push, onPushRead }: { notifications: PortalNotificationView[]; onRead: () => void; push: PushHistoryItem[]; onPushRead: (ids: string[] | "all") => void }) {
  const [open, setOpen] = useState(false);
  const pushUnread = push.filter((n) => !n.read).length;
  const unread = notifications.filter((n) => !n.read).length + pushUnread;
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => box.current && !box.current.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);
  async function toggle() {
    const next = !open;
    setOpen(next);
    if (next && notifications.some((n) => !n.read)) {
      await fetch("/entregas/api/notifications", { method: "POST", credentials: "same-origin" }).catch(() => undefined);
      onRead();
    }
  }
  return (
    <div className="gp-relative" ref={box}>
      <button className="gp-icon-btn" aria-label={`Notificaciones${unread ? `, ${unread} sin leer` : ""}`} aria-expanded={open} onClick={toggle} data-testid="bell">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 9a6 6 0 0 1 12 0c0 6 2.5 7.5 2.5 7.5h-17S6 15 6 9M10 20a2 2 0 0 0 4 0" /></svg>
        {unread ? <span className="gp-badge-dot" data-testid="bell-count">{unread}</span> : null}
      </button>
      {open ? (
        <div className="gp-pop" role="region" aria-label="Notificaciones">
          <div className="gp-pop-head">
            <b>Notificaciones</b>
            <button type="button" className="gp-pop-close" onClick={() => setOpen(false)} aria-label="Cerrar notificaciones" data-testid="bell-close">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg>
            </button>
          </div>
          <div className="gp-pop-body">
            {pushUnread > 0 ? <button type="button" className="gp-link-btn gp-pop-all" onClick={() => onPushRead("all")} data-testid="push-read-all">Marcar todas como leídas</button> : null}
            {notifications.length === 0 && push.length === 0 ? <div className="gp-empty">Todavía no tenés notificaciones.</div> : (
              <ul className="gp-list gp-notif-list">
                {push.map((n) => (
                  <li key={`push-${n.id}`} className={`gp-row gp-notif${n.read ? " read" : " unread"}`} data-testid="push-item" data-read={n.read ? "1" : "0"}>
                    <a href={n.url} onClick={() => { if (!n.read) onPushRead([n.id]); setOpen(false); }}>
                      <NotifIcon type={n.type} />
                      <span className="gp-notif-txt">
                        <b>{n.title}</b>
                        <span className="gp-notif-body" style={{ whiteSpace: "pre-line" }}>{n.body}</span>
                        <span className="gp-notif-time">{fmtDateTime(n.createdAt)}</span>
                      </span>
                      {n.read ? null : <i className="gp-unread-dot" aria-label="Sin leer" />}
                    </a>
                  </li>
                ))}
                {notifications.map((n) => (
                  <li key={n.id} className={`gp-row gp-notif${n.read ? " read" : " unread"}`}>
                    <div className="gp-notif-in">
                      <NotifIcon type={n.kind} />
                      <span className="gp-notif-txt">
                        <b>{n.title}</b>
                        <span className="gp-notif-body">{n.body}</span>
                        <span className="gp-notif-time">{fmtDateTime(n.createdAt)}</span>
                      </span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}

function DeliveryRow({ d, onConfirm }: { d: PortalDeliveryView; onConfirm: (id: string) => void }) {
  return (
    <li className="gp-row" data-testid="delivery-row">
      <div>
        <b>{d.partialNo ? `Parcial ${d.partialNo}` : d.product}</b>
        <div className="gp-meta">{d.partialNo ? `${d.product} · ` : ""}{fmtQty(d.quantity, d.unit)} · {fmtDate(d.deliveredAt)}{d.lot ? ` · lote ${d.lot}` : ""}</div>
        {d.confirmation ? <div className="gp-stamp" data-testid="delivery-confirmed">Recepción confirmada {fmtDateTime(d.confirmation.at)}</div> : null}
      </div>
      {d.canConfirm ? <button className="gp-btn gp-btn-primary gp-btn-sm" onClick={() => onConfirm(d.id)} data-testid="confirm-receipt">Confirmar recepción</button> : null}
    </li>
  );
}

/** Historial agrupado por pedido; dentro de cada pedido los parciales van en orden cronológico (parcial 1, 2, 3…). */
function groupByOrder(ds: PortalDeliveryView[]): Array<{ ref: string; items: PortalDeliveryView[] }> {
  const groups = new Map<string, PortalDeliveryView[]>();
  for (const d of ds) {
    const k = d.orderRef ? `Pedido ${d.orderRef}` : "Pedido sin número";
    groups.set(k, [...(groups.get(k) ?? []), d]);
  }
  return [...groups.entries()]
    .map(([ref, items]) => ({ ref, items: [...items].sort((a, b) => (a.deliveredAt < b.deliveredAt ? -1 : a.deliveredAt > b.deliveredAt ? 1 : (a.partialNo ?? 0) - (b.partialNo ?? 0))) }))
    .sort((a, b) => (b.items.at(-1)!.deliveredAt < a.items.at(-1)!.deliveredAt ? -1 : 1));
}

export function Dashboard({ initial, contact }: { initial: ClientPayload; contact: Contact }) {
  const { data, refresh, lastSyncAt, syncError, offline } = usePortalData(initial);
  const push = usePushState();
  const [dialog, setDialog] = useState<string | null>(null);
  const [localRead, setLocalRead] = useState(false);
  const inbox = usePushInbox(!data.demo);
  const ptr = usePullToRefresh(refresh);
  const notifications = localRead ? data.notifications.map((n) => ({ ...n, read: true })) : data.notifications;
  const products: PortalProductView[] = data.products;
  return (
    <>
      <PortalHeader
        demo={data.demo}
        right={
          <>
            <Bell notifications={notifications} onRead={() => setLocalRead(true)} push={inbox.items} onPushRead={(ids) => void inbox.read(ids)} />
            <button className="gp-btn gp-btn-ghost gp-btn-sm" onClick={() => void logout()} data-testid="logout">Salir</button>
          </>
        }
      />
      <div className={`gp-ptr${ptr.pull > 0 || ptr.busy ? " is-on" : ""}`} style={{ height: ptr.busy ? 44 : ptr.pull }} role="status" aria-live="polite" data-testid="ptr">
        {ptr.busy ? "Actualizando…" : ptr.pull >= 35 ? "Soltá para actualizar" : ptr.pull > 0 ? "Deslizá para actualizar" : ""}
      </div>
      <main className="gp-wrap" id="contenido">
        {data.demo ? <DemoBanner onReset={() => void refresh()} /> : null}
        <section className="gp-hero">
          <h1 data-testid="welcome">Hola, {data.client.name}</h1>
          <p className="gp-sync" data-testid="sync-status" data-state={syncError || offline ? "error" : lastSyncAt ? "ok" : "idle"} role="status" aria-live="polite" title={syncError ?? "Se actualiza solo"}>
            {offline || syncError ? "Sin conexión" : lastSyncAt ? `Sincronizado ${lastSyncAt.toLocaleTimeString("es-AR", { timeZone: "America/Argentina/Buenos_Aires", hour12: false, hour: "2-digit", minute: "2-digit" })}` : ""}
          </p>
        </section>

        <OrdersPanel orders={data.orders} products={products} archivedOrderIds={data.archivedOrderIds ?? []} scope={data.client.code} canArchive={!data.demo} onChanged={() => void refresh()} />

        <details className="gp-history" data-testid="history">
          <summary>Historial de entregas{data.deliveries.length ? <span className="gp-tab-count">{data.deliveries.length}</span> : null}</summary>
          {data.deliveries.length === 0 ? <div className="gp-empty">Sin entregas registradas.</div> : (
            groupByOrder(data.deliveries).map((g) => (
              <div key={g.ref} className="gp-hist-group" data-testid="history-group">
                <div className="gp-hist-ref">{g.ref}</div>
                <ul className="gp-list">{g.items.map((d) => <DeliveryRow key={d.id} d={d} onConfirm={setDialog} />)}</ul>
              </div>
            ))
          )}
        </details>

        <p className="gp-contact-line" data-testid="contact">
          <a href={`mailto:${contact.email}`} data-testid="contact-email">{contact.email}</a>
          <a href={contact.whatsappUrl} target="_blank" rel="noopener noreferrer">WhatsApp {contact.whatsappLabel}</a>
        </p>

        {data.demo ? null : <div className="gp-section"><AppPanel push={push} /></div>}
        {data.demo ? null : <PushPrompt push={push} scope={data.client.code} />}

        <footer className="gp-footer" data-testid="disclaimer">{data.disclaimer}</footer>
      </main>
      {dialog ? <ReceiptDialog demo={data.demo} deliveryId={dialog} onClose={() => setDialog(null)} onConfirmed={() => void refresh()} /> : null}
    </>
  );
}
