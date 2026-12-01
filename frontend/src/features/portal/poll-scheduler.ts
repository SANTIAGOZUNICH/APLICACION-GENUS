/**
 * Planificador del seguimiento en vivo del Portal (sin React, probado con timers falsos).
 *  - Intervalo base `baseMs`; tras cada fallo el siguiente intento se espacia con backoff exponencial (base·2^fallos, tope `maxMs`).
 *  - Pestaña oculta: NO consulta (pausa). Sin red (`isOnline() === false`): NO consulta; queda «offline» y espera el evento `online`.
 *  - Al volver a primer plano / recuperar la red / enfocar: consulta en el acto y reinicia el backoff.
 *  - Nunca hay dos consultas en vuelo. Una consulta que falla no rompe nada: el último estado conocido sigue en pantalla.
 */
export type PollState = { lastSyncAt: Date | null; error: string | null; offline: boolean; syncing: boolean };

export type PollEnv = {
  isVisible: () => boolean;
  isOnline: () => boolean;
  isBusy?: () => boolean;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (h: unknown) => void;
  now?: () => Date;
};

export const POLL_BASE_MS = 5_000;
export const POLL_MAX_MS = 60_000;

export function backoffDelay(failures: number, baseMs = POLL_BASE_MS, maxMs = POLL_MAX_MS): number {
  if (failures <= 0) return baseMs;
  return Math.min(maxMs, baseMs * 2 ** Math.min(failures, 10));
}

export class PollScheduler {
  private timer: unknown = null;
  private failures = 0;
  private inFlight = false;
  private stopped = true;
  state: PollState = { lastSyncAt: null, error: null, offline: false, syncing: false };

  constructor(
    private readonly run: () => Promise<void>,
    private readonly env: PollEnv,
    private readonly onState: (s: PollState) => void,
    private readonly baseMs = POLL_BASE_MS,
    private readonly maxMs = POLL_MAX_MS
  ) {}

  private set(patch: Partial<PollState>) {
    this.state = { ...this.state, ...patch };
    this.onState(this.state);
  }

  private schedule() {
    if (this.stopped) return;
    if (this.timer != null) this.env.clearTimer(this.timer);
    this.timer = this.env.setTimer(() => void this.tick(), backoffDelay(this.failures, this.baseMs, this.maxMs));
  }

  start() {
    this.stopped = false;
    this.schedule();
  }
  stop() {
    this.stopped = true;
    if (this.timer != null) this.env.clearTimer(this.timer);
    this.timer = null;
  }

  /** Tic periódico: respeta pausa por visibilidad. */
  private async tick() {
    this.timer = null;
    if (this.stopped) return;
    if (!this.env.isVisible()) return this.schedule(); // pausado: no consulta, sigue esperando
    await this.syncNow(false);
  }

  /** Consulta ahora (volver a primer plano, `online`, foco, acción del usuario). `force` ignora «ocupado» y reinicia el backoff. */
  async syncNow(force = true): Promise<void> {
    if (this.stopped) return;
    if (force) this.failures = 0;
    if (this.inFlight) return;
    if (!this.env.isOnline()) {
      this.set({ offline: true, error: "Sin conexión" });
      return this.schedule();
    }
    if (!force && this.env.isBusy?.()) return this.schedule();
    this.inFlight = true;
    this.set({ syncing: true, offline: false });
    try {
      await this.run();
      this.failures = 0;
      this.set({ lastSyncAt: (this.env.now ?? (() => new Date()))(), error: null, offline: false, syncing: false });
    } catch (e) {
      this.failures += 1;
      this.set({ syncing: false, error: e instanceof Error && e.message ? e.message : "No se pudo actualizar: se reintenta solo." });
    } finally {
      this.inFlight = false;
      this.schedule();
    }
  }

  /** Evento externo (visibilitychange→visible, online, focus, pageshow). */
  wake() {
    if (this.stopped || !this.env.isVisible()) return;
    void this.syncNow(true);
  }
  /** Evento `offline` del navegador: queda marcado sin esperar al próximo tic. */
  markOffline() {
    this.set({ offline: true, error: "Sin conexión" });
  }
}
