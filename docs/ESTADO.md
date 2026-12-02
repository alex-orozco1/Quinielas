# Estado del trabajo en curso

Actualizado el **1 de diciembre de 2026** contra `origin/main` en `9982f6ded5f39f0e267c07df16e7220ae3840e0d`. Este estado describe Git y los acuerdos de liberación; no certifica el commit desplegado actualmente en Render ni datos de producción.

## Integrado en main

| Entrega | PR | Merge |
|---|---|---|
| Crear con claridad y contraseña al publicar | [#30](https://github.com/alex-orozco1/Quinielas/pull/30), [#31](https://github.com/alex-orozco1/Quinielas/pull/31) | `e817bd5`, `ecbf1fd` |
| Borradores de jornada que sobreviven a recargar | [#37](https://github.com/alex-orozco1/Quinielas/pull/37) | `d0baf06` |
| Asistente en tres bloques y cierres propios de preguntas | [#38](https://github.com/alex-orozco1/Quinielas/pull/38) | `6942b64` |
| Liguilla configurable y marcador exacto | [#39](https://github.com/alex-orozco1/Quinielas/pull/39) | `9164bac` |
| Dependencias seguras; demo y claridad | [#40](https://github.com/alex-orozco1/Quinielas/pull/40), [#41](https://github.com/alex-orozco1/Quinielas/pull/41) | `7d2832e`, `759ae07` |
| Guardado, cierre y respaldo fiables | [#42](https://github.com/alex-orozco1/Quinielas/pull/42) | `12619d9` |
| Consulta por jornada y contexto del Historial | [#43](https://github.com/alex-orozco1/Quinielas/pull/43) | `5ccf3ec` |
| Privacidad del ciclo y contraseñas ocultas | [#44](https://github.com/alex-orozco1/Quinielas/pull/44) | `6ef81ce` |
| Desglose de puntos y resultados claros | [#45](https://github.com/alex-orozco1/Quinielas/pull/45) | `8b03031` |
| Corrección de puntuación de liguilla por el propietario | [#47](https://github.com/alex-orozco1/Quinielas/pull/47) | `d16c010` |
| Liguilla nueva sólo en Liga MX | [#48](https://github.com/alex-orozco1/Quinielas/pull/48) | `9982f6d` |

Los PR conservan la evidencia de cada entrega. Las herramientas de migración D4 están integradas; su ejecución sobre datos de producción sigue pendiente de inventario, decisiones, respaldo y autorización.

## PR abiertos y decisión vigente

| PR | Alcance | Estado |
|---|---|---|
| [#46](https://github.com/alex-orozco1/Quinielas/pull/46) | Orientación durante las primeras cuatro jornadas gestionadas de cada torneo, menú ancho, ayuda de puntos, Cancelar y recordatorio de liguilla | Reactivado el 1-dic: resolver conflictos con main y revalidar la integración. La evidencia anterior sobre `d5d3c67` no certifica por sí sola una versión combinada nueva. |
| [#36](https://github.com/alex-orozco1/Quinielas/pull/36) | Índice, arquitectura, flujos, desarrollo y operación | Esta actualización reconcilia la documentación de octubre con main actual. Sólo documentación; no cambia código, permisos, configuración ni datos. |
| [#49](https://github.com/alex-orozco1/Quinielas/pull/49) | Reinicio de torneo y eliminación de pronósticos | En espera por decisión del dueño hasta el cierre de Liga MX. No se incorpora a #46 ni #36. Requiere además un respaldo real recuperable y autorización antes de producción. |

Merge a main puede disparar el despliegue automático. Preparar y probar un cambio no implica que ya esté publicado. Resolver el orden concreto de integración de las ramas activas antes de liberar.

## Entornos y límites de evidencia

- **Producción:** no se consultaron en esta revisión credenciales, filas de Supabase ni la API de Render. No se infiere el deploy desde el último merge.
- **Sandbox:** la configuración comprobada en octubre se conserva como referencia histórica en [OPERATIONS.md](OPERATIONS.md). Según el último reporte del dueño su base caducó y está suspendido; no se declara utilizable ni se autoriza reactivarlo o contratar recursos.
- **Pruebas:** usar PostgreSQL local con datos sintéticos, según [DESARROLLO.md](DESARROLLO.md). No apuntar las pruebas a producción ni al sandbox.
- **Preguntas antiguas y pagos:** una descripción de código no demuestra que se haya realizado la migración D4 o conciliado la compra live pendiente. Son operaciones separadas.
- **Código de equipo:** `CLAUDE.md` y la configuración de agentes no están en este main. No asumir que instrucciones guardadas en otras ramas aplican aquí.

## Trabajo de producto posterior

El botón visible «Guardar pronósticos» para marcador exacto está solicitado y aprobado como pendiente de pulido. No está implementado por #36 ni forma parte del alcance original de #46. Mantiene el guardado automático y sólo debe confirmar escrituras aceptadas por el servidor. El resto del orden se mantiene en el backlog de producto del dueño; este documento no lo sustituye.
