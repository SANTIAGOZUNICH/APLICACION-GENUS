"use client";

/** Aviso interno de Inventario ME: ingresos cargados que no están sumando stock, con antes/después. Reparar exige confirmación de Dirección. */
import { useCallback, useEffect, useState } from "react";

type Item = { codigo: string; antes: number; despues: number; filas: Array<{ id: string }>; revisar: string | null };
type Aviso = { puedeReparar: boolean; soloDiagnostico?: boolean; reparables: Item[]; revisar: Item[]; otros?: Array<{ codigo: string; detalle: string }> };
const URL_AVISO = "/api/v1/inventory/me-integridad-auditoria";
const n = (v: number) => v.toLocaleString("es-AR", { maximumFractionDigits: 3 });

export function MeStockAviso({ onRepaired }: { onRepaired: () => void }) {
  const [data, setData] = useState<Aviso | null>(null);
  const [open, setOpen] = useState(false);
  const [sure, setSure] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fetchAviso = useCallback(() => fetch(`${URL_AVISO}?vista=aviso`, { cache: "no-store" }).then((r) => (r.ok ? (r.json() as Promise<Aviso>) : null)).catch(() => null), []);
  useEffect(() => {
    let alive = true;
    const run = () => void fetchAviso().then((d) => alive && setData(d));
    run();
    const t = setInterval(run, 60_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [fetchAviso]);
  const total = (data?.reparables.length ?? 0) + (data?.revisar.length ?? 0);
  const otros = data?.otros ?? [];
  if (!data || (!total && !otros.length && !msg)) return null;

  const repair = async () => {
    setBusy(true);
    const res = await fetch(URL_AVISO, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ confirmar: "REPARAR", codigos: data.reparables.map((i) => i.codigo) }) });
    const body = (await res.json().catch(() => ({}))) as { reparados?: unknown[]; error?: string };
    setBusy(false);
    setSure(false);
    setMsg(res.ok ? `Listo: ${body.reparados?.length ?? 0} códigos recuperaron su cantidad.` : (body.error ?? "No se pudo reparar. No se modificó nada."));
    setData(await fetchAviso());
    onRepaired();
  };

  return (
    <div data-testid="me-stock-aviso" className="mb-3 rounded-md border border-amber-500 bg-amber-50 p-3 text-[13px] text-amber-950">
      <div className="flex flex-wrap items-center gap-2">
        <strong>{total ? `Hay ${total} código(s) con ingresos cargados que no están sumando stock.` : otros.length ? `Hay ${otros.length} inconsistencia(s) de stock para revisar.` : "Sin diferencias pendientes."}</strong>
        {total + otros.length > 0 && (
          <button type="button" className="underline" data-testid="me-stock-aviso-ver" onClick={() => setOpen((o) => !o)}>
            {open ? "Ocultar detalle" : "Ver detalle"}
          </button>
        )}
        {msg && <span role="status">{msg}</span>}
      </div>
      {open && otros.length > 0 && (
        <ul className="mt-2 max-h-40 list-disc overflow-auto pl-5" data-testid="me-stock-aviso-otros">
          {otros.map((o, i) => (
            <li key={`${o.codigo}-${i}`}>
              {o.codigo}: {o.detalle}
            </li>
          ))}
        </ul>
      )}
      {open && total > 0 && (
        <div className="mt-2 max-h-64 overflow-auto">
          <table className="w-full text-left">
            <thead>
              <tr>
                <th className="pr-3">Código</th>
                <th className="pr-3">Stock hoy</th>
                <th className="pr-3">Stock correcto</th>
                <th>Situación</th>
              </tr>
            </thead>
            <tbody>
              {[...data.reparables, ...data.revisar].map((i) => (
                <tr key={i.codigo} data-testid="me-stock-aviso-fila">
                  <td className="pr-3">{i.codigo}</td>
                  <td className="pr-3">{n(i.antes)}</td>
                  <td className="pr-3">{i.revisar ? "—" : n(i.despues)}</td>
                  <td>{i.revisar ?? "Se puede recuperar"}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {data.reparables.length > 0 && !data.puedeReparar && <p className="mt-2">{data.soloDiagnostico ? "Modo diagnóstico: la recuperación está deshabilitada hasta que Dirección la autorice. No se modifica ninguna existencia." : "La recuperación la confirma Dirección."}</p>}
          {data.reparables.length > 0 && data.puedeReparar && (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-1">
                <input type="checkbox" data-testid="me-stock-aviso-confirmo" checked={sure} onChange={(e) => setSure(e.target.checked)} />
                Revisé las cantidades y autorizo recuperarlas
              </label>
              <button type="button" data-testid="me-stock-aviso-reparar" disabled={!sure || busy} onClick={() => void repair()} className="rounded-md border border-amber-700 px-3 py-1 disabled:opacity-50">
                Recuperar {data.reparables.length} código(s)
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
