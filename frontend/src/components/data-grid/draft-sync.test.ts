import { describe, expect, it } from "vitest";
import type { DraftRow } from "./draft-rows";
import { applyImportResult, applySaveResult, buildSaveItem, dirtyKeys, isEmptiedRemote, isSynced, needsLocalCopy, reconcileRemote, syncLabel, type RemoteDraft } from "./draft-sync";

const row = (over: Partial<DraftRow> = {}): DraftRow => ({ id: "a", values: {}, status: "editing", ...over });
const remote = (over: Partial<RemoteDraft> = {}): RemoteDraft => ({ id: "a", values: {}, version: 1, status: "DRAFT", createdBy: "x", updatedBy: "x", updatedAt: "", ...over });

describe("borradores: sincronización pura", () => {
  it("un borrador nuevo envía todas sus celdas con esperado vacío; uno al día no envía nada", () => {
    expect(buildSaveItem(row({ values: { CÓDIGO: "007", CANTIDAD: "5" } }))).toEqual({ id: "a", set: { CÓDIGO: "007", CANTIDAD: "5" }, expected: { CÓDIGO: "", CANTIDAD: "" } });
    const synced = row({ values: { CÓDIGO: "007" }, base: { CÓDIGO: "007" }, version: 1 });
    expect(buildSaveItem(synced)).toBeNull();
    expect(isSynced(synced)).toBe(true);
    expect(syncLabel(synced)).toBe("synced");
  });
  it("solo envía las celdas cambiadas, con el valor que el usuario vio como esperado (incluye borrar una celda)", () => {
    const d = row({ values: { CÓDIGO: "008" }, base: { CÓDIGO: "007", CANTIDAD: "5" }, version: 2 });
    expect(dirtyKeys(d).sort()).toEqual(["CANTIDAD", "CÓDIGO"]);
    expect(buildSaveItem(d)).toEqual({ id: "a", set: { CÓDIGO: "008", CANTIDAD: "" }, expected: { CÓDIGO: "007", CANTIDAD: "5" } });
  });
  it("los ceros iniciales se conservan como texto", () => {
    const d = row({ values: { CÓDIGO: "000789" } });
    expect(buildSaveItem(d)!.set.CÓDIGO).toBe("000789");
  });
  it("conserva copia local mientras el servidor no lo confirmó; la suelta cuando está al día", () => {
    expect(needsLocalCopy(row({ values: { A: "1" } }))).toBe(true);
    expect(needsLocalCopy(row({ values: { A: "1" }, restored: true, version: 1, base: { A: "1" } }))).toBe(true);
    expect(needsLocalCopy(row({ values: { A: "1" }, base: { A: "1" }, version: 1 }))).toBe(false);
    expect(needsLocalCopy(row())).toBe(false);
  });
  it("guardado OK: la base avanza y se adoptan cambios ajenos en celdas que no tengo pendientes", () => {
    const d = row({ values: { A: "1", B: "x" }, base: {}, version: undefined });
    const sent = buildSaveItem(d)!;
    const { draft } = applySaveResult(d, sent, { id: "a", ok: true, version: 3, values: { A: "1", B: "x", C: "otro" }, status: "DRAFT", created: false }, 10);
    expect(draft).toMatchObject({ version: 3, values: { A: "1", B: "x", C: "otro" }, base: { A: "1", B: "x", C: "otro" } });
    expect(isSynced(draft!)).toBe(true);
  });
  it("lo que el usuario escribió MIENTRAS se guardaba queda pendiente (no se pierde)", () => {
    const d0 = row({ values: { A: "1" } });
    const sent = buildSaveItem(d0)!;
    const typedMeanwhile = { ...d0, values: { A: "12" } };
    const { draft } = applySaveResult(typedMeanwhile, sent, { id: "a", ok: true, version: 1, values: { A: "1" }, status: "DRAFT", created: true }, 10);
    expect(draft!.values.A).toBe("12");
    expect(dirtyKeys(draft!)).toEqual(["A"]);
    expect(buildSaveItem(draft!)!.expected.A).toBe("1");
  });
  it("conflicto en la misma celda: se muestra el valor vigente, se avisa y las demás celdas quedan guardadas", () => {
    const d = row({ values: { A: "mio", B: "2" }, base: { A: "viejo" }, version: 1 });
    const sent = buildSaveItem(d)!;
    const { draft, overwritten } = applySaveResult(d, sent, { id: "a", ok: false, code: "CONFLICT", version: 2, values: { A: "ajeno", B: "2" }, conflicts: [{ key: "A", current: "ajeno", attempted: "mio" }] }, 10);
    expect(draft!.values).toEqual({ A: "ajeno", B: "2" });
    expect(overwritten).toEqual([{ key: "A", mine: "mio", theirs: "ajeno" }]);
    expect(isSynced(draft!)).toBe(true);
  });
  it("si ya fue confirmado/eliminado en otra sesión se descarta; si se está confirmando se conserva", () => {
    const d = row({ values: { A: "1" }, base: {}, version: 1 });
    const sent = buildSaveItem(d)!;
    expect(applySaveResult(d, sent, { id: "a", ok: false, code: "SETTLED", settled: "CONFIRMED" }, 1).draft).toBeNull();
    expect(applySaveResult(d, sent, { id: "a", ok: false, code: "SETTLED", settled: "CONFIRMING" }, 1).draft).toMatchObject({ confirming: true, values: { A: "1" } });
  });
  it("importación: queda al día con lo del servidor; un id ya resuelto se descarta; sin red no se toca", () => {
    const d = row({ values: { A: "1" }, restored: true });
    expect(applyImportResult(d, { id: "a", ok: true, imported: true, version: 1, values: { A: "1" } }, 5)).toMatchObject({ restored: false, version: 1, base: { A: "1" } });
    expect(applyImportResult(d, { id: "a", ok: false, settled: "CONFIRMED" }, 5)).toBeNull();
    const merged = applyImportResult({ ...d, values: { A: "1", B: "nuevo" } }, { id: "a", ok: true, imported: false, version: 4, values: { A: "1" } }, 5)!;
    expect(merged.values.B).toBe("nuevo");
    expect(dirtyKeys(merged)).toEqual(["B"]);
  });
  it("reconciliar: borradores de otra sesión aparecen en orden del servidor; los pendientes propios no se pisan y conservan su valor esperado", () => {
    const mine = row({ id: "m", values: { A: "yo" }, base: { A: "orig" }, version: 1 });
    const local = [mine, row({ id: "n", values: { Z: "nuevo local" } })];
    const r = reconcileRemote(local, [remote({ id: "o", values: { A: "otro" }, version: 5 }), remote({ id: "m", values: { A: "ajeno", B: "b" }, version: 2 })], { listStartedAt: 100, now: 200, hasRealRow: () => false });
    expect(r.drafts.map((d) => d.id)).toEqual(["o", "m", "n"]);
    const m = r.drafts.find((d) => d.id === "m")!;
    expect(m.values).toEqual({ A: "yo", B: "b" });
    expect(buildSaveItem(m)).toEqual({ id: "m", set: { A: "yo" }, expected: { A: "orig" } }); // el servidor dirá CONFLICT, no pisará
  });
  it("reconciliar: sincronizado y ausente del servidor = confirmado/eliminado por otro (se descarta); recién creado local no", () => {
    const old = row({ id: "s", values: { A: "1" }, base: { A: "1" }, version: 1, syncedAt: 50 });
    const fresh = row({ id: "f", values: { A: "1" }, base: { A: "1" }, version: 1, syncedAt: 150 });
    const r = reconcileRemote([old, fresh], [], { listStartedAt: 100, now: 200, hasRealRow: () => false });
    expect(r.drafts.map((d) => d.id)).toEqual(["f"]);
  });
  it("reconciliar: si el registro real ya existe, el borrador no se muestra y se manda cerrar (sin duplicar)", () => {
    const r = reconcileRemote([], [remote({ id: "x", values: { A: "1" } })], { listStartedAt: 1, now: 2, hasRealRow: (id) => id === "x" });
    expect(r.drafts).toEqual([]);
    expect(r.toFinish).toEqual(["x"]);
  });
  it("una fila sincronizada que quedó vacía NO se elimina sola: queda como fila en blanco guardada (se borra solo a mano)", () => {
    expect(isEmptiedRemote(row({ values: {}, base: { A: "1" }, version: 2 }))).toBe(false);
    expect(isEmptiedRemote(row({ values: {} }))).toBe(false);
    expect(buildSaveItem(row({ values: {}, base: { A: "1" }, version: 2 }))).toEqual({ id: "a", set: { A: "" }, expected: { A: "1" } });
  });
  it("una fila vacía pedida a mano se guarda como borrador vacío en el servidor (una sola vez) y se conserva localmente mientras no esté guardada", () => {
    expect(buildSaveItem(row({ values: {}, pinned: true }))).toEqual({ id: "a", set: {}, expected: {} });
    expect(buildSaveItem(row({ values: {}, pinned: true, version: 1, base: {} }))).toBeNull();
    expect(buildSaveItem(row({ values: {} }))).toBeNull();
    expect(needsLocalCopy(row({ values: {}, pinned: true }))).toBe(true);
    expect(needsLocalCopy(row({ values: {}, pinned: true, version: 1, base: {} }))).toBe(false);
  });
});
