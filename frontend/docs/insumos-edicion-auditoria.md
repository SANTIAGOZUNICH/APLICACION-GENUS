# Insumos de Depósito: auditoría de edición, guardado y persistencia

Rama `claude/modest-volta-lb8fsf`. Sin acceso a producción: toda la evidencia sale del código y de reproducciones en un Postgres
descartable (`npm run test:e2e:insumos-recuperar-db`, `npm run test:e2e:insumos-edicion`). Los SQL de la sección 6 son SOLO LECTURA para correr en producción.

## 1. Causas raíz (con evidencia)

| # | Síntoma | Causa | Evidencia |
|---|---|---|---|
| a | «Ingreso anulado: no se edita» al tocar CLIENTE/PRODUCTO | La fila **está anulada de verdad**. Los ingresos ME se anulan al eliminar una fila/selección (`deleteMeIngreso` = `anularMeIngreso`, `inventory-service.ts` ~452), con el borrado masivo y **en cascada al dar de baja un material de Inventario ME** (`deleteMeMaterial` → `anularMeIngresoInternal`, ~949; probado en `deposito-ingresos-historial-validate.mjs` 9b). La tabla los sigue mostrando (`me-ingresos-view.tsx`: `showAnulados` por defecto en true) y solo los atenuaba con `line-through opacity-60`, casi invisible en el tema oscuro: parecían filas normales. El backend (`meSheetProtection`, `me-sheet-edit.ts:85`; `upsertMeIngreso`: «No se puede editar un ingreso anulado») rechazaba con razón: anulado revirtió el stock. | código; E2E 10d/10e |
| b | Botones Reintentar/Descartar eternos | (1) `genus-grid.tsx` trataba **todo** rechazo como reintentable (PROTECTED/INVALID/DUPLICATE incluidos) y lo guardaba en `localStorage` (`queueKey`) para reaparecer tras recargar. (2) `onCellsCommit` hacía `await reload()` **sin try/catch** tras el PATCH: si la recarga fallaba (red, 503) un guardado ya confirmado se mostraba «sin guardar»; Reintentar reenviaba con la versión vieja → 409 contra uno mismo, para siempre. (3) Reintentar usaba `useLatestVersion:false` (versión vieja). (4) Columnas sin campo de dominio se descartaban en silencio del lote y la grilla las daba por guardadas. | `use-me-sheet-cells.ts`, `use-mp-sheet-cells.ts`, `genus-grid.tsx` `runCommit` |
| c | Códigos que se cargan después desaparecen / no se ven | Varias causas reales: **(i)** `fetchInventory` devuelve `data: []` con `persistence:false` ante 503 y los `reload()` de ME ingresos/salidas/inventario y MP hacían `setRows(res.data)`: tras cualquier guardado con la base momentáneamente caída **la tabla se vaciaba** (parecía que se perdía todo). **(ii)** Filas en blanco al final (`draft-rows.ts`): lo escrito en una fila incompleta (sin FECHA+CÓDIGO+CANTIDAD) vive **solo en el navegador** (`localStorage` por e-mail) y no existe en Postgres: desaparece en otro equipo/sesión/al limpiar datos del sitio. Era el diseño original (y se corrigió: ver §8, ahora esos borradores viven en PostgreSQL); el aviso era poco visible (ahora legible en tema oscuro). **(iii)** `normalizeMpIngresoPayload` (`neon-persist.ts`) reconstruye el ingreso MP campo a campo y **descarta lo que no conoce**: cualquier campo nuevo se borraba en la siguiente escritura (afectó a las marcas de anulación/recuperación que se agregaron; ahora se conservan). **(iv)** Los ingresos que llegan de «foto de remito» nacen con `codigo: ""` (`receipt-service.ts:846/872`); el código se completa después por celda (`ensureMaterialForCodigo`): verificado que persiste, con ceros iniciales exactos (E2E 2, integración). | E2E 2/2b/2c/15 |
| d | Celdas blancas ilegibles (oscuro) | `genus-grid.css` usaba `--genus-warning-soft` (#fffbeb) y `--genus-error-soft` (#fef2f2), tonos **claros** para chips, como fondo de las celdas «guardando» y «error», con texto claro (`--os-text`): blanco sobre blanco. También `text-[var(--genus-error)]` (#b91c1c) sobre navy (~2,6:1). | `genus-grid.css` 62-69; E2E 16 (contraste ≥ 4,5:1 medido) |
| e | Edición poco fluida | Errores permanentes que bloqueaban con barras que no se iban, recargas que vaciaban/reiniciaban la vista y reintentos con versión vieja. La edición en sí (PR 1-4 de la grilla) ya es directa: guardar al confirmar, Enter baja, copiar/pegar/arrastrar. | E2E 3-6 |

## 2. Hipótesis del usuario, una por una

1. **Los datos nunca llegan a PG**: no. Todas las celdas ME van por `PATCH /inventory/cells` → `patchMeSheetCellsImpl` (transacción, versión por fila, `inv_audit`). Verificado con lectura directa de Postgres tras cada paso (E2E). Excepción: filas en blanco incompletas (solo navegador, ver c-ii).
2. **Guardado falla en silencio**: sí en dos casos, corregidos: columnas sin campo (se daban por guardadas) y recarga fallida convertida en «sin guardar».
3. **La actualización automática sobrescribe**: no pisa pendientes: el overlay por celda (`overlay` en `genus-grid`) y `EditSessionGuard` sostienen lo escrito; `syncRows` es de solo lectura y nunca reemplaza con una respuesta vacía. La excepción era `reload()` (c-i), corregida.
4. **Ocultos por filtros**: ME ingresos muestra todo (anulados atenuados + interruptor «Ver anulados (N)»). **MP ingresos ocultaba los anulados por defecto** (solo aparecían buscando «anulado»): ahora hay interruptor «Ver anulados (N)» con contador (sigue oculto por defecto para no cambiar la hoja de MP; el contador evita que parezcan perdidos).
5. **Se pierden al cambiar de pestaña/recargar**: no para lo guardado (E2E 7, 8, 9). Sí para filas en blanco incompletas del mismo navegador solo si se limpia el almacenamiento.
6. **Colisiones de ID**: ME usa UUID por fila; las claves de material son por código normalizado (`normalizeMeCodigo`: trim, espacios colapsados, MAYÚSCULAS). ME y MP son tablas separadas: un mismo código en ME y MP no colisiona. Dos materiales ME con el mismo código se rechazan al renombrar (`me-planilla-db.ts`, «ya pertenece a otro material»).
7. **Eliminados por sync/cron**: revisados `vercel.json` (crons: asignación de lotes, fórmulas Drive, portal, email-orders) y los `update/delete` sobre `inv_me_ingresos`/`inv_mp_ingresos`: ninguno borra ingresos. `persistInventorySnapshot` es solo upsert por id, solo filas sucias. No se encontró proceso que elimine u oculte. (Riesgo residual: `hydrateInventoryFromNeon(force)` hace `repo.reset()` sobre un repositorio en memoria compartido por proceso; el camino POST «clásico» podría perder una escritura concurrente. No se reprodujo; no se tocó.)
8. **Códigos iguales de distintos materiales**: ver 6.
9. **Ceros iniciales**: los códigos son texto de punta a punta (`validateMeSheetValue` → texto; `normalizeMeCodigo` no convierte a número; `fill-series` conserva el relleno con ceros). Verificado: `000789` exacto en celda, Postgres, otra sesión (E2E 2, 7, 9, 15b) e integración.
10. **Conflictos entre usuarios**: ME valida versión por fila (`updatedAt`) y la grilla compara además el valor esperado por celda. Dos sesiones: la segunda no pisa (E2E 13); el conflicto es permanente para Reintentar (solo Descartar) y la hoja muestra el valor vigente. **MP Ingresos no controla versión** (política #192, última escritura gana); solo el valor esperado del cliente lo protege. Edición por el formulario «Editar ingreso» (POST clásico) tampoco tiene control de versión.
11. **Anulados u ocultos incorrectamente**: ver a. Además, un ingreso ME anulado por baja de material queda anulado aunque se re-cree el material.

## 3. Anulados: por qué aparecían editables y cómo queda

La grilla ya marcaba la celda protegida y avisaba al intentar escribir, pero el aspecto era el de una fila común. Ahora: celdas con candado, rayado/tachado/atenuado (`.genus-cell-anulado`), tooltip «Ingreso anulado: solo lectura… Usá «Recuperar ingreso»», columna ESTADO, interruptor «Ver anulados (N)» y botón **Recuperar ingreso** (ME y MP).

**Efecto sobre inventario (verificado):**
- ME: el stock es **calculado** (`computeMeStock`: Σ ingresos no anulados − salidas + ajustes). Anular saca el ingreso de la suma; recuperar lo vuelve a sumar exactamente una vez. No hay saldo guardado que duplicar (solo un caché `stockActual` que se recalcula).
- MP: anular revierte el lote y el libro mayor (`anularMpIngreso` + `syncMpIngresoLedger`). Recuperar re-aplica por el camino de confirmación (lote + libro mayor, mismo `versionTag`) solo si al anular estaba CONFIRMADO con stock (marca `anuladoDeConfirmado`). Los anulados antes de esta versión no tienen la marca: vuelven como **BORRADOR** (sin stock) y se confirman a propósito: nunca se suma stock por suposición.
- Ubicaciones: el retiro del mapa al anular es una acción manual explícita (`retireAnuladoIngreso`). Recuperar **no toca el mapa**: si la cantidad sigue ubicada, vuelve a ser consistente (desaparece de «revisar»); si se había retirado, el resultado informa `ubicacion: RETIRADO` y se debe volver a ubicar a mano (no se re-suma sola).
- Idempotencia: ME `SELECT … FOR UPDATE` + candado por código; 6 pedidos simultáneos → 1 aplicado y 5 «ya vigente» (prueba de integración). MP serializa por el candado de `runMpInventoryOp`. El botón se deshabilita mientras envía.
- Se rechaza si volver a sumar duplica otro ingreso vigente (mismo remito, código, cantidad y fecha). Se exige motivo (≥ 5 caracteres). Auditoría `inv_audit` acción `recover` con actor, motivo y fecha; la fila guarda `recoveredAt/By/Reason`.
- La validación del backend para anulados **se mantiene** (editar un anulado movería stock que ya se revirtió).

## 4. Guardado confiable

Resultado por celda clasificado en transitorio (red, 5xx, 408/429, conflicto de versión re-sincronizable) o **permanente** (PROTECTED, INVALID, DUPLICATE, NOT_FOUND, 4xx; conflicto de valor ajeno): los permanentes se muestran una vez con el motivo, solo ofrecen **Descartar** («Corregí el valor o descartá el cambio»), no se guardan en `localStorage`, y reescribir la celda limpia el aviso. Reintentar usa la última versión del registro y vuelve a comparar el valor esperado (nunca pisa). Las filas en blanco con rechazo permanente tampoco muestran Reintentar. Indicador: estado de la tabla (`data-state`: guardando/guardado/error) y por celda (`genus-cell-saving` / `genus-cell-error`, estados legibles en oscuro). La recarga tras guardar ya no puede invalidar un guardado confirmado.

## 5. Suites E2E antiguas

| Suite | Resultado | Decisión |
|---|---|---|
| `mp-planilla` 21/25 → **25/25** | 4 fallos eran **expectativas obsoletas** por el hotfix #192 (Ingresos MP gana el último guardado, sin rechazo por versión; Producción edita MP; motivo automático). Actualizadas y explicadas en el script. Compras MP sigue exigiendo versión. |
| `planillas-estabilidad` (101/105 en `main`), `planillas-edicion-celda` (85/87), `mp-stock-fill`, `deposito-excel`, `mp-excel`, `mp-filas-vacias`, `plan-semanal.e2e` 7/8/14/15, `mp-planilla-vista` «Tipo» | Ver el informe final: lo que no se llegó a revisar queda indicado como pendiente. |

## 6. SQL de solo lectura para producción

```sql
-- A) Ingresos ME anulados: cuántos, por qué y quién (explica «Ingreso anulado» al editar)
select payload->>'ingresoNro' nro, payload->>'codigo' codigo, payload->>'cliente' cliente, payload->>'producto' producto,
       payload->>'total' total, payload->>'anuladoAt' anulado_el, payload->>'anuladoReason' motivo, payload->>'updatedBy' ultimo_usuario
from inv_me_ingresos where payload->>'anulado' = 'true' order by payload->>'anuladoAt' desc;

-- B) Anulados en cascada por baja de material (motivo de baja)
select payload->>'anuladoReason' motivo, count(*) from inv_me_ingresos where payload->>'anulado' = 'true' group by 1 order by 2 desc;

-- C) Quién y cuándo anuló / dio de baja (auditoría)
select created_at, payload->>'module' modulo, payload->>'action' accion, payload->>'actor' actor, payload->>'reason' motivo, payload->'before'->>'codigo' codigo
from inv_audit where payload->>'action' in ('anular','archive') and payload->>'module' in ('me_ingresos','me_stock','mp_ingresos') order by created_at desc limit 500;

-- D) Ingresos ME sin código (los que llegan de foto y esperan que Depósito lo cargue)
select id, payload->>'ingresoNro' nro, payload->>'remitoNro' remito, payload->>'descripcionInsumo' descripcion, payload->>'total' total, payload->>'createdAt' creado
from inv_me_ingresos where coalesce(trim(payload->>'codigo'),'') = '' and coalesce(payload->>'anulado','false') <> 'true';

-- E) Cambios de código en ingresos (cell_edit con codigo): ¿qué había antes?
select created_at, payload->>'entityId' ingreso, payload->>'actor' actor, payload->'before'->>'codigo' antes, payload->'after'->>'codigo' despues
from inv_audit where payload->>'module' = 'me_ingresos' and payload->>'action' = 'cell_edit' and payload->'after' ? 'codigo' order by created_at desc limit 500;

-- F) Códigos con ceros iniciales: ¿existen tal cual o sólo sin ceros? (posible pérdida por conversión externa)
select payload->>'codigo' codigo, count(*) from inv_me_ingresos where payload->>'codigo' ~ '^0[0-9]+' group by 1
union all select ltrim(payload->>'codigo','0'), count(*) from inv_me_ingresos where payload->>'codigo' ~ '^[1-9][0-9]*$' group by 1 having count(*) > 0 order by 1;

-- G) Mismo código en materiales ME distintos (colisión / duplicados)
select upper(trim(payload->>'codigo')) codigo, count(*) n, array_agg(payload->>'descripcion') descripciones
from inv_me_materials where coalesce(payload->>'archived','false') <> 'true' group by 1 having count(*) > 1;

-- H) Ingresos cuyo código no tiene material (código huérfano)
select i.payload->>'ingresoNro' nro, i.payload->>'codigo' codigo from inv_me_ingresos i
where coalesce(trim(i.payload->>'codigo'),'') <> '' and not exists (select 1 from inv_me_materials m where upper(trim(m.payload->>'codigo')) = upper(trim(i.payload->>'codigo')));

-- I) Ingresos MP anulados (ocultos por defecto en la hoja) y los que estaban confirmados
select payload->>'ingresoNro' nro, payload->>'codigo' codigo, payload->>'total' total, payload->>'updatedAt' modificado, payload->>'stockMessage' nota
from inv_mp_ingresos where payload->>'status' = 'ANULADO' order by payload->>'updatedAt' desc;

-- J) Ingresos ME ubicados en el mapa y luego anulados (revisar ubicación antes de recuperar)
select r.ingreso_id, r.location_code, r.status, r.applied_quantity, i.payload->>'ingresoNro' nro
from deposito_ingreso_ubicacion r join inv_me_ingresos i on i.id::text = r.ingreso_id where i.payload->>'anulado' = 'true';

-- K) Ediciones recientes de Depósito sobre ingresos (qué se tocó y quién)
select created_at, payload->>'entityId' ingreso, payload->>'actor' actor, payload->'before' antes, payload->'after' despues
from inv_audit where payload->>'module' = 'me_ingresos' and payload->>'action' in ('cell_edit','update','recover') order by created_at desc limit 300;
```

No se reconstruye ni se infiere ningún código: la evidencia de qué código había la dan C, E y K (auditoría).

## 7. Límites y lo no verificado

Producción, su base y sus datos (no hay acceso); navegadores/equipos reales de Depósito (táctil físico, Safari); las filas en blanco incompletas YA NO viven solo en el navegador (ver §8); el POST clásico («Editar ingreso» por formulario) no controla versión; Inventario/Salidas ME usan las mismas funciones compartidas pero la prueba de punta a punta cubre Ingresos ME (más integración ME y MP).

## 8. Borradores persistidos en PostgreSQL (filas incompletas)

**Cambia el límite «por diseño»**: lo escrito en una fila en blanco incompleta (sin los obligatorios) ya no depende del `localStorage`. Se guarda solo, como **Borrador**, en PostgreSQL.

**Decisión (con evidencia).** Tabla aditiva `inv_sheet_drafts` (migración 0101, `-- genus:reconcile-safe`) en lugar de un flag `draft` en los payloads: (1) el stock ME es *calculado* (`computeMeStock`) sumando todos los ingresos no anulados y el inventario/auditoría/alertas leen `inv_me_*`: un flag obligaría a filtrar en decenas de lugares y un olvido sumaría stock; (2) MP tiene `BORRADOR` pero exige campos válidos y pasa por el libro mayor; (3) los borradores guardan *texto de celdas* (incluso inválido, p. ej. «12,x»), que no cabe en los tipos de un ingreso. En tabla aparte es **imposible** que cuenten como stock o aparezcan en el inventario.

**Alcance** (donde había filas en blanco): Ingresos ME, Salidas ME, Inventario ME, Stock MP e Ingresos MP (`mp-hub`). Fuera: «Entregas de producción» (no es Insumos; sigue local).

**Modelo.** `(resource, id)` PK; `id` = clave de fila generada en el cliente (UUID), que es también el id del registro real al confirmar. `values` = texto por columna de la hoja; `version`; `status` DRAFT → CONFIRMING → CONFIRMED | DELETED; quién/cuándo creó, editó, confirmó, eliminó; `imported_from`.

**API** `GET/POST /api/v1/inventory/drafts` (`sheet-drafts-db.ts`): `list`, `save` (por celda), `import`, `claim`, `finish`, `release`, `delete`. Permisos = los de la hoja (`canReadInventory` / `canWriteInventory` del módulo; DEPOSITO en ME, MATERIA_PRIMA/PRODUCCION en MP, DIRECCION y superadmin). Los borradores se ven en la hoja de quien puede editarla (hoy los sectores de solo lectura no ven filas en blanco).

**Guardado automático, sin pisar.** La grilla (`use-draft-remote.ts`, lógica pura en `draft-sync.ts`) envía a los 700 ms solo las celdas cambiadas con su **valor esperado** (lo último que sabía del servidor): celdas distintas de dos usuarios se combinan; la **misma** celda cambiada por otro es conflicto, no se pisa, se muestra el valor vigente y se avisa. Además `version` crece en cada cambio. Sincroniza al abrir, cada 12 s, al enfocar y al volver la red; lo pendiente se conserva en `localStorage` hasta que el servidor lo confirma.

**Migración del navegador.** Al abrir la hoja, los borradores de `localStorage` se **importan** (`import`: `INSERT … ON CONFLICT DO NOTHING` por clave de fila; si ya existe, solo completa celdas vacías, jamás pisa). La copia local se borra **solo después** de la confirmación del servidor; reimportar (recarga, otro dispositivo con la misma copia) no duplica. Cada empleado debe abrir la hoja una vez desde el navegador donde tiene filas sin terminar.

**Confirmación transaccional e idempotente.** Al completar los obligatorios (condición existente: ME ingresos/salidas FECHA+CÓDIGO+CANTIDAD, etc.) o con el botón «Confirmar ingreso»: (1) `claim` reserva el borrador (`FOR UPDATE`: una sola sesión; las demás reciben «en curso»; una reserva vencida, 90 s, se retoma); (2) el cliente crea el registro real con el **mismo id** (idempotente) usando los valores del servidor; (3) `finish` verifica que el registro real exista y recién ahí marca CONFIRMED (+ auditoría `draft_confirm`). Si la creación falla → `release` y el borrador queda intacto. Un registro real ya existente con ese id cierra el borrador sin recrear nada.

**No afecta stock.** Un borrador no está en `inv_me_*`/`inv_mp_*`, no suma, no aparece en inventario ni dispara `inv_audit` de stock (su auditoría usa `module = 'sheet_drafts'`, solo al confirmar o eliminar con contenido).

**Eliminar.** Vaciar todas las celdas de un borrador lo marca DELETED (borrado lógico; los valores quedan en la fila y en la auditoría `draft_delete`). Un borrador confirmado nunca se elimina; los ingresos reales siguen el circuito de anulación existente.

**Visual.** Las filas con datos sin confirmar muestran la etiqueta **Borrador** (borde punteado ámbar) en la columna de numeración, con estado ✓ guardado en el servidor / … guardando / ! sin guardar (rojo); «Confirmando…» si otra sesión la está confirmando. Un ingreso confirmado es una fila normal sin etiqueta.

**Pruebas.** Unit: `draft-sync.test.ts`, `sheet-drafts.test.ts`. Integración Postgres: `npm run test:e2e:insumos-borradores-db`. E2E Chromium (DEPOSITO): `npm run test:e2e:insumos-borradores`.

**Límites.** Sin acceso a producción. Los sectores de solo lectura no ven las filas en blanco (ni los borradores). Eliminar una fila con datos desde el menú de filas en blanco no existe (se vacía la fila). Dos sesiones que cambian la misma celda: gana la primera en guardar. Entregas de producción sigue con borradores locales.
