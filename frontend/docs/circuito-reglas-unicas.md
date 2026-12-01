# Reglas de dominio únicas del circuito (Bloque A)

Fuente: `src/lib/circuito/rules.ts` (puro, sin DB). Una implementación por regla de negocio; las usan el derivado del Portal
(`portal/stage-rules`, `portal/quantities`), el cierre persistido (`planning/circuit/delivery-core`), la cantidad objetivo de la entrega
(`planning/circuit/delivery-math`), el calendario de Entregas (`entregas/rules`), Facturación (`billing/billing-state`, solo la aritmética
del «pendiente») y el drawer del trabajo (solo importa `remaining`).

## Qué se unificó

| Regla | Función única | Quiénes la usan ahora |
|---|---|---|
| Tránsito Envasado→Codificado (D2) | `isTransit` | `stage-rules` (re-export), `closePedidoIfAllDelivered` |
| Stub de planificación de Codificado (D3) | `isPlanningStub` | ídem |
| Cantidad objetivo de un trabajo (D4) | `workTarget(input, reader)` | `stage-rules.workTarget` (lector es-AR), `delivery-math.resolveDeliveryTarget` (lector por unidad) |
| Parser de cantidades (D5) | `parseQuantity` (es-AR) y `parseQuantityByUnit` | `entregas/rules`, `stage-rules`, `data-service` / `delivery-math`, billing, etc. (re-exports) |
| «Todo entregado por el último sector» (D1) | `closureState` (+ `isDeliveredComplete`) | `deriveProductStage` **y** `closePedidoIfAllDelivered` |
| Entregas finales sin duplicados (D9) | `finalDeliveries`, `duplicateFinalDeliveries` | `quantities.finalDeliveriesOf`; la alerta R05a la emite el Bloque B con `duplicateFinalDeliveries` |
| Pendiente / disponible (D6, D10) | `remaining`, `availableToPickUp`, `overDelivered` | `quantities`, `entregas/rules.itemQuantities`, `billing-state.computeBalances`, `work-item-drawer` |

## Tabla antes / después (cada diferencia real)

| Caso | Antes | Después | Definición elegida / por qué |
|---|---|---|---|
| **D1** pedido con un trabajo final en estado `entregado` pero con entregas que no cubren su objetivo (p. ej. 40 de 100) | `closePedidoIfAllDelivered` persistía `LISTO_PARA_ENTREGAR` (miraba solo el estado); el derivado decía ENVASADO | No cierra: igual que el derivado | La del derivado (validada #278-#285): LISTO = entregó la cantidad. Evita el LISTO persistido falso (26492). |
| **D1** trabajo `entregado` sin ninguna línea de entrega (importado/legacy) | Cerraba el pedido | No cierra | Sin entrega registrada no hay prueba (regla del derivado). Con regularización de producción (0103) sí cierra, como el derivado. |
| **D1** deja de cerrar solo con la entrega: una entrega con menos que el objetivo (excedente al revés) | — | — | Sin cambio: `complete` de `planDeliveryStep` ya exige cubrir el objetivo. |
| **D2** padre de Envasado en `entregado` con hijo de Codificado | delivery-core: NO tránsito (solo `completo`) → lo contaba como final | Tránsito (`completo` o `entregado`) | Portal. Cierre y derivado coinciden. |
| **D2** padre = «hijo» detectado por `parentWorkItemId` entre hermanas | igual | igual (`hasCodificadoChild` = hijo vivo de sector CODIFICADO con padre) | Mismo origen que el Portal. |
| **D3** stub de Codificado | delivery-core: `!via && !parentWorkItemId`, receptor = `via \|\| parentWorkItemId`, ignoraba entregas y `sent_to_codificado_at` | `!via && sentToCodificadoAt==null`, `pendiente`, sin avance, **sin entregas**; receptor = `via \|\| sentToCodificadoAt` | Portal. Un Codificado con `parentWorkItemId` pero sin `via`/`sent_to_codificado_at` ya no se considera receptor (los traspasos reales setean `via=true` y `sent_to_codificado_at`). |
| **D4** `finalizado (finishedQty) > total declarado (packagingTotalUnits)`, sin entregables | Portal: objetivo = declarado (1.200); entrega: objetivo = mayor (1.235) | Ambos: mayor (1.235) | La de la entrega (lo físicamente entregable). Antes el Portal podía dar LISTO con 35 u sin entregar o `allFinalDelivered` falso. Los demás órdenes (entregables → declarado → finalizado → planificada; en curso: planificada primero) no cambian. |
| **D5** `"5.000"` en unidad no entera (kg) | Portal/Entregas: 5000; circuito de entregas: 5 | **Sin cambio** (dos lectores explícitos) | Coinciden para unidades enteras. La diferencia solo afecta kg con punto de miles; no se puede decidir sin saber cómo se tipea en planta. Queda como `parseQuantity` (es-AR, sin unidad) vs `parseQuantityByUnit`. Pendiente de decisión humana (ver abajo). |
| **D6** «pendiente» | cuatro fórmulas `Math.max(0, a - b)` sueltas | `remaining(a, b)` en todas | Solo se unifica la aritmética; **las semánticas siguen distintas a propósito** (Portal: solicitado − producido; Entregas: planificado − entregado; Facturación: pedido − entregado). Salidas idénticas (test de caracterización). |
| **D9** dos líneas ACTIVAS del mismo trabajo, mismo instante y misma cantidad, claves distintas | Se sumaban dos veces (producido inflado) | Se cuenta una; `duplicateFinalDeliveries` las informa (R05a) | Dedupe por (trabajo, instante, cantidad), antes solo para renglones sin cantidad. Misma cantidad con instantes distintos sigue sumando. |
| **D10** `entregado al cliente > producido` | `availableToPickUp` lo oculta (max 0) | Igual (sin cambio visible) + `overDelivered` exportado | El detector (Bloque B) usa `overDelivered`; no se cambia lo que ve el cliente. |

| **D1** entrega SINCRONIZADA (misma OA en varios días, `[sync-from:…]`, sin entrega física propia) | Las apariciones sincronizadas cerraban por estado | Se cargan **sin cantidad propia** al decidir el cierre persistido: siguen contando como entregadas | Preserva el comportamiento de `delivery-group-sync` (descubierto por la suite DB). **Hallazgo (D13, sin cambiar):** el Portal (`loadFacts`) sí suma la cantidad planificada de esos registros históricos sincronizados y compara contra el objetivo del trabajo (que puede ser el `packaging_total_units` compartido): con ese dato el derivado puede decir ENVASADO mientras el cierre persistido dice LISTO. Decisión pendiente (no se toca `data-service`). |

## No cambiado (decisión humana pendiente)

- **D7** (Facturación vs Portal «Listo»): `billing-service`/`billing-notification-builder` sin tocar; «entregado» sigue siendo la línea entre sectores.
  `billing-state` solo cambia la forma de calcular el máximo con 0 (salida idéntica). El `produced` de `billing-service` (primer valor positivo
  de entregables → declarado → finalizado) NO se unificó con `workTarget` porque cambiaría un valor mostrado; queda como cuarta variante de D4.
- **D12** (LISTO con fabricación pendiente): `deriveProductStage` no se modificó en esa parte.
- **D5 en kg**: ver tabla.
- `reopenPedidoIfNotAllDelivered` (inversa) sigue basada en el estado de los trabajos: solo corre si el último evento fue el cierre automático.

## Pruebas

- `src/lib/circuito/caracterizacion-reglas.test.ts`: congela el comportamiento previo (26492, 26422, 26396, 26295, 26589, lotes, parciales, tránsito, Rehacer, regularización, excedente); los dos casos «CAMBIO JUSTIFICADO» (D4, D9) son las únicas expectativas que cambiaron.
- `src/lib/circuito/rules.test.ts`: unit de cada regla + paridad (`closureState` ≡ `deriveProductStage`; `workTarget` ≡ `resolveDeliveryTarget`) + idempotencia del dedupe.
- `delivery-core.pedido-lock.test.ts`: caso D1 (entrega parcial no cierra).
