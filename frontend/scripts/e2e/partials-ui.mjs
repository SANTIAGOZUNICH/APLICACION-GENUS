// Pasos de pantalla de «ENTREGAS PARCIALES [+]» (única vía de alta de un parcial), compartidos por los E2E.
import { randomUUID } from "node:crypto";

export const partialsIn = (scope) => scope.locator("[data-testid=partials-section]").first();
export const figure = async (s, name) => (await s.locator(`[data-testid=partials-${name}]`).innerText()).trim();

export async function openPartialForm(s) {
  await s.waitFor({ timeout: 120_000 });
  if ((await s.locator("[data-testid=partials-form]").count()) === 0) await s.locator("[data-testid=partials-add]").click();
}

/** Completa el alta: cantidad y/o grupos de cajas + unidades sueltas + destino (si hay más de uno). */
export async function fillPartial(s, { qty = null, boxes = [], loose = null, destination = null, obs = null } = {}) {
  await openPartialForm(s);
  if (obs != null) await s.locator("[data-testid=partials-observation]").fill(obs);
  if (destination) {
    const select = s.locator("[data-testid=partials-destination]");
    if ((await select.count()) > 0) await select.selectOption(destination);
  }
  if (boxes.length || loose != null) {
    if ((await s.locator("[data-testid=partials-boxes]").count()) === 0) await s.locator("[data-testid=partials-boxes-toggle]").click();
    for (const [i, [cajas, upc]] of boxes.entries()) {
      if ((await s.locator(`[data-testid=partials-box-cajas-${i}]`).count()) === 0) await s.locator("[data-testid=partials-box-add-slot]").click();
      await s.locator(`[data-testid=partials-box-cajas-${i}]`).fill(String(cajas));
      await s.locator(`[data-testid=partials-box-upc-${i}]`).fill(String(upc));
    }
    if (loose != null) await s.locator("[data-testid=partials-loose]").fill(String(loose));
  }
  if (qty != null) await s.locator("[data-testid=partials-quantity]").fill(String(qty));
}

/** Confirma y espera a que el formulario se cierre (= registrado). Si no se cierra, deja el motivo en la consola. */
export async function confirmPartial(s, { dbl = false } = {}) {
  const button = s.locator("[data-testid=partials-confirm]");
  await (dbl ? button.dblclick() : button.click());
  await s.locator("[data-testid=partials-form]").waitFor({ state: "detached", timeout: 30_000 }).catch(async () => console.log("DEBUG parcial:", (await s.innerText()).replace(/\s+/g, " ").slice(-300)));
}

export async function addPartial(s, fields, opts) {
  await fillPartial(s, fields);
  await confirmPartial(s, opts);
}

/** Confirma esperando un RECHAZO del servidor: devuelve estado HTTP y el mensaje que ve el usuario. */
export async function rejectedPartial(page, s) {
  const [res] = await Promise.all([
    page.waitForResponse((r) => r.url().includes("/partials") && r.request().method() === "POST", { timeout: 30_000 }),
    s.locator("[data-testid=partials-confirm]").click(),
  ]);
  const error = s.locator("[data-testid=partials-error]");
  await error.waitFor({ timeout: 15_000 });
  return { status: res.status(), text: await error.innerText() };
}

/** «Finalizar trabajo» desde la tarjeta (acción explícita; un parcial nunca finaliza). */
export async function finishFromCard(s) {
  await s.locator("[data-testid=partials-close]").click({ timeout: 45_000 });
  await s.locator("[data-testid=partials-close-confirm]").click();
  await s.locator("[data-testid=partials-close-confirm]").waitFor({ state: "detached", timeout: 30_000 });
}

/** Las mismas acciones por la API que usa la tarjeta (para preparar datos sin pantalla). */
export const partialsApi = (api, id, data) => api.post(`/api/v1/work-items/${id}/partials`, { data });
export const closeWorkApi = (api, id) => partialsApi(api, id, { action: "close" });
export const registerApi = (api, id, data) => partialsApi(api, id, { action: "register", idempotencyKey: randomUUID(), ...data });
