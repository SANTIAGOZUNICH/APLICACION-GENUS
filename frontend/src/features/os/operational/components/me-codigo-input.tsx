"use client";

import { useEffect, useRef, useState } from "react";
import { matchMeCodigo, type MeCodigoOption } from "@/lib/inventory/me-codigo-suggest";

let cache: { at: number; data: MeCodigoOption[] } | null = null;
let inflight: Promise<MeCodigoOption[]> | null = null;
const TTL_MS = 60_000;

async function loadOptions(force = false): Promise<MeCodigoOption[]> {
  if (!force && cache && Date.now() - cache.at < TTL_MS) return cache.data;
  if (inflight) return inflight;
  inflight = fetch("/api/v1/inventory/me-codigos", { credentials: "same-origin" })
    .then(async (res) => {
      if (!res.ok) return cache?.data ?? [];
      const json = (await res.json()) as { data?: MeCodigoOption[] };
      cache = { at: Date.now(), data: json.data ?? [] };
      return cache.data;
    })
    .catch(() => cache?.data ?? [])
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

type Props = {
  value: string;
  cliente: string;
  disabled?: boolean;
  className?: string;
  ariaLabel?: string;
  testId?: string;
  /** `materialId` solo viene cuando el código coincide exacta y unívocamente, o cuando el operario eligió una sugerencia. */
  onChange: (next: { codigo: string; materialId: string | null; descripcion?: string }) => void;
};

/**
 * Campo CÓDIGO ME de la OA con sugerencias compactas (dropdown pequeño bajo el campo, máx. 5 visibles).
 * Aparece solo mientras se escribe un código incompleto/incorrecto; no autoselecciona; no desplaza filas; no crea materiales.
 */
export function MeCodigoInput({ value, cliente, disabled, className, ariaLabel = "CÓDIGO ME", testId = "oa-codigo-me", onChange }: Props) {
  const [options, setOptions] = useState<MeCodigoOption[]>([]);
  const [open, setOpen] = useState(false);
  const [rect, setRect] = useState<{ top: number; left: number; width: number } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (disabled) return;
    let alive = true;
    void loadOptions().then((d) => alive && setOptions(d));
    return () => {
      alive = false;
    };
  }, [disabled]);

  const match = matchMeCodigo(options, value, cliente, 30);
  const list = match.ambiguous.length ? match.ambiguous : match.suggestions;
  const visible = open && !disabled && value.trim() !== "" && !match.exact && list.length > 0;

  function place() {
    const r = inputRef.current?.getBoundingClientRect();
    if (r) setRect({ top: r.bottom + 2, left: r.left, width: Math.max(r.width, 220) });
  }

  function type(raw: string) {
    const m = matchMeCodigo(options, raw, cliente, 1);
    onChange({ codigo: raw, materialId: m.exact?.id ?? null });
    setOpen(true);
    place();
  }

  function pick(o: MeCodigoOption) {
    onChange({ codigo: o.codigo, materialId: o.id, descripcion: o.descripcion });
    setOpen(false);
  }

  return (
    <>
      <input
        ref={inputRef}
        className={className}
        value={value}
        disabled={disabled}
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        aria-label={ariaLabel}
        data-testid={testId}
        data-me-linked={match.exact ? "1" : "0"}
        onChange={(e) => type(e.target.value)}
        onFocus={() => {
          setOpen(true);
          place();
          void loadOptions().then(setOptions);
        }}
        onBlur={() => setOpen(false)}
        onKeyDown={(e) => {
          if (e.key === "Escape") setOpen(false);
        }}
      />
      {visible && rect ? (
        <ul
          role="listbox"
          data-testid="oa-codigo-sugerencias"
          className="fixed z-50 max-h-[7.5rem] overflow-y-auto rounded border border-[var(--os-border,#d4d4d8)] bg-[var(--os-surface,#fff)] py-0.5 text-[11px] shadow-md"
          style={{ top: rect.top, left: rect.left, width: rect.width }}
        >
          {list.map((o) => (
            <li
              key={o.id}
              role="option"
              aria-selected="false"
              data-testid="oa-codigo-sugerencia"
              className="flex cursor-pointer items-baseline gap-2 px-2 py-[3px] leading-4 hover:bg-[var(--os-bg-muted,#f3f3f3)]"
              onMouseDown={(e) => {
                e.preventDefault();
                pick(o);
              }}
            >
              <span className="shrink-0 font-mono font-medium">{o.codigo}</span>
              <span className="min-w-0 truncate text-[var(--os-text-muted,#6b7280)]">
                {o.descripcion}
                {match.ambiguous.length && o.cliente ? ` · ${o.cliente}` : ""}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}
