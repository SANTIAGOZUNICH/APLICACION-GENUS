/**
 * @vitest-environment happy-dom
 */
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { CompactAlertBar } from "./compact-alert-bar";

afterEach(cleanup);

describe("CompactAlertBar", () => {
  it("contraída por defecto: cantidad + botón, detalle oculto, barra de 32 px", () => {
    render(<CompactAlertBar items={[{ id: "1", summary: "Falta tapa X", detail: "Detalle largo" }, { id: "2", summary: "Otra" }]} />);
    expect(screen.getByTestId("compact-alert-bar-count").textContent).toBe("2 alertas");
    expect(screen.queryByTestId("compact-alert-bar-detail")).toBeNull();
    expect(screen.getByTestId("compact-alert-bar-toggle").className).toContain("h-8");
  });
  it("despliega el detalle solo a pedido y vuelve a contraer", () => {
    render(<CompactAlertBar items={[{ id: "1", summary: "Falta tapa X", detail: "Detalle largo" }]} />);
    fireEvent.click(screen.getByTestId("compact-alert-bar-toggle"));
    expect(screen.getByTestId("compact-alert-bar-detail").textContent).toContain("Detalle largo");
    fireEvent.click(screen.getByTestId("compact-alert-bar-toggle"));
    expect(screen.queryByTestId("compact-alert-bar-detail")).toBeNull();
  });
  it("una alerta crítica sigue visible (resumen) aun contraída", () => {
    render(<CompactAlertBar items={[{ id: "1", summary: "No se pudo guardar: stock insuficiente", critical: true }]} />);
    expect(screen.getByRole("alert").textContent).toContain("stock insuficiente");
  });
  it("sin alertas no renderiza nada", () => {
    const { container } = render(<CompactAlertBar items={[]} />);
    expect(container.innerHTML).toBe("");
  });
});
