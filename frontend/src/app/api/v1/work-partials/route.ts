import { NextResponse } from "next/server";
import { resolvePlanningActor } from "@/lib/planning/actor";
import { ensureNativePlanningReady, planningErrorResponse } from "@/lib/planning/http";
import { getWorkPartialsBatch } from "@/lib/planning/work-partials-service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/v1/work-partials?ids=a,b,c — resumen de parciales de varias tarjetas en una lectura. */
export async function GET(request: Request) {
  const blocked = ensureNativePlanningReady();
  if (blocked) return blocked;
  try {
    const actor = await resolvePlanningActor(request);
    const ids = (new URL(request.url).searchParams.get("ids") ?? "").split(",").filter(Boolean);
    return NextResponse.json({ ok: true, views: await getWorkPartialsBatch(ids, actor) }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return planningErrorResponse(err);
  }
}
