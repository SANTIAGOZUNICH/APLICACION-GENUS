import { NextResponse } from "next/server";
import { withPortalPush } from "@/lib/portal/push/push-trigger";
import { resolvePlanningActor } from "@/lib/planning/actor";
import { ensureNativePlanningReady, planningErrorResponse } from "@/lib/planning/http";
import { closeWork, getWorkPartials, registerWorkPartial, reopenWork } from "@/lib/planning/work-partials-service";
import { PlanningValidationError } from "@/lib/planning/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ok = (view: unknown) => NextResponse.json({ ok: true, view }, { headers: { "Cache-Control": "no-store" } });

export async function GET(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const blocked = ensureNativePlanningReady();
  if (blocked) return blocked;
  try {
    const actor = await resolvePlanningActor(request);
    return ok(await getWorkPartials((await ctx.params).id, actor));
  } catch (err) {
    return planningErrorResponse(err);
  }
}

/** `action`: register (entrega parcial) | close (finalizar) | reopen (reabrir). */
async function handlePost(request: Request, ctx: { params: Promise<{ id: string }> }) {
  const blocked = ensureNativePlanningReady();
  if (blocked) return blocked;
  try {
    const actor = await resolvePlanningActor(request);
    const workItemId = (await ctx.params).id;
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) throw new PlanningValidationError("Body JSON inválido.");
    if (body.action === "close") return ok(await closeWork({ workItemId, confirmShortfall: body.confirmShortfall === true }, actor));
    if (body.action === "reopen") return ok(await reopenWork({ workItemId, reason: String(body.reason ?? "") }, actor));
    if (body.action !== "register") throw new PlanningValidationError("action inválida (register|close|reopen).");
    const destination = body.destination === "CODIFICADO" ? "CODIFICADO" : "PRODUCCION";
    return ok(
      await registerWorkPartial(
        { workItemId, quantity: Number(String(body.quantity ?? "").replace(",", ".")), destination, idempotencyKey: String(body.idempotencyKey ?? ""), confirmProduced: body.confirmProduced === true, packingGroups: body.packingGroups, regularizeReason: body.regularizeReason == null ? null : String(body.regularizeReason), observation: body.observation == null ? null : String(body.observation) },
        actor
      )
    );
  } catch (err) {
    return planningErrorResponse(err);
  }
}

export const POST = withPortalPush(handlePost, { idParam: "work" });
