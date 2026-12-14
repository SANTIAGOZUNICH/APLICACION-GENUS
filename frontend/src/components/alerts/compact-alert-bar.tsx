"use client";

import { useState, type ReactNode } from "react";

export interface CompactAlertItem {
  id: string;
  /** Texto breve (una línea) — se usa en la barra contraída solo si `critical`. */
  summary: string;
  /** Detalle opcional al desplegar (por defecto, el resumen). */
  detail?: ReactNode;
  /** Impide/afecta una operación: su resumen queda visible (truncado) aun contraída la barra. */
  critical?: boolean;
}

/**
 * Barra de alertas compacta: ~32 px contraída (icono + cantidad + desplegar), detalle solo a pedido.
 * Compartida por Depósito y Depósito General (sin fondos rojos grandes ni textos extensos).
 */
export function CompactAlertBar({
  items,
  label = "alerta",
  testId = "compact-alert-bar",
  className = "mb-3",
  children,
}: {
  items: CompactAlertItem[];
  label?: string;
  testId?: string;
  className?: string;
  /** Contenido extra al desplegar (p. ej. el detalle completo de cada alerta). */
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  if (items.length === 0) return null;
  const critical = items.find((i) => i.critical);
  const n = items.length;
  return (
    <section aria-label="Alertas" className={className} data-testid={testId}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="flex h-8 w-full items-center gap-2 rounded border border-rose-300/70 bg-rose-50/60 px-2 text-left text-xs text-rose-900 dark:border-rose-800 dark:bg-rose-950/30 dark:text-rose-100"
        data-testid={`${testId}-toggle`}
      >
        <span aria-hidden="true" className="text-[13px] leading-none">⚠</span>
        <span className="shrink-0 font-semibold" data-testid={`${testId}-count`}>{n} {label}{n === 1 ? "" : "s"}</span>
        {critical ? <span className="min-w-0 flex-1 truncate" role="alert">{critical.summary}</span> : <span className="flex-1" />}
        <span aria-hidden="true" className="shrink-0 text-[10px]">{open ? "▲ Ocultar" : "▼ Ver"}</span>
      </button>
      {open ? (
        <div className="mt-1 space-y-1 rounded border border-rose-200 bg-[var(--os-surface)] p-2 text-xs text-[var(--os-text)]" data-testid={`${testId}-detail`}>
          {children ?? items.map((i) => <p key={i.id}>{i.detail ?? i.summary}</p>)}
        </div>
      ) : null}
    </section>
  );
}
