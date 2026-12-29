/**
 * @vitest-environment happy-dom
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import { isSheetBusy, isUserBusy, TYPING_QUIET_MS, useAutoSync } from "./use-auto-sync";

function gridInput() {
  document.body.innerHTML = '<div class="dsg-container"><input id="c" /></div>';
  const el = document.getElementById("c") as HTMLInputElement;
  el.focus();
  return el;
}

describe("sincronización de planillas: ocupación", () => {
  afterEach(() => { vi.useRealTimers(); document.body.innerHTML = ""; });

  it("una celda seleccionada SIN escribir no frena la sincronización (Depósito y General se siguen viendo)", () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-29T12:00:00Z"));
    gridInput();
    renderHook(() => useAutoSync({ run: async () => undefined, intervalMs: 3600_000 })); // registra el seguimiento del teclado
    expect(isSheetBusy()).toBe(false);
    // la regla vieja (compartida con el Portal) no cambia
    expect(isUserBusy()).toBe(true);
  });

  it("escribiendo AHORA se posterga; pasados unos segundos sin teclear vuelve a sincronizar", () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-29T12:00:00Z"));
    const el = gridInput();
    renderHook(() => useAutoSync({ run: async () => undefined, intervalMs: 3600_000 }));
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
    expect(isSheetBusy()).toBe(true);
    vi.setSystemTime(new Date(Date.now() + TYPING_QUIET_MS + 50));
    expect(isSheetBusy()).toBe(false);
  });

  it("una ventana abierta o un formulario siempre posterga", () => {
    vi.useFakeTimers();
    document.body.innerHTML = '<div role="dialog"></div>';
    expect(isSheetBusy()).toBe(true);
    document.body.innerHTML = '<form><input id="f" /></form>';
    (document.getElementById("f") as HTMLInputElement).focus();
    expect(isSheetBusy()).toBe(true);
  });
});
