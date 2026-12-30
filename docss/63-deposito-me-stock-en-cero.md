# Depósito ME — materiales en stock 0 (diciembre 2026)

## Causa raíz (dos, independientes)

1. **Filas en blanco marcadas por el reinicio (#320).** El reinicio marcó `preReinicio` en **todos** los registros, también en las filas vacías del final de la planilla. Lo que se escribe después en ellas crea el material, pero el cálculo de stock las ignora: aparece en 0.
2. **Cantidad sin bultos.** En Ingresos ME el total era `bultos × cantidad`; sin «Bultos» quedaba vacío y sumaba 0.

Además, dos defectos relacionados: editar un ingreso o egreso histórico desde el formulario podía quitarle la marca y volver a sumarlo; y un ajuste manual escrito sobre un número viejo pisaba en silencio un ingreso que hubiera entrado mientras tanto (ahora se avisa solo en ese caso; entre ajustes manuales sigue ganando el último).

## Diagnóstico de producción (solo lectura, 30/12/2026 ≈12:30 UTC)

| Código | Stock mostrado | Stock según los ingresos |
|---|---:|---:|
| 131 | 0 | 1.680 |
| 132 | 0 | 1.680 |
| 133 | 0 | 1.680 |
| 134 | 0 | 1.680 |
| 168 | 0 | 379 |
| 169 | 0 | 100 |
| 170 | 0 | 1.000 |
| 208 | 0 | 3.750 |
| 209 | 0 | 1.198 |
| 210 | 0 | 4.000 |
| 211 | 0 | 948 |

- **146-ME-GO-0410** (revisar): se reutilizó una fila anterior al reinicio (tenía 2 × 1.550) cambiándole el código. No se repara solo.
- El 29/12 entre 14:36 y 14:49 UTC un usuario de Depósito archivó 1.021 materiales (incluidos los de las importaciones de Excel). No se modificó; confirmar que fue intencional.
- No se encontraron ingresos sin total, duplicados ni saldos negativos entre los vigentes.

Las cantidades pueden cambiar mientras se siga cargando: el sistema recalcula el diagnóstico en el momento.

## Recuperación

**Estado al fusionar: modo SOLO DIAGNÓSTICO.** La recuperación está apagada por defecto: `POST` devuelve 403 y la pantalla muestra «Modo diagnóstico». Se habilita únicamente cuando Dirección lo autorice, configurando `GENUS_ME_REPARACION_HABILITADA=1` y redeplegando. Hasta entonces no se modifica ninguna existencia de producción (las 18.095 unidades siguen igual).

**Excluido siempre:** `146-ME-GO-0410` (código en `ME_REPARACION_EXCLUIDOS`): figura en «revisar» y nunca se repara, aunque se pida. La recuperación del 168 (y cualquier otro código) conserva sus movimientos originales: no crea ni borra ingresos, egresos ni ajustes; solo quita la marca de historial de la fila existente.

No hay que volver a cargar los ingresos (se sumarían dos veces) ni ejecutar otra vez el reinicio.

1. Un usuario administrador (`GENUS_SUPERADMIN_EMAIL`) entra a **Ubicaciones** (o Inventario ME si su sector la tiene).
2. En el aviso amarillo, **Ver detalle**: código, stock hoy, stock correcto.
3. Marcar «Revisé las cantidades y autorizo recuperarlas» y **Recuperar**.

La reparación quita la marca solo de las filas demostrablemente vacías al reinicio (reconstruidas con la auditoría), no crea movimientos, se puede repetir sin efecto y deja `reparacion_stock` en la auditoría. Queda en «revisar» (sin reparar) un código con ajustes manuales que pudieron compensar el ingreso, con el mismo ingreso vuelto a cargar, o con dos registros idénticos sin impacto.

API equivalente: `GET /api/v1/inventory/me-integridad-auditoria?vista=aviso` y `POST` con `{"confirmar":"REPARAR","codigos":[...]}`.

## Pruebas

- `src/integration/me-ingreso-en-cero.db.integration.test.ts` (PostgreSQL).
- `bash scripts/e2e/run-me-circuito-local.sh` (navegador, 13 pasos, mapa, tablet, aviso y recuperación).

## Límites

- El mapa no reparte solo un ingreso nuevo entre posiciones: nunca ubica más que el stock, pero puede quedar menos ubicado que disponible.
- El aviso es en pantalla; no envía notificación push ni correo.
