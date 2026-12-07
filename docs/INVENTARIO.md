# Inventario de QRACKS

Base: `main` en `9982f6d`, contrastada el 1-dic-2026. En este mapa, **main significa integrado**, no despliegue comprobado. El código y los contratos vigentes prevalecen sobre este inventario.

## Mapa de código y documentación

| Área | Fuente de verdad | Dónde leer |
|---|---|---|
| Crear, acceso, roles y contraseña al publicar | `server.js`, `adminPinClaim.js`, `metaParticipants.js` | [flujos/acceso.md](flujos/acceso.md) |
| PIN, sesiones, IP real y espera progresiva | `credentialAttempts.js`, `clientIp.js`, rutas de autenticación | [SECURITY_CREDENTIAL_LIMITS.md](SECURITY_CREDENTIAL_LIMITS.md) |
| Jornadas, calendario y resultados | `server.js`, `competitionSync.js`, `roundsConcurrency.js`, `sportsDataProvider.js`, `providers/` | [flujos/jornadas.md](flujos/jornadas.md) |
| Pronósticos, persistencia y visibilidad | Endpoints KV, `picks-batch` y `picks/:pid/match` en `server.js`; cliente en `public/index.html` | [flujos/pronosticos.md](flujos/pronosticos.md) |
| Liguilla, reglas, estados parciales y correcciones | `liguillaScoring.js`, `liguillaRules.js`, `server.js` | [flujos/pronosticos.md](flujos/pronosticos.md) |
| Preguntas extra y cierre propio | `betCloses.js`, `betsConcurrency.js`, `betCloseMigration.js`, `betCloseOps.js`, `scripts/bet-closes-*` | [flujos/pronosticos.md](flujos/pronosticos.md) |
| Planes, cobertura y ciclo | `planLimits.js`, `competitionCoverage.js`, `tournamentScope.js`, `platformState.js` | [flujos/planes.md](flujos/planes.md) |
| Compra de Plus, webhook y conciliación | `payments/stripeAdapter.js`, `payments/paymentsDomain.js`, `server.js` | [flujos/pagos.md](flujos/pagos.md) |
| Plataforma, analítica y persistencia | `server.js`, tablas `kv`, `analytics_events`, `credential_attempt_buckets` | [ARQUITECTURA.md](ARQUITECTURA.md) |
| Desarrollo y pruebas | `test/`, `test/helpers/realServer.js`, verificación de secretos | [DESARROLLO.md](DESARROLLO.md) |
| Operación, base y despliegues | Código de arranque y dashboard autorizado de cada servicio | [OPERATIONS.md](OPERATIONS.md) |
| Entregas integradas, evidencia y ramas abiertas | Git y los PR respectivos | [EVIDENCIA.md](EVIDENCIA.md), [ESTADO.md](ESTADO.md) |

## Cambios documentales de esta entrega

- Conservar la portada actual, marca, imágenes y atribución de IA del README; añadir el acceso a este índice.
- Conservar la presentación de `QRACKS_README.md` (logo, secciones y tono) y actualizar sus afirmaciones al main vigente, con enlaces a las secciones que ahora viven en `docs/`.
- Sustituir la arquitectura de julio por el almacén JSONB real, los módulos actuales y sus controles.
- Documentar como integrados el onboarding #30/#31, los borradores #37, los cierres #38 y la liguilla #39/#47/#48.
- Separar la regular, cuyas sugerencias salen del marcador reglamentario, de la liguilla, que incluye prórroga y excluye tanda.
- Distinguir una prueba de guardado, un merge y un despliegue comprobado. No presentar el PR #49 como parte de main.
- Mantener [PRODUCT.md](PRODUCT.md) como visión histórica, y [SECURITY_CREDENTIAL_LIMITS.md](SECURITY_CREDENTIAL_LIMITS.md) como referencia especializada.

## Operaciones y señales pendientes

- RLS de producción no se puede demostrar desde Git. El script de políticas y las consultas de comprobación están en [OPERATIONS.md](OPERATIONS.md) §6; no se aplicaron aquí.
- La migración D4 requiere decisiones por registros y respaldo antes de aplicar. Publicar sus herramientas no equivale a migrar datos.
- La conciliación de la compra live existente sigue siendo una operación pendiente; no se fuerza un cobro nuevo para comprobarla.
- Los hallazgos de pagos documentados en octubre se conservan con fecha y alcance en [flujos/pagos.md](flujos/pagos.md) §7. No se convierten por su antigüedad en incidentes actuales de producción ni se declaran corregidos sin revalidar.
- El defecto de recarga del setup (#35) fue atendido por los borradores del #37. No sigue en la lista como trabajo nuevo.
- Ninguno de estos pendientes autoriza modificar servicios, datos, roles, claves o facturación.
