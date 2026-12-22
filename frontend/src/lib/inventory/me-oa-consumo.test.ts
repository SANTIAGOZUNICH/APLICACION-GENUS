/** Consumo OA → ME: solo sobre el material EXISTENTE del código; sin crear filas; ediciones/reversiones/idempotencia. */
import { beforeEach, describe, expect, it } from "vitest";
import { MemoryInventoryRepo } from "@/lib/inventory/memory-repo";
import { InventoryService, InventoryValidationError } from "@/lib/inventory/inventory-service";
import { applyOaDeliveryToMe, previewOaMeShortages, reverseOaMeSalidas } from "@/lib/inventory/me-oa-bridge";
import { createEmptyOaContent, emptyOaMaterial, normalizeOrderContent } from "@/lib/orders/content";
import type { OperationalOrderRecord } from "@/lib/orders/types";
import type { SectorId } from "@/types/operational/sector";

const deposito = { email: "deposito@laboratoriogenus.com.ar", sector: "DEPOSITO" as SectorId };
const envasado = { email: "envasado@laboratoriogenus.com.ar", sector: "ENVASADO_MASIVO" as SectorId, displayName: "Envasado" };
const produccion = { email: "produccion@laboratoriogenus.com.ar", sector: "PRODUCCION" as SectorId, displayName: "Producción" };
const CODIGO = "FRASCO-X";
const OPTS = { allowNegativeStock: true, negativeReason: "x" };

function makeOa(id: string, number: string, usados: string, codigo = CODIGO, version = 1): OperationalOrderRecord {
  const content = createEmptyOaContent({ productName: "Crema", client: "Cliente X" });
  content.materials = [
    emptyOaMaterial(1, { id: `${id}-line`, codigo, nombreInsumo: "FRASCO X", usados }),
  ];
  const normalized = normalizeOrderContent(content);
  const now = new Date().toISOString();
  return {
    id,
    orderNumber: number,
    type: "OA",
    templateId: "t",
    templateVersion: 1,
    templateSnapshot: normalized,
    product: "Crema",
    client: "Cliente X",
    code: "C1",
    lot: "L1",
    assignedSector: "ENVASADO_MASIVO",
    formulaProductId: null,
    formulaVersionId: null,
    formulaVersionHash: null,
    status: "COMPLETA",
    formData: normalized,
    completionPercentage: 100,
    revision: 1,
    version,
    linkedWorkItemId: null,
    reviewedAt: null,
    reviewedBy: null,
    completedAt: null,
    completedBy: null,
    createdBy: envasado.email,
    updatedBy: envasado.email,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    deletedBy: null,
    deleteReason: null,
  };
}


let svc: InventoryService;
let repo: MemoryInventoryRepo;
const stock = (id: string) => svc.getMeMaterialById(deposito, id)!.stockActual;
beforeEach(() => {
  repo = new MemoryInventoryRepo();
  svc = new InventoryService(repo);
});

describe("consumo OA → Inventario ME", () => {
  it("descuenta del material existente sin crear filas ni cambiar su descripción", () => {
    const m = svc.createMeMaterial(deposito, { codigo: CODIGO, descripcion: "Frasco original" });
    svc.upsertMeIngreso(deposito, { codigo: CODIGO, descripcionInsumo: "Frasco original", bultos: 1, cantidad: 1000, materialId: m.id });
    const before = svc.listMeMaterials(deposito).length;
    const salidas = applyOaDeliveryToMe(svc, produccion, makeOa("oa-1", "OA-2026-000001", "300"), OPTS);
    expect(salidas).toHaveLength(1);
    expect(salidas[0]).toMatchObject({ materialId: m.id, oaId: "oa-1", oaNumber: "OA-2026-000001", origen: "OA", cantidad: 300 });
    expect(svc.listMeMaterials(deposito)).toHaveLength(before);
    expect(svc.getMeMaterialById(deposito, m.id)!.descripcion).toBe("Frasco original");
    expect(stock(m.id)).toBe(700);
  });

  it("código inexistente: error claro y NO se crea ningún material (ni en la vista previa)", () => {
    const before = svc.listMeMaterials(deposito, { includeArchived: true }).length;
    const oa = makeOa("oa-2", "OA-2026-000002", "5", "NO-EXISTE");
    expect(() => previewOaMeShortages(svc, produccion, oa)).toThrow(/no existe en Inventario ME/);
    expect(() => applyOaDeliveryToMe(svc, produccion, oa, OPTS)).toThrow(InventoryValidationError);
    expect(svc.listMeMaterials(deposito, { includeArchived: true })).toHaveLength(before);
  });

  it("no se identifica por descripción: mismo nombre, otro código → error", () => {
    svc.createMeMaterial(deposito, { codigo: "OTRO", descripcion: "FRASCO X" });
    expect(() => applyOaDeliveryToMe(svc, produccion, makeOa("oa-3", "OA-2026-000003", "5"), OPTS)).toThrow(/no existe/);
  });

  it("reentrega/autoguardado de la misma versión no duplica; edición ajusta solo la diferencia; varias OA acumulan", () => {
    const m = svc.createMeMaterial(deposito, { codigo: CODIGO, descripcion: "F" });
    svc.upsertMeIngreso(deposito, { codigo: CODIGO, descripcionInsumo: "F", bultos: 1, cantidad: 1000, materialId: m.id });
    applyOaDeliveryToMe(svc, produccion, makeOa("oa-1", "OA-2026-000001", "300"), OPTS);
    applyOaDeliveryToMe(svc, produccion, makeOa("oa-1", "OA-2026-000001", "300"), OPTS);
    expect(stock(m.id)).toBe(700);
    applyOaDeliveryToMe(svc, produccion, makeOa("oa-1", "OA-2026-000001", "250", CODIGO, 2), OPTS); // baja 300 → 250
    expect(stock(m.id)).toBe(750);
    applyOaDeliveryToMe(svc, produccion, makeOa("oa-1", "OA-2026-000001", "250", CODIGO, 2), OPTS); // reintento
    expect(stock(m.id)).toBe(750);
    applyOaDeliveryToMe(svc, produccion, makeOa("oa-2", "OA-2026-000002", "100"), OPTS); // otra OA
    expect(stock(m.id)).toBe(650);
  });

  it("cambio de código: revierte el material anterior y aplica el nuevo", () => {
    const a = svc.createMeMaterial(deposito, { codigo: CODIGO, descripcion: "A" });
    const b = svc.createMeMaterial(deposito, { codigo: "TAPA-Y", descripcion: "B" });
    svc.upsertMeIngreso(deposito, { codigo: CODIGO, descripcionInsumo: "A", bultos: 1, cantidad: 500, materialId: a.id });
    svc.upsertMeIngreso(deposito, { codigo: "TAPA-Y", descripcionInsumo: "B", bultos: 1, cantidad: 500, materialId: b.id });
    applyOaDeliveryToMe(svc, produccion, makeOa("oa-1", "OA-2026-000001", "100"), OPTS);
    applyOaDeliveryToMe(svc, produccion, makeOa("oa-1", "OA-2026-000001", "100", "TAPA-Y", 2), OPTS);
    expect(stock(a.id)).toBe(500);
    expect(stock(b.id)).toBe(400);
  });

  it("anular/eliminar el consumo revierte con trazabilidad (sin borrar el movimiento)", () => {
    const m = svc.createMeMaterial(deposito, { codigo: CODIGO, descripcion: "A" });
    svc.upsertMeIngreso(deposito, { codigo: CODIGO, descripcionInsumo: "A", bultos: 1, cantidad: 500, materialId: m.id });
    applyOaDeliveryToMe(svc, produccion, makeOa("oa-1", "OA-2026-000001", "100"), OPTS);
    expect(reverseOaMeSalidas(svc, produccion, "oa-1", "OA anulada")).toBe(1);
    expect(stock(m.id)).toBe(500);
    const s = svc.listMeSalidasByOaId("oa-1");
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ reverted: true, revertReason: "OA anulada" });
  });

  it("ambas cuentas (Depósito y Depósito General) ven el mismo stock", () => {
    const m = svc.createMeMaterial(deposito, { codigo: CODIGO, descripcion: "A" });
    svc.upsertMeIngreso(deposito, { codigo: CODIGO, descripcionInsumo: "A", bultos: 1, cantidad: 500, materialId: m.id });
    applyOaDeliveryToMe(svc, produccion, makeOa("oa-1", "OA-2026-000001", "100"), OPTS);
    const dg = { email: "mp@laboratoriogenus.com.ar", sector: "MATERIA_PRIMA" as SectorId };
    expect(svc.getMeMaterialById(dg, m.id)!.stockActual).toBe(svc.getMeMaterialById(deposito, m.id)!.stockActual);
  });

  it("ejemplo: ENV-001 con 5.000 y consumo real 1.200 → el MISMO registro queda en 3.800; sin fila nueva ni negativa", () => {
    const m = svc.createMeMaterial(deposito, { codigo: "ENV-001", descripcion: "Envase 30 ml", cliente: "Cliente X" });
    svc.upsertMeIngreso(deposito, { codigo: "ENV-001", descripcionInsumo: "Envase 30 ml", bultos: 1, cantidad: 5000, materialId: m.id });
    const mats = svc.listMeMaterials(deposito).length;
    const ingresos = repo.listMeIngresos().length;
    applyOaDeliveryToMe(svc, produccion, makeOa("oa-9", "OA-2026-000009", "1200", "env-001"), OPTS);
    expect(stock(m.id)).toBe(3800);
    expect(svc.listMeMaterials(deposito)).toHaveLength(mats);
    expect(repo.listMeIngresos()).toHaveLength(ingresos); // ninguna fila de ingreso (ni negativa)
    expect(svc.getMeMaterialById(deposito, m.id)).toMatchObject({ codigo: "ENV-001", descripcion: "Envase 30 ml", cliente: "Cliente X" });
    const mov = repo.listMeSalidas().filter((s) => s.origen === "OA");
    expect(mov).toHaveLength(1);
    expect(mov[0].materialId).toBe(m.id);
  });

  it("código repetido en dos materiales activos: exige elegir (materialId) y no descuenta de ninguno", () => {
    const a = svc.createMeMaterial(deposito, { codigo: "DUP-1", descripcion: "A" });
    svc.upsertMeIngreso(deposito, { codigo: "DUP-1", descripcionInsumo: "A", bultos: 1, cantidad: 100, materialId: a.id });
    repo.upsertMeMaterial({ ...a, id: "otro-dup", descripcion: "B" }); // duplicado histórico
    const oa = makeOa("oa-d", "OA-2026-000010", "10", "DUP-1");
    expect(() => applyOaDeliveryToMe(svc, produccion, oa, OPTS)).toThrow(/elegí el material/);
    expect(stock(a.id)).toBe(100);
    oa.formData.kind === "OA" && (oa.formData.materials[0].materialId = a.id);
    applyOaDeliveryToMe(svc, produccion, oa, OPTS);
    expect(stock(a.id)).toBe(90);
  });
});
