/**
 * Recarga de la planilla DESPUÉS de guardar, sin bloquear la cola de guardado: pedidos seguidos se agrupan en una sola
 * recarga en curso + una pendiente. Un fallo de red no convierte un guardado confirmado en error (el sync periódico repone).
 */
const state = new WeakMap<object, { running: boolean; pending: boolean }>();

export function reloadInBackground(reload: () => Promise<void> | void): void {
  let s = state.get(reload);
  if (!s) {
    s = { running: false, pending: false };
    state.set(reload, s);
  }
  if (s.running) {
    s.pending = true;
    return;
  }
  const st = s;
  const run = () => {
    st.running = true;
    st.pending = false;
    Promise.resolve()
      .then(() => reload())
      .catch(() => undefined)
      .finally(() => {
        st.running = false;
        if (st.pending) run();
      });
  };
  run();
}
