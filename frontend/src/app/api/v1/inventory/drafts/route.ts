import { NextResponse } from "next/server";
import { ensureInventoryPersistenceReady, inventoryErrorResponse, resolveInventoryActor } from "@/lib/inventory/http";
import { InventoryValidationError } from "@/lib/inventory/inventory-service";
import { isDraftSheetResource, sanitizeDraftValues, type DraftSheetResource } from "@/lib/inventory/sheet-drafts";
import { DraftHttpError, claimDraftDb, deleteDraftDb, finishDraftDb, importDraftsDb, listDraftsDb, releaseDraftDb, saveDraftCellsDb } from "@/lib/inventory/sheet-drafts-db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function resourceOf(raw: unknown): DraftSheetResource {
  if (!isDraftSheetResource(raw)) throw new InventoryValidationError("Hoja inválida para borradores.");
  return raw;
}

function failure(err: unknown) {
  if (err instanceof DraftHttpError) return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
  return inventoryErrorResponse(err);
}

/** Borradores abiertos de una hoja de Insumos (persisten en PostgreSQL; no son inventario ni suman stock). */
export async function GET(request: Request) {
  try {
    const blocked = ensureInventoryPersistenceReady();
    if (blocked) return blocked;
    const actor = await resolveInventoryActor(request);
    const resource = resourceOf(new URL(request.url).searchParams.get("resource"));
    return NextResponse.json({ ok: true, drafts: await listDraftsDb(actor, resource) });
  } catch (err) {
    return failure(err);
  }
}

/** op: save (celdas) | import (desde el navegador) | claim | finish | release | delete. */
export async function POST(request: Request) {
  try {
    const blocked = ensureInventoryPersistenceReady();
    if (blocked) return blocked;
    const actor = await resolveInventoryActor(request);
    const body = (await request.json()) as { op?: string; resource?: string; items?: Array<{ id?: unknown; set?: unknown; expected?: unknown; values?: unknown }>; id?: string; reason?: string };
    const resource = resourceOf(body.resource);
    switch (body.op) {
      case "save": {
        const items = (body.items ?? []).map((i) => ({ id: String(i.id ?? ""), set: sanitizeDraftValues(resource, i.set, true), expected: sanitizeDraftValues(resource, i.expected, true) }));
        return NextResponse.json({ ok: true, results: await saveDraftCellsDb(actor, resource, items) });
      }
      case "import": {
        const items = (body.items ?? []).map((i) => ({ id: String(i.id ?? ""), values: sanitizeDraftValues(resource, i.values) }));
        return NextResponse.json({ ok: true, results: await importDraftsDb(actor, resource, items) });
      }
      case "claim": {
        const r = await claimDraftDb(actor, resource, String(body.id ?? ""));
        return NextResponse.json(r, { status: r.ok ? 200 : r.code === "NOT_FOUND" ? 404 : r.code === "INCOMPLETE" ? 422 : 409 });
      }
      case "finish":
        return NextResponse.json({ ok: true, ...(await finishDraftDb(actor, resource, String(body.id ?? ""))) });
      case "release":
        await releaseDraftDb(actor, resource, String(body.id ?? ""));
        return NextResponse.json({ ok: true });
      case "delete":
        return NextResponse.json({ ok: true, ...(await deleteDraftDb(actor, resource, String(body.id ?? ""), body.reason?.slice(0, 300) ?? null)) });
      default:
        throw new InventoryValidationError("Operación inválida.");
    }
  } catch (err) {
    return failure(err);
  }
}
