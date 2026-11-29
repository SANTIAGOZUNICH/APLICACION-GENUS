import { describe, expect, it } from "vitest";
import { classifyKey, type KeyLike } from "./keyboard";

const k = (key: string, mods: Partial<KeyLike> = {}): KeyLike => ({ key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...mods });
const sel = { editing: false, singleCell: true };
const edit = { editing: true, singleCell: true };

describe("classifyKey", () => {
  it("escribir (incluye acentos, espacio, símbolos y números) abre la edición reemplazando", () => {
    for (const ch of ["a", "Z", "5", " ", "ñ", "é", "-", "=", "€"]) expect(classifyKey(k(ch), sel).kind).toBe("begin-edit-type");
  });
  it("Ctrl/Alt + letra son atajos, no texto", () => {
    expect(classifyKey(k("c", { ctrlKey: true }), sel).kind).toBe("none");
    expect(classifyKey(k("v", { metaKey: true }), sel).kind).toBe("none");
    expect(classifyKey(k("a", { altKey: true }), sel).kind).toBe("none");
  });
  it("F2 y Enter editan el contenido existente", () => {
    expect(classifyKey(k("F2"), sel).kind).toBe("begin-edit-caret");
    expect(classifyKey(k("Enter"), sel).kind).toBe("begin-edit-caret");
  });
  it("Shift+Enter sube (sin editar) o confirma y sube (editando)", () => {
    expect(classifyKey(k("Enter", { shiftKey: true }), sel).kind).toBe("move-up");
    expect(classifyKey(k("Enter", { shiftKey: true }), edit).kind).toBe("commit-up");
  });
  it("Backspace con una sola celda abre la edición vacía; con varias deja que el motor borre el rango", () => {
    expect(classifyKey(k("Backspace"), sel).kind).toBe("backspace-edit");
    expect(classifyKey(k("Backspace"), { editing: false, singleCell: false }).kind).toBe("none");
    expect(classifyKey(k("Backspace"), edit).kind).toBe("none");
  });
  it("Delete lo resuelve el motor", () => {
    expect(classifyKey(k("Delete"), sel).kind).toBe("none");
  });
  it("Ctrl/Cmd+flecha salta; con Shift extiende; editando no interviene", () => {
    expect(classifyKey(k("ArrowDown", { ctrlKey: true }), sel)).toEqual({ kind: "jump", dir: "down", extend: false });
    expect(classifyKey(k("ArrowRight", { metaKey: true, shiftKey: true }), sel)).toEqual({ kind: "jump", dir: "right", extend: true });
    expect(classifyKey(k("ArrowLeft", { ctrlKey: true }), edit).kind).toBe("none");
  });
  it("las flechas simples y Escape las maneja el motor", () => {
    expect(classifyKey(k("ArrowDown"), sel).kind).toBe("none");
    expect(classifyKey(k("Escape"), edit).kind).toBe("none");
  });
  it("Tab registra el sentido, también editando", () => {
    expect(classifyKey(k("Tab"), sel)).toEqual({ kind: "tab", dir: 1 });
    expect(classifyKey(k("Tab", { shiftKey: true }), edit)).toEqual({ kind: "tab", dir: -1 });
  });
  it("durante una composición (IME) no interviene", () => {
    expect(classifyKey(k("a", { isComposing: true }), sel).kind).toBe("none");
  });
});
