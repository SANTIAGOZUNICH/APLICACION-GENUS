import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  calcControlEstado,
  calcDiasAlVence,
  calcFalta,
  calcMpEstadoStock,
  calcMpEstadoVencimiento,
  multiplyTotal,
} from "@/lib/inventory/calcs";
import { MemoryInventoryRepo } from "@/lib/inventory/memory-repo";
import {
  InventoryForbiddenError,
  InventoryService,
  InventoryValidationError,
} from "@/lib/inventory/inventory-service";
import {
  ME_ALERT_NOTIFY_SECTORS,
  canReadInventory,
  canViewMeInventarioScreen,
  canWriteInventory,
} from "@/lib/inventory/rbac";
import {
  ME_INGRESO_COLUMNS,
  ME_SALIDA_COLUMNS,
  MP_COMPRA_COLUMNS,
  MP_CONTROL_COLUMNS,
  MP_INGRESO_COLUMNS,
  MP_STOCK_COLUMNS,
  MP_TABS,
} from "@/lib/inventory/types";
import { MOCK_PREVIEW_USERS } from "@/features/os/auth/lib/mock-preview-users";
import { resolveSectorHome } from "@/lib/role-engine/role-engine";
import { applyOaDeliveryToMe } from "@/lib/inventory/me-oa-bridge";
import {
  createEmptyOaContent,
  emptyOaMaterial,
  normalizeOrderContent,
} from "@/lib/orders/content";
import type { OperationalOrderRecord } from "@/lib/orders/types";
import type { SectorId } from "@/types/operational/sector";

const deposito = {
  email: "deposito@laboratoriogenus.com.ar",
  sector: "DEPOSITO" as SectorId,
};
const mp = { email: "mp@laboratoriogenus.com.ar", sector: "MATERIA_PRIMA" as SectorId };
const calidad = { email: "calidad@laboratoriogenus.com.ar", sector: "CALIDAD" as SectorId };
const produccion = {
  email: "produccion@laboratoriogenus.com.ar",
  sector: "PRODUCCION" as SectorId,
  displayName: "Producción",
};
const elaboracion = {
  email: "elaboracion@laboratoriogenus.com.ar",
  sector: "ELABORACION" as SectorId,
};

function makeOaForSalida(materialId: string, codigo: string, usados: string): OperationalOrderRecord {
  const content = createEmptyOaContent({ productName: "Crema", client: "Cliente X" });
  content.materials = [
    emptyOaMaterial(1, {
      id: "line-1",
      codigo,
      nombreInsumo: "Insumo",
      usados,
      materialId,
    }),
  ];
  const normalized = normalizeOrderContent(content);
  return {
    id: "oa-anular-test",
    orderNumber: "OA-2026-000001",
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
    version: 1,
    linkedWorkItemId: null,
    reviewedAt: null,
    reviewedBy: null,
    completedAt: null,
    completedBy: null,
    createdBy: produccion.email,
    updatedBy: produccion.email,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    deletedAt: null,
    deletedBy: null,
    deleteReason: null,
  };
}

describe("DEPOSITO acceso y navegación", () => {
  it("login deposito está entre los ocho accesos", () => {
    expect(MOCK_PREVIEW_USERS).toHaveLength(8);
    const u = MOCK_PREVIEW_USERS.find((x) => x.email === "deposito@laboratoriogenus.com.ar");
    expect(u).not.toHaveProperty("password");
    expect(u?.sector).toBe("DEPOSITO");
  });

  it("sidebar DEPOSITO: Ingresos ME, Salidas ME, Entregas, Avisos, Plan semanal", () => {
    const home = resolveSectorHome("DEPOSITO");
    expect(home.sidebarItems).toEqual([
      "ingresos_me",
      "salidas_me",
      "inventario_me",
      "control_me",
      "me_envasado",
      "deposito_graneles",
      "entregas_produccion",
      "pedidos",
      "entregas",
      "avisos",
      "semanas_produccion",
      "vista_mensual",
      "dashboard",
      "procedimientos",
      "expedicion",
      "ingreso_cajas_genus",
      "insumos",
      "ubicaciones",
    ]);
    expect(home.sidebarItems).not.toContain("avisos_me");
  });

  it("semanas solo lectura para DEPOSITO", () => {
    expect(canWriteInventory("DEPOSITO", "semanas_ro")).toBe(false);
    expect(canReadInventory("DEPOSITO", "semanas_ro")).toBe(true);
    const repo = new MemoryInventoryRepo();
    const svc = new InventoryService(repo);
    expect(() => svc.assertCanMutateSemanas(deposito)).toThrow(InventoryForbiddenError);
  });
});

describe("Columnas exactas ME/MP", () => {
  it("Ingresos ME columnas", () => {
    expect([...ME_INGRESO_COLUMNS]).toEqual([
      "FECHA",
      "INGRESO Nº",
      "PROVEEDOR",
      "CLIENTE",
      "PRODUCTO",
      "REMITO Nº",
      "CÓDIGO",
      "DESCRIPCIÓN INSUMO",
      "BULTOS",
      "CANTIDAD",
      "TOTAL",
      "UBICACIÓN",
    ]);
  });

  it("Salidas ME columnas", () => {
    expect([...ME_SALIDA_COLUMNS]).toEqual([
      "FECHA",
      "EGRESO N.º",
      "CLIENTE",
      "REMITO N.º",
      "DESCRIPCIÓN",
      "BULTOS",
      "CANTIDAD",
      "TOTAL",
      "CONTROL",
      "ENTREGADO",
      "COMENTARIOS",
    ]);
  });

  it("MP pestañas Stock/Ingresos/Control/Compras/COA'S y columnas", () => {
    expect([...MP_TABS]).toEqual([
      "Stock",
      "Ingresos MP",
      "Control semanal",
      "Control semanal total",
      "Compras MP",
      "COA'S",
      "Semana de Elaboración",
    ]);
    expect(MP_STOCK_COLUMNS).toHaveLength(13);
    expect(MP_INGRESO_COLUMNS).toHaveLength(14);
    expect(MP_STOCK_COLUMNS).toContain("PRODUCTO");
    expect(MP_INGRESO_COLUMNS).toContain("PRODUCTO");
    expect(MP_CONTROL_COLUMNS).toHaveLength(7);
    expect(MP_COMPRA_COLUMNS).toHaveLength(9);
    const home = resolveSectorHome("MATERIA_PRIMA");
    expect(home.sidebarItems.slice(0, 4)).toEqual([
      "stock",
      "mp_ingresos",
      "control_mp",
      "mp_compras",
    ]);
  });
});

describe("Cálculos automáticos", () => {
  it("TOTAL = BULTOS × CANTIDAD; vacío si falta; sin NaN", () => {
    expect(multiplyTotal(2, 10)).toBe(20);
    expect(multiplyTotal(2.5, 4)).toBe(10);
    expect(multiplyTotal(null, 4)).toBeNull();
    expect(multiplyTotal(2, null)).toBeNull();
    expect(multiplyTotal(Number.NaN, 1)).toBeNull();
  });

  it("estado stock / vencimiento MP", () => {
    expect(calcMpEstadoStock(null)).toBe("Sin dato");
    expect(calcMpEstadoStock(0)).toBe("Sin stock");
    expect(calcMpEstadoStock(1)).toBe("Stock crítico");
    expect(calcMpEstadoStock(3)).toBe("Stock bajo");
    expect(calcMpEstadoStock(5)).toBe("Stock OK");
    const dias = calcDiasAlVence("2099-01-01", new Date("2026-07-20"));
    expect(dias).toBeGreaterThan(90);
    expect(calcMpEstadoVencimiento(dias)).toBe("Vigente");
    expect(calcMpEstadoVencimiento(-1)).toBe("Vencido");
    expect(calcMpEstadoVencimiento(30)).toBe("Vence pronto");
    expect(calcMpEstadoVencimiento(null)).toBe("Sin dato");
  });

  it("FALTA y ESTADO control", () => {
    expect(calcFalta(null, 5)).toBeNull();
    expect(calcFalta(10, null)).toBe(10);
    expect(calcFalta(10, 3)).toBe(7);
    expect(calcFalta(10, 20)).toBe(0);
    expect(calcControlEstado(7)).toBe("FALTA");
    expect(calcControlEstado(0)).toBe("HAY");
    expect(calcControlEstado(null)).toBe("");
  });
});

describe("InventoryService ME/MP", () => {
  let repo: MemoryInventoryRepo;
  let svc: InventoryService;
  let notifications: { title: string; sectors: SectorId[] }[];

  beforeEach(() => {
    repo = new MemoryInventoryRepo();
    svc = new InventoryService(repo);
    notifications = [];
    svc.onNotify((p) => {
      notifications.push({ title: p.title, sectors: p.sectors });
    });
  });

  it("CRUD ingreso ME actualiza stock y TOTAL auto", () => {
    const row = svc.upsertMeIngreso(deposito, {
      codigo: "CAJ-01",
      descripcionInsumo: "Cajas",
      bultos: 10,
      cantidad: 25,
      ingresoNro: "EXT-100",
    });
    expect(row.total).toBe(250);
    expect(row.ingresoNro).toBe("EXT-100");
    const mats = svc.listMeMaterials(deposito);
    expect(mats[0]?.stockActual).toBe(250);

    const edited = svc.upsertMeIngreso(deposito, {
      id: row.id,
      codigo: "CAJ-01",
      descripcionInsumo: "Cajas",
      bultos: 5,
      cantidad: 25,
      materialId: row.materialId,
    });
    expect(edited.total).toBe(125);
    expect(svc.listMeMaterials(deposito)[0]?.stockActual).toBe(125);

    svc.deleteMeIngreso(deposito, row.id, "corrección");
    expect(svc.listMeMaterials(deposito)[0]?.stockActual).toBe(0);
  });

  it("varios ingresos con mismo Ingreso Nº", () => {
    svc.upsertMeIngreso(deposito, {
      ingresoNro: "R-1",
      codigo: "TAP-R1",
      descripcionInsumo: "Tapas",
      bultos: 1,
      cantidad: 10,
    });
    svc.upsertMeIngreso(deposito, {
      ingresoNro: "R-1",
      codigo: "ETI-R1",
      descripcionInsumo: "Etiquetas",
      bultos: 2,
      cantidad: 5,
    });
    const list = svc.listMeIngresos(deposito);
    expect(list.filter((r) => r.ingresoNro === "R-1")).toHaveLength(2);
    expect(list[0]!.id).not.toBe(list[1]!.id);
  });

  it("salida MANUAL no descuenta; consumo OA descuenta y NO se rechaza por stock insuficiente", () => {
    const ing = svc.upsertMeIngreso(deposito, {
      descripcionInsumo: "Cajas",
      codigo: "CAJ-X",
      bultos: 1,
      cantidad: 100,
    });
    // Manual (sin motivo): descuenta por defecto — toda salida de Depósito resta stock (los INGRESOS no se tocan)
    svc.upsertMeSalida(deposito, {
      descripcion: "Cajas",
      codigo: "CAJ-X",
      materialId: ing.materialId,
      bultos: 2,
      cantidad: 100,
      origen: "MANUAL",
    });
    expect(svc.listMeMaterials(deposito)[0]?.stockActual).toBe(-100);
    expect(svc.listMeIngresos(deposito)[0]?.total).toBe(100);

    // OA usa 300: el movimiento real se persiste → saldo negativo visible.
    applyOaDeliveryToMe(svc, produccion, makeOaForSalida(ing.materialId!, "CAJ-X", "300"));
    expect(svc.listMeMaterials(deposito)[0]?.stockActual).toBe(-400);
  });

  it("aviso al cruzar mínimo sin duplicar; notifica 8 sectores; dismiss no borra aviso", () => {
    const ing = svc.upsertMeIngreso(deposito, {
      codigo: "CAJ-ALERT",
      descripcionInsumo: "Cajas",
      bultos: 1,
      cantidad: 1000,
    });
    svc.updateMeThresholds(deposito, ing.materialId!, {
      stockMinimo: 500,
      puntoReposicion: 800,
    });
    // Bajar stock
    svc.adjustMeStock(deposito, ing.materialId!, 250, "consumo");
    expect(notifications).toHaveLength(1);
    expect(notifications[0]!.sectors).toEqual(ME_ALERT_NOTIFY_SECTORS);
    expect(ME_ALERT_NOTIFY_SECTORS).toHaveLength(8);

    // Otro movimiento: actualiza, no duplica
    svc.adjustMeStock(deposito, ing.materialId!, 200, "más consumo");
    expect(svc.listMeAlerts(deposito)).toHaveLength(1);
    expect(svc.listMeAlerts(deposito)[0]!.stockActual).toBe(200);

    const alertId = svc.listMeAlerts(deposito)[0]!.id;
    svc.dismissAlertForUser(elaboracion, alertId);
    expect(svc.listMeAlerts(deposito)).toHaveLength(1);
    expect(repo.getAlertRead(alertId, elaboracion.email)?.dismissedAt).toBeTruthy();

    // Recuperación
    svc.adjustMeStock(deposito, ing.materialId!, 900, "reposición");
    expect(svc.listMeAlerts(deposito)[0]!.status).toBe("STOCK_RECUPERADO");

    // Vuelve a bajar → nuevo aviso
    svc.adjustMeStock(deposito, ing.materialId!, 100, "otra vez");
    expect(svc.listMeAlerts(deposito).filter((a) => a.status !== "STOCK_RECUPERADO").length).toBe(
      1
    );
    expect(notifications.length).toBeGreaterThanOrEqual(2);
  });

  it("ajuste inventario ME solo DEPOSITO (Producción solo consulta)", () => {
    const ing = svc.upsertMeIngreso(deposito, {
      codigo: "AJ-01",
      descripcionInsumo: "X",
      bultos: 1,
      cantidad: 10,
    });
    expect(() => svc.adjustMeStock(calidad, ing.materialId!, 5, "no")).toThrow(InventoryForbiddenError);
    expect(() => svc.adjustMeStock(produccion, ing.materialId!, 5, "conteo")).toThrow(InventoryForbiddenError);
    svc.adjustMeStock(deposito, ing.materialId!, 5, "conteo");
    expect(svc.listMeMaterials(deposito)[0]?.stockActual).toBe(5);
  });

  it("MP ingreso visible + stock aumenta; editar aplica delta; anular revierte y conserva fila", async () => {
    const row = await svc.upsertMpIngreso(mp, {
      codigo: "GLI-01",
      descripcion: "Glicerina",
      lote: "L1",
      bultos: 2,
      cantidad: 25,
    });
    expect(row.total).toBe(50);
    expect(row.status).toBe("CONFIRMADO");
    expect(row.stockImpacted).toBe(true);
    expect(svc.listMpStock(mp)[0]?.cantidadKg).toBe(50);

    await svc.upsertMpIngreso(mp, {
      id: row.id,
      codigo: "GLI-01",
      descripcion: "Glicerina",
      lote: "L1",
      bultos: 1,
      cantidad: 25,
      stockLotId: row.stockLotId,
    });
    expect(svc.listMpStock(mp)[0]?.cantidadKg).toBe(25);

    const anul = await svc.anularMpIngreso(mp, row.id, "error carga");
    expect(anul.status).toBe("ANULADO");
    expect(svc.listMpIngresos(mp).find((r) => r.id === row.id)).toBeTruthy();
    expect(svc.listMpStock(mp)[0]?.cantidadKg).toBe(0);
  });

  it("MP ingreso incompleto = BORRADOR sin stock; completar = un impacto", async () => {
    const draft = await svc.upsertMpIngreso(mp, {
      descripcion: "Sin datos",
    });
    expect(draft.status).toBe("BORRADOR");
    expect(draft.stockImpacted).toBe(false);
    expect(draft.stockMessage).toMatch(/Guardado sin afectar Stock/);
    expect(svc.listMpStock(mp)).toHaveLength(0);

    const empty = await svc.upsertMpIngreso(mp, {});
    expect(empty.status).toBe("BORRADOR");
    expect(empty.stockImpacted).toBe(false);

    const incomplete = await svc.upsertMpIngreso(mp, {
      codigo: "MP-X",
      descripcion: "Solo código",
    });
    expect(incomplete.status).toBe("BORRADOR");
    expect(incomplete.stockImpacted).toBe(false);

    const completed = await svc.upsertMpIngreso(mp, {
      id: incomplete.id,
      codigo: "MP-X",
      descripcion: "Solo código",
      bultos: 1,
      cantidad: 40,
      confirm: true,
    });
    expect(completed.status).toBe("CONFIRMADO");
    expect(completed.stockImpacted).toBe(true);
    expect(svc.listMpStock(mp)[0]?.cantidadKg).toBe(40);
  });

  it("MP ingreso sin código + qty confirma con INT-MP y aparece en Stock", async () => {
    const row = await svc.upsertMpIngreso(mp, {
      descripcion: "Sin codigo proveedor",
      lote: "L-SC",
      bultos: 1,
      cantidad: 12,
      confirm: true,
    });
    expect(row.status).toBe("CONFIRMADO");
    expect(row.stockImpacted).toBe(true);
    expect(row.codigoPendiente).toBe(true);
    expect(row.codigo).toMatch(/^INT-MP-/i);
    const lot = svc.listMpStock(mp).find((s) => s.id === row.stockLotId);
    expect(lot?.cantidadKg).toBe(12);
    expect(lot?.codigoPendiente).toBe(true);
    expect(lot?.codigo).toBe(row.codigo);
  });

  it("MP cambio de código revierte viejo y aplica nuevo; producto no duplica saldo", async () => {
    const row = await svc.upsertMpIngreso(mp, {
      codigo: "OLD-1",
      producto: "Crema A",
      descripcion: "Base",
      bultos: 1,
      cantidad: 10,
    });
    expect(svc.listMpStock(mp).find((s) => s.codigo === "OLD-1")?.cantidadKg).toBe(10);

    const moved = await svc.upsertMpIngreso(mp, {
      id: row.id,
      codigo: "NEW-2",
      producto: "Crema A",
      descripcion: "Base",
      bultos: 1,
      cantidad: 10,
    });
    expect(moved.stockImpacted).toBe(true);
    expect(svc.listMpStock(mp).find((s) => s.codigo === "OLD-1")?.cantidadKg).toBe(0);
    expect(svc.listMpStock(mp).find((s) => s.codigo === "NEW-2")?.cantidadKg).toBe(10);

    await svc.upsertMpIngreso(mp, {
      codigo: "NEW-2",
      producto: "Crema B",
      descripcion: "Base",
      bultos: 1,
      cantidad: 5,
    });
    const stock = svc.listMpStock(mp).find((s) => s.codigo === "NEW-2");
    expect(stock?.cantidadKg).toBe(15);
    expect(stock?.productosAsociados).toBe("Crema A · Crema B");
  });

  it("control semanal calcula FALTA/ESTADO y toma stock", () => {
    svc.upsertMpStock(mp, { descripcion: "Agua", cantidadKg: 40, lote: "A" });
    const row = svc.upsertMpControl(mp, {
      productoElaborar: "Crema",
      materiaPrima: "Agua",
      cantNecesaria: 100,
    });
    expect(row.enInventario).toBe(40);
    expect(row.inventarioOrigen).toBe("STOCK");
    expect(row.falta).toBe(60);
    expect(row.estado).toBe("FALTA");
  });

  it("compra En planta ofrece ingreso sin duplicar stock", async () => {
    const res = svc.upsertMpCompra(mp, {
      materiaPrima: "Alcohol",
      cantidad: 10,
      estado: "En planta",
      proveedor: "Prov",
    });
    expect(res.offerCreateIngreso).toBe(true);
    expect(res.ingresoPrefill?.descripcion).toBe("Alcohol");
    expect(svc.listMpStock(mp)).toHaveLength(0);

    const ing = await svc.upsertMpIngreso(mp, {
      codigo: "ALC-01",
      descripcion: "Alcohol",
      bultos: 1,
      cantidad: 10,
      lote: "C1",
    });
    expect(ing.status).toBe("CONFIRMADO");
    svc.linkCompraToIngreso(mp, res.compra.id, ing.id);
    expect(() => svc.linkCompraToIngreso(mp, res.compra.id, ing.id)).toThrow(
      InventoryValidationError
    );
  });

  it("API-style: actor ausente / sector incorrecto no escribe", () => {
    expect(() =>
      svc.upsertMeIngreso({ email: "x", sector: undefined as unknown as SectorId }, {})
    ).toThrow();
    expect(() => svc.upsertMeIngreso(elaboracion, { descripcionInsumo: "no" })).toThrow(
      InventoryForbiddenError
    );
    expect(repo.meIngresos).toHaveLength(0);
  });

  it("Inventario ME: Producción NO accede (pantalla/API); Depósito y demás sectores intactos; MP y consultas internas de stock no cambian", () => {
    expect(canViewMeInventarioScreen("PRODUCCION")).toBe(false);
    expect(canViewMeInventarioScreen("PRODUCCION", true)).toBe(true);
    for (const sec of ["DEPOSITO", "CALIDAD", "MATERIA_PRIMA", "ENVASADO_MASIVO", "ENVASADO_PREMIUM", "DIRECCION"] as const) expect(canViewMeInventarioScreen(sec), sec).toBe(true);
    expect(canViewMeInventarioScreen("COMERCIAL")).toBe(false);
    // Consultas internas (servicios) y MP: sin cambios.
    expect(canReadInventory("PRODUCCION", "me_stock")).toBe(true);
    expect(canReadInventory("PRODUCCION", "me_ingresos")).toBe(true);
    for (const m of ["mp_stock", "mp_ingresos", "mp_control", "mp_compras"] as const) expect(canReadInventory("PRODUCCION", m)).toBe(true);
    expect(canWriteInventory("PRODUCCION", "mp_stock")).toBe(true);
  });

  it("PRODUCCION consulta ME pero no escribe movimientos", () => {
    expect(canReadInventory("PRODUCCION", "me_ingresos")).toBe(true);
    expect(canWriteInventory("PRODUCCION", "me_ingresos")).toBe(false);
    expect(canWriteInventory("PRODUCCION", "me_avisos")).toBe(true);
    // Producción → Inventario de Depósito es SOLO lectura: ni materiales, ni cantidades, ni ajustes, ni movimientos.
    for (const m of ["me_stock", "me_ajustes", "me_ingresos", "me_salidas"] as const) {
      expect(canReadInventory("PRODUCCION", m)).toBe(true);
      expect(canWriteInventory("PRODUCCION", m)).toBe(false);
      expect(canWriteInventory("DEPOSITO", m)).toBe(true);
    }
  });
});

describe("ME salidas anular", () => {
  it("anular salida OA es idempotente y reintegra stock una sola vez", () => {
    const repo = new MemoryInventoryRepo();
    const svc = new InventoryService(repo);
    const ing = svc.upsertMeIngreso(deposito, {
      codigo: "ANU-01",
      descripcionInsumo: "Cajas",
      bultos: 1,
      cantidad: 500,
    });
    const oa = makeOaForSalida(ing.materialId!, "ANU-01", "80");
    applyOaDeliveryToMe(svc, produccion, oa);
    expect(svc.listMeInventario(deposito)[0]?.cantidadTotal).toBe(420);

    const salida = svc.listMeSalidas(deposito).find((s) => s.origen === "OA" && !s.reverted)!;
    const first = svc.anularMeSalida(deposito, salida.id, "Error de carga");
    expect(first.reverted).toBe(true);
    expect(svc.listMeInventario(deposito)[0]?.cantidadTotal).toBe(500);

    const second = svc.anularMeSalida(deposito, salida.id, "segundo intento");
    expect(second.reverted).toBe(true);
    expect(second.id).toBe(first.id);
    expect(svc.listMeInventario(deposito)[0]?.cantidadTotal).toBe(500);
  });
});

describe("Pegado Excel — campos calculados ignorados", () => {
  it("multiplyTotal ignora basura pegada recalculando", () => {
    // Simula que el usuario pegó TOTAL=999 pero la app recalcula
    const bultos = 3;
    const cantidad = 4;
    const pastedTotal = 999;
    expect(multiplyTotal(bultos, cantidad)).not.toBe(pastedTotal);
    expect(multiplyTotal(bultos, cantidad)).toBe(12);
  });
});

describe("MP Stock — archivo lógico seguro", () => {
  let svc: InventoryService;

  beforeEach(() => {
    svc = new InventoryService(new MemoryInventoryRepo());
  });

  it("deleteMpStock con ingreso activo ligado archiva el lote sin tocar el ingreso ni los kg (sin bloqueo)", async () => {
    const row = await svc.upsertMpIngreso(mp, {
      codigo: "ARC-01",
      descripcion: "A",
      lote: "L-A",
      bultos: 1,
      cantidad: 10,
      confirm: true,
    });
    expect(row.stockLotId).toBeTruthy();
    const archived = svc.deleteMpStock(mp, row.stockLotId!, "");
    expect(archived.archived).toBe(true);
    expect(archived.cantidadKg).toBe(10);
    expect(svc.listMpStock(mp)).toHaveLength(0);
    expect(svc.listMpIngresos(mp).find((i) => i.id === row.id)?.status).toBe("CONFIRMADO");
  });

  it("archiva saldo manual sin ingresos y lo oculta del listado", () => {
    const lot = svc.upsertMpStock(mp, {
      codigo: "MAN-1",
      descripcion: "Manual",
      cantidadKg: 0,
      origen: "manual",
    });
    const archived = svc.deleteMpStock(mp, lot.id, "sin uso");
    expect(archived.archived).toBe(true);
    expect(svc.listMpStock(mp).find((r) => r.id === lot.id)).toBeUndefined();
  });

  it("permite archivar tras anular el ingreso origen", async () => {
    const row = await svc.upsertMpIngreso(mp, {
      codigo: "ARC-02",
      descripcion: "B",
      lote: "L-B",
      bultos: 1,
      cantidad: 5,
      confirm: true,
    });
    await svc.anularMpIngreso(mp, row.id, "error");
    const archived = svc.deleteMpStock(mp, row.stockLotId!, "limpieza");
    expect(archived.archived).toBe(true);
    expect(svc.listMpStock(mp).find((r) => r.id === row.stockLotId)).toBeUndefined();
  });
});

describe("ME Stock — eliminar material (archivo lógico)", () => {
  let svc: InventoryService;

  beforeEach(() => {
    svc = new InventoryService(new MemoryInventoryRepo());
  });

  it("elimina material manual sin movimientos: queda archivado y oculto del listado", () => {
    const mat = svc.resolveMeMaterialByCodigo(deposito, {
      codigo: "DEL-MANUAL-1",
      descripcion: "Cajas manuales",
    });
    const archived = svc.deleteMeMaterial(deposito, mat.id, "sin uso");
    expect(archived.archived).toBe(true);
    expect(archived.archivedReason).toBe("sin uso");
    expect(svc.listMeMaterials(deposito).find((m) => m.id === mat.id)).toBeUndefined();
    expect(
      svc.listMeInventario(deposito).find((r) => r.materialId === mat.id)
    ).toBeUndefined();
    // Sigue visible con includeArchived
    expect(
      svc.listMeMaterials(deposito, { includeArchived: true }).find((m) => m.id === mat.id)
    ).toBeTruthy();
  });

  it("historial de ingresos: incluye anulados (con motivo de la baja y unidad) y la lista clásica no", () => {
    const mat = svc.createMeMaterial(deposito, { codigo: "HIST-1", descripcion: "Frascos", unidad: "un." });
    const ing = svc.upsertMeIngreso(deposito, { codigo: "HIST-1", descripcionInsumo: "Frascos", bultos: 1, cantidad: 2000, materialId: mat.id });
    expect(svc.listMeIngresosHistorial(deposito).find((r) => r.id === ing.id)).toMatchObject({ total: 2000, anulado: false, unidad: "un." });
    svc.deleteMeMaterial(deposito, mat.id, "discontinuado");
    expect(svc.listMeIngresos(deposito).find((r) => r.id === ing.id)).toBeUndefined();
    const h = svc.listMeIngresosHistorial(deposito).find((r) => r.id === ing.id)!;
    expect(h).toMatchObject({ anulado: true, total: 2000 });
    expect(h.anuladoReason).toMatch(/dado de baja.*discontinuado/i);
    expect(() => svc.listMeIngresosHistorial({ email: "x@y.z", sector: "CODIFICADO" as SectorId })).toThrow();
  });

  it("elimina material con ingreso activo: anula el ingreso, stock queda en 0, archivado; idempotente", () => {
    const ing = svc.upsertMeIngreso(deposito, {
      codigo: "DEL-ING-1",
      descripcionInsumo: "Tapas",
      bultos: 2,
      cantidad: 50,
    });
    const materialId = ing.materialId!;
    expect(svc.getMeMaterialById(deposito, materialId)?.stockActual).toBe(100);

    const archived = svc.deleteMeMaterial(deposito, materialId, "descontinuado");
    expect(archived.archived).toBe(true);
    expect(archived.archivedReason).toBe("descontinuado");
    expect(archived.stockActual).toBe(0);

    const ingresoAfter = svc
      .listMeIngresos(deposito, { includeAnulado: true })
      .find((r) => r.id === ing.id);
    expect(ingresoAfter?.anulado).toBe(true);

    expect(svc.listMeMaterials(deposito).find((m) => m.id === materialId)).toBeUndefined();

    // Idempotente: segunda llamada no reintenta anular ni cambia archivedAt
    const second = svc.deleteMeMaterial(deposito, materialId, "otra vez");
    expect(second.archivedAt).toBe(archived.archivedAt);
    expect(second.stockActual).toBe(0);
  });

  it("elimina (archiva) el material aunque haya salida OA activa: la salida OA queda intacta y el movimiento se conserva", () => {
    const ing = svc.upsertMeIngreso(deposito, {
      codigo: "DEL-OA-1",
      descripcionInsumo: "Frascos",
      bultos: 1,
      cantidad: 500,
    });
    const materialId = ing.materialId!;
    const oa = makeOaForSalida(materialId, "DEL-OA-1", "80");
    applyOaDeliveryToMe(svc, produccion, oa);

    const archived = svc.deleteMeMaterial(deposito, materialId, "");
    expect(archived.archived).toBe(true);
    expect(svc.listMeMaterials(deposito).find((m) => m.id === materialId)).toBeUndefined();
    // La salida de la OA NO se toca (trazabilidad): sigue activa y asociada a su OA.
    const salida = svc.listMeSalidas(deposito).find((s) => s.origen === "OA");
    expect(salida).toBeTruthy();
    expect(salida!.reverted).toBeFalsy();
  });

  it("Producción no registra entradas ni salidas ME por el servicio (solo consulta); Depósito sí", () => {
    expect(() => svc.upsertMeIngreso(produccion, { codigo: "PRO-RO-1", descripcionInsumo: "X", bultos: 1, cantidad: 5 })).toThrow(InventoryForbiddenError);
    expect(() => svc.upsertMeSalida(produccion, { codigo: "PRO-RO-1", cantidad: 1, descuentaStock: true })).toThrow(InventoryForbiddenError);
    expect(() => svc.createMeMaterial(produccion, { codigo: "PRO-RO-2", descripcion: "Y" } as never)).toThrow(InventoryForbiddenError);
    const ing = svc.upsertMeIngreso(deposito, { codigo: "PRO-RO-1", descripcionInsumo: "X", bultos: 1, cantidad: 5 });
    expect(ing.codigo).toBe("PRO-RO-1");
    expect(svc.listMeMaterials(produccion).some((m) => m.codigo === "PRO-RO-1")).toBe(true); // pero SÍ lo consulta
  });

  it("DEPOSITO elimina me_stock; PRODUCCION (solo consulta) y CODIFICADO no pueden", () => {
    const codificado = {
      email: "codificado@laboratoriogenus.com.ar",
      sector: "CODIFICADO" as SectorId,
    };

    const ing1 = svc.upsertMeIngreso(deposito, {
      codigo: "DEL-PERM-1",
      descripcionInsumo: "Bolsas",
      bultos: 1,
      cantidad: 10,
    });
    expect(() => svc.deleteMeMaterial(codificado, ing1.materialId!, "no autorizado")).toThrow(
      InventoryForbiddenError
    );
    expect(() => svc.deleteMeMaterial(produccion, ing1.materialId!, "produccion no elimina")).toThrow(InventoryForbiddenError);
    expect(svc.listMeMaterials(deposito).some((m) => m.id === ing1.materialId)).toBe(true);

    const ing2 = svc.upsertMeIngreso(deposito, {
      codigo: "DEL-PERM-2",
      descripcionInsumo: "Bolsas 2",
      bultos: 1,
      cantidad: 10,
    });
    const archived2 = svc.deleteMeMaterial(deposito, ing2.materialId!, "deposito elimina");
    expect(archived2.archived).toBe(true);
  });
});

describe("ME ingresos anular — stock", () => {
  let svc: InventoryService;

  beforeEach(() => {
    svc = new InventoryService(new MemoryInventoryRepo());
  });

  it("anula sin motivo, revierte stock una vez y recalculate no lo re-aporta", () => {
    const row = svc.upsertMeIngreso(deposito, {
      codigo: "ME-AN-1",
      descripcionInsumo: "Frasco",
      bultos: 2,
      cantidad: 100,
      proveedor: "Prov",
    });
    const before = svc.getMeMaterialById(deposito, row.materialId!);
    expect(before?.stockActual).toBe(200);

    const first = svc.anularMeIngreso(deposito, row.id, "");
    expect(first.anulado).toBe(true);
    expect(first.anuladoReason).toMatch(/sin motivo/i);
    expect(svc.listMeIngresos(deposito).some((r) => r.id === row.id)).toBe(false);

    const mid = svc.getMeMaterialById(deposito, row.materialId!);
    expect(mid?.stockActual).toBe(0);

    const second = svc.anularMeIngreso(deposito, row.id, "retry");
    expect(second.anuladoAt).toBe(first.anuladoAt);

    const recalced = svc.recalculateMeStock(row.materialId!);
    expect(recalced.stockActual).toBe(0);
  });

  it("bloquea editar ingreso anulado", () => {
    const row = svc.upsertMeIngreso(deposito, {
      codigo: "ME-AN-2",
      descripcionInsumo: "Tapa",
      bultos: 1,
      cantidad: 10,
    });
    svc.anularMeIngreso(deposito, row.id, "err");
    expect(() =>
      svc.upsertMeIngreso(deposito, { id: row.id, bultos: 9, cantidad: 10 })
    ).toThrow(/anulado/i);
  });
});

describe("MP compras cancelar", () => {
  let svc: InventoryService;

  beforeEach(() => {
    svc = new InventoryService(new MemoryInventoryRepo());
  });

  it("oculta Cancelada y es idempotente con motivo opcional", () => {
    const created = svc.upsertMpCompra(mp, {
      materiaPrima: "Glicerina",
      cantidad: 50,
      estado: "Cotizando",
    });
    const cancelled = svc.deleteMpCompra(mp, created.compra.id, "");
    expect(cancelled.estado).toBe("Cancelada");
    expect(svc.listMpCompras(mp).some((r) => r.id === created.compra.id)).toBe(false);
    const again = svc.deleteMpCompra(mp, created.compra.id, "retry");
    expect(again.estado).toBe("Cancelada");
  });
});

describe("Permisos sectoriales inventario", () => {
  it.each([
    ["DEPOSITO", "me_ingresos", true],
    ["DEPOSITO", "mp_stock", false],
    ["MATERIA_PRIMA", "mp_compras", true],
    ["MATERIA_PRIMA", "me_ingresos", true],
    ["CALIDAD", "me_ingresos", false],
    ["CALIDAD", "mp_stock", false],
    ["ELABORACION", "me_avisos", false],
  ] as const)("%s write %s => %s", (sector, mod, expected) => {
    expect(canWriteInventory(sector, mod)).toBe(expected);
  });
});

describe("Depósito ME — eliminación múltiple (bulkDeleteMe)", () => {
  let svc: InventoryService;

  beforeEach(() => {
    svc = new InventoryService(new MemoryInventoryRepo());
  });

  const ingreso = (codigo: string, cantidad: number, extra: Record<string, unknown> = {}) =>
    svc.upsertMeIngreso(deposito, { codigo, descripcionInsumo: codigo, bultos: 1, cantidad, ...extra });

  it("una fila, cinco filas y todas: se anulan, el stock se recalcula y queda auditoría con el contenido anterior", () => {
    const ings = ["BD-1", "BD-2", "BD-3", "BD-4", "BD-5", "BD-6", "BD-7"].map((c, i) => ingreso(c, 10 * (i + 1)));
    const one = svc.bulkDeleteMe(deposito, "me_ingresos", { ids: [ings[0]!.id] });
    expect(one.deleted).toEqual([ings[0]!.id]);
    expect(svc.getMeMaterialById(deposito, ings[0]!.materialId!)?.stockActual).toBe(0);

    const five = svc.bulkDeleteMe(deposito, "me_ingresos", { ids: ings.slice(1, 6).map((i) => i.id) });
    expect(five.deleted).toHaveLength(5);
    expect(svc.listMeIngresos(deposito).map((r) => r.id)).toEqual([ings[6]!.id]);

    const all = svc.bulkDeleteMe(deposito, "me_ingresos", { all: true });
    expect(all.deleted).toEqual([ings[6]!.id]);
    expect(svc.listMeIngresos(deposito)).toEqual([]);
    // El historial conserva todo (anulado=true) y la auditoría guarda el contenido anterior, sin pedir motivo.
    expect(svc.listMeIngresos(deposito, { includeAnulado: true })).toHaveLength(7);
    const audits = svc.getAudit().filter((a) => a.module === "me_ingresos" && a.action === "anular");
    expect(audits).toHaveLength(7);
    expect(audits.every((a) => a.actor === deposito.email && (a.before as { anulado?: boolean }).anulado === false)).toBe(true);
  });

  it("es independiente por registro: inexistentes/ya eliminados se omiten y repetir no duplica nada", () => {
    const a = ingreso("BD-I-1", 5);
    const b = ingreso("BD-I-2", 6);
    const res = svc.bulkDeleteMe(deposito, "me_ingresos", { ids: [a.id, "no-existe", a.id] });
    expect(res.deleted).toEqual([a.id]);
    expect(res.skipped).toEqual(["no-existe"]);
    const again = svc.bulkDeleteMe(deposito, "me_ingresos", { ids: [a.id, b.id] });
    expect(again.deleted).toEqual([b.id]);
    expect(again.skipped).toEqual([a.id]);
    expect(svc.getAudit().filter((x) => x.entityId === a.id && x.action === "anular")).toHaveLength(1);
  });

  it("salidas: elimina manuales y de OA (reintegra stock una vez), sin tocar ingresos ni la OA", () => {
    const ing = ingreso("BD-S-1", 500);
    const oa = makeOaForSalida(ing.materialId!, "BD-S-1", "80");
    applyOaDeliveryToMe(svc, produccion, oa);
    const manual = svc.upsertMeSalida(deposito, { codigo: "BD-S-1", descripcion: "Entrega", bultos: 1, cantidad: 7 });
    const before = svc.getMeMaterialById(deposito, ing.materialId!)!.stockActual;
    expect(before).toBe(413);

    const res = svc.bulkDeleteMe(deposito, "me_salidas", { all: true });
    expect(res.deleted).toHaveLength(2);
    expect(res.failed).toEqual([]);
    expect(svc.listMeSalidas(deposito)).toEqual([]);
    expect(svc.getMeMaterialById(deposito, ing.materialId!)!.stockActual).toBe(500);
    expect(svc.listMeIngresos(deposito)).toHaveLength(1);
    expect(manual.id).toBeTruthy();
  });

  it("inventario: archiva materiales (anula sus ingresos activos) y no toca los de otros", () => {
    const x = ingreso("BD-M-1", 40);
    const y = ingreso("BD-M-2", 60);
    const res = svc.bulkDeleteMe(deposito, "me_stock", { ids: [x.materialId!] });
    expect(res.deleted).toEqual([x.materialId]);
    expect(svc.listMeMaterials(deposito).map((m) => m.id)).toEqual([y.materialId]);
    expect(svc.listMeIngresos(deposito).map((r) => r.id)).toEqual([y.id]);
    expect(svc.getMeMaterialById(deposito, y.materialId!)?.stockActual).toBe(60);
  });

  it("permisos: otros sectores no pueden y no se borra nada", () => {
    const a = ingreso("BD-P-1", 5);
    expect(() => svc.bulkDeleteMe(produccion, "me_ingresos", { all: true })).toThrow(InventoryForbiddenError);
    expect(() => svc.bulkDeleteMe(calidad, "me_stock", { all: true })).toThrow(InventoryForbiddenError);
    expect(svc.listMeIngresos(deposito).map((r) => r.id)).toEqual([a.id]);
  });
});

// silenciar unused vi
void vi;
