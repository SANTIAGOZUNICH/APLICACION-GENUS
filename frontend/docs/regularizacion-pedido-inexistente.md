> ⛔ **CANCELADA — no ejecutar los scripts de anulación.** Producción confirmó que las 6.000 u. históricas de PIELLE sí existieron físicamente. Se resolvió con la fecha de corte del Portal (`docs/portal-corte.md`). Este documento queda solo como referencia (la regla «un OP = un cliente» y el detector R16 siguen vigentes).

# Regularización de un pedido inexistente (PIELLE · OP 26422 · 6.000 u.)

Confirmado por Producción: ese pedido **nunca existió**. Se opera siempre por UUID (pedido `42c0d9c9-d781-4bbe-b0d4-2f506e97ebf3`, entrega `ad40ee89-ec09-4bd9-bf0f-b56613c7bddf`).

## Pasos (Neon → SQL Editor, rama de producción)
1. `scripts/sql/anular-pedido-inexistente-impacto.sql` — solo lectura, bloque por bloque. Confirma identidad (OP 26422 · PIELLE · 6.000), muestra los OTROS pedidos con esos OP (THELMA Y LOUISE 26422 y PIELLE 26589: otros UUID, no se tocan), trabajos y entregas afectadas, evidencia al cliente/Portal, filas por tabla que referencian los trabajos (stock, lotes, calidad: **solo informe, no se revierte nada**) y la procedencia (quién y cuándo creó el pedido, sus trabajos y la entrega; si vino de un email).
2. `scripts/sql/anular-pedido-inexistente-26422-pielle.sql` — transaccional (un único `DO`), idempotente, con precondiciones y verificaciones posteriores. Corre en **simulacro** (`dry_run = true`: aplica, verifica y revierte, mostrando el resumen). Con el impacto revisado, cambiar a `false` y ejecutar. Una segunda ejecución informa «YA APLICADA».
   - Aborta sin cambios si: el pedido no es el confirmado, la entrega no pertenece a sus trabajos, hay entregas al cliente / regularizaciones / constancias de recepción, o hay trabajos de OTRO pedido que dependen de los suyos.
   - Hace solo bajas/anulaciones **lógicas** (pedido, trabajos, líneas y entregas internas) y deja el evento `REGULARIZACION_PEDIDO_INEXISTENTE` en `production_pedido_status_events`. No borra filas, no toca stock, lotes ni calidad.
   - Verifica con una huella antes/después que los demás pedidos con OP 26422/26589 no cambiaron.
3. Efecto: el Portal, los indicadores, las pestañas, el Excel y el detector excluyen pedido, trabajos y entregas (todas las lecturas filtran bajas/anulaciones). No se emite ningún aviso.

## Causa estructural corregida
Un OP podía asignarse a **clientes distintos** (la única validación era sobre el trío exacto OP+cliente+producto), de modo que un pedido cargado con un OP ajeno (el 26422 ya era de THELMA Y LOUISE) quedaba como un pedido más, con su producción y su entrega. Todas las vías de alta (manual, importación, pegado y email) pasan por `createWithMeta`:
- **Nuevo:** un OP pertenece a un solo cliente; se rechaza (`OP_OTRO_CLIENTE`) al crear o editar, bajo el mismo bloqueo de numeración (altas simultáneas incluidas). Mismo OP con otros productos del mismo cliente sigue siendo una línea más.
- **Detector R16:** marca los OP ya compartidos entre clientes (datos históricos), por UUID. Junto con R12 (entregado sin evidencia), R13 (cruces), R14 (duplicados) y R15 (huérfanos) alerta de forma continua.
- La procedencia exacta del pedido de octubre (quién lo cargó, si vino de un email) la da el bloque 9 del impacto; no se afirma sin ese dato.
