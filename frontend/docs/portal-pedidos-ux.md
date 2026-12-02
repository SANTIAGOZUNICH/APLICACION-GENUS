# Portal Genus — organización de pedidos (UX)

Solo presentación: **no cambia** reglas de estados, cantidades, entregas parciales ni cierres con merma. Todo se lee de `lib/portal/overview.ts`.

## Pestañas
- **En proceso**: todo pedido cuyo estado central no es ENTREGADO (incluye entregas parciales y «Listo para entregar» con unidades para retirar; p. ej. un pedido con 2.360 u. disponibles sigue acá).
- **Entregados**: estado central ENTREGADO (incluye cierres con merma). La clasificación se recalcula sola en cada refresco (poll/ETag).
- **Archivados**: entregados que el cliente archivó. Un pedido archivado que vuelve a no estar entregado (reapertura) reaparece en «En proceso».
- Los contadores respetan los filtros activos.

## Archivado (migración 0105, aditiva)
- Tabla `portal_archived_orders (client_id, order_id, archived_at, archived_by)`, PK `(client_id, order_id)`; `order_id` es el id opaco del pedido para ese cliente.
- `POST /entregas/api/archive {orderId, archived}`: el cliente sale **siempre de la sesión**; archivar exige un pedido propio y ENTREGADO (404/409 si no); idempotente; desarchivar siempre permitido. Sin avisos, sin push, sin tocar GENUS OS/stock.
- La firma de datos (`portalDataSignature`) incluye la tabla: otros dispositivos ven el cambio en su próximo poll. Demo: no se puede archivar.

## Tarjetas, filtros, resumen
- Flecha por tarjeta (transición CSS, sin dibujos ni animaciones cuando está minimizada), «Expandir/Minimizar todos». Preferencias de orden y vista en `localStorage` (`gp-prefs:v1:<cliente>`).
- Filtros combinables (puros, `orders-view.ts`): búsqueda por pedido/producto, fechas (pedido o entrega; «entrega» = fecha de entrega o de la última entrega; sin fecha no entra), 7/30/90 días, mín./máx. de unidades solicitadas, estado; orden por fecha, cantidad o prioridad de retiro (lo que espera hace más tiempo primero).
- Resumen superior sobre **todos** los pedidos (sin filtros): en proceso, listos para retirar, unidades disponibles (por unidad) y entregados.
- Paginación progresiva de 20 en 20; exportación a Excel (una fila por producto, con filtros, carga `xlsx` bajo demanda); deslizar hacia abajo para actualizar; indicador de última sincronización.

## Pruebas
`orders-view.test.ts` (lógica), `portal-archivados.db.integration.test.ts` (Postgres, en CI), E2E `portal-validate.mjs` (pestañas, archivado persistente, plegado, filtros, exportación).
