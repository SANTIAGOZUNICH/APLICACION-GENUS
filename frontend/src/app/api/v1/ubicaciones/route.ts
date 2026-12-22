import { NextResponse } from "next/server";
import { addContent, adjustIngresoMe, getMap, linkContent, listClients, listIngresos, listMaterials, listMovements, placeIngresoMe, reconcileMeCodes, releaseLocation, removeContent, retireAnuladoIngreso, setLocationClients, setObservations, transferContent } from "@/lib/ubicaciones/service";
import { readJson, resolveUbActor, ubErrorResponse } from "@/lib/ubicaciones/http";
import { OrdersValidationError } from "@/lib/orders/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const NO_STORE = { "Cache-Control": "no-store" };

/** Lectura (TODO sector autenticado). `?view=map` (por defecto) · `history` (locationId, kind, limit) · `clients` · `materials` (q). */
export async function GET(request: Request) {
  try {
    const actor = await resolveUbActor(request);
    const p = new URL(request.url).searchParams;
    switch (p.get("view") ?? "map") {
      case "history":
        return NextResponse.json({ movements: await listMovements(actor, { locationId: p.get("locationId") ?? undefined, kind: p.get("kind") ?? undefined, limit: p.get("limit") ? Number(p.get("limit")) : undefined }) }, { headers: NO_STORE });
      case "clients":
        return NextResponse.json({ clients: await listClients(actor) }, { headers: NO_STORE });
      case "ingresos":
        return NextResponse.json(await listIngresos(actor, p.get("q") ?? undefined), { headers: NO_STORE });
      case "materials":
        return NextResponse.json({ materials: await listMaterials(actor, p.get("q") ?? undefined) }, { headers: NO_STORE });
      default:
        return NextResponse.json({ map: await getMap(actor) }, { headers: NO_STORE });
    }
  } catch (err) {
    return ubErrorResponse(err);
  }
}

/** Escritura de contenido (solo Depósito): `{ action: "agregar" | "clientes" | "retirar" | "observaciones" | "trasladar" | "liberar" | "ingreso_me", key, ... }`. */
export async function POST(request: Request) {
  try {
    const actor = await resolveUbActor(request);
    const b = await readJson<Record<string, unknown>>(request);
    const result = await apply(actor, b);
    // Mapa → planillas: la posición actual se refleja en Ingresos ME / Inventario ME (best-effort, idempotente).
    const codes = (result as { locations?: Array<{ items: Array<{ codigo?: string | null; meMaterialId?: string | null }> }> }).locations?.flatMap((l) => l.items.filter((i) => i.meMaterialId && i.codigo).map((i) => String(i.codigo))) ?? [];
    if (codes.length) await reconcileMeCodes(actor, codes).catch((e) => console.error("[ubicaciones] reflejo en planillas", e));
    return NextResponse.json(result);
  } catch (err) {
    return ubErrorResponse(err);
  }
}

async function apply(actor: Awaited<ReturnType<typeof resolveUbActor>>, b: Record<string, unknown>) {
  {
    switch (b.action) {
      case "agregar":
      case "asignar":
        return await addContent(actor, { key: b.key, locationId: b.locationId, expectedVersion: b.expectedVersion, lines: b.lines, observations: b.observations });
      case "clientes":
        return await setLocationClients(actor, { key: b.key, locationId: b.locationId, expectedVersion: b.expectedVersion, add: b.add, remove: b.remove });
      case "retirar":
        return await removeContent(actor, { key: b.key, locationId: b.locationId, expectedVersion: b.expectedVersion, lines: b.lines });
      case "observaciones":
        return await setObservations(actor, { key: b.key, locationId: b.locationId, expectedVersion: b.expectedVersion, observations: b.observations });
      case "trasladar":
        return await transferContent(actor, { key: b.key, fromId: b.fromId, toId: b.toId, expectedVersion: b.expectedVersion, expectedToVersion: b.expectedToVersion, all: b.all, lines: b.lines });
      case "liberar":
        return await releaseLocation(actor, { key: b.key, locationId: b.locationId, expectedVersion: b.expectedVersion });
      case "ingreso_me":
        return await placeIngresoMe(actor, { ingresoId: b.ingresoId, locationId: b.locationId, clientName: b.clientName });
      case "ingreso_ajustar":
        return await adjustIngresoMe(actor, { ingresoId: b.ingresoId });
      case "ingreso_retirar":
        return await retireAnuladoIngreso(actor, { ingresoId: b.ingresoId });
      case "vincular":
        return await linkContent(actor, { key: b.key, locationId: b.locationId, itemId: b.itemId, meMaterialId: b.meMaterialId, expectedVersion: b.expectedVersion });
      default:
        throw new OrdersValidationError("Acción inválida.");
    }
  }
}
