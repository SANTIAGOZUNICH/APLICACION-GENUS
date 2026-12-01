import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { backoffDelay, PollScheduler, type PollEnv } from "./poll-scheduler";

function mk(opts: { visible?: boolean; online?: boolean; run?: () => Promise<void> } = {}) {
  const flags = { visible: opts.visible ?? true, online: opts.online ?? true };
  const run = vi.fn(opts.run ?? (async () => undefined));
  const env: PollEnv = { isVisible: () => flags.visible, isOnline: () => flags.online, setTimer: (f, ms) => setTimeout(f, ms), clearTimer: (h) => clearTimeout(h as never) };
  const s = new PollScheduler(run, env, () => undefined);
  return { s, run, flags };
}

describe("backoffDelay", () => {
  it("base sin fallos; exponencial con tope", () => {
    expect(backoffDelay(0)).toBe(5000);
    expect(backoffDelay(1)).toBe(10000);
    expect(backoffDelay(2)).toBe(20000);
    expect(backoffDelay(3)).toBe(40000);
    expect(backoffDelay(4)).toBe(60000);
    expect(backoffDelay(50)).toBe(60000);
  });
});

describe("PollScheduler", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("consulta cada 5 s con la pestaña visible", async () => {
    const { s, run } = mk();
    s.start();
    await vi.advanceTimersByTimeAsync(5000);
    await vi.advanceTimersByTimeAsync(5000);
    expect(run).toHaveBeenCalledTimes(2);
    s.stop();
  });
  it("pausa cuando la pestaña está oculta y consulta en el acto al volver", async () => {
    const { s, run, flags } = mk({ visible: false });
    s.start();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(run).not.toHaveBeenCalled();
    flags.visible = true;
    s.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    s.stop();
  });
  it("backoff exponencial ante errores y reinicio al primer éxito", async () => {
    let fail = true;
    const { s, run } = mk({ run: async () => { if (fail) throw new Error("x"); } });
    s.start();
    await vi.advanceTimersByTimeAsync(5000); // 1.º fallo → próximo a 10 s
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(9000);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000); // 2.º fallo → próximo a 20 s
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(19_000);
    expect(run).toHaveBeenCalledTimes(2);
    fail = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(run).toHaveBeenCalledTimes(3);
    expect(s.state.error).toBeNull();
    await vi.advanceTimersByTimeAsync(5000); // volvió al ritmo base
    expect(run).toHaveBeenCalledTimes(4);
    s.stop();
  });
  it("sin red no consulta, queda offline y al volver `online` refresca solo", async () => {
    const { s, run, flags } = mk({ online: false });
    s.start();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(run).not.toHaveBeenCalled();
    expect(s.state.offline).toBe(true);
    flags.online = true;
    s.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    expect(s.state.offline).toBe(false);
    expect(s.state.lastSyncAt).not.toBeNull();
    s.stop();
  });
  it("nunca hay dos consultas en vuelo", async () => {
    let release!: () => void;
    const { s, run } = mk({ run: () => new Promise<void>((r) => (release = r)) });
    s.start();
    await vi.advanceTimersByTimeAsync(5000);
    void s.syncNow(true);
    expect(run).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(0);
    s.stop();
  });
});
