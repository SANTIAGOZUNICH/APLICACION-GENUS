"use client";

import { useEffect, useState } from "react";
import { isUserBusy } from "@/features/os/operational/lib/use-auto-sync";
import { clientBuildSha, isBuildSkew } from "@/lib/pwa/build-version";
import { portalPwaStore } from "./pwa-store";

/** Cada cuánto se compara el build de esta pestaña con el del servidor (además de al volver a primer plano). */
const VERSION_CHECK_MS = 5 * 60 * 1000;
const RELOAD_GUARD_KEY = "genus-portal-skew-reload";

/** Commit desplegado según el servidor (endpoint público del portal), o null si no se pudo consultar. */
async function fetchPortalServerBuild(): Promise<string | null> {
  try {
    const res = await fetch("/entregas/api/version", { cache: "no-store", credentials: "same-origin" });
    if (!res.ok) return null;
    const body = (await res.json()) as { build?: string };
    return typeof body.build === "string" ? body.build : null;
  } catch {
    return null;
  }
}

/**
 * Registra el service worker del portal (scope /entregas) y avisa cuando hay una versión nueva. La versión nueva no se activa sola:
 * el usuario toca «Actualizar» (SKIP_WAITING) y la página se recarga. Captura `beforeinstallprompt` para el botón «Instalar».
 */
export function PortalPwaRuntime() {
  const [waiting, setWaiting] = useState<ServiceWorker | null>(null);
  const [skew, setSkew] = useState(false);

  // Build-skew: la pestaña/PWA quedó abierta durante un deploy (bundle viejo contra API nueva). Si no hay nada en curso se recarga sola UNA vez
  // por build (la sesión es cookie y la suscripción push es del navegador: no se pierden); si hay un diálogo abierto, aviso con botón.
  useEffect(() => {
    let cancelled = false;
    const check = async () => {
      const server = await fetchPortalServerBuild();
      if (cancelled || !isBuildSkew(server, clientBuildSha())) return;
      let already: string | null = null;
      try { already = window.sessionStorage.getItem(RELOAD_GUARD_KEY); } catch { /* sin storage */ }
      if (already === server || isUserBusy()) { setSkew(true); return; }
      try { window.sessionStorage.setItem(RELOAD_GUARD_KEY, server ?? ""); } catch { /* sin storage */ }
      window.location.reload();
    };
    const onVis = () => { if (document.visibilityState === "visible") void check(); };
    void check();
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("online", onVis);
    const timer = window.setInterval(() => void check(), VERSION_CHECK_MS);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("online", onVis);
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    const onBip = (e: Event) => {
      e.preventDefault();
      portalPwaStore.setInstallEvent(e as never);
    };
    const onInstalled = () => portalPwaStore.setInstallEvent(null);
    // El script de arranque del layout raíz puede haber capturado el evento antes de hidratar: se toma de ahí.
    const early = (window as unknown as { __genusDeferredInstall?: Event | null }).__genusDeferredInstall;
    if (early) portalPwaStore.setInstallEvent(early as never);
    window.addEventListener("beforeinstallprompt", onBip);
    window.addEventListener("appinstalled", onInstalled);
    if (!("serviceWorker" in navigator)) return () => {
      window.removeEventListener("beforeinstallprompt", onBip);
      window.removeEventListener("appinstalled", onInstalled);
    };
    let cancelled = false;
    let reloading = false;
    // Solo recarga si esta página YA estaba controlada por un SW (es una actualización); el primer `clients.claim()` de una instalación nueva no recarga.
    // OJO: solo cuenta el SW del PORTAL. Un usuario de GENUS OS (SW de la app interna en «/») que abre el portal de prueba tiene un controlador previo
    // que NO es el del portal; contarlo hacía recargar la página apenas el SW del portal tomaba el control y pisaba la entrada de la demo (token ya canjeado).
    const isPortalController = (c: ServiceWorker | null) => Boolean(c && /\/entregas\/sw\.js(\?|$)/.test(c.scriptURL));
    const hadController = isPortalController(navigator.serviceWorker.controller);
    const onControllerChange = () => {
      if (reloading || !hadController) return;
      reloading = true;
      window.location.reload();
    };
    (async () => {
      try {
        const reg = await navigator.serviceWorker.register("/entregas/sw.js", { scope: "/entregas", updateViaCache: "none" });
        if (cancelled) return;
        // Versión nueva en espera: se activa sola si no hay nada en curso; con un diálogo abierto queda el aviso con botón.
        const offer = (w: ServiceWorker) => {
          if (!isUserBusy()) w.postMessage({ type: "SKIP_WAITING" });
          else setWaiting(w);
        };
        if (reg.waiting && navigator.serviceWorker.controller) offer(reg.waiting);
        reg.addEventListener("updatefound", () => {
          const nw = reg.installing;
          nw?.addEventListener("statechange", () => {
            if (nw.state === "installed" && navigator.serviceWorker.controller) offer(nw);
          });
        });
        navigator.serviceWorker.addEventListener("controllerchange", onControllerChange);
        // Busca versión nueva al volver a la app.
        const onVis = () => { if (document.visibilityState === "visible") void reg.update().catch(() => undefined); };
        document.addEventListener("visibilitychange", onVis);
      } catch {
        /* sin service worker el portal sigue funcionando igual */
      }
    })();
    return () => {
      cancelled = true;
      window.removeEventListener("beforeinstallprompt", onBip);
      window.removeEventListener("appinstalled", onInstalled);
      navigator.serviceWorker.removeEventListener("controllerchange", onControllerChange);
    };
  }, []);

  if (!waiting && !skew) return null;
  return (
    <div className="gp-update-banner" role="status" data-testid="sw-update">
      <span>Hay una versión nueva del portal.</span>
      <button type="button" className="gp-btn gp-btn-primary gp-btn-sm" data-testid="sw-update-apply" onClick={() => (waiting ? waiting.postMessage({ type: "SKIP_WAITING" }) : window.location.reload())}>Actualizar</button>
    </div>
  );
}
