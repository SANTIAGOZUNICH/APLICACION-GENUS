"use client";

import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { useOperationalPlan } from "../hooks/use-operational-plan";
import { POOLS_CORTE_ISO, cruzarPools, fechasTexto, filasACsv, resumirPools, type EstadoPool } from "../lib/pools-cruce";

const BADGE: Record<EstadoPool, string> = {
  ASIGNADO: "bg-emerald-100 text-emerald-800",
  "SIN ASIGNAR": "bg-amber-100 text-amber-800",
  "NO ENCONTRADO": "bg-rose-100 text-rose-800",
};

/** Consulta TEMPORAL y de solo lectura: cruza los pools de análisis con los trabajos de Elaboración ya cargados y exporta CSV. */
export function ElaboracionPoolsCrucePanel() {
  const [open, setOpen] = useState(false);
  const { data, loading, error } = useOperationalPlan("ELABORACION", { enabled: open });
  const filas = useMemo(() => (data ? cruzarPools(data.workItems) : []), [data]);
  const resumen = useMemo(() => resumirPools(filas), [filas]);
  const cortes = `${POOLS_CORTE_ISO.slice(8, 10)}/${POOLS_CORTE_ISO.slice(5, 7)}/${POOLS_CORTE_ISO.slice(0, 4)}`;

  function descargar() {
    const blob = new Blob([filasACsv(filas)], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "cruce-pools-elaboracion.csv";
    a.click();
    URL.revokeObjectURL(url);
  }

  const lista = (items: { pool: number; asignados: number; total: number }[]) =>
    items.length ? items.map((r) => `Pool ${r.pool} (${r.asignados}/${r.total})`).join(" · ") : "—";

  return (
    <section className="mb-4" data-testid="pools-cruce">
      <Button type="button" variant="secondary" onClick={() => setOpen((v) => !v)} data-testid="pools-cruce-toggle">
        {open ? "Ocultar cruce de pools" : "Cruce de pools (CSV)"}
      </Button>
      {open ? (
        <div className="mt-3 space-y-3 rounded-lg border border-[var(--os-border)] p-3">
          <p className="text-sm text-[var(--os-text-muted)]">
            Solo lectura. Cruza los 71 productos de los 24 pools con los trabajos de Elaboración cargados. ASIGNADO = fecha de elaboración anterior al {cortes}.
          </p>
          {loading && !data ? <p className="text-sm">Cargando…</p> : null}
          {error ? <p className="text-sm text-rose-700">No se pudo leer la planificación: {error}</p> : null}
          {filas.length ? (
            <>
              <div className="space-y-1 text-sm" data-testid="pools-cruce-resumen">
                <p><strong>Con los 3 asignados ({resumen.completos.length}):</strong> {lista(resumen.completos)}</p>
                <p><strong>Con 1 o 2 asignados ({resumen.parciales.length}):</strong> {lista(resumen.parciales)}</p>
                <p><strong>Sin ninguno ({resumen.ninguno.length}):</strong> {lista(resumen.ninguno)}</p>
              </div>
              <Button type="button" variant="primary" onClick={descargar} data-testid="pools-cruce-csv">
                Descargar CSV
              </Button>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="border-b border-[var(--os-border)]">
                      {["Pool", "Lote", "Cliente", "Producto", "Fecha asignada", "Estado", "Observación"].map((h) => (
                        <th key={h} className="px-2 py-1 font-medium">{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {filas.map((f) => (
                      <tr key={`${f.pool}-${f.lote}`} className="border-b border-[var(--os-border)]">
                        <td className="px-2 py-1">{f.pool}</td>
                        <td className="px-2 py-1">{f.lote}</td>
                        <td className="px-2 py-1">{f.cliente}</td>
                        <td className="px-2 py-1">{f.producto}</td>
                        <td className="px-2 py-1">{fechasTexto(f) || "—"}</td>
                        <td className="px-2 py-1"><span className={`rounded px-2 py-0.5 text-xs font-medium ${BADGE[f.estado]}`}>{f.estado}</span></td>
                        <td className="px-2 py-1 text-[var(--os-text-muted)]">{f.observacion}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
