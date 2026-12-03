# Portal de Clientes — fecha de corte (05/11/2026 inclusive)

El Portal muestra **únicamente pedidos cuya fecha original (`production_pedidos.fecha`) es igual o posterior al corte**. Un pedido sin fecha, o un trabajo manual sin pedido, no tiene fecha que lo respalde y no se muestra.

- **Configuración centralizada:** `src/lib/portal/cutoff.ts` (`PORTAL_CUTOFF_DEFAULT = 2026-11-05`; se cambia con la variable `PORTAL_CUTOFF_DATE=YYYY-MM-DD` en Vercel, sin tocar código; un valor inválido vuelve al por defecto; `off` solo para entornos de prueba descartables).
- **Un único punto en backend:** `loadPortalOverview` (`data-service.ts`) aplica `applyPortalCutoff` a los hechos cargados. De ahí salen la web, la PWA (misma API/SW), pestañas (En proceso / Entregados / Archivados), historial, buscador, resumen, exportación a Excel, archivado, confirmación de recepción, el detector de avisos push y la generación de avisos del Portal. Lo anterior al corte nunca entra: no hay filtros por pedido ni OP.
- **La fecha del pedido es la única que cuenta:** una entrega, parcial, cierre o regularización posteriores al corte NO hacen reaparecer un pedido anterior (se descartan junto con el pedido).
- **Notificaciones:** el historial de avisos del Portal y de push (solo la vista) omite los de pedidos ocultos; no se borra nada y no se emiten avisos retroactivos (ocultar no genera transiciones; el estado ya notificado nunca baja).
- **No toca:** ningún registro (nada se elimina, anula ni modifica), stock, OE/OA, lotes, Calidad ni entregas, ni las vistas internas de PEDIDOS de los sectores.
- Ejemplos: PIELLE OP 26422 (15/10/2026) → no visible, aunque tenga entregas de diciembre; OP 26589 (01/12/2026) → visible; pedido del 04/11 → no; del 05/11 → sí.
