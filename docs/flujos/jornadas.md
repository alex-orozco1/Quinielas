# Jornadas: calendario, importación, cierre, publicación y resultados

Contrastado con `main` en `9982f6d`, el 1-dic-2026. Los cambios del PR #49 permanecen en espera hasta el cierre de Liga MX.

**Fuentes de verdad:**
- `server.js`: el `POST /api/kv` de la meta, `resolveRoundsWrite`, `validateRoundsIntegrity`, `sync-competition`, `sports-results` y `tournament/*`.
- `competitionSync.js`, `roundsConcurrency.js`, `autoResults.js`, `scoreContract.js`, `sportsDataProvider.js` y `providers/`.
- `tournamentScope.js`, para el consumo por ciclo.

## 1. Qué es una jornada

Vive dentro de la meta (`meta.rounds[]`):
- `id`, `number`, `deadline` (ISO, en UTC);
- `matches[]`, cada uno con `id`, `teamA` y `teamB`, más los datos del proveedor si fue importada;
- `published`;
- `results` (`matchId → "A" | "D" | "B"`): gana el local, empate o gana el visitante;
- `resultsPublished`.

En el navegador la fecha de cierre se escribe en hora local (`datetime-local`) y se guarda convertida a UTC. El servidor compara siempre instantes UTC.

## 2. Preparar una jornada

| Cómo | Qué pasa |
|---|---|
| **A mano** | En el asistente de primera jornada o en Admin → Jornadas. Los borradores sobreviven a recargar en esa pestaña mediante `sessionStorage`, aislados por persona, quiniela y torneo (#37/#38). No son una publicación ni sincronizan automáticamente entre dispositivos. |
| **Importada** | `POST /api/quinielas/:slug/sync-competition` trae del proveedor las jornadas de la liga y temporada de la quiniela, como `published:false`. Ver los detalles abajo. |

**Detalles de la importación:**
- **Sin duplicados:** la identidad de cada partido es `proveedor + id`, así que repetir la importación no duplica nada.
- **Actualiza lo que es del proveedor** en los partidos ya importados:
  - **Hora de inicio:** se actualiza siempre.
  - **Equipos y sus ids externos** (por ejemplo, un cruce que estaba «por definir»):
    - con la jornada abierta, se corrigen libremente;
    - cerrada sin puntuar, sólo se rellenan si no cambian el sentido de los pronósticos;
    - con la jornada puntuada, nunca.
  - **Partidos nuevos:** sólo se añaden a jornadas que no estén cerradas ni puntuadas.

  Nunca toca el `id` de la jornada, los resultados, `published` ni el cierre (`competitionSync.js`).
- **Fallo seguro:** si el proveedor falla, no escribe nada.
- **`stagedFixtures`:** guarda aparte los partidos que el proveedor todavía no asigna a una jornada.
- **Plan ligado a una competencia:** la importación respeta esa liga y responde 402 si se intenta otra.
- **Cambiar la liga o la temporada** responde `403 league_change_blocked` cuando se cumplen las tres condiciones:
  - la quiniela ya tenía liga;
  - el plan ya está ligado a una competencia o ya se consumieron jornadas;
  - quien lo pide no es la plataforma.
- **Proveedor:** TheSportsDB por defecto. Sportmonks sólo si `meta.settings.provider = "sportmonks"`.

## 3. Publicar

Se publica cambiando `published` a `true` en la meta (`POST /api/kv`). Exige nivel admin (PIN o sesión), dueño o plataforma.

Las quinielas nuevas no publican nada hasta que el creador configura la contraseña de administrador: responde `409 admin_password_required`. Es comportamiento ya integrado (#31); ver [acceso.md](acceso.md) §7.

- **Presupuesto de jornadas.** En Free, cada jornada publicada por primera vez **en el ciclo actual del torneo** consume una de las 7.
  - El consumo se apunta en `platform_index` (`consumedRoundIdsByScope`).
  - Al pasarse responde `402` con `limitType: "rounds"` y la oferta de Plus.
  - Plus no tiene presupuesto de jornadas: cubre el torneo. Ver [planes.md](planes.md).
- **Concurrencia.**
  - Cada escritura de jornadas lleva `roundsRevision`.
  - Una pestaña atrasada que quiere reemplazar las jornadas recibe `409 rounds_conflict` y no pisa lo nuevo (`roundsConcurrency.js`).
  - Una pestaña abierta antes de empezar un torneo nuevo tampoco puede reescribir las jornadas del torneo actual: si trae un `tournamentEpoch` viejo, el servidor conserva las jornadas guardadas.
  - Los participantes tienen su propia revisión (`participantsRevision`). Una pestaña que no vio a alguien recién agregado no lo borra al guardar.
- **Fecha de cierre.** El servidor también rechaza publicar una jornada nueva con cierre vencido (`409 round_deadline_passed`, #17/#18), además de la validación del navegador. La protección de pronósticos se aplica en cada escritura (§4).

## 4. Cierre

- **Hasta el cierre**, cada participante puede guardar y cambiar sus pronósticos de esa jornada.
- **A partir de `deadline`**, el servidor rechaza cualquier escritura de pronósticos que toque esa jornada. La hora se compara con `NOW()` de PostgreSQL dentro de la transacción, así que no depende del reloj del teléfono.
- **Visibilidad**: qué pronósticos ve cada quien antes y después del cierre está en [pronosticos.md](pronosticos.md).

## 5. Resultados

- **Sugerencias automáticas.** `GET /api/quinielas/:slug/rounds/:roundId/sports-results` y `GET /api/quinielas/:slug/sports-results`, este último para todas las jornadas elegibles.
  - Proponen el 1X2 a partir del **marcador reglamentario**: no cuentan prórroga ni penales (`scoreContract.js`).
  - Esa regla de sugerencias regulares no se debe confundir con la captura de liguilla de Liga MX: en ella cuenta la prórroga y se excluye la tanda; sus estados y marcadores los valida `liguillaRules.js`.
  - Una jornada es elegible según `autoResults.js`.
  - El admin revisa las sugerencias; no se publican solas.
- **Publicar resultados** es `resultsPublished: true` en la meta. `validateRoundsIntegrity` rechaza:
  - `unpublished_round_results`: resultados de una jornada no publicada;
  - `round_not_closed`: resultados antes del cierre, la primera vez;
  - `incomplete_results`: algún partido sin `A`, `D` o `B`.
- **Liguilla:** puede publicar resultados parciales con estados explícitos por partido (pendiente, aplazado o anulado), además de marcadores válidos. La excepción se valida en `liguillaRules.checkLiguillaResults`; no se traslada a la fase regular.
- **Puntos y tabla.** Con los resultados publicados, se recalculan **en el navegador** ([pronosticos.md](pronosticos.md)).

## 6. Torneo: cerrar y empezar otro

- **`POST /api/quinielas/:slug/tournament/close`.** Cierra el torneo de forma atómica: archiva el campeón, la tabla final y las jornadas publicadas en `pastTournaments`.
  - **Es destructivo para lo no publicado:** deja `meta.rounds` vacío, **descarta las jornadas preparadas sin publicar** (`published:false`) y vacía `stagedFixtures`.
  - Es idempotente por `closeIntentId`: el navegador lo guarda en `localStorage` para reintentar sin duplicar. Repetir la misma intención responde `200 replayed`.
  - Exige una lectura completa y vigente mediante `admin-snapshot`: su huella (`basis`) debe coincidir con lo guardado y la tabla debe incluir los participantes requeridos (#42). La tabla llega del navegador y se sanea; la validación por recálculo oficial del servidor pertenece al PR #49 y aún no está integrada.
- **`POST /api/quinielas/:slug/tournament/new-cycle`.** Empieza un ciclo nuevo **en Free**, con su propio presupuesto.
  - **Conserva:** participantes, PINs, roles, historial y el registro de compras.
  - **Nunca:** cobra, transfiere el Plus anterior ni borra jornadas.
  - Exige `expectedCycle`: si otra pestaña ya cambió de ciclo, responde 409.
  - `MANUAL_GRANT` y el plan heredado (`GRANDFATHERED`) pasan al ciclo nuevo.

**Cambio pendiente, no publicado:** el [PR #49](https://github.com/alex-orozco1/Quinielas/pull/49) unifica el reinicio, archiva el torneo interrumpido y elimina los pronósticos individuales. El dueño pidió mantenerlo sin cambios ni publicación hasta confirmar el cierre de Liga MX y un respaldo recuperable. El `new-cycle` de la base documentada todavía conserva las jornadas; no atribuirle el tablero vacío de ese PR. Esta documentación no ejecuta ni autoriza cierres, reinicios o borrados.

## 7. Cómo se prueba

- **Ciclo de vida, edición y visibilidad de jornadas:** `test/adminSetupContinuity`, `adminLifecycleFixes`, `adminRondasDeadlineAndPricing`, `adminRoundEditPersistence`, `roundVisibility`, `resultsPublishGuard`, `roundConcurrency`, `tournamentLifecycle` y `tournamentHistoryPreparedRounds`.
- **Importación y datos del proveedor:** `competitionSync`, `fixtureSyncContract`, `liguillaImplementation`, `roundNumberSync`, `dataImmutability`, `sportsDataProvider`, `sportmonks*`, `theSportsDbAdapter`, `autoResults` y `bulkAutoResults`.
- **Ninguno llama a los proveedores reales:** usan datos fijos.
