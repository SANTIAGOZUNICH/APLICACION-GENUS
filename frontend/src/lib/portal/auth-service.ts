/**
 * Sesión del Portal de Clientes. El ÚNICO método de ingreso es usuario + contraseña (`user-auth-service.ts`).
 * Los mecanismos antiguos (código de cliente + correo + código temporal, enlace seguro) fueron eliminados: sus rutas responden 410.
 *
 *  - Sesión: token opaco de 256 bits (solo se guarda su hash), revocable; cliente suspendido, acceso deshabilitado o usuario
 *    desactivado/dado de baja la invalidan en el acto (se revalida en cada solicitud).
 *  - Las sesiones antiguas creadas por correo (user_id nulo) ya no se aceptan: vencían en 12 h de todos modos.
 */
import "server-only";

import { sql } from "drizzle-orm";
import { audit, requireDb, type Row, type SqlExec } from "./store";
import { sha256 } from "./security";

export type PortalSession = {
  id: string;
  clientId: string;
  /** Correo OPCIONAL del usuario (dato de contacto, no sirve para ingresar); null si no tiene. */
  email: string | null;
  clientName: string;
  publicCode: string;
  /** Usuario con contraseña (portal_users) dueño de la sesión. */
  userId: string;
  username: string;
  /** El usuario debe elegir una contraseña nueva antes de ver nada (la actual es temporal). */
  mustChangePassword: boolean;
  /** Etiqueta estable para constancias y auditoría: el correo, o «usuario:<nombre>» si no hay correo. */
  actor: string;
};

export const actorLabel = (email: string | null, username: string | null): string => email ?? (username ? `usuario:${username}` : "desconocido");

/**
 * Resuelve la sesión del portal desde el token de la cookie. Revalida cliente y correo/usuario en cada llamada: suspender el
 * cliente, deshabilitar el acceso, dar de baja el correo o DESACTIVAR el usuario invalida la sesión en el acto.
 */
export async function resolvePortalSession(token: string | null): Promise<PortalSession | null> {
  if (!token) return null;
  const db = requireDb();
  const rows = (await db.execute(sql`
    select s.id, s.client_id, s.user_id, s.last_seen_at, c.display_name, c.public_code,
           u.username as u_username, u.email as u_email, coalesce(u.must_change_password, false) as must_change
      from portal_sessions s
      join portal_clients c on c.id = s.client_id and c.status = 'ACTIVO' and c.access_enabled
      join portal_users u on u.id = s.user_id and u.client_id = s.client_id and u.removed_at is null and u.status = 'ACTIVO'
     where s.token_hash = ${sha256(token)} and s.revoked_at is null and s.expires_at > now()
     limit 1`)).rows as Row[];
  const r = rows[0];
  if (!r) return null;
  const seen = new Date(String(r.last_seen_at)).getTime();
  if (Date.now() - seen > 5 * 60_000) await db.execute(sql`update portal_sessions set last_seen_at = now() where id = ${String(r.id)}::uuid`).catch(() => undefined);
  const userId = String(r.user_id);
  const username = String(r.u_username);
  const email = r.u_email ? String(r.u_email) : null;
  return {
    id: String(r.id),
    clientId: String(r.client_id),
    email,
    clientName: String(r.display_name),
    publicCode: String(r.public_code),
    userId,
    username,
    mustChangePassword: r.must_change === true,
    actor: actorLabel(email, username),
  };
}

export async function logoutPortalSession(token: string | null): Promise<void> {
  if (!token) return;
  const db = requireDb();
  const rows = (await db.execute(sql`
    update portal_sessions set revoked_at = now(), revoked_reason = 'logout' where token_hash = ${sha256(token)} and revoked_at is null returning client_id, email, user_id`)).rows as Row[];
  if (rows[0]) await audit(db, { clientId: String(rows[0].client_id), type: "LOGOUT", kind: "CLIENTE", actor: rows[0].email ? String(rows[0].email) : rows[0].user_id ? `usuario:${String(rows[0].user_id)}` : null });
}

/** Cierra todas las sesiones de un cliente (suspensión), de un correo (bloqueo/baja) o de un usuario con contraseña. */
export async function revokeSessions(db: SqlExec, scope: { clientId: string; email?: string; userId?: string }, reason: string): Promise<number> {
  if (scope.userId) {
    return (await db.execute(sql`update portal_sessions set revoked_at = now(), revoked_reason = ${reason} where client_id = ${scope.clientId}::uuid and user_id = ${scope.userId}::uuid and revoked_at is null returning id`)).rows.length;
  }
  const rows = scope.email
    ? (await db.execute(sql`update portal_sessions set revoked_at = now(), revoked_reason = ${reason} where client_id = ${scope.clientId}::uuid and email = ${scope.email} and revoked_at is null returning id`)).rows
    : (await db.execute(sql`update portal_sessions set revoked_at = now(), revoked_reason = ${reason} where client_id = ${scope.clientId}::uuid and revoked_at is null returning id`)).rows;
  return rows.length;
}
