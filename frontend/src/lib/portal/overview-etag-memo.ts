/**
 * Atajo de 304 del seguimiento del Portal (PURO, sin E/S): evita recalcular el overview completo (~14 consultas) cuando NADA cambió.
 *
 * Idea: el ETag sigue siendo el hash del CONTENIDO que ve el cliente (no cambia lo que se responde). Además, por instancia, se
 * recuerda para cada cliente `{ETag, firma de datos, día}` de la última respuesta completa. Si llega `If-None-Match` igual a ese ETag y
 * la firma barata de los datos (una sola consulta compartida entre todos los clientes) sigue igual, se responde 304 sin calcular nada.
 * Red de seguridad: pasado `maxAgeMs` (o al cambiar de día calendario, del que depende el cálculo de días hábiles) se recalcula igual,
 * así cualquier cambio que la firma no vea se autocorrige en segundos. Ante la duda (sin firma, otro ETag) se calcula todo.
 */
export type EtagMemoEntry = { etag: string; signature: string; day: string; at: number };

export const ETAG_MEMO_MAX_AGE_MS = 30_000;
const MAX_ENTRIES = 500;

export class OverviewEtagMemo {
  private readonly map = new Map<string, EtagMemoEntry>();
  constructor(private readonly maxAgeMs = ETAG_MEMO_MAX_AGE_MS) {}

  /** ¿Se puede responder 304 sin calcular? Solo si el cliente ya tiene exactamente el último ETag y nada cambió. */
  canShortCircuit(clientId: string, ifNoneMatch: string | null, signature: string | null, day: string, now: number): boolean {
    if (!ifNoneMatch || !signature) return false;
    const e = this.map.get(clientId);
    if (!e) return false;
    return e.etag === ifNoneMatch && e.signature === signature && e.day === day && now - e.at < this.maxAgeMs;
  }

  /** Registra el resultado de un cálculo completo. `signature` debe haberse leído ANTES de calcular (así un cambio intermedio recalcula). */
  remember(clientId: string, etag: string, signature: string | null, day: string, now: number): void {
    if (!signature) {
      this.map.delete(clientId);
      return;
    }
    if (this.map.size >= MAX_ENTRIES && !this.map.has(clientId)) this.map.delete(this.map.keys().next().value as string);
    this.map.set(clientId, { etag, signature, day, at: now });
  }

  forget(clientId: string): void {
    this.map.delete(clientId);
  }
  get size(): number {
    return this.map.size;
  }
}
