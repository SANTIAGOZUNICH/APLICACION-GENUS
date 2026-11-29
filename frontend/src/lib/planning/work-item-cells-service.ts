/**
 * Aplica ediciones por celda de trabajos con las funciones CANÓNICAS de planificación.
 * Una celda = una llamada canónica con SOLO ese campo (+ versión esperada): cualquier otra columna
 * del trabajo queda intacta. Se valida TODO antes de escribir; luego cada celda se persiste y se
 * informa su resultado real (nunca éxito sin confirmación de la base).
 */
import { triggerMeControlSync } from "@/lib/me-control/trigger";
import "server-only";

import { inArray } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { workItems } from "@/lib/db/schema";
import { mapWorkItemRow } from "@/lib/planning/drizzle-repository";
import { projectNativeWorkItem } from "@/lib/planning/native-projector";
import {
  correctFinishedQtyDurable,
  type CorrectFinishedQtyInput,
  updateWorkItemAssigneeDurable,
  updateWorkItemLoteVtoDurable,
  updateWorkItemPlanningDurable,
  type UpdateWorkItemAssigneeInput,
  type UpdateLoteVtoInput,
  type UpdateWorkItemPlanningInput,
} from "@/lib/planning/work-item-progress-repository";
import { OrdersForbiddenError, OrdersValidationError } from "@/lib/orders/types";
import type { WorkItem } from "@/types/operational/work-item";
import {
  MAX_WORK_ITEM_CELL_CHANGES,
  MIN_WORK_ITEM_REASON,
  isWorkItemCellField,
  validateWorkItemCellValue,
  workItemCellProtection,
  workItemReasonRequired,
  type WorkItemCellChange,
  type WorkItemCellResult,
} from "./work-item-cell-edit";

export interface WorkItemCellStore {
  load(nativeIds: string[]): Promise<Map<string, WorkItem>>;
  updatePlanning(id: string, input: UpdateWorkItemPlanningInput): Promise<{ version: number }>;
  updateLoteVto(id: string, input: UpdateLoteVtoInput): Promise<{ version: number }>;
  updateAssignee(id: string, input: UpdateWorkItemAssigneeInput): Promise<{ version: number }>;
  correctFinishedQty(id: string, input: CorrectFinishedQtyInput): Promise<{ version: number }>;
}

export const neonWorkItemCellStore: WorkItemCellStore = {
  async load(nativeIds) {
    const rows = await getDb().select().from(workItems).where(inArray(workItems.id, nativeIds));
    const out = new Map<string, WorkItem>();
    for (const row of rows) {
      if (row.deletedAt) continue;
      const item = projectNativeWorkItem(mapWorkItemRow(row));
      out.set(item.id, { ...item, version: row.version });
    }
    return out;
  },
  updatePlanning: (id, input) => updateWorkItemPlanningDurable(id, input),
  updateLoteVto: (id, input) => updateWorkItemLoteVtoDurable(id, input),
  updateAssignee: (id, input) => updateWorkItemAssigneeDurable(id, input),
  correctFinishedQty: (id, input) => correctFinishedQtyDurable(id, input),
};

let storeOverride: WorkItemCellStore | null = null;
export function setWorkItemCellStoreForTests(s: WorkItemCellStore | null): void {
  storeOverride = s;
}

/** Campos de planificación que comparten una sola llamada canónica por trabajo (ver `updateWorkItemPlanningDurable`). */
const PLANNING_FIELDS: ReadonlySet<string> = new Set(["client", "product", "plannedQuantity", "unit", "plannedDate", "deliveryDate", "notes"]);
const nativeOf = (id: string) => id.slice("native:".length);
const todayIso = () => new Date().toISOString().slice(0, 10);

function classify(err: unknown): { code: "CONFLICT" | "INVALID" | "ERROR"; message: string } {
  const message = err instanceof Error ? err.message : "Error al guardar.";
  if (/conflict/i.test(message)) return { code: "CONFLICT", message };
  if (err instanceof Error && /Validation/i.test(err.name)) return { code: "INVALID", message };
  if (/inv[aá]lid|obligatori|debe mantenerse|no hay cambios|requiere|no aplica|no tiene responsable|avance nuevo/i.test(message)) return { code: "INVALID", message };
  return { code: "ERROR", message };
}

async function applyWorkItemCellChangesImpl(
  actor: { email: string; sector: string; displayName: string },
  changes: WorkItemCellChange[],
  today = todayIso()
): Promise<{ results: WorkItemCellResult[]; ok: boolean }> {
  if (actor.sector !== "PRODUCCION") throw new OrdersForbiddenError("Solo Producción edita la planificación de trabajos.");
  if (!Array.isArray(changes) || changes.length === 0) throw new OrdersValidationError("No hay cambios para guardar.");
  if (changes.length > MAX_WORK_ITEM_CELL_CHANGES) throw new OrdersValidationError(`Máximo ${MAX_WORK_ITEM_CELL_CHANGES} celdas por operación.`);
  const store = storeOverride ?? neonWorkItemCellStore;

  const nativeIds = [...new Set(changes.filter((c) => typeof c?.id === "string" && c.id.startsWith("native:")).map((c) => nativeOf(c.id)))];
  const items = nativeIds.length ? await store.load(nativeIds) : new Map<string, WorkItem>();

  const results: WorkItemCellResult[] = new Array(changes.length);
  const plan: Array<{ index: number; change: WorkItemCellChange; value: string | null; item: WorkItem }> = [];

  // 1) Validación COMPLETA antes de escribir cualquier cosa.
  changes.forEach((c, index) => {
    const fail = (code: Extract<WorkItemCellResult, { ok: false }>["code"], message: string) => {
      results[index] = { index, ok: false, code, message };
    };
    if (!c || !isWorkItemCellField(c.field)) return fail("PROTECTED", "Columna no editable.");
    const item = items.get(String(c.id));
    if (!item) return fail("NOT_FOUND", "El trabajo ya no existe o no es editable desde acá.");
    const reasonProt = workItemCellProtection(item, c.field, actor.sector);
    if (reasonProt) return fail("PROTECTED", reasonProt);
    const v = validateWorkItemCellValue(c.field, c.value);
    if (!v.ok) return fail("INVALID", v.message);
    if (workItemReasonRequired(item, c.field, today) && (c.reason ?? "").trim().length < MIN_WORK_ITEM_REASON) {
      return fail("REASON_REQUIRED", "Esta corrección (lote, VTO o realizadas) requiere un motivo.");
    }
    plan.push({ index, change: c, value: v.value, item });
  });
  if (results.some((r) => r && !r.ok)) {
    // Un pegado con celdas rechazadas NO guarda parcialmente: se informa y no se escribe nada.
    plan.forEach((p) => {
      results[p.index] = { index: p.index, ok: false, code: "INVALID", message: "No se guardó: otra celda del mismo pegado fue rechazada." };
    });
    return { results, ok: false };
  }

  // 1b) Concurrencia ANTES de escribir (todo-o-nada ante versiones viejas): si algún trabajo cambió desde que el
  // usuario lo cargó, no se guarda NINGUNA celda del lote y cada celda de ese trabajo informa el conflicto.
  const stale = new Set<string>();
  for (const p of plan) {
    if (p.change.expectedVersion !== undefined && p.item.version !== undefined && p.change.expectedVersion !== p.item.version) stale.add(p.change.id);
  }
  if (stale.size > 0) {
    for (const p of plan) {
      results[p.index] = stale.has(p.change.id)
        ? { index: p.index, ok: false, code: "CONFLICT", message: "Este trabajo fue modificado mientras lo estabas editando (conflicto de versión) — actualizá y revisá antes de guardar." }
        : { index: p.index, ok: false, code: "INVALID", message: "No se guardó: otro trabajo del mismo lote tuvo un conflicto de versión." };
    }
    return { results, ok: false };
  }

  // 2) Persistencia: los campos de planificación de un mismo trabajo viajan en UNA llamada canónica (una versión, una
  // auditoría por trabajo, no 5 transacciones por fila); lote/VTO, responsable y realizadas conservan su llamada propia.
  const versionOf = new Map<string, number>();
  const clientVersion = new Map<string, number>();
  const by = actor.displayName || actor.email;
  const expectedFor = (key: string, change: WorkItemCellChange) => {
    if (!clientVersion.has(key)) clientVersion.set(key, change.expectedVersion);
    // Edición encadenada sobre nuestra propia versión SOLO si el cliente partía de la misma versión original.
    return versionOf.has(key) && change.expectedVersion === clientVersion.get(key) ? versionOf.get(key)! : change.expectedVersion;
  };
  const planningGroups = new Map<string, typeof plan>();
  const single: typeof plan = [];
  for (const p of plan) {
    if (PLANNING_FIELDS.has(p.change.field)) planningGroups.set(p.change.id, [...(planningGroups.get(p.change.id) ?? []), p]);
    else single.push(p);
  }
  const jobs: Array<{ entries: typeof plan; run: (key: string) => Promise<{ version: number }> }> = [];
  for (const [key, entries] of planningGroups) {
    jobs.push({
      entries,
      run: async () => {
        const input: Record<string, unknown> = { reason: entries.map((e) => e.change.reason?.trim()).find(Boolean) ?? null, updatedBy: by, updatedBySector: actor.sector, expectedVersion: expectedFor(key, entries[0]!.change) };
        for (const e of entries) input[e.change.field] = e.value;
        return store.updatePlanning(nativeOf(key), input as unknown as UpdateWorkItemPlanningInput);
      },
    });
  }
  for (const p of single) {
    jobs.push({
      entries: [p],
      run: async (key) => {
        const expected = expectedFor(key, p.change);
        return p.change.field === "finishedQty"
          ? store.correctFinishedQty(nativeOf(key), {
              finishedQty: p.value ?? "",
              expectedFinishedQty: p.change.expectedValue ?? null,
              reason: p.change.reason ?? "",
              updatedBy: by,
              updatedBySector: actor.sector,
              expectedVersion: expected,
            })
          : p.change.field === "assignee"
          ? store.updateAssignee(nativeOf(key), { assignee: p.value ?? "", reason: p.change.reason ?? null, updatedBy: by, updatedBySector: actor.sector, expectedVersion: expected })
          : store.updateLoteVto(nativeOf(key), {
              [p.change.field]: p.value,
              reason: p.change.reason ?? "",
              updatedBy: by,
              updatedBySector: actor.sector,
              expectedVersion: expected,
            } as UpdateLoteVtoInput);
      },
    });
  }
  // Se respeta el orden en que el usuario envió las celdas (por la primera celda de cada trabajo / grupo).
  jobs.sort((a, b) => a.entries[0]!.index - b.entries[0]!.index);
  for (const job of jobs) {
    const key = job.entries[0]!.change.id;
    try {
      const row = await job.run(key);
      versionOf.set(key, row.version);
      for (const e of job.entries) results[e.index] = { index: e.index, ok: true, version: row.version };
    } catch (err) {
      const c = classify(err);
      for (const e of job.entries) results[e.index] = { index: e.index, ok: false, code: c.code, message: c.message };
    }
  }
  return { results, ok: results.every((r) => r?.ok) };
}


export async function applyWorkItemCellChanges(...args: Parameters<typeof applyWorkItemCellChangesImpl>): ReturnType<typeof applyWorkItemCellChangesImpl> {
  try {
    return await applyWorkItemCellChangesImpl(...args);
  } finally {
    triggerMeControlSync();
  }
}
