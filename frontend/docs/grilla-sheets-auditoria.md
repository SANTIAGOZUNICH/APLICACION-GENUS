# Grilla «como Google Sheets» — auditoría (PR 1 y PR 2 de 4)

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
  recarga ya trajo la versión ajena **antes** de confirmar, hoy se sobrescribe en silencio → brecha PR 3.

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
| Deshacer/rehacer | Solo `sheet`, local y re-guardando el valor viejo (**puede revertir cambios ajenos**); no cubre pegados/arrastres de forma persistente | PR3 |
| Buscar / reemplazar | Existe un panel (solo celdas editables) sin Ctrl+F/Ctrl+H | PR3 |
| Menú contextual | Deshabilitado (`disableContextMenu`) | PR3 |
| Redimensionar columnas, encabezados fijos, ordenar/filtrar | `sheet` + `SheetViewBar` (ancho/orden/filtro); encabezado fijo OK | PR3 |
| Barra de fórmulas | No | PR3 |
| Conflicto concurrente tras recarga | Ver §3 (usar valor esperado por celda) | PR3 |
| Extender a todas las tablas compatibles | `sheet` solo en 2 vistas | PR4 |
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
