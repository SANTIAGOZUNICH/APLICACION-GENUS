/** Cliente HTTP de los borradores de Insumos (PostgreSQL). Implementa `DraftRemote` de la grilla. */
import type { ClaimOutcome, DraftRemote, ImportResult, RemoteDraft, SaveItem, SaveResult } from "@/components/data-grid/draft-sync";
import type { DraftSheetResource } from "@/lib/inventory/sheet-drafts";
import { friendlyServerMessage } from "@/lib/ui/friendly-error";
import { getCurrentAuthSession } from "@/features/os/auth/lib/auth-session-helpers";
import { InventoryClientError } from "./inventory-client";

function headers(): HeadersInit {
  const session = getCurrentAuthSession();
  return { "Content-Type": "application/json", "x-genus-actor-email": session?.user.email ?? "", "x-genus-actor-sector": session?.sector.id ?? "" };
}

async function call<T>(init: RequestInit, query = ""): Promise<{ status: number; json: T & { error?: string; code?: string } }> {
  const res = await fetch(`/api/v1/inventory/drafts${query}`, { ...init, headers: headers(), cache: "no-store" });
  const json = (await res.json().catch(() => ({}))) as T & { error?: string; code?: string };
  return { status: res.status, json };
}
function fail(status: number, json: { error?: string; code?: string }): never {
  throw new InventoryClientError(friendlyServerMessage(status, json.error), status, json.code);
}

export function makeDraftRemote(resource: DraftSheetResource): DraftRemote {
  const post = async <T,>(body: Record<string, unknown>) => call<T>({ method: "POST", body: JSON.stringify({ resource, ...body }) });
  return {
    async list() {
      const { status, json } = await call<{ drafts?: RemoteDraft[] }>({ method: "GET" }, `?resource=${resource}`);
      if (status !== 200) fail(status, json);
      return json.drafts ?? [];
    },
    async save(items: SaveItem[]) {
      const { status, json } = await post<{ results?: SaveResult[] }>({ op: "save", items });
      if (status !== 200) fail(status, json);
      return json.results ?? [];
    },
    async import(items) {
      const { status, json } = await post<{ results?: ImportResult[] }>({ op: "import", items });
      if (status !== 200) fail(status, json);
      return json.results ?? [];
    },
    async claim(id): Promise<ClaimOutcome> {
      const { status, json } = await post<ClaimOutcome>({ op: "claim", id });
      if (status === 200 || status === 404 || status === 409 || status === 422) return json as ClaimOutcome;
      return fail(status, json);
    },
    async finish(id) {
      const { status, json } = await post<object>({ op: "finish", id });
      if (status !== 200) fail(status, json);
    },
    async release(id) {
      const { status, json } = await post<object>({ op: "release", id });
      if (status !== 200) fail(status, json);
    },
    async remove(id) {
      const { status, json } = await post<object>({ op: "delete", id, reason: "Fila vaciada o eliminada desde la planilla" });
      if (status !== 200 && status !== 409) fail(status, json);
    },
  };
}
