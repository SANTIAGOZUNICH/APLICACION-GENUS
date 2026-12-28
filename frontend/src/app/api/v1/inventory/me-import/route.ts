import { after, NextResponse } from "next/server";
import { ensureInventoryPersistenceReady, inventoryErrorResponse, resolveInventoryActor } from "@/lib/inventory/http";
import { importMeInventarioDb, ME_IMPORT_MAX_ROWS, undoMeImportDb, type MeImportRow } from "@/lib/inventory/me-inventario-import";
import { ensureMeReinicio } from "@/lib/inventory/me-reinicio";
import { syncMeAfterWrite } from "@/lib/ubicaciones/me-sync-hooks";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * «Pegar desde Excel» de Inventario ME: importación masiva (un lote = una transacción en PostgreSQL) y su deshacer por ajustes auditados.
 *   POST { action: "import", importId?, rows: [...] }   (hasta ME_IMPORT_MAX_ROWS filas por lote; la pantalla manda varios lotes con el mismo importId)
 *   POST { action: "undo", importId }
 * El mapa de ubicaciones se sincroniza DESPUÉS de responder (el guardado no espera): ubicación, cliente y cantidad de cada material.
 */
export async function POST(request: Request) {
  try {
    const blocked = ensureInventoryPersistenceReady();
    if (blocked) return blocked;
    const actor = await resolveInventoryActor(request);
    const body = (await request.json()) as { action?: string; importId?: string; rows?: MeImportRow[] };
    await ensureMeReinicio();
    if (body.action === "undo") {
      const result = await undoMeImportDb(actor, String(body.importId ?? ""));
      if (result.paraMapa.length) after(() => syncMeAfterWrite(actor, { resource: "me_inventario", ids: result.paraMapa, fields: ["ubicacion", "stockTotal"] }));
      return NextResponse.json({ ok: true, ...result });
    }
    if (body.action !== "import" || !Array.isArray(body.rows) || body.rows.length === 0 || body.rows.length > ME_IMPORT_MAX_ROWS) {
      return NextResponse.json({ error: `Enviá entre 1 y ${ME_IMPORT_MAX_ROWS} filas por lote.` }, { status: 400 });
    }
    const result = await importMeInventarioDb(actor, { importId: body.importId, rows: body.rows });
    if (result.paraMapa.length) after(() => syncMeAfterWrite(actor, { resource: "me_inventario", ids: result.paraMapa, fields: ["ubicacion", "cliente", "stockTotal"] }));
    return NextResponse.json({ ok: true, ...result, paraMapa: result.paraMapa.length });
  } catch (err) {
    return inventoryErrorResponse(err);
  }
}
