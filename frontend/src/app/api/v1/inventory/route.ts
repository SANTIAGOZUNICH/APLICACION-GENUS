import { syncMeAfterWrite } from "@/lib/ubicaciones/me-sync-hooks";
import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { getDb, isDatabaseConfigured } from "@/lib/db/client";
import { invMeMaterials, mpStockBalances, osNotifications } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { isFeatureSchemaReady } from "@/lib/db/feature-schema";
import type { MpStockRow } from "@/lib/inventory/types";
import { getInventoryService, memoryInventoryRepo } from "@/lib/inventory/get-inventory-service";
import {
  ensureInventoryPersistenceReady,
  inventoryErrorResponse,
  resolveInventoryActor,
} from "@/lib/inventory/http";
import { hydrateInventoryFromNeon, persistInventorySnapshot, refreshMpInventoryFromNeon } from "@/lib/inventory/neon-persist";
import { placeNewMeIngresos, placeNewMeMaterials } from "@/lib/inventory/sheet-rows";
import { InventoryForbiddenError, InventoryValidationError, type InventoryActor, type InventoryNotificationPayload } from "@/lib/inventory/inventory-service";
import { confirmMpIngresos, runMpInventoryOp } from "@/lib/inventory/mp-planilla-db";
import { listMeInventarioDb, listMeIngresosDb, patchMeSheetCells, recoverMeIngresoDb } from "@/lib/inventory/me-planilla-db";
import { syncIngresoAfterWrite } from "@/lib/inventory/me-diferencia-db";
import { ME_ALERT_NOTIFY_SECTORS, canViewMeInventarioScreen } from "@/lib/inventory/rbac";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function insertInventoryNotification(payload: InventoryNotificationPayload) {
  if (!isDatabaseConfigured()) return;
  try {
    const db = getDb();
    await db.insert(osNotifications).values({
      id: randomUUID(),
      kind: payload.kind,
      title: payload.title,
      message: payload.message,
      sectors: payload.sectors.length ? payload.sectors : ME_ALERT_NOTIFY_SECTORS,
      href: payload.href ?? null,
      orderId: null,
      readBy: [],
      dismissedBy: [],
      deletedBy: [],
      createdAt: new Date(),
    });
  } catch (err) {
    console.warn("[inventory] notify failed", err);
  }
}

async function readyService() {
  const blocked = ensureInventoryPersistenceReady();
  if (blocked) return { blocked } as const;
  await hydrateInventoryFromNeon(memoryInventoryRepo, { force: true });
  await refreshMpInventoryFromNeon(memoryInventoryRepo);
  const service = getInventoryService();
  service.onNotify(insertInventoryNotification);
  return { service } as const;
}

/** Materias Primas: toda acción corre en una transacción con el servicio sobre datos leídos en ella (ver mp-planilla-db). */
const MP_RESOURCES = new Set(["mp_stock", "mp_ingresos", "mp_control", "mp_compras"]);

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const resource = searchParams.get("resource") ?? "me_ingresos";
    // Ingresos ME (planilla): se lee directo de PostgreSQL, sin hidratar toda la memoria del proceso (más rápido y nunca desactualizado).
    if (resource === "me_ingresos" && searchParams.get("includeAnulado") === "1") {
      const blocked = ensureInventoryPersistenceReady();
      if (blocked) return blocked;
      const actor = await resolveInventoryActor(request);
      return NextResponse.json({ data: await listMeIngresosDb(actor), persistence: true });
    }
    // Inventario ME: también directo de PostgreSQL (como Stock MP e Ingresos ME): sin hidratar toda la memoria ni recalcular contra todo el historial.
    if (resource === "me_inventario") {
      const blocked = ensureInventoryPersistenceReady();
      if (blocked) return blocked;
      const actor = await resolveInventoryActor(request);
      if (!canViewMeInventarioScreen(actor.sector, actor.isSuperadmin)) throw new InventoryForbiddenError(`Sector ${actor.sector} no puede ver me_inventario.`);
      return NextResponse.json({ data: await listMeInventarioDb(actor), persistence: true });
    }
    const ready = await readyService();
    if ("blocked" in ready) return ready.blocked;
    const actor = await resolveInventoryActor(request);
    if (resource === "me_inventario" && !canViewMeInventarioScreen(actor.sector, actor.isSuperadmin)) throw new InventoryForbiddenError(`Sector ${actor.sector} no puede ver me_inventario.`);
    // Ingresos: el historial permanente (incluye anulados, marcados) se pide explícitamente; el listado clásico no cambia.
    let data = await listResource(ready.service, actor, resource);
    if (resource === "mp_stock") data = await withLedgerStock(data as MpStockRow[]);
    return NextResponse.json({ data, persistence: true });
  } catch (err) {
    return inventoryErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const ready = await readyService();
    if ("blocked" in ready) return ready.blocked;
    const actor = await resolveInventoryActor(request);
    const body = (await request.json()) as {
      action: string;
      resource: string;
      payload?: Record<string, unknown>;
      id?: string;
      reason?: string;
    };

    if (body.resource === "semanas" && body.action !== "list") {
      ready.service.assertCanMutateSemanas(actor);
    }

    if (MP_RESOURCES.has(body.resource)) {
      if (body.resource === "mp_ingresos" && body.action === "confirm") {
        const items = Array.isArray(body.payload?.items) ? (body.payload!.items as Array<{ id: string; expectedVersion: string }>) : [];
        const result = await confirmMpIngresos(actor, items);
        return NextResponse.json({ data: result.items, persistence: true });
      }
      const result = await runMpInventoryOp(actor, ({ service }) => mutateResource(service, actor, body), {
        notify: insertInventoryNotification,
      });
      return NextResponse.json({ data: result, persistence: true });
    }
    if (body.resource === "me_ingresos" && body.action === "recover") {
      // Recuperar (reactivar) un ingreso anulado: transacción propia en Postgres, idempotente y auditada.
      const result = await recoverMeIngresoDb(actor, { id: String(body.id ?? ""), reason: String(body.reason ?? "") });
      if (result.row.materialId && !result.replayed) {
        try {
          await hydrateInventoryFromNeon(memoryInventoryRepo, { force: true });
          if (memoryInventoryRepo.getMeMaterial(result.row.materialId)) ready.service.syncMeAlertsPublic(actor, result.row.materialId);
          await persistInventorySnapshot(memoryInventoryRepo);
        } catch (err) {
          console.error("[inventory] avisos ME (recuperar)", err);
        }
      }
      await syncMeAfterWrite(actor, { resource: "me_ingresos", ids: [result.row.id] });
      return NextResponse.json({ data: result, persistence: true });
    }
    if (body.action === "bulk_delete" && (body.resource === "me_ingresos" || body.resource === "me_salidas" || body.resource === "me_stock" || body.resource === "me_inventario")) {
      // Eliminación múltiple de Depósito ME: una sola pasada, resultado por registro, un solo guardado.
      const resource = body.resource === "me_inventario" ? "me_stock" : body.resource;
      const ids = Array.isArray(body.payload?.ids) ? (body.payload!.ids as unknown[]).filter((v): v is string => typeof v === "string") : [];
      const result = ready.service.bulkDeleteMe(actor, resource, { ids, all: body.payload?.scope === "all" }, body.reason);
      await persistInventorySnapshot(memoryInventoryRepo);
      await syncMeAfterWrite(actor, { resource: body.resource === "me_stock" ? "me_inventario" : body.resource, ids: [...(result.deleted ?? []), ...ids] });
      return NextResponse.json({ data: result, persistence: true });
    }
    // Alta de un material directo en Inventario ME con stock inicial: el material se crea y el stock se carga como AJUSTE auditado (sin ingreso ficticio).
    let stockInicial = 0;
    if ((body.resource === "me_stock" || body.resource === "me_inventario") && body.action === "create" && body.payload && "stockInicial" in body.payload) {
      const { stockInicial: raw, ...rest } = body.payload;
      const n = Number(raw);
      if (raw != null && raw !== "" && (!Number.isFinite(n) || n < 0 || n > 1_000_000_000)) throw new InventoryValidationError("Cantidad total: tiene que ser un número ≥ 0.");
      stockInicial = Number.isFinite(n) ? n : 0;
      body.payload = rest;
    }
    // Materiales que ya existían: los NUEVOS (un código que entra por primera vez) ocupan la primera fila en blanco de Inventario ME, no el final de la hoja.
    const materialsBefore = body.resource === "me_ingresos" && body.action === "upsert" && isDatabaseConfigured() ? new Set((await getDb().select({ id: invMeMaterials.id }).from(invMeMaterials)).map((r) => r.id)) : null;
    const result = await mutateResource(ready.service, actor, body);
    await persistInventorySnapshot(memoryInventoryRepo);
    if (materialsBefore) {
      try {
        const fresh = (await getDb().select({ id: invMeMaterials.id }).from(invMeMaterials)).map((r) => r.id).filter((id) => !materialsBefore.has(id));
        if (fresh.length) await placeNewMeMaterials(actor, fresh);
      } catch (err) {
        console.error("[inventory] ubicar material ME en la planilla", err);
      }
    }
    if (stockInicial > 0) {
      const mid = String((result as { id?: string } | null)?.id ?? "");
      const [row] = await getDb().select({ payload: invMeMaterials.payload }).from(invMeMaterials).where(eq(invMeMaterials.id, mid));
      if (row) await patchMeSheetCells(actor, "me_inventario", [{ id: mid, field: "stockTotal", value: String(stockInicial), expectedVersion: (row.payload as { updatedAt: string }).updatedAt, expectedValue: "" }]);
    }
    if (body.resource === "me_ingresos" && body.action === "upsert") {
      // Alta o edición de un ingreso: se resuelve su pedido y se toma el snapshot de DIFERENCIA (best-effort, no deshace el ingreso).
      await syncIngresoAfterWrite(actor, (result as { id?: string }).id);
      // Como en Ingresos MP: el alta ocupa la primera fila en blanco de la planilla (no queda al final, fuera de pantalla). No toca ediciones.
      try {
        const newId = (result as { id?: string }).id;
        if (newId) await placeNewMeIngresos(actor, [newId]);
      } catch (err) {
        console.error("[inventory] ubicar ingreso ME en la planilla", err);
      }
    }
    if (body.resource === "me_ingresos" || body.resource === "me_salidas" || body.resource === "me_stock" || body.resource === "me_inventario") {
      const r = result as { id?: string; materialId?: string } | null;
      const ids = [r?.id, r?.materialId, typeof body.id === "string" ? body.id : undefined, typeof body.payload?.id === "string" ? (body.payload.id as string) : undefined].filter((x): x is string => Boolean(x));
      await syncMeAfterWrite(actor, { resource: body.resource === "me_stock" ? "me_inventario" : body.resource, ids });
    }
    return NextResponse.json({ data: result, persistence: true });
  } catch (err) {
    return inventoryErrorResponse(err);
  }
}

/**
 * Stock MP: cada lote trae el stock REAL de su código según el libro mayor (ingresos, consumos de OE, ajustes). Los kg
 * del lote son lo ingresado/ajustado en ese lote; el consumo de producción se descuenta por código en el libro mayor.
 */
async function withLedgerStock(rows: MpStockRow[]): Promise<Array<MpStockRow & { stockLibroMayor: number | null }>> {
  const byCode = new Map<string, number>();
  try {
    if (await isFeatureSchemaReady()) {
      for (const b of await getDb().select({ codigo: mpStockBalances.codigo, stockActual: mpStockBalances.stockActual }).from(mpStockBalances)) {
        byCode.set(b.codigo.trim().toUpperCase(), b.stockActual);
      }
    }
  } catch {
    /* sin libro mayor (0005 pendiente): la columna queda vacía */
  }
  return rows.map((r) => ({ ...r, stockLibroMayor: byCode.get((r.codigo ?? "").trim().replace(/\s+/g, " ").toUpperCase()) ?? null }));
}

async function listResource(
  service: ReturnType<typeof getInventoryService>,
  actor: InventoryActor,
  resource: string
) {
  switch (resource) {
    case "me_ingresos":
      return service.listMeIngresos(actor);
    case "me_salidas":
      return service.listMeSalidas(actor);
    case "me_stock":
      return service.listMeMaterials(actor);
    case "me_inventario":
      return service.listMeInventario(actor);
    case "me_avisos":
      return service.listMeAlerts(actor);
    case "mp_stock":
      return service.listMpStock(actor);
    case "mp_ingresos":
      return service.listMpIngresos(actor);
    case "mp_control":
      return service.listMpControl(actor);
    case "mp_compras":
      return service.listMpCompras(actor);
    default:
      throw Object.assign(new Error(`Recurso desconocido: ${resource}`), { status: 400 });
  }
}

async function mutateResource(
  service: ReturnType<typeof getInventoryService>,
  actor: InventoryActor,
  body: {
    action: string;
    resource: string;
    payload?: Record<string, unknown>;
    id?: string;
    reason?: string;
  }
) {
  const { action, resource, payload = {}, id, reason } = body;

  switch (`${resource}:${action}`) {
    case "me_ingresos:upsert":
      return service.upsertMeIngresoWithSummary(actor, payload as never);
    case "me_ingresos:delete":
      return service.deleteMeIngreso(actor, id!, reason ?? "");
    case "me_salidas:upsert":
      return service.upsertMeSalida(actor, payload as never);
    case "me_salidas:delete":
      return service.deleteMeSalida(actor, id!, reason ?? "");
    case "me_stock:adjust":
      return service.adjustMeStock(
        actor,
        id!,
        Number(payload.cantidadNueva),
        String(payload.motivo ?? reason ?? "")
      );
    case "me_stock:create":
      return service.createMeMaterial(actor, payload as never);
    case "me_stock:thresholds":
      return service.updateMeThresholds(actor, id!, payload as never);
    case "me_stock:delete":
    case "me_inventario:delete":
      return service.deleteMeMaterial(actor, id!, reason ?? "");
    case "me_avisos:create":
      return service.createManualAlert(actor, payload as never);
    case "me_avisos:patch":
      return service.patchMeAlert(actor, id!, payload as never);
    case "me_avisos:read":
      return service.markAlertRead(actor, id!);
    case "me_avisos:dismiss":
      return service.dismissAlertForUser(actor, id!);
    case "mp_stock:upsert":
      return service.upsertMpStock(actor, payload as never);
    case "mp_stock:delete":
      return service.deleteMpStock(actor, id!, reason ?? "");
    case "mp_stock:restore":
      return service.restoreMpStock(actor, id!);
    case "mp_stock:adjust":
      return service.adjustMpStock(
        actor,
        id!,
        Number(payload.cantidadNueva),
        String(payload.motivo ?? reason ?? "")
      );
    case "mp_ingresos:upsert":
      return service.upsertMpIngreso(actor, payload as never);
    case "mp_ingresos:recover":
      return service.recoverMpIngreso(actor, id!, reason ?? "");
    case "mp_ingresos:anular":
      return service.anularMpIngreso(actor, id!, reason ?? "");
    case "mp_ingresos:delete":
      return service.anularMpIngreso(actor, id!, reason ?? "");
    case "mp_control:upsert":
      return service.upsertMpControl(actor, payload as never);
    case "mp_control:delete":
      return service.deleteMpControl(actor, id!);
    case "mp_compras:upsert":
      return service.upsertMpCompra(actor, payload as never);
    case "mp_compras:delete":
      return service.deleteMpCompra(actor, id!, reason ?? "");
    case "mp_compras:link_ingreso":
      return service.linkCompraToIngreso(actor, id!, String(payload.ingresoId));
    default:
      throw Object.assign(new Error(`Acción no soportada: ${resource}:${action}`), {
        status: 400,
      });
  }
}
