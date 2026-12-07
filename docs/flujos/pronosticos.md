# Pronósticos, adicionales, puntuación, tabla e historial

Contrastado con `main` en `9982f6d`, el 1-dic-2026. El PR #49 sigue excluido; no se documenta su comportamiento pendiente como publicado.

**Fuentes de verdad:**
- `server.js`: `filterPicksForRequest`, la rama de pronósticos de `POST /api/kv`, `/api/picks-batch` y `/api/submit-bet-answer`.
- `public/index.html`: `pointsFor`, `customBetPointsFor`, `penaltyPointsFor`, `standingsList` y `computeDenseRanks`.

## 1. Pronósticos

- **Dónde se guardan:** `quiniela:<slug>:picks:<participantId>`, con forma `{ <roundId>: { <matchId>: "A" | "D" | "B", __extra: { <betId>: respuesta } } }`. `__extra` lleva las respuestas a adicionales de esa jornada.
- **Liguilla con exacto:** `__score[matchId]` contiene `{a,b}`; el ganador/empate se deduce de esos goles. Se guarda mediante `POST /api/quinielas/:slug/picks/:pid/match`, validado por `liguillaScoring.js` y `liguillaRules.js`.
- **Quién escribe:** sólo el propio participante, con su PIN o su sesión.
- **Hasta cuándo:** hasta el **cierre** de la jornada.
  - El servidor rechaza cualquier escritura que toque una jornada ya cerrada.
  - Compara la hora con `NOW()` de PostgreSQL dentro de la transacción ([jornadas.md](jornadas.md) §4).
- **`POST /api/picks-batch`:** devuelve los pronósticos de varios participantes con la misma regla de visibilidad, en una sola llamada.
- **Guardado fiable (#42):** las confirmaciones aparecen tras aceptación del servidor. Ante fallos se conservan cambios pendientes y se informa el estado; no se debe interpretar un campo rellenado como una escritura confirmada. En marcador exacto se necesitan los dos goles para enviar ese pronóstico.
- **Privacidad del ciclo (#44):** no se aceptan pronósticos de una quiniela inexistente; los huérfanos de un enlace antiguo no autorizan lectura pública ni reutilización del slug.

## 2. Quién ve qué

| Jornada | El propio participante | Un admin o el dueño | Cualquier otro |
|---|---|---|---|
| **Abierta** (antes del cierre) | Todo lo suyo | Sólo **que** cada uno ya contestó, no **qué** contestó | Nada |
| **Cerrada** (pasó el cierre) | Todo | Todo | Todo |

Los pronósticos de todos se ven **desde el cierre**, no desde que se publican los resultados. La documentación anterior decía lo contrario.

## 3. Adicionales (apuestas personalizadas)

El admin las crea en Admin → Tus reglas (`meta.customBets`). Cada una tiene puntos y un alcance:

| Alcance | Cómo se contesta | Cuándo se cierra |
|---|---|---|
| `jornada` | Junto con los pronósticos de esa jornada (`__extra`) | Con el cierre de la jornada |
| `temporada` | `POST /api/submit-bet-answer`, guardado en `participant.customBetAnswers` | El cierre propio `closesAt` y el vínculo `closesRoundId` los mantiene el servidor. Una pregunta cerrada no se reabre al borrar, renumerar o mover su jornada. Compatibilidad de antiguas: ver abajo. |

- El admin marca qué respuesta es correcta.
- Las respuestas abiertas de otros se ocultan igual que los pronósticos (`stripQuinielaSecrets`).
- `betCloses.js` y `betsConcurrency.js` protegen cierres, identidades retiradas y revisiones entre pestañas. Las preguntas anteriores a D4 pueden seguir ligadas por número hasta una migración explícita; no se afirma que producción ya esté migrada. Los comandos de reporte/aplicación/reversión están en `scripts/bet-closes-*`; su ejecución requiere un plan operativo y respaldo.

## 4. Puntuación

**La clasificación se calcula en el navegador.** El servidor guarda y valida pronósticos/resultados y controla su visibilidad. El motor puro `liguillaScoring.js` es compartido para evitar reglas divergentes; esto no equivale a que el servidor recalcule la tabla oficial al cerrar, cambio aún pendiente en el PR #49.

Para cada participante:
- **Aciertos:** por cada partido de una jornada **con resultados publicados** (`resultsPublished`), si el pronóstico coincide con el resultado, suma `settings.pointsPerCorrectPick` (por defecto 1).
- **Liguilla de Liga MX (#39, #47, #48):** acertar ganador/empate siempre da los puntos configurados. El exacto es un bono opcional adicional. Con bono se captura el marcador, cuenta la prórroga y se excluye la tanda. Sin bono se captura sólo resultado. Las reglas se copian a cada jornada publicada. Cualquier admin de la quiniela configura las reglas antes de publicar la liguilla y, ya publicada, corrige los puntos (resultado y bono) con su propio acceso y una confirmación que muestra antes y después, sin cambiar la modalidad de captura ya fijada; se recalculan puntos y tabla y queda auditoría ([acceso.md](acceso.md) §8). No se habilita nueva liguilla fuera de Liga MX.
- **Adicionales:** más los puntos de las adicionales acertadas (`customBetPointsFor`).
- **Penalización:** menos la penalización por cuota no pagada, si el admin la activó (`meta.paymentPenalty`):
  - desde la jornada indicada, resta `pointsPerRound` por jornada a quien no pagó;
  - lo ya resuelto queda congelado en `participant.penalizedRounds`, para que reabrir, editar o borrar una jornada no lo cambie.

El nombre, la cuota y los puntos por acierto están protegidos en el servidor cuando la quiniela tiene creador o contraseña de administrador; las quinielas antiguas sin ninguno de los dos son la excepción vigente. Ver [acceso.md](acceso.md) §6.

## 5. Tabla e historial

- **Tabla:** participantes ordenados por puntos, con **ranking denso** (`computeDenseRanks`): los empatados comparten posición y el siguiente toma el número inmediato. El desglose distingue partidos, bono exacto, extras y descuentos (#45); no se promete una comparación histórica de posiciones que aún no tenga una fuente fiable.
- **Historial:** las jornadas jugadas y su detalle; los torneos cerrados quedan en `meta.pastTournaments`, con campeón y tabla final ([jornadas.md](jornadas.md) §6).
- **Vista de espectador** (`/q/<slug>?ver`): tabla e historial de sólo lectura, sin entrar.
- Jugados permite consultar una jornada concreta y el Historial mantiene el contexto al desplazarse (#43). Los errores al cargar datos deben mostrarse, sin presentar una tabla incompleta como definitiva (#42/#45).

## 6. Cómo se prueba

- **Visibilidad y cierre:** `test/roundVisibility`, `adminParticipacionVisibility` y `quinielaMetaGuards`.
- **Puntuación con penalización:** `paymentPenalty`.
- **Historial:** `historyDetailScroll` y `tournamentHistoryPreparedRounds`.
- Varias de estas suites extraen funciones de `public/index.html` como texto y las evalúan sin navegador ([DESARROLLO.md](../DESARROLLO.md)).
