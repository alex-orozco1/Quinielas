# Estado del trabajo en curso

Actualizado el **7 de diciembre de 2026** contra `origin/main` en `eb83ac9efd18d3916914a32e3ad361e3eb5d8c8a`. Este estado describe Git y los acuerdos de liberación; no certifica datos de producción. El 7 de diciembre, tras fusionar #46 y #36, se comprobó en Render que el despliegue vigente era `eb83ac9` y que portada y demo cargaban; eso no se repite ni se infiere para fechas posteriores.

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
| Orientación de las primeras jornadas, menú ancho, Cancelar y recordatorio de liguilla | [#46](https://github.com/alex-orozco1/Quinielas/pull/46) (head `11f513f`) | `f5f7639` |
| Documentación consolidada contra main | [#36](https://github.com/alex-orozco1/Quinielas/pull/36) (head `6cc900d`) | `eb83ac9` |

Los PR conservan la evidencia de cada entrega. Las herramientas de migración D4 están integradas; su ejecución sobre datos de producción sigue pendiente de inventario, decisiones, respaldo y autorización.

## PR abiertos y decisión vigente

| PR | Alcance | Estado |
|---|---|---|
| [#50](https://github.com/alex-orozco1/Quinielas/pull/50) | Cualquier administrador configura las reglas de liguilla y corrige su puntuación, con su propio acceso y auditoría ([flujos/acceso.md](flujos/acceso.md) §8) | Abierto, en revisión, sin fusionar ni publicar. |
| [#49](https://github.com/alex-orozco1/Quinielas/pull/49) | Reinicio de torneo y eliminación de pronósticos | En espera por decisión del dueño hasta el cierre de Liga MX. No se incorporó a #46 ni #36 ni se incorpora a #50. Requiere además un respaldo real recuperable y autorización antes de producción. |

Dos operaciones distintas:

- **Integrar main en una rama** (merge de `main` hacia la rama del PR): actualiza la rama para revisarla contra el código vigente. No cambia `main` ni publica nada.
- **Fusionar el PR** (merge de la rama hacia `main`): cambia `main` y puede disparar el despliegue automático en Render, es decir, publicar.

Preparar y probar un cambio no implica que ya esté publicado. Resolver el orden concreto de integración de las ramas activas antes de liberar.

## Entornos y límites de evidencia

- **Producción:** no se consultaron credenciales ni filas de Supabase. La API de Render sólo se consultó, en modo lectura, para verificar el despliegue de #46 y #36 el 7 de diciembre. No se infiere el deploy desde el último merge.
- **Sandbox:** la configuración comprobada en octubre se conserva como referencia histórica en [OPERATIONS.md](OPERATIONS.md). Según el último reporte del dueño su base caducó y está suspendido; no se declara utilizable ni se autoriza reactivarlo o contratar recursos.
- **Pruebas:** usar PostgreSQL local con datos sintéticos, según [DESARROLLO.md](DESARROLLO.md). No apuntar las pruebas a producción ni al sandbox.
- **Preguntas antiguas y pagos:** una descripción de código no demuestra que se haya realizado la migración D4 o conciliado la compra live pendiente. Son operaciones separadas.
- **Código de equipo:** `CLAUDE.md` y la configuración de agentes no están en este main. No asumir que instrucciones guardadas en otras ramas aplican aquí.

## Trabajo de producto posterior

El botón visible «Guardar pronósticos» para marcador exacto está solicitado y aprobado como pendiente de pulido. No está implementado: no lo incluyeron #36 ni #46 (ya fusionados) ni lo incluye #50. Mantiene el guardado automático y sólo debe confirmar escrituras aceptadas por el servidor. El resto del orden se mantiene en el backlog de producto del dueño; este documento no lo sustituye.
