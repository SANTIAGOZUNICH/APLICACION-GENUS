import { describe, expect, it } from "vitest";
import type { WorkItem } from "@/types/operational/work-item";
import { POOLS_DE_ANALISIS, cruzarPools, filasACsv, normalizarClave, resumirPools } from "./pools-cruce";

const w = (client: string, product: string, plannedDate: string | null, sector = "ELABORACION") => ({ id: `${client}-${product}`, sector, client, product, plannedDate }) as unknown as WorkItem;

describe("cruce de pools de análisis", () => {
  it("la lista tiene 71 productos en 24 pools (23 de 3 y 1 de 2)", () => {
    expect(POOLS_DE_ANALISIS).toHaveLength(71);
    const por = new Map<number, number>();
    for (const p of POOLS_DE_ANALISIS) por.set(p.pool, (por.get(p.pool) ?? 0) + 1);
    expect(por.size).toBe(24);
    expect([...por.values()].filter((n) => n === 3)).toHaveLength(23);
    expect(por.get(24)).toBe(2);
  });
  it("normaliza tildes, guiones, espacios y mayúsculas", () => {
    expect(normalizarClave("Lumen – Crema de Luz")).toBe(normalizarClave("LUMEN CREMA DE LUZ"));
    expect(normalizarClave("Sérum   Colágeno")).toBe("SERUMCOLAGENO");
  });
  it("ASIGNADO solo con fecha anterior al 11/12; SIN ASIGNAR con fecha posterior o sin fecha; NO ENCONTRADO si no existe", () => {
    const f = cruzarPools(
      [
        w("Niza", "Probiotonic Hydra", "2026-12-04"),
        w("NIZA", "PROBIOTONIC BALANCE", "2026-12-11"),
        w("NIZA", "CLEAR ACNE SHOCK LOTION", null),
        w("NIZA", "REVIVE GEL", "2026-12-02", "ENVASADO_MASIVO"), // otro sector: no cuenta
      ]
    );
    const get = (lote: string) => f.find((x) => x.lote === lote)!;
    expect(get("D26010")).toMatchObject({ estado: "ASIGNADO", fechas: ["2026-12-04"] });
    expect(get("D26011")).toMatchObject({ estado: "SIN ASIGNAR" });
    expect(get("D26011").observacion).toContain("posterior");
    expect(get("D26012")).toMatchObject({ estado: "SIN ASIGNAR" });
    expect(get("D26016")).toMatchObject({ estado: "NO ENCONTRADO" });
  });
  it("coincidencia aproximada se señala; el cliente tiene que coincidir", () => {
    const f = cruzarPools([w("LUCE LAB", "LUMEN - CREMA DE LUZ 50 ML", "2026-12-01"), w("OTRO", "LUMEN CREMA DE LUZ", "2026-12-01")]);
    const l = f.find((x) => x.lote === "D26038")!;
    expect(l.estado).toBe("ASIGNADO");
    expect(l.observacion).toContain("aproximada");
    expect(f.find((x) => x.lote === "D26010")!.estado).toBe("NO ENCONTRADO");
  });
  it("resumen por pool y CSV", () => {
    const f = cruzarPools([w("NIZA", "MIXOLOGY PIEL DESVITALIZADA", "2026-12-01"), w("NIZA", "MIXOLOGY PIEL DESHIDRATADA Y APAGADA", "2026-12-02"), w("NIZA", "PROBIOTONIC HYDRA", "2026-12-03"), w("NIZA", "PROBIOTONIC BALANCE", "2026-12-03")]);
    const r = resumirPools(f);
    expect(r.completos.map((x) => x.pool)).toEqual([1]);
    expect(r.parciales.map((x) => x.pool)).toEqual([2, 15]); // el pool 15 repite «MIXOLOGY PIEL DESHIDRATADA Y APAGADA» de NIZA
    expect(r.ninguno).toHaveLength(21);
    const csv = filasACsv(f);
    expect(csv.split("\r\n")[0]).toBe("﻿Pool;Lote;Cliente;Producto;Fecha asignada;Estado;Observación");
    expect(csv).toContain("1;D26008;NIZA;MIXOLOGY PIEL DESVITALIZADA;01/12/2026;ASIGNADO;");
    expect(csv.split("\r\n")).toHaveLength(72);
  });
});
