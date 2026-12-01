# Portal de Clientes: acceso únicamente con usuario y contraseña

## Auditoría (estado previo)

- Ya existía el sistema de usuarios (`portal_users`, migración 0096): bcrypt cost 12 (`@/lib/auth/password`), bloqueo progresivo
  persistente por usuario, límites por IP/usuario en `portal_rate_limits`, auditoría sin secretos, sesiones por token opaco (solo hash),
  panel de alta con usuario sugerido, contraseña generada, copiar y WhatsApp, y permiso único `canManagePortal`
  (ADMINISTRACION, PRODUCCION, DIRECCION; no depende de Dirección).
- Convivía con el ingreso antiguo: código de cliente + correo autorizado + código temporal (OTP), enlace seguro (`/entregas/acceso?t=`),
  invitaciones por correo, pestaña «Código por correo» en el login, sesiones por correo (`portal_sessions.user_id` nulo).
- Vínculo: el ID interno del cliente (`portal_clients.id`) une cuenta, pedidos (`portal_client_id`) y dispositivos push
  (`portal_push_subscriptions.owner_key = user:<id del usuario>`). El nombre de usuario no participa en ningún vínculo.

## Cambios

| Tema | Decisión |
| --- | --- |
| Login UI | Solo usuario y contraseña; mostrar/ocultar; «Mantener sesión iniciada»; texto de ayuda «Comunicate con Laboratorio Genus para restablecerla». |
| Mantener sesión | Sin marcar: sesión de servidor y cookie de 12 h (como antes). Marcado: 30 días (`PORTAL_REMEMBER_TTL_SECONDS`). Cookie HttpOnly, SameSite=Lax, Secure en producción, Path=/entregas, sin Domain. No cambia nada para las sesiones ya abiertas. |
| Mecanismos antiguos | `POST/GET /entregas/api/auth/{request,verify,link}` responden 410 `GONE` sin leer el cuerpo ni enviar correo. Se eliminaron `requestLoginCode`, `verifyLoginCode`, `verifyLoginLink`, `loginEmail`, `invitationEmail`, `sendInvitation`. `/entregas/acceso` redirige a `/entregas`. La acción admin `invite` responde 410. |
| Sesiones por correo | `resolvePortalSession` exige usuario: las sesiones antiguas por correo dejan de valer (vencían en 12 h). |
| Tablas | No se borra ninguna tabla ni dato (`portal_login_challenges`, `portal_authorized_emails`, `portal_email_outbox` quedan). **Sin migración** (no hacía falta esquema nuevo; la próxima sigue siendo 0101). |
| Admin | Seleccionar cliente → usuario sugerido desde el nombre comercial (sin acentos/espacios, único con sufijo numérico) + contraseña aleatoria (CSPRNG, 12 caracteres sin 0/O/1/I/l/o) generada por el servidor y mostrada una sola vez. Editar usuario (`rename_user`, único sin distinguir mayúsculas), restablecer con un clic, deshabilitar/habilitar, «Copiar credenciales» y «Copiar mensaje de bienvenida» (texto plano, URL = `PORTAL_PUBLIC_BASE_URL`/config, listo para WhatsApp). No se pide correo ni código de cliente. Crear credenciales habilita el acceso del cliente (si no, el usuario no podría entrar). |
| Cuentas antiguas solo-correo | Clientes activos sin usuario se listan en «Sin usuario/contraseña» (con la marca «antes ingresaba solo con correo» si tenían correos autorizados) con la acción «Generar credenciales nuevas». |
| Sesiones al restablecer | Restablecer, deshabilitar o dar de baja revoca SOLO las sesiones de ese usuario (mecanismo ya existente `revokeSessions` por `user_id`); otros usuarios del mismo cliente siguen. Editar el usuario no cierra sesiones (van por ID). |
| Push / pedidos | Intactos: ni renombrar, ni restablecer, ni deshabilitar tocan `production_pedidos`, `work_items` ni `portal_push_subscriptions` (probado). |
| Correos autorizados | Ya no habilitan ningún ingreso. Se conservan solo como destino de los avisos por correo «listo para entregar» (apagados por defecto, `PORTAL_EMAIL_MODE=off`); sin pantalla para gestionarlos (queda la API `add_email`/`remove_email`). |
| Código interno (`public_code`) | Sigue en la base y en el panel como «Código interno»; nunca se pide para ingresar. |

## Seguridad

Hash bcrypt (sin cambio de algoritmo), nada en claro en BD/auditoría/logs, errores genéricos (`Usuario o contraseña incorrectos.`) con hash señuelo
para igualar tiempos, límites por IP (30/10 min) y usuario (15/15 min) más bloqueo progresivo persistente (5/8/12 fallos), origen verificado
(CSRF) en los POST del portal, aislamiento por `client_id` de la sesión en todas las consultas.

## Pruebas

- vitest: `access-credentials`, `user-rules`, `portal-solo-usuario` (410 de rutas antiguas, UI sin opciones antiguas, cookies, hash).
- Postgres desechable (`npm run test:e2e:portal-db`, `test:e2e:portal-usuarios-db`): `portal-acceso-usuario.db` (alta, unicidad, renombrar,
  restablecer solo ese usuario, push/pedidos intactos, permisos), `portal-clientes`, `portal-usuarios`, `portal-codigos`, `portal-demo`.
- Chromium (`npm run test:e2e:portal-usuarios`, `test:e2e:portal`, `portal-demo`, `portal-disponibilidad`): roles ADMINISTRACION y PRODUCCION,
  portapapeles, mantener sesión, 410 de la API antigua.
