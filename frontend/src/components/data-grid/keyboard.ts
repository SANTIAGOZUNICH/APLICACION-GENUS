/**
 * Clasificación pura de las teclas de la grilla (sin React ni DOM) para el comportamiento «como Google Sheets».
 * Lo que el motor (react-datasheet-grid) ya hace bien no se toca: devolver `none` deja pasar la tecla al motor.
 */
import type { NavDir } from "./selection";

export interface KeyLike {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  isComposing?: boolean;
}

export type KeyIntent =
  | { kind: "none" }
  /** Escribir sobre la celda seleccionada: el motor la pasa a edición y el carácter REEMPLAZA el contenido. */
  | { kind: "begin-edit-type" }
  /** F2 / Enter: edita el contenido existente con el cursor al final. */
  | { kind: "begin-edit-caret" }
  /** Backspace en una celda: abre la edición con la celda vacía (Esc devuelve el valor original). */
  | { kind: "backspace-edit" }
  /** Shift+Enter sin editar: sube una celda. */
  | { kind: "move-up" }
  /** Shift+Enter editando: confirma y sube. */
  | { kind: "commit-up" }
  /** Ctrl/Cmd+flecha: salta al borde del bloque de datos (con Shift extiende la selección). */
  | { kind: "jump"; dir: NavDir; extend: boolean }
  /** Tab / Shift+Tab (el motor navega; se registra el sentido para saltar celdas protegidas). */
  | { kind: "tab"; dir: 1 | -1 };

const ARROWS: Record<string, NavDir> = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right" };

export function classifyKey(e: KeyLike, state: { editing: boolean; singleCell: boolean }): KeyIntent {
  if (e.isComposing) return { kind: "none" };
  const mod = e.ctrlKey || e.metaKey;
  if (e.key === "Enter" && e.shiftKey && !mod && !e.altKey) return state.editing ? { kind: "commit-up" } : { kind: "move-up" };
  if (e.key === "Tab" && !mod && !e.altKey) return { kind: "tab", dir: e.shiftKey ? -1 : 1 };
  if (state.editing) return { kind: "none" };
  if (mod && !e.altKey && ARROWS[e.key]) return { kind: "jump", dir: ARROWS[e.key]!, extend: e.shiftKey };
  if (e.key === "F2" && !mod && !e.altKey && !e.shiftKey) return { kind: "begin-edit-caret" };
  if (e.key === "Enter" && !mod && !e.altKey && !e.shiftKey) return { kind: "begin-edit-caret" };
  if (e.key === "Backspace" && !mod && !e.altKey && !e.shiftKey && state.singleCell) return { kind: "backspace-edit" };
  // Carácter imprimible (incluye acentos y símbolos); Ctrl/Alt+tecla son atajos, no texto.
  if (e.key.length >= 1 && [...e.key].length === 1 && !mod && !e.altKey) return { kind: "begin-edit-type" };
  return { kind: "none" };
}
