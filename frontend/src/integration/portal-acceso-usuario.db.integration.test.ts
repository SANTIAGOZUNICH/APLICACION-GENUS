/**
 * Portal de Clientes — acceso ÚNICAMENTE con usuario y contraseña: alta automática (usuario desde el nombre comercial, contraseña
 * aleatoria), unicidad sin distinguir mayúsculas, edición de usuario, restablecimiento (solo invalida ese usuario), habilitar/deshabilitar,
 * clientes «Sin usuario/contraseña», permisos por sector, y que NADA de eso toca pedidos ni suscripciones push. Postgres de PRUEBA real.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertMarkedDatabase, e2eEnvironmentProblem } from "../../scripts/e2e/e2e-safety.mjs";

const PROBLEM = e2eEnvironmentProblem() ?? (process.env.GENUS_E2E_DATABASE_URL ? null : "falta GENUS_E2E_DATABASE_URL");
const administracion = { email: "it-pa-admin@laboratoriogenus.com.ar", sector: "ADMINISTRACION" };
const produccion = { email: "it-pa-prod@laboratoriogenus.com.ar", sector: "PRODUCCION" };
const deposito = { email: "it-pa-dep@laboratoriogenus.com.ar", sector: "DEPOSITO" };
const RUN = randomUUID().slice(0, 6).toLowerCase();
const hdr = (ip: string) => new Headers({ "x-forwarded-for": ip, "user-agent": "vitest" });
const SUB = (n: string) => ({ endpoint: `https://push.example.test/${RUN}/${n}`, keys: { p256dh: "B".repeat(87), auth: "a".repeat(22) } });

describe.skipIf(Boolean(PROBLEM))(`Portal: alta y administración de accesos${PROBLEM ? ` — saltado: ${PROBLEM}` : ""}`, () => {
  let pool: import("@neondatabase/serverless").Pool;
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as Record<string, unknown>[];
  const uadmin = () => import("@/lib/portal/user-admin-service");
  const uauth = () => import("@/lib/portal/user-auth-service");
  const auth = () => import("@/lib/portal/auth-service");
  let C1 = "";
  let C2 = "";
  let C3 = "";

  beforeAll(async () => {
    process.env.DATABASE_URL = process.env.GENUS_E2E_DATABASE_URL!;
    process.env.PORTAL_AUTH_SECRET = "it-portal-secret-".padEnd(40, "x");
    const webpush = (await import("web-push")).default;
    const keys = webpush.generateVAPIDKeys();
    process.env.VAPID_PUBLIC_KEY = keys.publicKey;
    process.env.VAPID_PRIVATE_KEY = keys.privateKey;
    process.env.VAPID_SUBJECT = "mailto:it@laboratoriogenus.com.ar";
    const { Pool, neonConfig } = await import("@neondatabase/serverless");
    neonConfig.webSocketConstructor = (await import("ws")).default as never;
    pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
    await assertMarkedDatabase(q);
    vi.resetModules();
    const { createClient } = await import("@/lib/portal/admin-service");
    // Dos clientes cuyo nombre normalizado COLISIONA («Ñandú & Co.» y «nandu co») y uno con correo autorizado antiguo, sin usuario.
    C1 = (await createClient(produccion, { displayName: `Ñandú & Co ${RUN}`, aliases: [`IT PA1 ${RUN}`] })).id;
    C2 = (await createClient(produccion, { displayName: `nandu co ${RUN}`, aliases: [`IT PA2 ${RUN}`] })).id;
    C3 = (await createClient(produccion, { displayName: `Solo Correo ${RUN}`, aliases: [`IT PA3 ${RUN}`] })).id;
    // Dato histórico: el alta ya no admite correos; se siembra directo el correo autorizado antiguo (solo lectura para el marcador).
    await q("insert into portal_authorized_emails (client_id, email, added_by) values ($1::uuid, $2, $3)", [C3, `viejo-${RUN}@cliente.test`.toLowerCase(), "it"]);
  }, 120_000);
  afterAll(async () => {
    await pool?.end();
  });

  it("genera usuario desde el nombre comercial (sin acentos/espacios), único con sufijo, y una contraseña aleatoria que solo se devuelve al crear", async () => {
    const { createPortalUser, suggestPortalUsername } = await uadmin();
    expect((await suggestPortalUsername(administracion, C1)).username).toBe(`nanduco${RUN}`);
    const r1 = await createPortalUser(administracion, { clientId: C1 }); // ADMINISTRACION, sin correo ni código
    expect(r1.username).toBe(`nanduco${RUN}`);
    expect(r1.temporaryPassword).toMatch(/^[A-HJ-NP-Za-km-z2-9]{12}$/); // sin 0/O/1/I/l/o
    // Mismo nombre normalizado en otro cliente → sufijo numérico.
    await q("update portal_clients set display_name = $2 where id = $1::uuid", [C2, `Ñandú & Co ${RUN}`]);
    const r2 = await createPortalUser(produccion, { clientId: C2 });
    expect(r2.username).toBe(`${r1.username}2`);
    expect(r2.temporaryPassword).not.toBe(r1.temporaryPassword);
    // La contraseña NO queda en claro en la base ni en la auditoría; sí hay hash bcrypt.
    const dump = JSON.stringify([await q("select * from portal_users where client_id = any($1::uuid[])", [[C1, C2]]), await q("select * from portal_audit_events where client_id = any($1::uuid[])", [[C1, C2]])]);
    expect(dump).not.toContain(r1.temporaryPassword!);
    expect(dump).not.toContain(r2.temporaryPassword!);
    expect(dump).toMatch(/\$2[aby]\$/);
    // La contraseña generada funciona en el login y se pide cambiarla (primer ingreso).
    const ok = await (await uauth()).passwordLogin({ username: r1.username, password: r1.temporaryPassword, headers: hdr("198.51.100.101") });
    expect(ok.ok && ok.mustChangePassword).toBe(true);
    // Crear credenciales habilita el acceso del cliente.
    expect((await q("select access_enabled from portal_clients where id = $1::uuid", [C1]))[0]!.access_enabled).toBe(true);
  });

  it("editar usuario: único sin distinguir mayúsculas, validado; sesiones y datos siguen; el usuario viejo deja de entrar", async () => {
    const { renamePortalUser } = await uadmin();
    const { passwordLogin } = await uauth();
    const { resolvePortalSession } = await auth();
    const [u1] = await q("select id::text as id, username from portal_users where client_id = $1::uuid and removed_at is null", [C1]);
    const [u2] = await q("select id::text as id, username from portal_users where client_id = $1::uuid and removed_at is null", [C2]);
    await q("update portal_users set must_change_password = false where id = $1::uuid", [u1!.id]);
    // Una contraseña conocida para probar el cambio.
    const { hashPassword } = await import("@/lib/auth/password");
    await q("update portal_users set password_hash = $2 where id = $1::uuid", [u1!.id, await hashPassword("Clave-Renombre-2039")]);
    const old = String(u1!.username);
    const session = await passwordLogin({ username: old, password: "Clave-Renombre-2039", headers: hdr("198.51.100.102") });
    if (!session.ok) throw new Error("login");
    await expect(renamePortalUser(administracion, String(u1!.id), { username: String(u2!.username).toUpperCase() })).rejects.toMatchObject({ status: 409, code: "USERNAME_TAKEN" });
    for (const bad of ["ab", "con espacio", "a@b.com", "", null]) await expect(renamePortalUser(administracion, String(u1!.id), { username: bad })).rejects.toMatchObject({ status: 400 });
    expect(await renamePortalUser(administracion, String(u1!.id), { username: `  Nuevo.${RUN}  ` })).toEqual({ username: `nuevo.${RUN}` });
    expect((await resolvePortalSession(session.token))?.username).toBe(`nuevo.${RUN}`); // la sesión abierta sigue
    expect(await passwordLogin({ username: old, password: "Clave-Renombre-2039", headers: hdr("198.51.100.103") })).toEqual({ ok: false, reason: "invalid" });
    expect((await passwordLogin({ username: `NUEVO.${RUN}`, password: "Clave-Renombre-2039", headers: hdr("198.51.100.104") })).ok).toBe(true); // case-insensitive
  });

  it("restablecer contraseña: invalida solo las sesiones de ESE usuario; la nueva sirve y la vieja no; cambiar usuario o contraseña no toca pedidos ni push", async () => {
    const { createPortalUser, resetPortalUserPassword, renamePortalUser, setPortalUserStatus } = await uadmin();
    const { passwordLogin } = await uauth();
    const { resolvePortalSession } = await auth();
    const { savePushSubscription } = await import("@/lib/portal/push/push-service");
    // Dos usuarios del mismo cliente C2.
    const second = await createPortalUser(produccion, { clientId: C2, username: `segundo.${RUN}`, password: "Clave-Segundo-2039" });
    const [first] = await q("select id::text as id, username from portal_users where client_id = $1::uuid and username <> $2 and removed_at is null", [C2, second.username]);
    const { hashPassword } = await import("@/lib/auth/password");
    await q("update portal_users set password_hash = $2, must_change_password = false where id = $1::uuid", [first!.id, await hashPassword("Clave-Primero-2039")]);
    await q("update portal_users set must_change_password = false where username = $1", [second.username]);
    const s1 = await passwordLogin({ username: String(first!.username), password: "Clave-Primero-2039", headers: hdr("198.51.100.110") });
    const s2 = await passwordLogin({ username: second.username, password: "Clave-Segundo-2039", headers: hdr("198.51.100.111") });
    if (!s1.ok || !s2.ok) throw new Error("login");
    await savePushSubscription(s1.session, SUB("pc"), "vitest");
    // Pedidos + push antes.
    await q("insert into production_pedidos (op, producto, cliente, estado, created_by, created_by_sector) values ($1, 'PRODUCTO PA', $2, 'EN_PROCESO', 'IT', 'PRODUCCION')", [`OP-PA-${RUN}`, `IT PA2 ${RUN}`]);
    const snapshot = async () => JSON.stringify([
      await q("select id, op, cliente, estado, portal_client_id from production_pedidos where op = $1", [`OP-PA-${RUN}`]),
      await q("select id, client_id, owner_key, user_id, endpoint, invalid_reason from portal_push_subscriptions where client_id = $1::uuid order by endpoint", [C2]),
      await q("select id, public_code, display_name from portal_clients where id = $1::uuid", [C2]),
    ]);
    const before = await snapshot();
    const reset = await resetPortalUserPassword(administracion, String(first!.id));
    expect(reset.revoked).toBeGreaterThanOrEqual(1);
    expect(await resolvePortalSession(s1.token)).toBeNull(); // sesiones de ese usuario cerradas…
    expect((await resolvePortalSession(s2.token))?.username).toBe(second.username); // …las del otro usuario del cliente siguen
    expect(await passwordLogin({ username: String(first!.username), password: "Clave-Primero-2039", headers: hdr("198.51.100.112") })).toEqual({ ok: false, reason: "invalid" });
    expect((await passwordLogin({ username: String(first!.username), password: reset.temporaryPassword, headers: hdr("198.51.100.113") })).ok).toBe(true);
    await renamePortalUser(administracion, String(first!.id), { username: `renombrado.${RUN}` });
    await setPortalUserStatus(administracion, String(first!.id), false);
    await setPortalUserStatus(administracion, String(first!.id), true);
    expect(await snapshot()).toBe(before); // pedidos, cuenta del cliente y dispositivos push idénticos
    // El push sigue asociado al usuario por ID aunque cambió el nombre.
    const [sub] = await q("select user_id::text as user_id, owner_key from portal_push_subscriptions where endpoint = $1", [SUB("pc").endpoint]);
    expect(sub!.user_id).toBe(first!.id);
  });

  it("deshabilitar acceso: el usuario deshabilitado no entra; cliente sin usuario figura como «Sin usuario/contraseña» y se le generan credenciales nuevas", async () => {
    const { listPortalUsers, createPortalUser, setPortalUserStatus } = await uadmin();
    const { passwordLogin } = await uauth();
    const [u] = await q("select id::text as id from portal_users where client_id = $1::uuid and removed_at is null limit 1", [C1]);
    const { hashPassword } = await import("@/lib/auth/password");
    await q("update portal_users set password_hash = $2, must_change_password = false where id = $1::uuid", [u!.id, await hashPassword("Clave-Deshabilitar-2039")]);
    const name = String((await q("select username from portal_users where id = $1::uuid", [u!.id]))[0]!.username);
    await setPortalUserStatus(produccion, String(u!.id), false);
    expect(await passwordLogin({ username: name, password: "Clave-Deshabilitar-2039", headers: hdr("198.51.100.120") })).toEqual({ ok: false, reason: "invalid" });
    await setPortalUserStatus(produccion, String(u!.id), true);
    const list = await listPortalUsers(administracion);
    expect(list.portalUrl).toMatch(/^https?:\/\//);
    const c3 = list.clients.find((c) => c.id === C3)!;
    expect(c3).toMatchObject({ activeUsers: 0, legacyEmails: 1 });
    expect(list.clients.find((c) => c.id === C1)!.activeUsers).toBeGreaterThanOrEqual(1);
    const gen = await createPortalUser(administracion, { clientId: C3 });
    expect(gen.username).toMatch(/^solocorreo/);
    expect((await listPortalUsers(administracion)).clients.find((c) => c.id === C3)!.activeUsers).toBe(1);
  });

  it("permisos: Administración y Producción administran; Depósito no (403)", async () => {
    const { listPortalUsers, createPortalUser, resetPortalUserPassword } = await uadmin();
    await expect(listPortalUsers(administracion)).resolves.toBeTruthy();
    await expect(listPortalUsers(produccion)).resolves.toBeTruthy();
    await expect(listPortalUsers(deposito)).rejects.toMatchObject({ status: 403 });
    await expect(createPortalUser(deposito, { clientId: C1 })).rejects.toMatchObject({ status: 403 });
    await expect(resetPortalUserPassword(deposito, randomUUID())).rejects.toMatchObject({ status: 403 });
  });
});
