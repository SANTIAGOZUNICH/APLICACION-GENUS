"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Bell } from "lucide-react";
import { LifecycleConfirmDialog } from "@/features/os/operational/components/lifecycle-confirm-dialog";
import { syntheticLifecycleItem } from "@/features/os/operational/components/lifecycle-synthetic";
import { usePreviewContext, usePreviewSession } from "@/features/os/session/preview-context";
import {
  deleteAllOsNotificationsApi,
  dismissReadOsNotificationsApi,
  fetchOsNotifications,
  markAllOsNotificationsReadApi,
  patchOsNotificationApi,
} from "@/lib/orders/orders-client";
import {
  deleteAllNotificationsForSector,
  dismissNotification as dismissLocalNotification,
  dismissReadNotifications as dismissLocalReadNotifications,
  getNotificationsForSector,
  markNotificationRead as markLocalNotificationRead,
  markSectorNotificationsRead,
  subscribeNotifications,
  type OsNotification,
} from "./notifications-store";
import { compactOperationalIdsInText } from "@/lib/orders/format-operational-id";

function relativeTime(iso: string): string {
  const diffMs = Date.now() - new Date(iso).getTime();
  const minutes = Math.round(diffMs / 60000);
  if (minutes < 1) return "recién";
  if (minutes < 60) return `hace ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `hace ${hours} h`;
  return new Date(iso).toLocaleDateString("es-AR");
}

type BellItem = OsNotification & { source?: "local" | "server"; href?: string | null };

/** workItemId (con prefijo native:) del enlace de una notificación del circuito, si lo trae. */
export function workItemIdFromNotificationHref(href: string | null | undefined): string | null {
  if (!href) return null;
  try {
    return new URL(href, "http://genus.local").searchParams.get("workItemId");
  } catch {
    return null;
  }
}
type TabId = "activas" | "archivadas";

/** Campana: une notificaciones demo locales + notificaciones Neon de órdenes OE/OA. */
export function NotificationBell() {
  const { sectorId, email } = usePreviewSession();
  const { openWorkItem, navigateTo } = usePreviewContext();
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<TabId>("activas");
  const [activeItems, setActiveItems] = useState<BellItem[]>([]);
  const [archivedItems, setArchivedItems] = useState<BellItem[]>([]);
  const [confirmDismissRead, setConfirmDismissRead] = useState(false);
  const [confirmDeleteAll, setConfirmDeleteAll] = useState(false);
  const [pendingDismiss, setPendingDismiss] = useState<BellItem | null>(null);

  // Objeto ESTABLE: antes era uno nuevo en cada render → `pullServer` cambiaba siempre → el efecto de sondeo se reiniciaba y
  // volvía a pedir /api/v1/notifications en bucle (≈50 pedidos/s: cada respuesta actualiza el estado y vuelve a renderizar).
  const session = useMemo(() => (email ? { email, sector: sectorId } : null), [email, sectorId]);

  useEffect(() => {
    const loadLocal = () => {
      const local = getNotificationsForSector(sectorId).map((n) => ({
        ...n,
        source: "local" as const,
      }));
      setActiveItems((prev) => {
        const server = prev.filter((p) => p.source === "server");
        const merged = [...server, ...local];
        const seen = new Set<string>();
        return merged.filter((n) => {
          if (seen.has(n.id)) return false;
          seen.add(n.id);
          return true;
        });
      });
    };
    loadLocal();
    return subscribeNotifications(loadLocal);
  }, [sectorId]);

  const pullServer = useCallback(async () => {
    if (!session) return;
    try {
      // Un solo SELECT (antes: 2 GETs × full table cada 30s).
      const all = await fetchOsNotifications(session, { allForSector: true });
      const mapServer = (list: typeof all, dismissed: boolean): BellItem[] =>
        list.map((n) => ({
          id: n.id,
          kind: n.kind as OsNotification["kind"],
          title: n.title,
          message: n.message,
          sectors: n.sectors,
          createdAt: n.createdAt,
          read: n.readBy.includes(session.email),
          dismissed,
          source: "server" as const,
          href: n.href ?? null,
        }));

      const active = all.filter((n) => !n.dismissedBy.includes(session.email));
      const archived = all.filter((n) => n.dismissedBy.includes(session.email));

      setActiveItems((prev) => {
        const local = prev.filter((p) => p.source !== "server");
        return [...mapServer(active, false), ...local];
      });
      setArchivedItems(mapServer(archived, true));
    } catch {
      // Sin Neon u otros errores: se conservan notificaciones locales.
    }
  }, [session]);

  useEffect(() => {
    if (!session) return;
    let cancelled = false;
    const run = async () => {
      await pullServer();
      if (cancelled) return;
    };
    void run();
    // 45s: equilibrio transferencia vs demora de avisos nuevos.
    const POLL_MS = 45_000;
    const id = window.setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        return;
      }
      void pullServer();
    }, POLL_MS);
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        void pullServer();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [session, pullServer]);

  const items = tab === "activas" ? activeItems : archivedItems;
  const unreadCount = activeItems.filter((n) => !n.read).length;

  async function handleMarkRead(n: BellItem) {
    if (n.source === "server" && session) {
      try {
        await patchOsNotificationApi(session, n.id, "read");
      } catch {
        // Optimistic UI anyway
      }
    } else {
      markLocalNotificationRead(n.id);
    }
    const mark = (list: BellItem[]) =>
      list.map((x) => (x.id === n.id ? { ...x, read: true } : x));
    setActiveItems(mark);
    setArchivedItems(mark);
  }

  /** Marca TODAS las notificaciones del sector como leídas (servidor + locales). */
  async function handleMarkAllRead() {
    if (session) {
      try {
        await markAllOsNotificationsReadApi(session);
      } catch {
        // UI optimista igual: se reintenta en el próximo polling.
      }
    }
    markSectorNotificationsRead(sectorId);
    const mark = (list: BellItem[]) => list.map((x) => ({ ...x, read: true }));
    setActiveItems(mark);
    setArchivedItems(mark);
    void pullServer();
  }

  /** Abre el trabajo relacionado con el movimiento (y marca la notificación como leída). */
  async function handleOpenWork(n: BellItem) {
    const workItemId = workItemIdFromNotificationHref(n.href);
    await handleMarkRead(n);
    if (n.href?.startsWith("/cajas-genus")) {
      setOpen(false);
      navigateTo({ view: "control-facturacion", adminTab: "cajas" });
    } else if (n.href?.startsWith("/insumos-stock")) {
      setOpen(false);
      navigateTo({ view: "control-facturacion", adminTab: "insumos" });
    } else if (n.href?.startsWith("/facturacion")) {
      setOpen(false);
      navigateTo({ view: "control-facturacion", workItemId: workItemId ?? undefined });
    } else if (workItemId) {
      setOpen(false);
      openWorkItem(workItemId);
    }
  }

  async function handleDismiss(n: BellItem) {
    if (n.source === "server" && session) {
      try {
        await patchOsNotificationApi(session, n.id, "dismiss");
      } catch {
        return;
      }
      setActiveItems((prev) => prev.filter((x) => x.id !== n.id));
      setArchivedItems((prev) => [
        { ...n, dismissed: true, read: true },
        ...prev.filter((x) => x.id !== n.id),
      ]);
    } else {
      dismissLocalNotification(n.id);
      setActiveItems((prev) => prev.filter((x) => x.id !== n.id));
    }
  }

  async function handleRestore(n: BellItem) {
    if (n.source === "server" && session) {
      try {
        await patchOsNotificationApi(session, n.id, "restore");
      } catch {
        return;
      }
      setArchivedItems((prev) => prev.filter((x) => x.id !== n.id));
      setActiveItems((prev) => [{ ...n, dismissed: false }, ...prev.filter((x) => x.id !== n.id)]);
    }
  }

  async function handleDismissRead() {
    const hasServerRead = activeItems.some((n) => n.read && n.source === "server");
    const hasLocalRead = activeItems.some((n) => n.read && n.source !== "server");
    if (hasServerRead && session) {
      try {
        await dismissReadOsNotificationsApi(session);
      } catch {
        // fall through for local
      }
    }
    if (hasLocalRead) dismissLocalReadNotifications(sectorId);
    setActiveItems((prev) => prev.filter((n) => !n.read));
    void pullServer();
  }

  async function handleDeleteAll() {
    if (session) {
      try {
        await deleteAllOsNotificationsApi(session);
      } catch {
        // Local cleanup still runs
      }
    }
    deleteAllNotificationsForSector(sectorId);
    setActiveItems([]);
    setArchivedItems([]);
    void pullServer();
  }

  return (
    <div className="relative">
      <button
        type="button"
        onClick={() => {
          setOpen((v) => {
            const next = !v;
            if (next) void pullServer();
            return next;
          });
        }}
        className="relative rounded-full p-2 text-[var(--os-text-muted)] transition-colors hover:bg-[var(--os-bg)] hover:text-[var(--os-text)]"
        aria-label={`Notificaciones${unreadCount > 0 ? ` (${unreadCount} sin leer)` : ""}`}
        aria-expanded={open}
      >
        <Bell className="size-5" />
        {unreadCount > 0 && (
          <span
            key={unreadCount}
            className="os-pulse-success absolute right-1.5 top-1.5 flex size-4 items-center justify-center rounded-full bg-[var(--genus-error,#b91c1c)] text-[9px] font-bold text-white"
          >
            {unreadCount > 9 ? "9+" : unreadCount}
          </span>
        )}
      </button>

      {open && (
        <>
          <button
            type="button"
            aria-hidden="true"
            tabIndex={-1}
            className="fixed inset-0 z-40 cursor-default"
            onClick={() => setOpen(false)}
          />
          <div
            role="dialog"
            aria-label="Notificaciones"
            className="absolute right-0 top-full z-50 mt-2 w-80 max-w-[90vw] rounded-[var(--os-radius)] border border-[var(--os-border)] bg-[var(--os-surface)] shadow-[var(--os-shadow-card)]"
          >
            <div className="border-b border-[var(--os-border-subtle)] px-4 py-3">
              <p className="text-sm font-semibold text-[var(--os-text)]">Notificaciones</p>
              <p className="mt-0.5 text-[11px] text-[var(--os-text-muted)]" data-testid="bell-unread-summary">
                {unreadCount > 0 ? `${unreadCount} sin leer · ` : "Todo leído · "}
                Descartar no elimina la orden asociada.
              </p>
              {unreadCount > 0 ? (
                <button
                  type="button"
                  className="mt-1 text-[11px] font-medium text-[var(--os-teal)] hover:underline"
                  onClick={() => void handleMarkAllRead()}
                  data-testid="bell-mark-all-read"
                >
                  Marcar todas como leídas
                </button>
              ) : null}
              <div className="mt-2 flex gap-1">
                {(["activas", "archivadas"] as const).map((t) => (
                  <button
                    key={t}
                    type="button"
                    className={`rounded px-2 py-0.5 text-[11px] capitalize ${
                      tab === t
                        ? "bg-[var(--os-teal)] text-white"
                        : "text-[var(--os-text-muted)] hover:bg-[var(--os-bg)]"
                    }`}
                    onClick={() => setTab(t)}
                  >
                    {t === "activas" ? "Activas" : "Archivadas"}
                  </button>
                ))}
              </div>
            </div>
            <div className="os-scroll-main max-h-96 overflow-y-auto">
              {items.length === 0 ? (
                <p className="px-4 py-8 text-center text-sm text-[var(--os-text-muted)]">
                  {tab === "activas" ? "Sin notificaciones" : "Sin archivadas"}
                </p>
              ) : (
                <ul className="divide-y divide-[var(--os-border-subtle)]">
                  {items.map((n) => (
                    <li key={n.id} className="px-4 py-3">
                      <button
                        type="button"
                        className="w-full text-left"
                        onClick={() => void handleMarkRead(n)}
                      >
                        <p className={`text-sm ${n.read ? "font-normal" : "font-semibold"}`}>
                          {n.title}
                        </p>
                        <p
                          className="mt-0.5 text-xs text-[var(--os-text-muted)]"
                          title={n.message}
                        >
                          {compactOperationalIdsInText(n.message)}
                        </p>
                        <p className="mt-1 text-[10px] text-[var(--os-text-muted)]">
                          {relativeTime(n.createdAt)}
                          {n.source === "server" ? " · servidor" : " · demo"}
                        </p>
                      </button>
                      {workItemIdFromNotificationHref(n.href) || n.href?.startsWith("/facturacion") || n.href?.startsWith("/cajas-genus") || n.href?.startsWith("/insumos-stock") ? (
                        <button
                          type="button"
                          className="mt-1 mr-3 text-[11px] font-medium text-[var(--os-teal)] hover:underline"
                          onClick={() => void handleOpenWork(n)}
                          data-testid="bell-open-work"
                        >
                          {n.href?.startsWith("/cajas-genus") ? "Abrir CAJAS GENUS" : n.href?.startsWith("/insumos-stock") ? "Abrir INSUMOS" : n.href?.startsWith("/facturacion") ? "Abrir en facturación" : "Abrir trabajo"}
                        </button>
                      ) : null}
                      {tab === "activas" ? (
                        <button
                          type="button"
                          className="mt-1 text-[11px] text-rose-700 hover:underline"
                          onClick={() => setPendingDismiss(n)}
                        >
                          Borrar
                        </button>
                      ) : n.source === "server" ? (
                        <button
                          type="button"
                          className="mt-1 text-[11px] text-[var(--os-teal)] hover:underline"
                          onClick={() => void handleRestore(n)}
                        >
                          Restaurar
                        </button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </div>
            {(tab === "activas" && activeItems.some((n) => n.read)) ||
            activeItems.length > 0 ||
            archivedItems.length > 0 ? (
              <div className="flex flex-wrap items-center gap-3 border-t border-[var(--os-border-subtle)] px-4 py-2">
                {tab === "activas" && activeItems.some((n) => n.read) ? (
                  <button
                    type="button"
                    className="text-xs text-rose-700 hover:underline"
                    onClick={() => setConfirmDismissRead(true)}
                  >
                    Borrar leídas
                  </button>
                ) : null}
                <button
                  type="button"
                  className="text-xs font-medium text-rose-800 hover:underline"
                  onClick={() => setConfirmDeleteAll(true)}
                >
                  Eliminar todas
                </button>
              </div>
            ) : null}
          </div>
        </>
      )}

      <LifecycleConfirmDialog
        pending={
          pendingDismiss
            ? syntheticLifecycleItem(
                "descartar_bandeja",
                "Descartar notificación",
                "Descartar no elimina la orden asociada; solo oculta el aviso en tu bandeja."
              )
            : null
        }
        forceReason
        entityLabel={pendingDismiss?.title}
        onClose={() => setPendingDismiss(null)}
        onConfirm={async () => {
          if (!pendingDismiss) return;
          await handleDismiss(pendingDismiss);
        }}
      />

      <LifecycleConfirmDialog
        pending={
          confirmDismissRead
            ? syntheticLifecycleItem(
                "descartar_bandeja",
                "Descartar leídas",
                "Se archivarán las notificaciones ya leídas. No elimina órdenes."
              )
            : null
        }
        forceReason
        onClose={() => setConfirmDismissRead(false)}
        onConfirm={async () => {
          await handleDismissRead();
          setConfirmDismissRead(false);
        }}
      />

      <LifecycleConfirmDialog
        pending={
          confirmDeleteAll
            ? syntheticLifecycleItem(
                "eliminar",
                "Eliminar todas las notificaciones",
                "Se eliminan de forma definitiva de tu bandeja (activas y archivadas). No se pueden restaurar. No borra órdenes ni avisos de otros usuarios."
              )
            : null
        }
        forceReason
        onClose={() => setConfirmDeleteAll(false)}
        onConfirm={async () => {
          await handleDeleteAll();
          setConfirmDeleteAll(false);
        }}
      />
    </div>
  );
}
