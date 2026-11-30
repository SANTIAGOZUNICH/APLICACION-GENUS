# Grilla «como Google Sheets» — auditoría (PR 1, PR 2, PR 3 y PR 4 de 4)

Alcance: el componente compartido `src/components/data-grid/genus-grid.tsx` (motor `react-datasheet-grid` 4.11.6, MIT).
Fecha de la auditoría: sobre `origin/main` (1370d3d).

## 1. Decisión: extender, no reemplazar

El motor ya implementa lo difícil (virtualización, selección por arrastre / Shift+clic / encabezados / Ctrl+A, auto-scroll
al arrastrar, copiar/pegar TSV, relleno). Lo que falta son comportamientos puntuales que se resuelven **encima** del
motor, sin dependencias nuevas (ni pagas): una capa de teclado/mouse en el documento, una guardia de edición y celdas
estables. Reemplazarlo por AG Grid Community (rangos = Enterprise, pago) o Glide (canvas, sin React 19) sería peor y
rompería los ~25 consumidores (`docss/38-grilla-excel-asignacion-lotes.md`). **No hay motivo para detenerse.**

## 2. Quién la usa

`GenusGrid` se usa casi siempre vía `OperationalTable` (`operational-ui.tsx`, modo «Excel»; `continuous` = modo planilla
`sheet`). Pantallas: Producción → **Plan semanal** (`plan-semanal.tsx`, detalle del día), Producción (listas), Pedidos,
Órdenes nativas, Entregas Producción, Entregados, Historial, Remitos, Depósito Graneles, ME (ingresos / salidas /
inventario / avisos), MP (hub, stock, control semanal, libro mayor), Asignación de lotes, Métricas, Fórmulas.
Modo planilla (`sheet`, con relleno, deshacer, barras gruesas, filas en blanco): MP hub y ME ingresos.
*(Semanas «calendario» NO usa GenusGrid: tiene su grilla propia por celdas combinadas.)*

## 3. Cómo guarda hoy

- Guardado **por celda** (`onCommit(changes)`), nunca fila entera; lotes de hasta 400 celdas, agrupados por fila.
- Optimista con rollback: la celda muestra el valor nuevo «guardando…»; si falla vuelve al anterior, queda en rojo y
  aparece la barra de error con *Reintentar / Descartar*. «✓ Guardado» solo cuando el servidor confirmó.
- **PostgreSQL es la fuente de verdad**: tras guardar, `onCommit` recarga y lo mostrado es lo que la base confirmó.
  Plan semanal → `PATCH /api/v1/work-items/cells` (`expectedVersion` por trabajo → `409 CONFLICT`; celda protegida →
  `403 PROTECTED`; motivo obligatorio en históricas/lote/VTO/realizadas → `operational_events`). Inventario/MP/ME →
  `/api/v1/inventory/cells` (auditoría en `inv_audit`).
- **Permisos**: `canEdit` (sector) + `protection(row)` por celda/columna (candado + motivo; la misma política que aplica el
  servidor, que revalida siempre). Columnas calculadas/solo lectura: `readOnlyReason`. Pegar/borrar/rellenar sobre
  protegidas **se omite y se avisa** («Celdas protegidas — NO se modifican»).
- Cola local de cambios fallidos (`queueKey`): sobrevive a recargas, reintenta al volver la conexión.
- Concurrencia: al enviar se usa la **última versión conocida** del registro (para encadenar ediciones propias). Si otro
  usuario cambió la celda y el usuario no recargó, el servidor devuelve `CONFLICT` (error visible, nada se pisa). Si una
  recarga ya trajo la versión ajena **antes** de confirmar, antes de PR 3 se sobrescribía en silencio; **PR 3 lo cierra**
  con el valor esperado por celda (ver §8).

## 4. Pérdida de foco, refresco y caracteres perdidos — antes de PR 1

| Problema | Estado previo | Causa |
|---|---|---|
| Caracteres iniciales perdidos al escribir sobre una celda | **No reproducido** (Chromium, `keyboard.type` rápido): el motor abre la edición y selecciona el texto antes del carácter | — |
| Recarga pisa/mueve la edición en curso | **Real**: si la recarga cambia la estructura (otro usuario borra/inserta una fila de arriba) la edición saltaba a otro registro y lo escrito se perdía (reproducido: `311` → `132`) | el motor identifica la celda activa por **posición**, no por id |
| Recarga con `columns` nuevas | Riesgo: `component` de columna era una función nueva por render → React desmontaba todas las celdas (y la edición) | componente inestable |
| Selección salta tras recargar con orden distinto | Sí (misma causa) | posición |
| Scroll salta durante guardados | Ya resuelto (`scroll-guard.ts`) | — |

## 5. Inventario vs. especificación y brechas

Leyenda: OK = ya existía · **PR1** = implementado en esta entrega · PRn = asignado.

| Requisito | Estado | PR |
|---|---|---|
| Clic selecciona (sin editar) | OK; el 2.º clic sobre la celda activa abría edición → ahora no (solo mouse; el dedo conserva «segundo toque edita») | PR1 |
| Escribir reemplaza sin perder caracteres | OK (test E2E lo fija) | PR1 (test) |
| Doble clic / F2 / Enter editan lo existente | Editaba pero **con todo seleccionado** (escribir reemplazaba) → ahora cursor al final | PR1 |
| Delete borra | OK | PR1 (test) |
| Backspace inicia edición vacía (Esc restaura) | Borraba sin editar → ahora abre edición vacía (rango: borra) | PR1 |
| Esc cancela · Enter confirma y baja · Tab/Shift+Tab | OK (Tab salta celdas protegidas; ahora también sin estar editando) | PR1 (test) |
| Shift+Enter sube | No existía (el motor inserta fila) → sube / confirma y sube | PR1 |
| Flechas navegan; en edición mueven el cursor | OK | PR1 (test) |
| Mantener foco/posición tras guardar o recarga | Parcial → la celda activa sigue al registro si la recarga lo mueve | PR1 |
| Una recarga no pisa la edición (ni al empezar a tipear durante el refresco) | **No** → guardia de edición (`edit-session.ts`) + celdas estables | PR1 |
| Selección: arrastre, Shift+clic, Shift+flechas, encabezados, fila, esquina, Ctrl+A, auto-scroll, resaltado, rangos sin editar | OK (motor); se agregan tests de mouse/teclado reales | PR1 (test) |
| Ctrl+flechas a bordes de bloque de datos | Saltaba a los extremos de la tabla → ahora como Sheets (`selection.ts`), con Shift extiende | PR1 |
| Selección táctil | `sheet-gestures.tsx` (modo planilla). Sin E2E táctil | verificar PR4 |
| Ctrl+C/X/V, TSV desde/hacia Sheets/Excel, tipos, pegar valores | **Implementado**: copiar con comillas (saltos de línea/tabs/comillas), cortar (= copiar + vaciar editables, sin eliminar registros), pegar TSV (`\r\n`, comillas), coerción por tipo de columna, un valor replica sobre el rango, mosaico, recorte; Ctrl+Shift+V = mismo pegado de solo valores | **PR2** |
| Borrar múltiples celdas | OK: una operación (lote); en tablas no-planilla pide revisar (> 1 borrado) | **PR2** (revisado) |
| Guardado agrupado transaccional | Una operación por acción (hasta 400 celdas/solicitud). Inventario/MP/ME: transaccional todo-o-nada. Plan semanal: validación y versiones todo-o-nada **antes** de escribir; persistencia por trabajo (ver §7) | **PR2** |
| Manija de relleno 4 direcciones, series, previsualización | **En todas las tablas editables**: 4 direcciones, vista previa del rango, series numéricas/fechas (día y mes)/texto con número/días y meses, patrones en ciclo; un número se copia (como Sheets), Ctrl al soltar invierte | **PR2** |
| IDs correlativos gestionados por servidor | Flag de columna `serverManaged` (celda protegida: no se escribe, pega, rellena, corta ni borra) + `noFill` para calculadas. Ninguna tabla actual lo necesita aún: se marca al conectar columnas con ID/correlativo | **PR2** (mecanismo) |
| Deshacer/rehacer | **Todas las tablas editables**: Ctrl/Cmd+Z, Ctrl+Y, Ctrl+Shift+Z y botones; una edición, un pegado, un relleno o un borrado de rango = UNA acción; se persiste por la misma ruta de lotes (sin pedidos por celda) y **nunca pisa lo que otra persona cambió** (§8) | **PR3** |
| Buscar / reemplazar | Ctrl+F / Ctrl+H (panel en la grilla), alcance tabla / columna / selección, resaltado, anterior/siguiente, vista previa del conteo, reemplazo masivo = un lote, respeta protegidas/solo lectura/calculadas | **PR3** |
| Menú contextual | Clic derecho y pulsación larga: copiar, cortar, pegar, borrar contenido, rellenar abajo/derecha (Ctrl+D / Ctrl+R), deshacer/rehacer, buscar; insertar/eliminar fila solo si la tabla declara `rowOps` / `rowDelete` | **PR3** |
| Redimensionar columnas, encabezados fijos, ordenar/filtrar | Todas las tablas: arrastrar el borde / doble clic para autoajustar (se recuerda por navegador), ▲▼ y filtro en el encabezado (vista; no cambia datos); encabezado fijo OK | **PR3** |
| Barra de fórmulas | Barra de contenido: valor completo de la celda activa, editable (Enter guarda, Esc cancela); solo lectura en celdas protegidas. **Fórmulas (`=SUMA…`): fuera de alcance** (la grilla no tiene motor de fórmulas) | **PR3** |
| Conflicto concurrente tras recarga | Valor esperado por celda en el cliente + `expectedVersion` del servidor (§8) | **PR3** |
| Extender a todas las tablas compatibles | `sheet` solo en 2 vistas; el resto de PR 3 ya vale en todas | PR4 |
| Validaciones/permisos no evadibles al pegar/arrastrar/borrar | OK: servidor revalida; protegidas se omiten | todas |

## 6. Qué cambió en PR 1

Módulos puros (con tests): `selection.ts` (Ctrl+flechas, esquina móvil), `keyboard.ts` (clasificación de teclas),
`edit-session.ts` (guardia de edición, reubicación de la celda activa). En `genus-grid.tsx`: manejador de teclado/mouse
en el documento (solo con celda activa de **esta** grilla y foco fuera de otros campos/diálogos), filas «sostenidas»
mientras se edita si la recarga cambia la estructura, componentes de celda estables, y la celda activa sigue al registro.
Props públicas sin cambios. E2E: `npm run test:e2e:grilla-sheets`.

Limitación conocida del motor (previa): dos clics muy seguidos (<~100 ms) en encabezado→número de fila a veces se
ignoran; a ritmo humano no ocurre. No se tocó.


## 7. Qué cambió en PR 2 (copiar, cortar, pegar, arrastrar, autocompletar)

Módulos puros con tests: `clipboard-tsv.ts` (parser/serializador TSV tipo Sheets/Excel; tabla HTML como respaldo),
`cell-coerce.ts` (coerción por tipo: números `1.234,5`/`1,234.5`/`12.5`, fechas `dd/mm/aaaa`/ISO/con hora, casillas),
`paste-plan.ts` (un valor sobre rango, mosaico, recorte), `batch-plan.ts` (de «escribir estos valores» a cambios por celda,
con protegidas informadas y calculadas omitidas) y `fill-series.ts` extendido (Sheets: un número se copia, dos o más
continúan la serie; fechas día a día o mes a mes; días/meses en ciclo; texto con número final; patrón en ciclo).
En `genus-grid.tsx`: un listener de `copy`/`cut`/`paste` en el documento (captura, antes del motor) y la manija de
relleno en **todas** las tablas editables (antes solo `sheet`). Copiar/cortar/pegar/rellenar/borrar un rango =
**una** operación de guardado (el lote se parte solo cada 400 celdas).

### Decisiones

- **Atomicidad.** Inventario/MP/ME ya guardan el lote en una transacción todo-o-nada (hasta 1000 celdas). Plan semanal
  (`PATCH /api/v1/work-items/cells`, ahora hasta **400** celdas): (1) valida TODO el lote antes de escribir (valores,
  permisos por celda, motivos); (2) **nuevo:** verifica las versiones de todos los trabajos antes de escribir, así que una
  versión vieja (409) no deja el lote a medias; (3) los campos de planificación de un mismo trabajo viajan en UNA llamada
  canónica (una versión y una auditoría por trabajo, no cinco transacciones por fila). Lo que no es transaccional entre
  trabajos distintos es la persistencia (una transacción por trabajo): ante una carrera entre la verificación y la
  escritura o un fallo de base, el resultado es **parcial con reporte por celda**: las confirmadas se limpian, las
  rechazadas quedan en rojo con «Reintentar / Descartar» y un detalle desplegable de las celdas rechazadas con su motivo.
  Una transacción única exigiría reescribir las funciones canónicas de planificación (fuera de alcance).
- **Columnas que no se pisan.** Protegidas por política (`protection`), solo lectura y `serverManaged` (ID/correlativo del
  servidor) se informan y no se tocan; las calculadas (`noFill`) se **omiten** al pegar, rellenar y cortar (con aviso).
  Suprimir sigue pudiendo vaciar una calculada (corrección persistente), como antes. El servidor revalida todo (403/409).
- **Confirmación.** Se conserva la revisión previa de las tablas no-planilla (más de 5 celdas, borrado múltiple, celdas
  protegidas, columnas sensibles); en modo `sheet` sigue guardando directo. Es una confirmación, no otra solicitud: el
  guardado es uno.
- **Pegado vacío.** Un portapapeles sin texto no borra nada (el navegador no distingue «vacío» de «no hay texto»); copiar
  y pegar celdas vacías **dentro de la grilla** sí funciona (se recuerda lo último copiado).
- **Pegar «solo valores».** La grilla solo maneja texto plano (sin formatos, fórmulas ni notas), así que Ctrl+V y
  Ctrl+Shift+V hacen lo mismo.
- **Saltos de línea dentro de una celda.** Se leen y se copian entre comillas como Sheets, pero una celda de la grilla es
  de una sola línea: al pegar se convierten en espacio.
- **Mover rangos por arrastre: queda FUERA.** Arrastrar el borde de una selección para mover celdas implica borrar el
  origen y escribir el destino en dos registros (con permisos, versiones y auditoría distintos) y no es atómico en
  Plan semanal; riesgo de pérdida de datos. Cortar + pegar cubre el caso con confirmación de cada paso.

### Pruebas y estado de las suites

- Unitarias nuevas: `clipboard-tsv`, `cell-coerce`, `paste-plan`, `batch-plan`, `fill-series` (Sheets), servicio de celdas de
  trabajos (lote, 400 celdas, todo-o-nada ante versión vieja) e integración Postgres (`produccion-edicion.db`).
- E2E nuevos: `test:e2e:grilla-sheets-pr2` (54 comprobaciones). PR 1 (`grilla-sheets`) sigue verde.
- Cambio de criterio que afecta a una prueba vieja: **un solo número se copia** (Sheets); antes se incrementaba (Excel). Se
  actualizaron 3 expectativas de `mp-excel-validate.mjs` (1 → 1,1,1,…; 100 → 100…; tablet 7 → 7,7,7,7). Con Ctrl al soltar
  o con el selector «Rellenar en orden numérico» se obtiene la serie.
- Ya fallaban en `main` (no son de esta área): `planillas-edicion-celda` (fila PL-R-1 no encontrada), `mp-planilla` (4:
  políticas del hotfix #192 — Producción edita MP, sin rechazo por versión vieja), `mp-filas-vacias` (8/18 en main),
  `deposito-excel` (idéntico en main), `mp-excel` («integridad»), `mp-stock-fill` (espera una confirmación conjunta que el
  hotfix #192 quitó: `INVENTORY_FILL_WITH_REASON` vacío) y `plan-semanal.e2e` 7, 8, 14, 15 (textos/políticas de motivo viejos).
- Hallazgo ajeno a PR 2: la campana de avisos (`NotificationBell`) vuelve a pedir `/api/v1/notifications` ≈ 50 veces por
  segundo en cualquier pantalla (también en `main`); las pruebas nuevas la responden vacía para no saturar el servidor.

### Brechas que siguen (PR 3 / PR 4)

Deshacer/rehacer persistente y seguro frente a cambios ajenos (también de pegados y rellenos), buscar con Ctrl+F/H, menú
contextual, barra de fórmulas, redimensionar/ordenar/filtrar en todas las tablas, valor esperado por celda para el
conflicto tras recarga (PR 3); `sheet` en más tablas y relleno con motivo en columnas de stock (PR 4). Las series con
patrón entre columnas de tipos mezclados se tratan como texto (copia en ciclo).

E2E: `npm run test:e2e:grilla-sheets-pr2` (portapapeles real de Chromium, mouse real en la manija, conteo de solicitudes,
protegidas, 403 directo, 409, pegado masivo 50×6, persistencia en Postgres tras recargar).


## 8. Qué cambió en PR 3 (deshacer/rehacer, buscar y reemplazar, menú contextual, columnas)

Módulos puros con tests: `cell-conflict.ts` (valor esperado por celda), `find-replace.ts`, `fill-edge.ts` (Ctrl+D / Ctrl+R),
`grid-view.ts` (orden y filtro), `column-width.ts`. Todo vive en `genus-grid.tsx` y vale para las ~25 tablas; **no hay
cambios de servidor ni de esquema** y **no se agregó ninguna dependencia** (todo con React + el motor MIT ya presente).

### Deshacer / rehacer y valor esperado

- Cada guardado confirmado deja su inverso en una pila (50 acciones, solo en memoria de la pestaña: al recargar se vacía,
  pero lo ya guardado/deshecho queda en Postgres). Un pegado, relleno, reemplazo o borrado de rango es **un** elemento.
  Deshacer/rehacer viaja por `onCommit` → las mismas rutas de lote (`/work-items/cells`, `/inventory/cells`), así que
  conserva permisos, validaciones, motivo, versiones y auditoría (`operational_events` / `inv_audit`).
- **Valor esperado por celda.** Antes de enviar cualquier cambio se compara el valor que el usuario VIO (`oldValue`; para
  deshacer, lo que la hoja mostraba tras guardar) con lo que la hoja tiene **ahora**: si otra persona la cambió y la lista ya
  lo trae, la celda no se envía. En una edición normal queda en rojo con «Conflicto (409): … ahora dice «X». No se pisó»
  (Reintentar sigue sin pisar: vuelve a comparar). En deshacer/rehacer la celda se **omite y se informa** en el aviso, y el
  resto se revierte. Un cambio ajeno en OTRA celda de la misma fila no es conflicto.
- Si el cambio ajeno todavía no se cargó, lo frena el servidor: `expectedVersion` por trabajo → `409 CONFLICT` (todo-o-nada
  por lote en Plan semanal) y la barra roja lo muestra; nada se pisa.
- El valor esperado del deshacer es el que la hoja muestra tras guardar (el servidor puede normalizar «12.5» → «12,5»).
- Atajos con celda activa de esta grilla y foco fuera de otros campos (Ctrl+Z en una celda en edición o en un campo conserva su
  deshacer de texto nativo).

### Buscar y reemplazar

Ctrl+F / Ctrl+H (o el botón) abren un panel dentro de la grilla. **Solo se captura si hay una celda activa de esa grilla (o el
foco está en su panel)**: con el foco en otro campo o fuera de la grilla el navegador conserva Ctrl+F. Alcance: toda la tabla,
una columna o la selección; mayúsculas y celda completa; contador «n de total», siguiente/anterior (Enter / Shift+Enter),
resaltado de todas las coincidencias y de la actual, vista previa («se reemplazarían N celdas en M filas»), confirmación si
N > 1 y **un solo lote** con Deshacer. Protegidas, solo lectura y gestionadas por el servidor no se tocan y se cuentan en la vista
previa; las columnas calculadas (`noFill`) tampoco. Esc cierra y deja la celda activa sobre la coincidencia.

### Menú contextual

Clic derecho (o pulsación larga con el dedo: 650 ms sin mover, y el evento `contextmenu` de Android). Copiar, cortar, pegar (pide
permiso de portapapeles al navegador), borrar contenido (nunca elimina registros), rellenar abajo / a la derecha, deshacer, rehacer,
buscar. **Insertar y eliminar filas aparecen solo en modo planilla y solo si la tabla declara `rowOps` / `rowDelete`**
(operaciones ya autorizadas, con sus propias reglas y su Deshacer). Rellenar abajo/derecha copia la primera fila/columna del
rango (o la celda de arriba/izquierda si es una sola) y pasa por el mismo lote.

### Columnas, vista y barra de contenido

- Ancho: arrastrar el borde del encabezado o doble clic (autoajuste al texto más ancho); se guarda en `localStorage` por tabla
  (`genus-grid-widths:<testId>`); «Restablecer anchos».
- Orden (▲▼) y filtro por columna en el encabezado de **todas** las tablas: es una vista (no cambia ni reordena datos). Con una
  vista activa, insertar/mover filas se desactiva (el orden visible no es el de la hoja) y hay «Quitar orden / filtros». En modo
  planilla ya existía `SheetViewBar` a nivel de pantalla; ambos conviven (el de la grilla se aplica encima).
- Encabezado fijo: ya existía (el motor lo mantiene al desplazar).
- Barra de contenido: muestra el valor completo de la última celda activa y permite editarlo con el mismo flujo de guardado
  (validación, motivo, vista previa, deshacer); el valor esperado es el que mostraba al empezar a escribir.

### Pruebas

Unitarias: `cell-conflict`, `find-replace`, `fill-edge`, `grid-view`, `column-width`. E2E Chromium
`npm run test:e2e:grilla-sheets-pr3` (54 comprobaciones; teclado/mouse/portapapeles reales, Postgres descartable): deshacer un pegado masivo
persistido tras recargar, rehacer, deshacer con cambio ajeno (no cargado → 409; ya cargado → se omite esa celda), conflicto en
edición normal, buscar/reemplazar con protegidas, menú contextual, ancho/orden/filtro, barra de contenido.

Regresión: `grilla-sheets` 50/50 y `grilla-sheets-pr2` 54/54. `mp-planilla-vista` queda 27/29 igual que en la base (falla «Tipo» de
Ingresos, previo a este PR). Dos pruebas viejas leían el contador de buscar («N celdas en M filas»): el texto nuevo lo conserva
(«1 de 12 · 12 celdas en 12 filas»). Hallazgo de integración con el motor: mide las columnas una sola vez por id, así que un ancho
nuevo se aplica al soltar el borde (guía mientras se arrastra) volviendo a montar la tabla y restaurando scroll y celda activa.

### Límites y brechas para PR 4

- La pila de deshacer vive en la pestaña (no sobrevive a recargar ni se comparte). Una acción de modo planilla que mezcla celdas
  «normales» y celdas con motivo (stock) se guarda en dos lotes y se deshace en dos pasos.
- Pulsación larga táctil implementada pero **sin E2E táctil** (no hay dispositivo real); verificar en PR 4 junto con la barra táctil.
- Ancho recordado por navegador (no por usuario/servidor). Sin fórmulas ni formatos de celda.
- PR 4: `sheet` en el resto de las tablas compatibles empezando por Producción / Plan semanal, relleno con motivo en stock,
  validar el menú y el panel de búsqueda en tablet/teléfono, y unificar `SheetViewBar` con el orden/filtro de encabezado.


## 9. Qué cambió en PR 4 (extensión a todas las tablas compatibles, táctil, vista unificada, estabilidad)

Sin cambios de servidor ni de esquema; sin dependencias nuevas. Todo por props/flags del componente compartido (`OperationalTable` /
`ExcelOrList` / `GenusGrid`), sin soluciones por tabla.

### 9.1 Inventario pantalla por pantalla

`sheet` = modo planilla (relleno, deshacer, barras gruesas, barra de vista, guardado directo; lo sensible pide UNA confirmación).
Flags: `continuous` (OperationalTable / ExcelOrList → `sheet` + alto de ventana), `confirmSensitive` (columnas `sensitive`
confirman una vez por acción).

| Pantalla | Estado | Detalle |
|---|---|---|
| Producción → **Plan semanal** (detalle del día) | **Migrada a `sheet`** (+ `confirmSensitive`) | `ExcelOrList continuous` |
| Producción → **Elaboración / Envasados** | **Migrada** (+ `confirmSensitive`) | `OperationalTable continuous` |
| Tabla de avance por sector (`work-item-progress-table`) | **Migrada** (+ `confirmSensitive`) | `ExcelOrList continuous` |
| Producción → **Pedidos** (`GenusGrid`) | **Migrada** (+ `confirmSensitive`: OP / N° OC) | `sheet` directo |
| Depósito → **Graneles** | **Migrada** (+ `confirmSensitive`) | `ExcelOrList continuous` |
| **Métricas** | **Migrada** | `ExcelOrList continuous` |
| Entregas Producción · MP (hub, stock, ingresos, compras) · ME (ingresos, salidas, inventario) | Ya en `sheet` | PR anteriores |
| MP → Control semanal (líneas) | Compatible (PR1-3); **no `sheet`** | tabla corta embebida en un panel con vista previa de faltantes: un marco de alto de ventana la desproporcionaría |
| Asignación de lotes (`GenusGrid`) | Compatible (PR1-3); **no `sheet`** | varias grillas por página (grupos) y filas con sincronización de Google; el modo planilla (marco de ventana, guardado directo) no aplica |
| Codificado · Remitos · Libro mayor MP · Stock MP (vista) · Pedidos nativos · ME avisos · Historial · Entregados · Fórmulas · Producción → Listos | Compatible, **solo lectura** | sin columnas `edit`: copiar, buscar, ordenar, filtrar y ancho ya valen; el modo planilla es de edición |
| Semanas (calendario) | **No compatible** | celdas combinadas (el motor no las admite); su tabla ENTREGAS / C-DÍA y «Ver como lista» sí usan `GenusGrid` |

**`serverManaged`.** Se revisaron las columnas editables de todas las tablas: ninguna asigna el servidor (los ID / correlativos —N° de
OE, remito, OP generado, N° de ingreso— son columnas **sin** `edit`, ya protegidas como solo lectura). El flag
`edit.serverManaged` queda disponible y se usará al exponer una columna correlativa editable; no hay columna que marcar hoy.

### 9.2 Una acción mixta = un guardado = un Deshacer

Antes (modo planilla): las celdas normales se guardaban directo y las que pedían motivo / existencias iban a una segunda confirmación
(dos lotes, dos pasos de Deshacer). Ahora `sheet-action.ts` (`planSheetAction`, puro, con tests) decide: si TODO es normal se guarda
directo; si **alguna** celda exige confirmación (motivo, relleno de existencias reales o columna `sensitive` con `confirmSensitive`) la
acción ENTERA se confirma **una vez** y viaja en **un** lote (`recordUndo` = una entrada de la pila). El motivo escrito solo lleva las
celdas que lo piden; las de relleno de stock llevan el motivo automático; el resto va sin motivo. Un cambio inválido sigue sin
guardarse y se informa. Cubierto por unit (`sheet-action.test.ts`) y E2E (`D4-D6`: celda sensible + normales = 1 confirmación,
1 PATCH de 4 celdas, 1 Deshacer de 4 celdas). **No verificado por E2E**: el camino con motivo de stock (`mp-stock-fill` ya fallaba
antes: el hotfix #192 dejó vacío `INVENTORY_FILL_WITH_REASON`, así que hoy el relleno ni siquiera pide la confirmación conjunta).

### 9.3 Vista unificada

`SheetViewBar` y el encabezado de la grilla compartían la idea pero no el estado (dos filtros apilados, dos anchos). Ahora la grilla
acepta `view` / `onViewChange` / `widths` / `onWidthsChange` (controlados) y `ExcelView` los conecta a las preferencias de la barra
(`sortKey/sortDir/filters/widths`, por usuario y tabla): el filtro / orden / ancho del **encabezado** y los de la **barra** son los
mismos; «Restablecer vista» limpia ambos; «Quitar orden / filtros» de la grilla también; «Mostrando N de M» sale de ese estado y la
vista se recuerda al recargar. Una sola regla de comparación (sin tildes ni mayúsculas). Exportar usa lo que se ve.

### 9.4 Táctil (emulación Chromium: `hasTouch`, `isMobile`, CDP `Input.dispatchTouchEvent`)

E2E en tablet 820×1180 y teléfono 390×844: un toque selecciona, el segundo edita, mantener+arrastrar selecciona un rango, manija de
relleno con el dedo (tablet), pulsación larga = menú, panel de buscar sin desbordar, sin scroll horizontal de la página. Se
corrigió lo que falló:
- **Menú contextual** salía fuera de la pantalla (un ancestro con transform rompe `position: fixed`; en táctil mide 424 px): ahora se
  dibuja en `<body>` y se acomoda por su tamaño real.
- **Saltos de layout durante un gesto**: la línea «N filas × M columnas seleccionadas» y las opciones de relleno aparecían/desaparecían
  y corrían la hoja bajo el dedo/mouse (relleno y selección con exceso de filas). Ahora reservan su lugar.
- **Hoja bajo el calendario** (Plan semanal): el ajuste «que se vea la barra sin bajar la página» la achicaba a 240 px; ahora una hoja
  que empieza bajo el primer pantallazo conserva un alto útil (casi el de la ventana).

### 9.5 Estabilidad

- **Campana de avisos** (`NotificationBell`): pedía `/api/v1/notifications` ≈ 50 veces por segundo. Causa: `session` era un objeto
  nuevo en cada render → `pullServer` cambiaba siempre → el efecto de sondeo se reiniciaba y cada respuesta re-renderizaba. Arreglo
  seguro (`useMemo` por `email`/`sectorId`); está en el shell del OS, **no** en el Portal de Clientes (no se tocó). E2E `D2`: 0 pedidos en 4 s.
- E2E viejos: ver §9.6.

### 9.6 Pruebas

Unit: `sheet-action`, `grid-view` (tildes). E2E `npm run test:e2e:grilla-sheets-pr4` (39 comprobaciones, incluye táctil emulado y Plan
semanal migrado). Regresión final: `grilla-sheets` 50/50, `-pr2` 53/53, `-pr3` 54/54, `-pr4` 39/39 (los `pr2` y `pr4` tienen alguna intermitencia de
sincronización de la propia prueba —clic justo durante un repintado, arrastre cerca del borde—, por eso el clic se verifica y se
reintenta). Suites que ya fallaban en `main`, sin empeorar: `planillas-estabilidad` 101/105 (idéntico a `main`: Ingresos ME clic y 3 de
Inventario ME), `mp-planilla` 21/25 y `planillas-edicion-celda` 85/87 (políticas del hotfix #192: 409/403), `plan-semanal.e2e` 4 fallos
(7, 8, 14, 15, como en `main`; el 9 se actualizó), `mp-stock-fill` 0/1 (igual que `main`). Expectativas actualizadas por el cambio a modo planilla de Plan semanal (criterio ya
decidido: «como Sheets, se guarda directo»): en `pr2` P3a (lo válido se guarda y lo inválido se informa en vez de cancelar todo),
PR1 / M1 (celdas protegidas y confirmación única por columna sensible en el aviso en vez de un diálogo propio); los E2E `pr2` / `pr3`
usan un viewport de 800 px de alto (marco de hoja equivalente al de antes) y el clic de la prueba se reintenta si cae durante un
repintado. Nada cambió sobre «un número se copia» / Ctrl o selector da serie.

### 9.7 Brechas restantes

Táctil real en dispositivos físicos (teclado virtual, zoom, Safari iOS) sin verificar; Cmd/IME; la pila de Deshacer sigue en la
pestaña; ancho y vista recordados por navegador; sin fórmulas ni formatos; en teléfono la hoja de Plan semanal deja poco espacio de
datos (columna «Línea» fija ancha) y la manija de relleno sobre Observaciones solo se probó en tablet.
