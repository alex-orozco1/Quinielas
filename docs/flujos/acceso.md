# Acceso: crear, roles, PIN, sesiones, contraseña y recuperación

Contrastado con `main` en `9982f6d`, el 1-dic-2026. Los PR #30 y #31 ya están integrados; su comportamiento está descrito aquí. El estado de las entregas abiertas está en [ESTADO.md](../ESTADO.md).

**Fuentes de verdad:**
- `server.js`:
  - `resolveMetaAuthTier`, `mergeProtectedMetaFields` y `checkCredential`;
  - las rutas `/api/create-quiniela`, `/api/self-register`, `/api/verify-pin`, `/api/set-pin`, `/api/verify-owner`, `/api/recover-admin-pin`, `/api/verify-session` y `/api/clear-session`.
- `adminPinClaim.js`, `metaParticipants.js` y `credentialAttempts.js`.

**Límites de intentos:** su fuente de verdad es [SECURITY_CREDENTIAL_LIMITS.md](../SECURITY_CREDENTIAL_LIMITS.md). Aquí sólo se enlazan.

## 1. Roles

| Rol | Cómo se demuestra | Qué puede hacer |
|---|---|---|
| **Participante** | Su nombre más su PIN de 4 números, o su cookie de sesión | Ver la quiniela, mandar sus pronósticos y ver lo que la regla de visibilidad deja ver ([pronosticos.md](pronosticos.md)) |
| **Admin** | Igual que un participante, pero con `isAdmin: true`. Su PIN o su sesión bastan. Puede haber varios admins. | Preparar, publicar y editar jornadas; publicar resultados; gestionar participantes y pagos de la cuota; resetear PINs; configurar las reglas de liguilla antes de publicarla y corregir su puntuación después, con su propio PIN o sesión (ver §8) |
| **Dueño** (contraseña de administrador) | La contraseña de administrador de esa quiniela, enviada **sin** ligarla a un participante | Ajustes protegidos: nombre, cuota, puntos, administración de roles y contraseña. También puede configurar y corregir la liguilla, como cualquier admin. Las restricciones se aplican en el servidor. |
| **Plataforma** | La contraseña del panel de plataforma | Todo lo anterior en cualquier quiniela, más el panel ([ARQUITECTURA.md](../ARQUITECTURA.md) §2.1) |

En el servidor, cada escritura de la meta se clasifica en tres niveles (`resolveMetaAuthTier`):
- `owner`: la contraseña de admin, sin `X-Qracks-Participant`;
- `platform`;
- `admin-pin`: el PIN o la sesión de un admin.

Con cualquier otra credencial la escritura se rechaza.

**Cabeceras:**
- `X-Qracks-Auth`: la contraseña de admin. Si va acompañada de `X-Qracks-Participant: <id>`, es el PIN de ese participante.
- `X-Qracks-Platform-Auth`: la contraseña de plataforma.

## 2. Crear una quiniela (`POST /api/create-quiniela`)

- **Pide:**
  - nombre de la quiniela;
  - nombre del creador;
  - liga, opcional;
  - link (slug). Se normaliza; si ya existe, responde `409 slug_taken`.
  - El formulario actual no pide contacto ni contraseña. La API acepta esos campos opcionales para clientes antiguos; no borra valores ya guardados.
- **En una transacción crea:**
  - la meta, con el creador como único participante, admin y **sin PIN**;
  - la contraseña con hash sólo si la envió un cliente antiguo; normalmente se configura al publicar la primera jornada;
  - la entrada en `platform_index`, con el plan Free y el primer ciclo del torneo.
- **Deja dos cookies** en ese navegador:
  - la de **creación** (`qracks_setup_<slug>`, 7 días), que es la que autoriza a elegir el primer PIN;
  - la de **dispositivo confiable** para la contraseña, sólo si ya se proporcionó una.
- El navegador sigue a `/q/<slug>?setup=1`: elegir PIN, preparar la primera jornada e invitar.

## 3. PIN

- **Primer PIN de un admin** (`POST /api/set-pin` sin PIN previo): sólo se autoriza con la cookie de creación o con una credencial de admin o dueño (`adminPinClaim.decideFirstPin`). Así, quien tenga el link no puede ocupar el asiento del creador.
- **Primer PIN de un participante:** al unirse con el link (`POST /api/self-register`), con nombre y PIN. Si no cabe en el plan responde `402`, y si el nombre ya existe, `409`. Esta ruta no tiene límite por IP.
- **Cambiar el PIN:** `POST /api/set-pin` con el PIN actual. Guardar el mismo valor conserva el hash y su estado de intentos.
- **Participante sin PIN** (lo agregó un admin por su nombre o se lo resetearon): elige su PIN al entrar, sin otra prueba (`decideFirstPin` sólo exige credencial en el asiento de un admin). Quien llegue primero con el link a ese nombre lo ocupa. Es parte del modelo de confianza entre conocidos.
- **Resetear el PIN de otro:** un admin lo deja vacío desde Participantes (`pin: null` en la meta) y la persona elige uno nuevo al entrar.
- **Siempre:** los PINs se guardan con hash scrypt y nunca salen del servidor. `GET /api/kv` los quita (`stripQuinielaSecrets`).

## 4. Sesiones y dispositivos confiables

| Cookie | Para qué | Duración |
|---|---|---|
| `qracks_session_<slug>` | Recordar quién eres en esa quiniela. Firmada con HMAC; la emite el servidor al entrar con PIN o al registrarse. | 365 días |
| `qracks_trust_<slug>` | Marcar el dispositivo como confiable para una credencial. Está ligada a su versión: si cambia el PIN o la contraseña, deja de valer. Da al dispositivo su propio presupuesto de intentos. | 365 días |
| `qracks_setup_<slug>` | Autorizar el primer PIN del creador. | 7 días |

- Las tres son `HttpOnly`, `SameSite=Lax` y `Secure` (salvo en local).
- `POST /api/verify-session` dice quién es la sesión. La pantalla pregunta «¿Eres Ana?» antes de usarla.
- `POST /api/clear-session` la borra.

## 5. Contraseña de administrador y recuperación

- **Abrir Ajustes protegidos:** `POST /api/verify-owner` con la contraseña.
  - En `main`, si la quiniela **no tiene** contraseña (quinielas viejas), basta el PIN de un admin.
- **Cambiar la contraseña:** desde Ajustes, con nivel dueño o plataforma. Con PIN de admin sólo se puede si todavía no existe.
- **«¿Olvidaste tu PIN?» de un admin:** `POST /api/recover-admin-pin` con la contraseña de administrador en la cabecera. Permite elegir un PIN nuevo sin sesión ni otro admin.
- **Participante que olvidó su PIN:** un admin se lo resetea.
- **Contraseña de administrador olvidada:** la plataforma la cambia desde su panel. No hay otro procedimiento: no se promete recuperación por soporte.

## 6. Límites y reglas que protege el servidor

- **Límite de intentos fallidos** por credencial, dispositivo e IP, con espera progresiva y `429 too_many_attempts` con `retryAfterSeconds`. Detalle en [SECURITY_CREDENTIAL_LIMITS.md](../SECURITY_CREDENTIAL_LIMITS.md).
- **Ritmo por IP:** 40 peticiones cada 5 minutos por IP y por cubo (`rateLimit`). Cubre:
  - las rutas que comprueban un secreto: `verify-pin` y `set-pin`, que comparten cubo; `verify-owner`; `recover-admin-pin`; `verify-platform`;
  - algunas costosas: checkout, sincronización, sugerencias de resultados, cierre y nuevo ciclo del torneo, analítica y diagnóstico de IP.

  `create-quiniela`, `self-register`, `picks-batch`, `submit-bet-answer` y `/api/kv` no usan ese middleware general; las comprobaciones de credenciales conservan sus propios límites. La ruta de reglas de liguilla también tiene su límite de ritmo.
- **Hacer o quitar admin** exige nivel dueño o plataforma; si no, `403 owner_password_required`. En quinielas sin contraseña basta un admin.
- **El nombre de la quiniela, la cuota y los puntos** los protege el servidor cuando la quiniela tiene creador guardado (`creatorId`) **o** contraseña de administrador: sólo la contraseña o el nivel plataforma los cambian. Una escritura con PIN de admin conserva los valores previos y responde `ruleFieldsKept: true` (`mergeProtectedMetaFields` en `server.js`).
  - **Excepción vigente: quinielas antiguas sin creador ni contraseña.** Las creadas antes del onboarding B que todavía no tienen contraseña de administrador no tienen esa protección: un admin con su PIN puede cambiar nombre, cuota y puntos por la API y la respuesta trae `ruleFieldsKept: false`. Está registrado como pendiente en `test/adminPasswordOnPublish.integration.test.js` (`BACKLOG`, marcado `todo`), para una corrección separada que no infiera creador. Se cierra en cuanto el organizador pone una contraseña de administrador.
  - Este documento sólo describe el comportamiento; no cambia permisos.

## 7. Contraseña al publicar, ya integrada (#30 y #31)

Comportamiento actual para las quinielas **nuevas**, que guardan `creatorId`:
- `/crear` ya no pide contraseña ni contacto.
- La contraseña se configura al **publicar la primera jornada**, con `POST /api/set-admin-password`. Sólo la creadora puede, con su PIN.
- **Hasta que exista la contraseña:**
  - nada se publica: `409 admin_password_required`;
  - sólo la creadora nombra admins.
- **Siempre:**
  - nadie quita, degrada ni resetea a la creadora sin la contraseña;
  - el nombre, la cuota y los puntos sólo cambian con la contraseña o la plataforma.
- **Límite conocido:** si la creadora nunca eligió su PIN y vuelve desde otro navegador, no puede entrar por su cuenta (alex-orozco1/Quinielas#34).

El detalle y la evidencia histórica están en [PR #31](https://github.com/alex-orozco1/Quinielas/pull/31). Las quinielas antiguas conservan sus caminos de compatibilidad; no se añade un creador retroactivamente.

## 8. Reglas de liguilla: cualquier admin

`POST /api/quinielas/:slug/liguilla/rules` es la **única** vía que cambia las reglas de liguilla (`settings.liguilla`). Un guardado general de la meta (`/api/kv`), de cualquier nivel, conserva las guardadas: una pestaña abierta antes no las revierte ni las borra.

- **Quién:** cualquier admin **vigente de esa quiniela**, con su propio acceso: su PIN de admin (con `X-Qracks-Participant`), su sesión de admin o la contraseña de administrador. No hace falta ser el creador ni conocer la contraseña del dueño. El nivel plataforma también puede, como en el resto de la quiniela. Un participante, un admin al que le quitaron el rol, el admin de otra quiniela o una petición sin credencial reciben `403 liguilla_admin_required` y no cambia nada.
- **Antes de publicar la liguilla** (sin candado en el torneo en curso), la ruta **configura** las reglas. Después de publicar la primera jornada de liguilla, **corrige** los puntos por resultado y el bono por marcador exacto, sin cambiar la forma de pronosticar (`409 liguilla_capture_change_blocked`).
- **Cambios simultáneos:** cada petición trae las reglas que el admin veía (`expected`). Si otro las cambió en medio, `409 liguilla_rules_changed` con las vigentes; nada se sobrescribe. Lo mismo al **publicar la primera jornada de liguilla**: la petición tiene que traer las reglas que veía quien publica (`settings.liguilla`) y el candado sólo se fija si son las guardadas; si faltan o si otro admin las cambió en medio, `409 liguilla_rules_changed` con las vigentes y no se publica nada. Guardar borradores y publicar jornadas posteriores no lo exige. Un guardado general que traiga otras reglas no las aplica y lo avisa con `liguillaRulesKept: true`.
- **Auditoría:** `liguillaRulesHistory` guarda cada cambio con el tipo (`configure` o `correct`), quién (`participantId`, si se sabe), con qué acceso (`admin_pin`, `admin_session`, `admin_password` o `platform`), cuándo, de qué a qué y qué jornadas se recalcularon. Sólo la reciben los admins.
- **Qué no cambia:** pronósticos, resultados, cierres y fase regular. Ninguna captura cerrada se reabre. La liguilla sigue siendo sólo de Liga MX (`409 liguilla_not_available`). Lo demás que es del dueño (nombre, cuota, puntos de la fase regular, roles y contraseña) sigue igual.

