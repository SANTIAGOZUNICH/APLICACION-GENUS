"use client";

import { useCallback, useEffect, useState } from "react";
import { beginOperationGuard, endOperationGuard } from "@/lib/pwa/operation-guard";
import { Button } from "@/components/ui/button";
import { buildCredentialsText, buildPortalAccessMessage, buildWhatsappShareUrl } from "@/lib/portal/access-credentials";
import type { AdminClientOpt, AdminPortalUser } from "@/lib/portal/user-admin-service";

type Json = Record<string, unknown>;

const input = "rounded-lg border border-[var(--os-border)] bg-[var(--os-surface)] px-3 py-2 text-sm";
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString("es-AR", { timeZone: "America/Argentina/Buenos_Aires" }) : "nunca");

async function api(body?: Json, query = "?view=users"): Promise<{ ok: boolean; data: Json }> {
  const res = await fetch("/api/v1/portal-admin" + (body ? "" : query), body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : { cache: "no-store" });
  return { ok: res.ok, data: (await res.json().catch(() => ({}))) as Json };
}

/**
 * Accesos del Portal de Clientes: únicamente usuario + contraseña. Administración, Producción y Dirección (`canManagePortal`): el servidor lo vuelve a validar.
 * Usuario y contraseña se generan solos; la contraseña se muestra UNA sola vez (al crear o restablecer) y después solo existe su hash.
 */
export function PortalUsuariosPanel({ onForbidden, refreshKey }: { onForbidden?: () => void; /** Cambia cuando se crea/modifica un cliente: recarga el selector de clientes sin recargar la página. */ refreshKey?: string }) {
  const [users, setUsers] = useState<AdminPortalUser[]>([]);
  const [clients, setClients] = useState<AdminClientOpt[]>([]);
  const [portalUrl, setPortalUrl] = useState("");
  const [allowed, setAllowed] = useState(true);
  const [msg, setMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [secret, setSecret] = useState<{ username: string; password: string } | null>(null);
  const [form, setForm] = useState({ clientId: "", username: "" });
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const r = await api();
    if (r.data.code === "FORBIDDEN") {
      setAllowed(false);
      onForbidden?.();
      return;
    }
    if (!r.ok) return setMsg({ kind: "err", text: String(r.data.error ?? "No se pudieron cargar los usuarios.") });
    setUsers(r.data.users as AdminPortalUser[]);
    setClients(r.data.clients as AdminClientOpt[]);
    setPortalUrl(String(r.data.portalUrl ?? ""));
  }, [onForbidden]);
  // Con credenciales visibles, bloquea la actualización automática de la app (no perderlas antes de copiarlas).
  const dirty = Boolean(secret || form.username);
  useEffect(() => {
    if (!dirty) return;
    const id = beginOperationGuard("form-dirty", "Usuarios del portal");
    return () => endOperationGuard(id);
  }, [dirty]);
  useEffect(() => {
    // Carga inicial: el estado se actualiza al resolver la consulta.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load, refreshKey]);

  async function act(body: Json, okText: string) {
    setBusy(true);
    try {
      const r = await api(body);
      setMsg(r.ok ? { kind: "ok", text: okText } : { kind: "err", text: String(r.data.error ?? "No se pudo completar la acción.") });
      if (r.ok) await load();
      return r;
    } finally {
      setBusy(false);
    }
  }

  async function pickClient(clientId: string) {
    if (!clientId) return setForm({ clientId, username: "" });
    const r = await api(undefined, `?view=suggest_username&clientId=${encodeURIComponent(clientId)}`);
    setForm({ clientId, username: r.ok ? String(r.data.username ?? "") : "" });
  }

  async function create(clientId: string, username: string) {
    const r = await act({ action: "create_user", clientId, username: username.trim() || undefined, autoSuffix: true }, "Acceso creado.");
    if (r.ok) {
      setSecret({ username: String(r.data.username), password: String(r.data.temporaryPassword) });
      setForm({ clientId: "", username: "" });
    }
  }

  async function reset(u: AdminPortalUser) {
    if (!window.confirm(`Se genera una contraseña nueva para «${u.username}» y se cierran sus sesiones abiertas. ¿Continuar?`)) return;
    const r = await act({ action: "reset_user_password", userId: u.id }, "Contraseña restablecida y sesiones cerradas.");
    if (r.ok) setSecret({ username: String(r.data.username), password: String(r.data.temporaryPassword) });
  }

  async function copy(text: string, okText: string) {
    try {
      await navigator.clipboard.writeText(text);
      setMsg({ kind: "ok", text: okText });
    } catch {
      setMsg({ kind: "err", text: "No se pudo copiar: seleccionalo y copialo a mano." });
    }
  }

  if (!allowed) return null;
  const withoutUser = clients.filter((c) => c.activeUsers === 0 && c.status === "ACTIVO");
  return (
    <section className="space-y-4 rounded-xl border border-[var(--os-border)] p-4" data-testid="portal-users">
      <header className="space-y-1">
        <h3 className="font-semibold">Accesos de clientes (usuario y contraseña)</h3>
        <p className="text-sm text-[var(--os-text-muted)]">
          Elegí un cliente: el usuario se arma con su nombre comercial y la contraseña se genera sola. Cada usuario pertenece a UN cliente y solo ve sus pedidos. La contraseña se guarda cifrada: no se puede consultar, solo restablecer. Cambiar el usuario o la contraseña no afecta pedidos ni notificaciones.
        </p>
      </header>
      {msg ? <div role="status" className={`rounded-lg px-3 py-2 text-sm ${msg.kind === "ok" ? "bg-emerald-500/10 text-emerald-700" : "bg-red-500/10 text-red-700"}`}>{msg.text}</div> : null}
      {secret ? (
        <div className="space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm" data-testid="user-secret">
          <div>Credenciales de <b>{secret.username}</b> (se muestran una sola vez; en su primer ingreso el cliente elige una contraseña propia):</div>
          <div className="grid gap-1 sm:grid-cols-2">
            <code className="block select-all rounded bg-[var(--os-surface)] px-3 py-2 font-mono text-base" data-testid="user-secret-username">{secret.username}</code>
            <code className="block select-all rounded bg-[var(--os-surface)] px-3 py-2 font-mono text-base" data-testid="user-secret-value">{secret.password}</code>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button data-testid="copy-credentials" onClick={() => void copy(buildCredentialsText(secret.username, secret.password), "Credenciales copiadas al portapapeles.")}>Copiar credenciales</Button>
            <Button data-testid="copy-welcome" onClick={() => void copy(buildPortalAccessMessage(secret.username, secret.password, portalUrl), "Mensaje de bienvenida copiado, listo para WhatsApp.")}>Copiar mensaje de bienvenida</Button>
            <a className="inline-flex items-center rounded-lg border border-[var(--os-border)] px-3 py-2 text-sm font-medium" data-testid="share-whatsapp" href={buildWhatsappShareUrl(secret.username, secret.password, portalUrl)} target="_blank" rel="noopener noreferrer">Abrir en WhatsApp</a>
            <Button onClick={() => setSecret(null)}>Ya las copié</Button>
          </div>
        </div>
      ) : null}

      <div className="grid gap-3 md:grid-cols-[2fr_2fr_auto]" data-testid="user-form">
        <select className={input} value={form.clientId} onChange={(e) => void pickClient(e.target.value)} aria-label="Cliente">
          <option value="">Elegí un cliente…</option>
          {clients.map((c) => <option key={c.id} value={c.id}>{c.name}{c.activeUsers ? ` (${c.activeUsers} usuario${c.activeUsers > 1 ? "s" : ""})` : ""}</option>)}
        </select>
        <input className={input} placeholder="Usuario (se sugiere solo; editable)" value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} aria-label="Usuario" autoCapitalize="none" spellCheck={false} />
        <Button onClick={() => void create(form.clientId, form.username)} disabled={busy || !form.clientId || form.username.trim().length < 3} data-testid="create-user">Generar credenciales</Button>
      </div>

      <div className="space-y-2" data-testid="no-user-section">
        <h4 className="text-sm font-semibold">Sin usuario/contraseña ({withoutUser.length})</h4>
        <ul className="space-y-1 text-sm">
          {withoutUser.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center justify-between gap-2" data-testid="no-user-row">
              <span>{c.name}{c.legacyEmails > 0 ? <span className="ml-2 text-xs text-amber-700">antes ingresaba solo con correo</span> : null}</span>
              <button className="text-xs underline" disabled={busy} onClick={() => void create(c.id, "")} data-testid="gen-creds">Generar credenciales nuevas</button>
            </li>
          ))}
          {withoutUser.length === 0 ? <li className="text-[var(--os-text-muted)]">Todos los clientes activos tienen usuario.</li> : null}
        </ul>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm" data-testid="user-table">
          <thead className="text-xs uppercase text-[var(--os-text-muted)]"><tr><th className="py-1 pr-3">Cliente</th><th className="pr-3">Usuario</th><th className="pr-3">Estado</th><th className="pr-3">Último acceso</th><th>Acciones</th></tr></thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.id} className="border-t border-[var(--os-border)] align-top" data-testid="user-row">
                <td className="py-2 pr-3">{u.clientName}</td>
                <td className="pr-3"><b>{u.username}</b>{u.displayName ? <div className="text-xs text-[var(--os-text-muted)]">{u.displayName}</div> : null}</td>
                <td className="pr-3">
                  <span className={`rounded-full px-2 py-0.5 text-xs ${u.status === "ACTIVO" ? "bg-emerald-500/15 text-emerald-700" : "bg-red-500/15 text-red-700"}`}>{u.status === "ACTIVO" ? "Activo" : "Desactivado"}</span>
                  {u.locked ? <span className="ml-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-xs text-amber-700">Bloqueado por intentos</span> : null}
                  {u.mustChangePassword ? <span className="ml-1 text-xs text-[var(--os-text-muted)]">clave temporal</span> : null}
                  <div className="text-xs text-[var(--os-text-muted)]">sesiones: {u.liveSessions}</div>
                </td>
                <td className="pr-3">{when(u.lastLoginAt)}</td>
                <td className="space-x-3 whitespace-nowrap py-2">
                  <button className="text-xs underline" onClick={() => void reset(u)} data-testid="reset-user">Restablecer contraseña</button>
                  <button className="text-xs underline" onClick={() => { const username = window.prompt("Nuevo usuario (único; letras, números, punto, guion):", u.username); if (username && username.trim().toLowerCase() !== u.username) void act({ action: "rename_user", userId: u.id, username }, "Usuario actualizado."); }} data-testid="rename-user">Editar usuario</button>
                  <button className="text-xs underline" onClick={() => void act({ action: u.status === "ACTIVO" ? "deactivate_user" : "activate_user", userId: u.id }, u.status === "ACTIVO" ? "Usuario desactivado y sesiones cerradas." : "Usuario activado.")} data-testid="toggle-user">{u.status === "ACTIVO" ? "Deshabilitar" : "Habilitar"}</button>
                  <button className="text-xs underline" onClick={() => { if (window.confirm(`Dar de baja a «${u.username}»? Se cierran sus sesiones y se libera el nombre de usuario.`)) void act({ action: "remove_user", userId: u.id }, "Usuario dado de baja."); }}>Baja</button>
                </td>
              </tr>
            ))}
            {users.length === 0 ? <tr><td colSpan={5} className="py-3 text-[var(--os-text-muted)]">Todavía no hay usuarios con contraseña.</td></tr> : null}
          </tbody>
        </table>
      </div>
    </section>
  );
}
