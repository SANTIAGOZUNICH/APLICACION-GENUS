/**
 * Desplazamiento para números de OA de prueba. Al azar se repetían de vez en cuando («Esta OA ya tiene un trabajo asignado»)
 * y el job de integración fallaba sin cambios en el código: arranque al azar y después correlativo, nunca repite en una corrida.
 */
const start = Math.floor(Math.random() * 90_000);
let seq = 0;
export const uniqueOaOffset = (): number => (start + seq++) % 99_999;
