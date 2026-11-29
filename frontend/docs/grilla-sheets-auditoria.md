# Grilla «como Google Sheets» — auditoría (PR 1 de 4)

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
| Ctrl+C/X/V, TSV desde/hacia Sheets/Excel, tipos, pegar valores | Copiar/pegar TSV OK; **cortar no existe**; tipos básicos (número/fecha) por columna | PR2 |
| Borrar múltiples celdas | OK (sheet: directo; resto: preview) | PR2 (revisar) |
| Guardado agrupado transaccional | Por lotes por fila, **no transaccional** entre filas | PR2 |
| Manija de relleno 4 direcciones, series, previsualización | Existe solo en `sheet` (series, 4 direcciones, chip); falta en tablas no-sheet | PR2 |
| IDs correlativos gestionados por servidor | No | PR2 |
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
