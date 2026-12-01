"use client";

import { useState, type FormEvent } from "react";
import { PortalHeader } from "./shell";

/** Ingreso al portal: ÚNICAMENTE usuario y contraseña. */
export function LoginForm() {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [show, setShow] = useState(false);
  const [remember, setRemember] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setMsg(null);
    try {
      const res = await fetch("/entregas/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password, remember }),
        credentials: "same-origin",
      });
      const json = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (res.ok && json.ok !== false) {
        // Con contraseña temporal la página inicial muestra la pantalla obligatoria de cambio.
        window.location.assign("/entregas");
        return;
      }
      setMsg(json.error ?? "Usuario o contraseña incorrectos.");
      setPassword("");
    } catch {
      setMsg("No hay conexión. Revisá tu internet y probá de nuevo.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <PortalHeader />
      <main className="gp-login">
        <div className="gp-login-card">
          <h1>Ingresá a tu portal</h1>
          <p className="gp-meta">Seguí el avance de tu producción en tiempo real.</p>
          <form onSubmit={submit} noValidate data-testid="form-usuario">
            <div className="gp-field">
              <label htmlFor="gp-user">Usuario</label>
              <input id="gp-user" name="username" autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} autoFocus value={username} onChange={(e) => setUsername(e.target.value)} required />
            </div>
            <div className="gp-field">
              <label htmlFor="gp-pass">Contraseña</label>
              <div className="gp-pass">
                <input id="gp-pass" name="password" type={show ? "text" : "password"} autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
                <button type="button" className="gp-pass-toggle" onClick={() => setShow((v) => !v)} aria-pressed={show} aria-controls="gp-pass" data-testid="toggle-password">{show ? "Ocultar" : "Mostrar"}</button>
              </div>
            </div>
            <label className="gp-check">
              <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} data-testid="remember" />
              Mantener sesión iniciada
            </label>
            <button className="gp-btn gp-btn-primary" style={{ marginTop: 18 }} type="submit" disabled={busy || !username.trim() || !password}>{busy ? "Ingresando…" : "Ingresar"}</button>
          </form>
          <p className="gp-help" data-testid="forgot-help">¿Olvidaste tu contraseña? Comunicate con Laboratorio Genus para restablecerla.</p>
          {msg ? <div className="gp-msg err" role="alert" data-testid="login-msg">{msg}</div> : null}
        </div>
      </main>
    </>
  );
}
