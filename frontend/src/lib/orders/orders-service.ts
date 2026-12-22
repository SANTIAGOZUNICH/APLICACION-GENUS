import { randomUUID } from "node:crypto";
import {
  cloneContent,
  computeCompletionPercentage,
  createEmptyOaContent,
  createEmptyOeContent,
  mergeFormOverrides,
  mergeOeDeliveryObservation,
  normalizeOrderContent,
  summarizeContentDiff,
} from "@/lib/orders/content";
import type { OrdersRepository } from "@/lib/orders/repository";
import {
  assertCanAccessAssignedOrder,
  assertCanOrderAction,
  canAuthorizeOeMpShortage,
  canDeleteOa,
  canDeleteOe,
  canOrderAction,
  ORDERS_DENIED_MESSAGE,
} from "@/lib/orders/rbac";
import { applyElaboracionMaterialPatch, assertAjusteValid, didFormulaChange } from "@/lib/orders/oe-ajuste";
import { consumptionMaterials, mergeSheets } from "@/lib/orders/oe-sheets";
import { MP_CONSUMO_PENDIENTE, hasMpConsumoPendiente } from "@/lib/orders/oe-mp-consumption";
import type { OeContent } from "@/lib/orders/types";
import { seedTemplateRecords } from "@/lib/orders/seed-templates";
import {
  canDeleteEmptyDraft,
  isEmptyDraftOrder,
  resolveInitialAssignedSector,
  SIN_ASIGNAR,
} from "@/lib/orders/empty-draft";
import type {
  CreateOrderInput,
  CreateTemplateInput,
  DuplicateTemplateInput,
  ListOrdersFilters,
  OperationalOrderRecord,
  OrderAssignedSector,
  OrderContent,
  OrderDocType,
  OrderTemplateRecord,
  OrdersActor,
  OsNotificationRecord,
  PatchOrderInput,
  TemplateChangeProposalRecord,
} from "@/lib/orders/types";
import {
  MeStockShortageError,
  OrdersConflictError,
  OrdersForbiddenError,
  OrdersNotFoundError,
  OrdersValidationError,
} from "@/lib/orders/types";
import { assertOrderTypeMatch, classifyDeliverMissing, validateDeliver } from "@/lib/orders/validators";
import { normalizeOptionalReason, sanitizeOptionalReason } from "@/lib/lifecycle";

function nowIso(): string {
  return new Date().toISOString();
}

function slugifyProductId(name: string, code: string): string {
  const base = `${name}-${code}`
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80);
  return base || `producto-${randomUUID().slice(0, 8)}`;
}

function notify(
  repo: OrdersRepository,
  input: Omit<OsNotificationRecord, "id" | "readBy" | "dismissedBy" | "deletedBy" | "createdAt">
): Promise<OsNotificationRecord> {
  return repo.insertNotification({
    id: randomUUID(),
    ...input,
    readBy: [],
    dismissedBy: [],
    deletedBy: [],
    createdAt: nowIso(),
  });
}

export class OrdersService {
  constructor(private readonly repo: OrdersRepository) {}

  listTemplates(type?: OrderDocType) {
    return this.repo.listTemplates(type);
  }

  async listAllTemplates(type?: OrderDocType) {
    if (this.repo.listAllTemplates) return this.repo.listAllTemplates(type);
    return this.repo.listTemplates(type);
  }

  async listTemplateHistory(productId: string, type: OrderDocType) {
    if (this.repo.listTemplateHistory) {
      return this.repo.listTemplateHistory(productId, type);
    }
    const all = await this.listAllTemplates(type);
    return all
      .filter((t) => t.productId === productId)
      .sort((a, b) => b.version - a.version);
  }

  async getTemplate(id: string) {
    const t = await this.repo.getTemplate(id);
    if (!t) throw new OrdersNotFoundError("Plantilla no encontrada.");
    return t;
  }

  /** Importa plantillas de referencia seed sin duplicar. */
  async importSeedTemplates(actor: OrdersActor, type?: OrderDocType) {
    assertCanOrderAction(type ?? "OE", "manage_templates", actor);
    if (!type) {
      assertCanOrderAction("OA", "manage_templates", actor);
    }
    if (this.repo.ensureSeed) {
      await this.repo.ensureSeed();
    } else {
      for (const t of seedTemplateRecords()) {
        if (type && t.type !== type) continue;
        const existing = await this.repo.getVigenteTemplate(t.productId, t.type);
        if (!existing) {
          const byId = await this.repo.getTemplate(t.id);
          if (!byId) await this.repo.insertTemplate(t);
        }
      }
    }
    return this.listTemplates(type);
  }

  async createTemplate(input: CreateTemplateInput, actor: OrdersActor) {
    assertCanOrderAction(input.type, "manage_templates", actor);
    const productName = input.productName.trim();
    const productCode = input.productCode.trim();
    if (!productName) throw new OrdersValidationError("El nombre de producto es obligatorio.");
    if (!productCode) throw new OrdersValidationError("El código de producto es obligatorio.");
    const productId =
      input.productId?.trim() || slugifyProductId(productName, productCode);
    const existing = await this.repo.getVigenteTemplate(productId, input.type);
    if (existing) {
      throw new OrdersValidationError(
        "Ya existe una plantilla vigente para este producto. Duplicá o creá una nueva versión."
      );
    }
    const content =
      input.content ??
      (input.type === "OE"
        ? createEmptyOeContent({ productName, code: productCode })
        : createEmptyOaContent({ productName, productCode }));
    const ts = nowIso();
    const reason =
      input.changeReason?.trim() ||
      (input.sourceFile
        ? `Plantilla nueva — origen: ${input.sourceFile}`
        : "Plantilla maestra nueva (sin archivo)");
    const template: OrderTemplateRecord = {
      id: randomUUID(),
      type: input.type,
      productId,
      productName,
      productCode,
      brandClient: input.brandClient?.trim() || null,
      version: 1,
      status: "VIGENTE",
      content: normalizeOrderContent(content),
      changeReason: reason,
      sourceFile: input.sourceFile ?? null,
      previousVersionId: null,
      createdBy: actor.email,
      updatedBy: actor.email,
      createdAt: ts,
      updatedAt: ts,
    };
    const saved = await this.repo.insertTemplate(template);
    await this.repo.appendAudit({
      orderId: null,
      eventType: "TEMPLATE_CREATED",
      actor: actor.email,
      actorSector: actor.sector,
      metadata: {
        templateId: saved.id,
        type: saved.type,
        productId: saved.productId,
        sourceFile: saved.sourceFile ?? null,
      },
    });
    return saved;
  }

  async duplicateTemplate(input: DuplicateTemplateInput, actor: OrdersActor) {
    const source = await this.getTemplate(input.templateId);
    assertCanOrderAction(source.type, "manage_templates", actor);
    const productName = (input.productName ?? `${source.productName} (copia)`).trim();
    const productCode = (input.productCode ?? `${source.productCode}-COPY`).trim();
    const productId = slugifyProductId(productName, productCode);
    return this.createTemplate(
      {
        type: source.type,
        productName,
        productCode,
        productId,
        brandClient: input.brandClient ?? source.brandClient,
        content: cloneContent(source.content),
        changeReason:
          input.changeReason?.trim() ||
          `Duplicada desde ${source.productName} v${source.version}`,
        sourceFile: source.sourceFile ?? null,
      },
      actor
    );
  }

  async createTemplateVersion(
    templateId: string,
    actor: OrdersActor,
    changeReason: string,
    content?: OrderContent
  ) {
    const current = await this.getTemplate(templateId);
    assertCanOrderAction(current.type, "manage_templates", actor);
    if (!changeReason.trim()) {
      throw new OrdersValidationError("Motivo de modificación obligatorio.");
    }
    if (current.status !== "VIGENTE") {
      throw new OrdersValidationError("Solo se puede versionar la plantilla vigente.");
    }
    await this.repo.markTemplateObsolete(current.id);
    const ts = nowIso();
    const next: OrderTemplateRecord = {
      id: randomUUID(),
      type: current.type,
      productId: current.productId,
      productName: current.productName,
      productCode: current.productCode,
      brandClient: current.brandClient,
      version: current.version + 1,
      status: "VIGENTE",
      content: normalizeOrderContent(content ?? current.content),
      changeReason: changeReason.trim(),
      sourceFile: current.sourceFile ?? null,
      previousVersionId: current.id,
      createdBy: actor.email,
      updatedBy: actor.email,
      createdAt: ts,
      updatedAt: ts,
    };
    const saved = await this.repo.insertTemplate(next);
    await this.repo.appendAudit({
      orderId: null,
      eventType: "TEMPLATE_VERSION_CREATED",
      actor: actor.email,
      actorSector: actor.sector,
      metadata: {
        previousTemplateId: current.id,
        newTemplateId: saved.id,
        version: saved.version,
      },
    });
    return saved;
  }

  async markTemplateObsoleteManaged(templateId: string, actor: OrdersActor) {
    const current = await this.getTemplate(templateId);
    assertCanOrderAction(current.type, "manage_templates", actor);
    await this.repo.markTemplateObsolete(templateId);
    await this.repo.appendAudit({
      orderId: null,
      eventType: "TEMPLATE_MARKED_OBSOLETE",
      actor: actor.email,
      actorSector: actor.sector,
      metadata: { templateId, productId: current.productId, version: current.version },
    });
    return { ...current, status: "OBSOLETA" as const };
  }

  /**
   * Restaura plantilla OBSOLETA → VIGENTE.
   * Si ya hay otra VIGENTE del mismo producto/tipo, la marca OBSOLETA primero.
   */
  async restoreTemplateManaged(templateId: string, actor: OrdersActor) {
    const current = await this.getTemplate(templateId);
    assertCanOrderAction(current.type, "manage_templates", actor);
    if (current.status === "VIGENTE") return current;
    if (!this.repo.markTemplateVigente) {
      throw new OrdersValidationError("Restaurar plantilla no disponible en este repositorio.");
    }
    const siblings = (await this.repo.listTemplates(current.type)).filter(
      (t) =>
        t.productId === current.productId &&
        t.status === "VIGENTE" &&
        t.id !== current.id
    );
    for (const s of siblings) {
      await this.repo.markTemplateObsolete(s.id);
    }
    await this.repo.markTemplateVigente(templateId);
    await this.repo.appendAudit({
      orderId: null,
      eventType: "TEMPLATE_RESTORED",
      actor: actor.email,
      actorSector: actor.sector,
      metadata: {
        templateId,
        productId: current.productId,
        version: current.version,
        demoted: siblings.map((s) => s.id),
      },
    });
    return { ...current, status: "VIGENTE" as const };
  }

  async updateTemplate(
    templateId: string,
    actor: OrdersActor,
    patch: {
      content?: OrderContent;
      productName?: string;
      productCode?: string;
      brandClient?: string | null;
      changeReason?: string;
    }
  ) {
    const current = await this.getTemplate(templateId);
    assertCanOrderAction(current.type, "manage_templates", actor);
    if (current.status !== "VIGENTE") {
      throw new OrdersValidationError(
        "No se puede editar una plantilla obsoleta. Creá una nueva versión."
      );
    }
    if (!this.repo.updateTemplateContent) {
      throw new OrdersValidationError("Actualización de plantilla no disponible.");
    }
    const updated = await this.repo.updateTemplateContent(templateId, {
      content: patch.content ? normalizeOrderContent(patch.content) : undefined,
      productName: patch.productName?.trim(),
      productCode: patch.productCode?.trim(),
      brandClient: patch.brandClient,
      changeReason: patch.changeReason?.trim(),
      updatedBy: actor.email,
    });
    if (!updated) throw new OrdersNotFoundError("Plantilla no encontrada.");
    await this.repo.appendAudit({
      orderId: null,
      eventType: "TEMPLATE_EDITED",
      actor: actor.email,
      actorSector: actor.sector,
      metadata: { templateId, version: updated.version },
    });
    return updated;
  }

  async createOrder(input: CreateOrderInput, actor: OrdersActor) {
    assertCanOrderAction(input.type, "create", actor);

    if (input.emptyDraft || !input.templateId) {
      const result = await this.createEmptyDraft(
        {
          type: input.type,
          product: input.product ?? "",
          code: input.code ?? "",
          client: input.client ?? "",
          lot: input.lot ?? "",
          assignedSector: input.assignedSector,
          content: input.formOverrides as OrderContent | undefined,
        },
        actor
      );
      return result.order;
    }

    const template = await this.repo.getTemplate(input.templateId);
    if (!template || template.status !== "VIGENTE") {
      throw new OrdersNotFoundError("Plantilla maestra vigente no encontrada.");
    }
    if (template.type !== input.type) {
      throw new OrdersValidationError("El tipo de plantilla no coincide con la orden.");
    }

    const assignedSector = resolveInitialAssignedSector(
      input.type,
      actor.sector,
      input.assignedSector
    );
    this.assertAssignedSectorAllowed(input.type, actor, assignedSector);

    const snapshot = cloneContent(template.content);
    const formData = mergeFormOverrides(snapshot, input.formOverrides);
    if (formData.kind === "OE") {
      if (input.product != null) formData.header.productName = input.product;
      if (input.client != null) formData.header.client = input.client;
      if (input.code != null) formData.header.code = input.code;
      if (input.lot != null) formData.header.lot = input.lot;
    } else {
      if (input.product != null) formData.header.productName = input.product;
      if (input.client != null) formData.header.client = input.client;
      if (input.code != null) formData.header.productCode = input.code;
      if (input.lot != null) formData.header.lot = input.lot;
    }
    const normalized = normalizeOrderContent(formData);

    // Autocompletar desde banco privado si hay coincidencia única vigente
    let formulaProductId: string | null = null;
    let formulaVersionId: string | null = null;
    let formulaVersionHash: string | null = null;
    if (input.type === "OE" && normalized.kind === "OE") {
      const clientName = input.client ?? normalized.header.client;
      const productName = input.product ?? normalized.header.productName;
      if (clientName && productName) {
        const { readyFormulaBank } = await import("@/lib/formulas/get-formula-bank");
        const { emptyOeMaterial } = await import("@/lib/orders/content");
        const bank = await readyFormulaBank();
        const snap = bank.resolveVigente(clientName, productName);
        if (snap) {
          formulaProductId = snap.formulaProductId;
          formulaVersionId = snap.formulaVersionId;
          formulaVersionHash = snap.versionHash;
          if (!normalized.materials.some((m) => m.formulaPct != null)) {
            normalized.materials = snap.ingredients.map((ing) =>
              emptyOeMaterial({
                materiaPrima: ing.materialName,
                codigo: ing.materialCodeOrPhase,
                formulaPct: ing.percentage,
              })
            );
            normalized.procedureSteps = snap.procedureSteps.map((s) => ({
              id: s.id,
              text: s.instruction,
            }));
          }
        }
      }
    }

    return this.persistNewOrder({
      type: input.type,
      template,
      snapshot,
      normalized: normalizeOrderContent(normalized),
      product: input.product ?? normalized.header.productName,
      client:
        input.client ??
        (normalized.kind === "OE" ? normalized.header.client : normalized.header.client),
      code:
        input.code ??
        (normalized.kind === "OE" ? normalized.header.code : normalized.header.productCode),
      lot:
        input.lot ??
        (normalized.kind === "OE" ? normalized.header.lot : normalized.header.lot),
      assignedSector,
      status: "PENDIENTE",
      linkedWorkItemId: input.linkedWorkItemId ?? null,
      actor,
      formulaProductId,
      formulaVersionId,
      formulaVersionHash,
    });
  }

  /**
   * Crea OE/OA completamente vacía (BORRADOR) sin exigir plantilla ni datos.
   * No notifica. No crea plantilla maestra.
   */
  async createEmptyDraft(
    input: {
      type: OrderDocType;
      product?: string;
      code?: string;
      client?: string;
      lot?: string;
      assignedSector?: OrderAssignedSector | null;
      content?: OrderContent;
      alsoCreateMaster?: boolean;
      masterChangeReason?: string;
      confirmEmptyMaster?: boolean;
    },
    actor: OrdersActor
  ) {
    assertCanOrderAction(input.type, "create", actor);
    const assignedSector = resolveInitialAssignedSector(
      input.type,
      actor.sector,
      input.assignedSector
    );
    this.assertAssignedSectorAllowed(input.type, actor, assignedSector);

    const product = (input.product ?? "").trim();
    const code = (input.code ?? "").trim();
    const client = (input.client ?? "").trim();
    const lot = (input.lot ?? "").trim();

    const baseContent =
      input.content ??
      (input.type === "OE"
        ? createEmptyOeContent({
            productName: product,
            code,
            client,
            lot,
          })
        : createEmptyOaContent({
            productName: product,
            productCode: code,
            client,
            lot,
          }));
    const snapshot = normalizeOrderContent(baseContent);

    let masterTemplate: OrderTemplateRecord | null = null;
    if (input.alsoCreateMaster) {
      assertCanOrderAction(input.type, "manage_templates", actor);
      const emptyMaster =
        !product && !code && isEmptyDraftOrder({
          product,
          client,
          code,
          lot,
          status: "BORRADOR",
          formData: snapshot,
          completionPercentage: 0,
        });
      if (emptyMaster && !input.confirmEmptyMaster) {
        throw new OrdersValidationError(
          "Esta plantilla todavía no contiene información. Confirmá para guardarla igualmente."
        );
      }
      masterTemplate = await this.createTemplate(
        {
          type: input.type,
          productName: product || `Borrador ${input.type}`,
          productCode: code || `DRAFT-${randomUUID().slice(0, 8)}`,
          brandClient: client || null,
          content: snapshot,
          changeReason:
            input.masterChangeReason?.trim() ||
            "Plantilla maestra creada desde borrador",
        },
        actor
      );
    }

    const ephemeral =
      masterTemplate ??
      (await this.insertEphemeralBlankTemplate(input.type, actor, snapshot));

    const order = await this.persistNewOrder({
      type: input.type,
      template: ephemeral,
      snapshot,
      normalized: snapshot,
      product,
      client,
      code,
      lot,
      assignedSector,
      status: "BORRADOR",
      linkedWorkItemId: null,
      actor,
    });

    if (!masterTemplate) {
      await this.repo.markTemplateObsolete(ephemeral.id);
    }

    return { order, template: masterTemplate };
  }

  private async insertEphemeralBlankTemplate(
    type: OrderDocType,
    actor: OrdersActor,
    content: OrderContent
  ): Promise<OrderTemplateRecord> {
    const ts = nowIso();
    const template: OrderTemplateRecord = {
      id: randomUUID(),
      type,
      productId: `blank-${type.toLowerCase()}-${randomUUID()}`,
      productName: "",
      productCode: "",
      brandClient: null,
      version: 1,
      status: "OBSOLETA",
      content: normalizeOrderContent(content),
      changeReason: "Plantilla técnica de borrador vacío (no maestra)",
      sourceFile: null,
      previousVersionId: null,
      createdBy: actor.email,
      updatedBy: actor.email,
      createdAt: ts,
      updatedAt: ts,
    };
    return this.repo.insertTemplate(template);
  }

  private assertAssignedSectorAllowed(
    type: OrderDocType,
    actor: OrdersActor,
    assigned: OrderAssignedSector
  ) {
    if (type === "OE") {
      if (assigned !== "ELABORACION" && assigned !== SIN_ASIGNAR) {
        throw new OrdersValidationError(
          "Las OE se asignan a ELABORACION o quedan sin asignar."
        );
      }
      return;
    }
    if (
      assigned !== "ENVASADO_MASIVO" &&
      assigned !== "ENVASADO_PREMIUM" &&
      assigned !== SIN_ASIGNAR
    ) {
      throw new OrdersValidationError(
        "Las OA se asignan a Masivo, Premium o quedan sin asignar."
      );
    }
    if (actor.sector === "ENVASADO_MASIVO" && assigned !== "ENVASADO_MASIVO") {
      throw new OrdersValidationError("Masivo solo puede crear OA asignadas a Masivo.");
    }
    if (actor.sector === "ENVASADO_PREMIUM" && assigned !== "ENVASADO_PREMIUM") {
      throw new OrdersValidationError("Premium solo puede crear OA asignadas a Premium.");
    }
    if (actor.sector === "CODIFICADO" && assigned !== SIN_ASIGNAR) {
      throw new OrdersValidationError(
        "Codificado crea borradores sin asignar; Producción/Calidad asignan después."
      );
    }
  }

  private async persistNewOrder(args: {
    type: OrderDocType;
    template: OrderTemplateRecord;
    snapshot: OrderContent;
    normalized: OrderContent;
    product: string;
    client: string;
    code: string;
    lot: string;
    assignedSector: OrderAssignedSector;
    status: OperationalOrderRecord["status"];
    linkedWorkItemId: string | null;
    actor: OrdersActor;
    formulaProductId?: string | null;
    formulaVersionId?: string | null;
    formulaVersionHash?: string | null;
  }) {
    const year = new Date().getFullYear();
    const orderNumber = await this.repo.nextOrderNumber(args.type, year);
    const ts = nowIso();
    const order: OperationalOrderRecord = {
      id: randomUUID(),
      orderNumber,
      type: args.type,
      templateId: args.template.id,
      templateVersion: args.template.version,
      templateSnapshot: args.snapshot,
      product: args.product,
      client: args.client,
      code: args.code,
      lot: args.lot,
      assignedSector: args.assignedSector,
      formulaProductId: args.formulaProductId ?? null,
      formulaVersionId: args.formulaVersionId ?? null,
      formulaVersionHash: args.formulaVersionHash ?? null,
      status: args.status,
      formData: args.normalized,
      completionPercentage: computeCompletionPercentage(args.normalized),
      revision: 1,
      version: 1,
      linkedWorkItemId: args.linkedWorkItemId,
      reviewedAt: null,
      reviewedBy: null,
      completedAt: null,
      completedBy: null,
      createdBy: args.actor.email,
      updatedBy: args.actor.email,
      createdAt: ts,
      updatedAt: ts,
      deletedAt: null,
      deletedBy: null,
      deleteReason: null,
    };
    const saved = await this.repo.insertOrder(order);
    await this.repo.insertOrderVersion({
      id: randomUUID(),
      orderId: saved.id,
      version: 1,
      snapshot: saved,
      event: "create",
      reason: null,
      createdBy: args.actor.email,
      createdAt: ts,
    });
    await this.repo.appendAudit({
      orderId: saved.id,
      eventType: "ORDER_CREATED",
      actor: args.actor.email,
      actorSector: args.actor.sector,
      metadata: {
        orderNumber: saved.orderNumber,
        templateId: args.template.id,
        templateVersion: args.template.version,
        status: saved.status,
        emptyDraft: isEmptyDraftOrder(saved),
        snapshotTaken: true,
      },
    });
    // Sin notificación en creación/autoguardado de borradores.
    return saved;
  }

  /**
   * Crea una orden operativa desde contenido vacío (sin elegir maestra previa).
   * Opcionalmente deja también una plantilla maestra v1 VIGENTE.
   */
  async createOrderFromScratch(
    input: {
      type: OrderDocType;
      product?: string;
      code?: string;
      client?: string;
      lot?: string;
      assignedSector?: OrderAssignedSector | null;
      content?: OrderContent;
      alsoCreateMaster?: boolean;
      masterChangeReason?: string;
      confirmEmptyMaster?: boolean;
    },
    actor: OrdersActor
  ) {
    return this.createEmptyDraft(input, actor);
  }

  async listOrders(filters: ListOrdersFilters, actor: OrdersActor) {
    if (!actor.sector) throw new OrdersValidationError("Falta actorSectorId.");
    const type = filters.type;
    if (type) assertCanOrderAction(type, "view", actor);
    const scoped = { ...filters };
    // Ver eliminadas/archivadas (historial) queda restringido a los mismos
    // sectores que pueden eliminar OA — para el resto, se ignora en
    // silencio (se comporta como si no se hubiera pedido) en vez de
    // rechazar todo el listado.
    if (scoped.includeDeleted && !canDeleteOa(actor.sector)) {
      scoped.includeDeleted = false;
    }
    if (actor.sector === "ENVASADO_MASIVO" || actor.sector === "ENVASADO_PREMIUM") {
      scoped.type = "OA";
      scoped.assignedSector = actor.sector;
    }
    if (actor.sector === "ELABORACION") {
      scoped.type = scoped.type ?? "OE";
    }
    // CODIFICADO ve todas las OA (para codificar + sus borradores).
    return this.repo.listOrders(scoped);
  }

  async getOrder(id: string, actor: OrdersActor) {
    const order = await this.repo.getOrder(id);
    if (!order) throw new OrdersNotFoundError("Orden no encontrada.");
    assertCanAccessAssignedOrder(order.type, order.assignedSector, actor, "view", {
      createdBy: order.createdBy,
    });
    return order;
  }

  /** Control «Fórmula pendiente de verificación» de una OE (solo lectura). Si el banco no está disponible, aplica solo el autocontrol. */
  private async formulaCheckOf(order: OperationalOrderRecord) {
    const { checkOeFormula } = await import("@/lib/orders/oe-formula-check");
    let bank: import("@/lib/formulas/formula-bank-service").FormulaBankService | null = null;
    try {
      const { readyFormulaBank } = await import("@/lib/formulas/get-formula-bank");
      bank = await readyFormulaBank();
    } catch {
      bank = null;
    }
    if (order.formData.kind !== "OE") {
      throw new OrdersValidationError("La orden no es una OE.");
    }
    return checkOeFormula(order.formData, { formulaVersionId: order.formulaVersionId }, bank);
  }

  async getFormulaCheck(id: string, actor: OrdersActor) {
    const order = await this.getOrder(id, actor);
    if (order.type !== "OE") throw new OrdersValidationError("Solo las OE tienen control de fórmula.");
    return this.formulaCheckOf(order);
  }

  /**
   * Producción/Dirección verifican (o revocan) la fórmula de una OE contra la fuente aprobada. NO modifica porcentajes ni consumos:
   * solo registra quién la dio por buena para esta composición exacta (firma). Auditado.
   */
  async verifyFormula(id: string, actor: OrdersActor, input: { action: "verify" | "revoke"; note?: string }) {
    if (!canAuthorizeOeMpShortage(actor.sector)) {
      throw new OrdersForbiddenError("Solo Producción o Dirección pueden verificar la fórmula de una OE.");
    }
    const current = await this.repo.getOrder(id);
    if (!current) throw new OrdersNotFoundError("Orden no encontrada.");
    if (current.type !== "OE" || current.formData.kind !== "OE") throw new OrdersValidationError("Solo las OE tienen control de fórmula.");
    const { oeCompositionSignature } = await import("@/lib/formulas/oe-formula-compare");
    let formData: OeContent;
    if (input.action === "verify") {
      const note = (input.note ?? "").trim();
      if (note.length < 3) throw new OrdersValidationError("Indicá contra qué archivo/versión de fórmula aprobada verificaste la OE.");
      formData = {
        ...current.formData,
        formulaVerification: {
          status: "VERIFICADA",
          signature: oeCompositionSignature(current.formData.materials),
          by: actor.email,
          at: new Date().toISOString(),
          note,
        },
      };
    } else {
      const { formulaVerification: _drop, ...rest } = current.formData;
      void _drop;
      formData = rest;
    }
    const updated = await this.repo.updateOrderOptimistic(id, current.version, {
      formData,
      completionPercentage: current.completionPercentage,
      status: current.status,
      lot: current.lot,
      client: current.client,
      code: current.code,
      product: current.product,
      updatedBy: actor.email,
    });
    if (!updated) throw new OrdersConflictError("Otro usuario modificó esta orden. Actualizá y volvé a intentar.", (await this.repo.getOrder(id)) ?? current);
    await this.repo.appendAudit({
      orderId: id,
      eventType: input.action === "verify" ? "OE_FORMULA_VERIFICADA" : "OE_FORMULA_VERIFICACION_REVOCADA",
      actor: actor.email,
      actorSector: actor.sector,
      metadata: { orderNumber: updated.orderNumber, note: input.note ?? null },
    });
    return { order: updated, check: await this.formulaCheckOf(updated) };
  }

  /**
   * Auditoría SOLO LECTURA de todas las OE: por cada OE, las filas con diferencias contra la versión vinculada del banco (o el
   * autocontrol de suma) y las versiones del banco con % reescalados por el parser anterior. No modifica nada.
   */
  async auditFormulas(actor: OrdersActor, opts?: { pendingOnly?: boolean }) {
    if (!canAuthorizeOeMpShortage(actor.sector)) {
      throw new OrdersForbiddenError("Solo Producción o Dirección pueden auditar fórmulas.");
    }
    const rows: Array<{
      cliente: string; producto: string; oe: string; orderId: string; estadoOe: string; materiaPrima: string; codigo: string;
      pctOriginal: number | null; pctMostrado: number | null; diferencia: number | null; revision: string;
    }> = [];
    const summary = { oeRevisadas: 0, oeConDiferencias: 0, oeVerificadas: 0, oePendientesOEnProceso: 0 };
    let page = 1;
    for (;;) {
      const res = await this.repo.listOrders({ type: "OE", tab: "all", page, pageSize: 200, sort: "fecha_desc" });
      for (const o of res.items) {
        if (o.formData.kind !== "OE") continue;
        const fc = await this.formulaCheckOf(o);
        summary.oeRevisadas += 1;
        if (fc.verified) summary.oeVerificadas += 1;
        if (fc.issues.length === 0) continue;
        summary.oeConDiferencias += 1;
        if (o.status !== "COMPLETA" && o.status !== "ARCHIVADA" && o.status !== "ANULADA") summary.oePendientesOEnProceso += 1;
        const revision = fc.verified ? "VERIFICADA_MANUALMENTE" : "PENDIENTE_DE_VERIFICACION";
        const bad = fc.evaluation.rows.filter((r) => r.status !== "OK");
        const list = bad.length
          ? bad
          : [{ materiaPrima: "(toda la fórmula)", codigo: "", pctAprobado: null, pctOe: fc.evaluation.oePctSum, diferencia: null, status: "OK" as const }];
        for (const r of list) {
          rows.push({
            cliente: o.client, producto: o.product, oe: o.orderNumber, orderId: o.id, estadoOe: o.status,
            materiaPrima: r.materiaPrima, codigo: r.codigo, pctOriginal: r.pctAprobado, pctMostrado: r.pctOe, diferencia: r.diferencia,
            revision: `${revision}${fc.issues.length ? ` · ${fc.issues.join(",")}` : ""}`,
          });
        }
      }
      if (res.items.length < 200 || page >= 50) break;
      page += 1;
    }
    let suspectBankVersions: Array<Record<string, unknown>> = [];
    try {
      const { readyFormulaBank } = await import("@/lib/formulas/get-formula-bank");
      suspectBankVersions = (await readyFormulaBank()).listSuspectDerivedVersions();
    } catch {
      suspectBankVersions = [];
    }
    const out = opts?.pendingOnly ? rows.filter((r) => r.revision.startsWith("PENDIENTE")) : rows;
    return { summary, rows: out, suspectBankVersions };
  }

  async saveProgress(id: string, input: PatchOrderInput, actor: OrdersActor) {
    return (await this.saveProgressWithConsumption(id, input, actor)).order;
  }

  /**
   * Guardar avance. Con `registerMpConsumption` (botón «Guardar avance» de Elaboración) además contabiliza en Stock MP el consumo
   * REAL ya informado (KG REAL UTILIZADO + código MP + lote) por diferencia contra lo ya registrado de esta OE. No entrega ni
   * aprueba nada, y nunca bloquea el guardado: lo incompleto queda pendiente de regularización; el stock insuficiente se descuenta igual
   * (el saldo queda negativo, con advertencia).
   */
  async saveProgressWithConsumption(id: string, input: PatchOrderInput, actor: OrdersActor) {
    const current = await this.repo.getOrder(id);
    if (!current) throw new OrdersNotFoundError("Orden no encontrada.");
    assertOeNotDeleted(current);
    if (
      current.status === "COMPLETA" ||
      current.status === "COMPLETA_CON_PENDIENTES" ||
      current.status === "ARCHIVADA"
    ) {
      throw new OrdersForbiddenError(
        "Una orden completa no se edita directamente. Debe devolverse para corrección."
      );
    }
    if (current.status === "ANULADA") {
      throw new OrdersForbiddenError("La orden está anulada.");
    }

    const ownCodificadoDraft =
      actor.sector === "CODIFICADO" &&
      current.type === "OA" &&
      current.assignedSector === SIN_ASIGNAR &&
      current.createdBy === actor.email;

    const isCodificadoOnly =
      actor.sector === "CODIFICADO" && current.type === "OA" && !ownCodificadoDraft;
    const isMpFormulaOnly =
      actor.sector === "MATERIA_PRIMA" && current.type === "OE";

    if (isCodificadoOnly) {
      assertCanOrderAction("OA", "edit_codificado", actor);
    } else if (isMpFormulaOnly) {
      assertCanOrderAction("OE", "edit_formula", actor);
    } else if (ownCodificadoDraft) {
      assertCanOrderAction("OA", "save_progress", actor);
    } else {
      assertCanAccessAssignedOrder(
        current.type,
        current.assignedSector,
        actor,
        "save_progress",
        { createdBy: current.createdBy }
      );
    }

    assertOrderTypeMatch(current.type, input.formData);
    let nextForm = normalizeOrderContent(input.formData);

    if (isCodificadoOnly && current.formData.kind === "OA" && nextForm.kind === "OA") {
      // Codificado en OA asignada: solo etiquetado. No toca materiales/rendimientos.
      nextForm = {
        ...current.formData,
        etiquetadoCodificado: nextForm.etiquetadoCodificado,
        etiquetadoCodificadoLegalText: current.formData.etiquetadoCodificadoLegalText,
      };
    }

    if (current.formData.kind === "OE" && nextForm.kind === "OE") {
      const canFormula = canOrderAction("OE", "edit_formula", actor.sector);
      if (!canFormula) {
        nextForm = normalizeOrderContent(
          applyElaboracionMaterialPatch(current.formData, nextForm, actor.email)
        );
        if (nextForm.kind === "OE") {
          nextForm = {
            ...nextForm,
            procedureSteps: current.formData.procedureSteps,
            processControl: {
              ...nextForm.processControl,
              aspectoSpec: current.formData.processControl.aspectoSpec,
              colorSpec: current.formData.processControl.colorSpec,
              olorSpec: current.formData.processControl.olorSpec,
              phSpec: current.formData.processControl.phSpec,
              viscosidadSpec: current.formData.processControl.viscosidadSpec,
            },
          };
        }
      }
      if (isMpFormulaOnly && nextForm.kind === "OE") {
        nextForm = normalizeOrderContent({
          ...current.formData,
          materials: nextForm.materials,
          procedureSteps: nextForm.procedureSteps,
          processControl: {
            ...current.formData.processControl,
            aspectoSpec: nextForm.processControl.aspectoSpec,
            colorSpec: nextForm.processControl.colorSpec,
            olorSpec: nextForm.processControl.olorSpec,
            phSpec: nextForm.processControl.phSpec,
            viscosidadSpec: nextForm.processControl.viscosidadSpec,
          },
        });
      }
      if (nextForm.kind === "OE") {
        // autoPrep lo escribe solo la preparación automática (lib/planning/oe-auto-prep.ts): un guardado desde la
        // pantalla nunca lo cambia (ni lo borra), así el origen de la fórmula y los lotes sigue siendo confiable.
        const { autoPrep: _ignored, formulaVerification: _ignoredVerif, ...rest } = nextForm;
        void _ignored;
        void _ignoredVerif;
        nextForm = current.formData.autoPrep ? { ...rest, autoPrep: current.formData.autoPrep } : rest;
        // La verificación de fórmula solo la escribe verifyFormula (Producción/Dirección): un guardado nunca la crea ni la borra
        // (si cambia la composición, la firma deja de coincidir y la OE vuelve a quedar pendiente de verificación).
        if (current.formData.formulaVerification) nextForm = { ...nextForm, formulaVerification: current.formData.formulaVerification };
        // Hojas de elaboración (tambores/ollas): la estructura sale SIEMPRE de la fórmula de la OE y solo se aceptan
        // datos operativos. Materia Prima (solo fórmula) no toca las hojas: conserva las actuales.
        if (current.formData.kind === "OE") {
          const incomingSheets = isMpFormulaOnly ? current.formData.sheets : (input.formData as OeContent).sheets;
          const merged = mergeSheets({ ...current.formData, materials: nextForm.materials }, incomingSheets, actor.email);
          nextForm = { ...nextForm, sheets: merged };
        }
        assertAjusteValid(nextForm);
      }
    }

    const headerProduct =
      input.product ??
      (nextForm.kind === "OE" ? nextForm.header.productName : nextForm.header.productName);
    const headerClient =
      input.client ??
      (nextForm.kind === "OE" ? nextForm.header.client : nextForm.header.client);
    const headerCode =
      input.code ??
      (nextForm.kind === "OE" ? nextForm.header.code : nextForm.header.productCode);
    const headerLot =
      input.lot ?? (nextForm.kind === "OE" ? nextForm.header.lot : nextForm.header.lot);

    const updated = await this.repo.updateOrderOptimistic(id, input.expectedVersion, {
      formData: nextForm,
      completionPercentage: computeCompletionPercentage(nextForm),
      // BORRADOR permanece BORRADOR al guardar avance.
      status: current.status === "PENDIENTE" ? "EN_PROCESO" : current.status,
      lot: headerLot,
      client: headerClient,
      code: headerCode,
      product: headerProduct,
      updatedBy: actor.email,
      ...(input.formulaProductId !== undefined
        ? { formulaProductId: input.formulaProductId }
        : {}),
      ...(input.formulaVersionId !== undefined
        ? { formulaVersionId: input.formulaVersionId }
        : {}),
      ...(input.formulaVersionHash !== undefined
        ? { formulaVersionHash: input.formulaVersionHash }
        : {}),
    });
    if (!updated) {
      const fresh = await this.repo.getOrder(id);
      if (!fresh) throw new OrdersNotFoundError("Orden no encontrada.");
      throw new OrdersConflictError(
        "Otro usuario modificó esta orden. Actualizá y revisá las diferencias.",
        fresh
      );
    }
    let mpConsumption: import("@/lib/orders/oe-stock-op").OeProgressConsumption | null = null;
    const formulaPending =
      input.registerMpConsumption === true && current.type === "OE" && updated.formData.kind === "OE" && !isMpFormulaOnly
        ? (await this.formulaCheckOf(updated)).pending
        : false;
    if (formulaPending) {
      // Contención: con la fórmula pendiente de verificación NO se contabilizan consumos de MP (no se toca lo ya registrado).
      const { FORMULA_PENDING_MESSAGE } = await import("@/lib/orders/oe-formula-check");
      mpConsumption = { applied: [], pendingIssues: [FORMULA_PENDING_MESSAGE], shortages: [] };
    } else if (input.registerMpConsumption === true && current.type === "OE" && updated.formData.kind === "OE" && !isMpFormulaOnly) {
      try {
        const { runOeStockOp, registerOeProgressConsumption } = await import("@/lib/orders/oe-stock-op");
        const oeContent = updated.formData;
        mpConsumption = await runOeStockOp(actor, (ctx) =>
          registerOeProgressConsumption(ctx, actor, {
            oeId: id,
            orderNumber: updated.orderNumber,
            orderVersion: updated.version,
            orderStatus: updated.status,
            materials: consumptionMaterials(oeContent),
          })
        );
        if (mpConsumption.applied.length > 0 || mpConsumption.pendingIssues.length > 0 || mpConsumption.shortages.length > 0) {
          await this.repo.appendAudit({
            orderId: id,
            eventType: mpConsumption.applied.length > 0 ? "OE_MP_CONSUMO_AVANCE" : "OE_MP_CONSUMO_PENDIENTE",
            actor: actor.email,
            actorSector: actor.sector,
            metadata: {
              orderNumber: updated.orderNumber,
              oeVersion: updated.version,
              movimientos: mpConsumption.applied,
              pendientes: mpConsumption.pendingIssues,
              faltantes: mpConsumption.shortages,
            },
          });
        }
      } catch (err) {
        // El avance ya está guardado: el consumo queda pendiente y se reintenta (por diferencia) en el próximo guardado o al entregar.
        console.error("[orders] consumo de MP al guardar avance", err);
        mpConsumption = { applied: [], pendingIssues: ["No se pudo contabilizar el consumo de materias primas ahora. Queda pendiente y se reintenta al volver a guardar."], shortages: [] };
      }
    }
    const formulaChanged =
      current.formData.kind === "OE" &&
      updated.formData.kind === "OE" &&
      didFormulaChange(current.formData, updated.formData);
    await this.repo.appendAudit({
      orderId: id,
      eventType: formulaChanged ? "ORDER_FORMULA_CHANGED" : "ORDER_SAVE_PROGRESS",
      actor: actor.email,
      actorSector: actor.sector,
      metadata: {
        version: updated.version,
        formulaChanged,
        templateUnchanged: true,
      },
    });
    // Sin notificación en autoguardado.
    return { order: updated, mpConsumption };
  }

  async deleteEmptyDraft(id: string, actor: OrdersActor) {
    const current = await this.repo.getOrder(id);
    if (!current) throw new OrdersNotFoundError("Orden no encontrada.");
    assertCanOrderAction(current.type, "delete_draft", actor);
    if (!canDeleteEmptyDraft(current, actor)) {
      throw new OrdersForbiddenError(
        "Solo se pueden eliminar borradores vacíos no entregados (creador, Producción o Calidad)."
      );
    }
    const ok = await this.repo.deleteOrder(id);
    if (!ok) throw new OrdersNotFoundError("Orden no encontrada.");
    await this.repo.appendAudit({
      orderId: null,
      eventType: "ORDER_DRAFT_DELETED",
      actor: actor.email,
      actorSector: actor.sector,
      metadata: {
        orderId: id,
        orderNumber: current.orderNumber,
        type: current.type,
      },
    });
    return { deleted: true, orderNumber: current.orderNumber };
  }

  async deliver(
    id: string,
    actor: OrdersActor,
    confirm: boolean,
    opts?: {
      allowIncomplete?: boolean;
      allowNegativeMeStock?: boolean;
      negativeMeStockReason?: string;
      includeDesechadosMe?: boolean;
      /** Observación opcional al completar OE (Elaboración). */
      observation?: string | null;
      /** OE: entregar aunque el stock de MP quede negativo (solo Producción/Dirección, con motivo). */
      allowNegativeMpStock?: boolean;
      negativeMpStockReason?: string;
    }
  ) {
    if (!confirm) {
      throw new OrdersValidationError(
        "Confirmación requerida: ¿Confirmás que la orden está completa?"
      );
    }
    const current = await this.repo.getOrder(id);
    if (!current) throw new OrdersNotFoundError("Orden no encontrada.");
    // Una OE eliminada nunca vuelve a generar movimientos de inventario.
    assertOeNotDeleted(current);
    // OE: Producción/Dirección no entregan, salvo para autorizar un faltante de MP (lo valida el descuento).
    const mpShortageAuthorizer =
      current.type === "OE" &&
      !canOrderAction("OE", "deliver", actor.sector) &&
      canAuthorizeOeMpShortage(actor.sector);
    if (!mpShortageAuthorizer) {
      assertCanAccessAssignedOrder(
        current.type,
        current.assignedSector,
        actor,
        "deliver",
        { createdBy: current.createdBy }
      );
    }
    // Una OE marcada «COMPLETA CON DATOS PENDIENTES» (estado histórico) se puede entregar/cerrar: pasa a COMPLETA y el descuento
    // de MP es idempotente (no se descuenta dos veces). Solo una OE ya COMPLETA, o una OA completa, rechaza una nueva entrega.
    const alreadyDone = current.type === "OE" ? current.status === "COMPLETA" : current.status === "COMPLETA" || current.status === "COMPLETA_CON_PENDIENTES";
    if (alreadyDone) {
      throw new OrdersValidationError("La orden ya está completa.");
    }

    if (current.type === "OE") {
      const fc = await this.formulaCheckOf(current);
      if (fc.pending) throw new OrdersValidationError(fc.message ?? "Fórmula pendiente de verificación.");
    }

    const classified = classifyDeliverMissing(current.formData);
    const missing = [...classified.critical, ...classified.secondary];
    // OE: los datos pendientes nunca frenan la entrega (sin confirmación excepcional); OA conserva su confirmación.
    const allowIncomplete = current.type === "OE" ? true : Boolean(opts?.allowIncomplete);
    // OE: lo de trazabilidad / stock / lote NO se puede omitir ni con confirmación excepcional. Completar no libera el lote.
    if (current.type === "OE" && classified.critical.length > 0) {
      throw new OrdersValidationError(
        `No se puede entregar la OE todavía: ${classified.critical.join(", ")}. ` +
          "Es necesario para identificar la orden y no comprometer el stock; el resto de los datos pueden quedar pendientes."
      );
    }
    if (missing.length > 0 && !allowIncomplete) {
      throw new OrdersValidationError(
        `Esta orden tiene información sin completar: ${missing.join(", ")}. ` +
          "Podés guardarla como borrador o entregarla con campos pendientes."
      );
    }

    // Pre-check stock ME (sin mutar) antes de marcar la OA como entregada
    if (current.type === "OA" && current.formData.kind === "OA") {
      const { getInventoryService, memoryInventoryRepo } = await import(
        "@/lib/inventory/get-inventory-service"
      );
      const { hydrateInventoryFromNeon } = await import("@/lib/inventory/neon-persist");
      const { previewOaMeShortages, assertNoSilentNegative } = await import(
        "@/lib/inventory/me-oa-bridge"
      );
      const { InventoryValidationError } = await import("@/lib/inventory/inventory-service");
      await hydrateInventoryFromNeon(memoryInventoryRepo);
      let shortages: ReturnType<typeof previewOaMeShortages>;
      try {
        shortages = previewOaMeShortages(getInventoryService(), actor, current);
      } catch (err) {
        // Código inexistente o ambiguo en el Inventario ME: error claro para el operario (no se crea ni se descuenta nada).
        if (err instanceof InventoryValidationError) throw new OrdersValidationError(err.message);
        throw err;
      }
      try {
        assertNoSilentNegative(shortages);
      } catch (err) {
        if (err instanceof InventoryValidationError) {
          throw new MeStockShortageError(
            err.message,
            err.shortages ?? shortages
          );
        }
        throw err;
      }
    }

    const ts = nowIso();
    // OE: el estado principal es COMPLETA aunque queden datos secundarios pendientes (se muestra un indicador aparte).
    // OA conserva su estado histórico COMPLETA_CON_PENDIENTES.
    const status = current.type === "OE" ? "COMPLETA" : missing.length > 0 ? "COMPLETA_CON_PENDIENTES" : "COMPLETA";
    let normalized = normalizeOrderContent(current.formData);
    if (normalized.kind === "OE" && classified.secondary.length > 0) {
      normalized = { ...normalized, completion: { pendingAtCompletion: classified.secondary, confirmedBy: actor.email, confirmedAt: ts, resolved: [] } };
    }
    if (normalized.kind === "OE") {
      normalized = normalizeOrderContent(
        mergeOeDeliveryObservation(
          normalized,
          opts?.observation,
          actor.email,
          ts
        )
      );
    }
    // Una entrega nueva (p. ej. tras «devolver para corrección») parte sin la marca de descuento pendiente de la anterior.
    if (normalized.kind === "OE" && normalized.completion) {
      const c = normalized.completion;
      normalized = {
        ...normalized,
        completion: { ...c, pendingAtCompletion: c.pendingAtCompletion.filter((f) => f !== MP_CONSUMO_PENDIENTE), resolved: c.resolved.filter((r) => r.field !== MP_CONSUMO_PENDIENTE) },
      };
    }
    const commitDelivery = async (mpPending?: unknown) => {
      let formData = normalized;
      if (mpPending && formData.kind === "OE") {
        const rec = formData.completion ?? { pendingAtCompletion: [], confirmedBy: actor.email, confirmedAt: ts, resolved: [] };
        formData = { ...formData, completion: { ...rec, pendingAtCompletion: [...rec.pendingAtCompletion, MP_CONSUMO_PENDIENTE] } };
      }
      const u = await this.repo.updateOrderOptimistic(id, current.version, {
        status,
        completedAt: ts,
        completedBy: actor.email,
        updatedBy: actor.email,
        formData,
        completionPercentage:
          missing.length > 0 ? computeCompletionPercentage(normalized) : 100,
      });
      if (!u) {
        const fresh = await this.repo.getOrder(id);
        throw new OrdersConflictError("Conflicto al entregar.", fresh!);
      }
      return u;
    };
    let updated: Awaited<ReturnType<typeof commitDelivery>>;
    let mpConsumption: import("@/lib/orders/oe-stock-op").OeConsumptionResult | null = null;
    if (current.type === "OE" && normalized.kind === "OE") {
      // Descuento de MP por los KG REALES (código MP + lote), en UNA transacción con la entrega. El consumo real se descuenta
      // SIEMPRE (el stock insuficiente deja el saldo negativo, con advertencia); solo las filas sin datos suficientes quedan
      // pendientes. Un reintento no descuenta dos veces.
      const oeContent = normalized;
      const { runOeStockOp, consumeOeStock } = await import("@/lib/orders/oe-stock-op");
      const out = await runOeStockOp(actor, async (ctx) => {
        const r = await consumeOeStock(ctx, actor, {
          oeId: id,
          orderNumber: current.orderNumber,
          materials: consumptionMaterials(oeContent),
          authorizeNegative: opts?.allowNegativeMpStock ? { reason: opts.negativeMpStockReason ?? "" } : null,
          onlyToAuthorizeShortage: mpShortageAuthorizer,
          // Elaboración entrega SIEMPRE: si faltan códigos o kg reales de una fila, esa fila queda pendiente (no bloquea).
          soft: true,
          commitOrder: commitDelivery,
        });
        if (r.pending) {
          // Filas sin datos suficientes (código/kg/lote): lo identificable se descontó igual; estas quedan pendientes.
          await this.repo.appendAudit({
            orderId: id,
            eventType: "OE_MP_CONSUMO_PENDIENTE",
            actor: actor.email,
            actorSector: actor.sector,
            metadata: {
              orderNumber: current.orderNumber,
              oeVersion: r.order.version,
              motivo: "datos incompletos",
              issues: r.pending.issues,
              faltantes: [],
              movimientos: r.result?.applied.length ?? 0,
            },
          });
        }
        if (r.result) {
          await this.repo.appendAudit({
            orderId: id,
            eventType: "OE_MP_CONSUMO",
            actor: actor.email,
            actorSector: actor.sector,
            metadata: {
              orderNumber: current.orderNumber,
              oeVersion: r.order.version,
              consumos: r.result.lines.map((l) => ({ codigo: l.codigo, lote: l.lote, kgReal: l.kg, materiaPrima: l.materiaPrima })),
              movimientos: r.result.applied,
              lotes: r.result.lots,
              // El stock insuficiente no bloquea ni pide autorización: el saldo queda negativo y se deja constancia.
              stockNegativo: r.result.shortages.length > 0 ? { faltantes: r.result.shortages } : null,
            },
          });
        }
        return r;
      }).catch(async (err) => {
        // Error TÉCNICO (no una MP incompleta): con base de datos la transacción se revierte entera; si la entrega quedó registrada
        // sin su descuento, se marca como pendiente para reintentar (solo lo que falta, sin repetir movimientos ya hechos).
        await this.markMpTechnicalError(id, actor, err);
        throw err;
      });
      updated = out.order;
      mpConsumption = out.result;
    } else {
      updated = await commitDelivery();
    }

    if (updated.type === "OA" && updated.formData.kind === "OA") {
      const { getInventoryService, memoryInventoryRepo } = await import(
        "@/lib/inventory/get-inventory-service"
      );
      const { hydrateInventoryFromNeon, persistInventorySnapshot } = await import(
        "@/lib/inventory/neon-persist"
      );
      const { applyOaDeliveryToMe } = await import("@/lib/inventory/me-oa-bridge");
      await hydrateInventoryFromNeon(memoryInventoryRepo);
      try {
        applyOaDeliveryToMe(getInventoryService(), actor, updated, { includeDesechados: opts?.includeDesechadosMe });
        // La persistencia es UNA transacción con la guarda de stock negativo: si dos entregas compiten por el mismo stock, la segunda falla entera.
        await persistInventorySnapshot(memoryInventoryRepo);
        // El mapa nunca queda con más cantidad que el stock real: lo consumido por la OA se descuenta de las posiciones (best-effort, auditado).
        const { syncMeAfterWrite } = await import("@/lib/ubicaciones/me-sync-hooks");
        const { extractOaMeConsumption } = await import("@/lib/inventory/me-oa-bridge");
        await syncMeAfterWrite({ email: actor.email, sector: actor.sector, displayName: actor.displayName } as never, { codes: extractOaMeConsumption(updated.formData as never).map((l) => l.codigo) });
      } catch (err) {
        // La OA NO queda entregada si sus movimientos de ME fallaron: se restituye su estado anterior (el contenido cargado se conserva) y se re-hidrata la memoria.
        await hydrateInventoryFromNeon(memoryInventoryRepo, { force: true }).catch(() => undefined);
        await this.repo
          .updateOrderOptimistic(id, updated.version, {
            status: current.status,
            completedAt: current.completedAt ?? null,
            completedBy: current.completedBy ?? null,
            updatedBy: actor.email,
            formData: current.formData,
            completionPercentage: current.completionPercentage,
          } as never)
          .catch((e) => console.error("[orders] no se pudo restituir la OA tras un fallo de stock ME", e));
        const status = (err as { status?: number } | null)?.status;
        if (err instanceof Error && (err.name === "MeNegativeStockError" || status === 422)) throw new OrdersValidationError(err.message);
        throw err;
      }
    }

    await this.repo.insertOrderVersion({
      id: randomUUID(),
      orderId: id,
      version: updated.revision,
      snapshot: updated,
      event: missing.length > 0 ? "deliver_incomplete" : "deliver",
      reason: missing.length > 0 ? missing.join(", ") : null,
      createdBy: actor.email,
      createdAt: ts,
    });
    await this.repo.appendAudit({
      orderId: id,
      eventType: missing.length > 0 ? "ORDER_DELIVERED_INCOMPLETE" : "ORDER_DELIVERED",
      actor: actor.email,
      actorSector: actor.sector,
      metadata: {
        orderNumber: updated.orderNumber,
        templateId: updated.templateId,
        templateUnchanged: true,
        pendingFields: missing,
        exceptionalConfirmation: missing.length > 0,
        confirmedAt: ts,
        status,
        meStockNegativeAllowed: Boolean(opts?.allowNegativeMeStock),
        mpStockNegativeAuthorized: mpConsumption?.negativeAuthorized ?? false,
        deliveryObservation:
          updated.formData.kind === "OE"
            ? updated.formData.deliveryObservation
            : null,
      },
    });
    await notify(this.repo, {
      kind:
        current.type === "OE"
          ? missing.length
            ? "oe_completada_pendientes"
            : "oe_completada"
          : missing.length
            ? "oa_completada_pendientes"
            : "oa_completada",
      title:
        current.type === "OE"
          ? missing.length
            ? "OE entregada con pendientes"
            : "OE completada"
          : missing.length
            ? "OA entregada con pendientes"
            : "OA completada",
      message: `${updated.orderNumber} · ${updated.product || "Sin completar"} · ${actor.sector}`,
      // Circuito sin Calidad: el aviso operativo de OE/OA completada va a Producción (Calidad ya no es destinataria).
      sectors: ["PRODUCCION"],
      href: `/os?view=${current.type === "OE" ? "ordenes-elaboracion" : "ordenes-acondicionamiento"}&orderId=${id}`,
      orderId: id,
    });
    return updated;
  }

  /**
   * Regulariza el descuento de MP de una OE YA ENTREGADA cuyo consumo quedó pendiente (faltaban códigos/kg/lote o
   * alcanzaba el stock). Opcionalmente completa/corrige filas (CÓDIGO MP, LOTE, KG REAL) — solo mientras no se haya
   * descontado nada — y procesa el descuento UNA sola vez (idempotente), con auditoría. No toca la entrega original.
   * Si siguen faltando datos o stock, no cambia nada y devuelve lo que falta (`MpConsumptionIncompleteError` / `MpStockShortageError`).
   */
  /** Deja constancia de un error técnico del descuento y, si la OE quedó entregada sin descontar, la marca pendiente para reintentar. */
  private async markMpTechnicalError(id: string, actor: OrdersActor, err: unknown) {
    try {
      const fresh = await this.repo.getOrder(id);
      if (!fresh || fresh.formData.kind !== "OE") return;
      if (fresh.status === "COMPLETA" && !hasMpConsumoPendiente(fresh.formData)) {
        const rec = fresh.formData.completion ?? { pendingAtCompletion: [], confirmedBy: actor.email, confirmedAt: nowIso(), resolved: [] };
        await this.repo.updateOrderOptimistic(id, fresh.version, {
          updatedBy: actor.email,
          formData: { ...fresh.formData, completion: { ...rec, pendingAtCompletion: [...rec.pendingAtCompletion, MP_CONSUMO_PENDIENTE] } },
        });
      }
      await this.repo.appendAudit({
        orderId: id,
        eventType: "OE_MP_CONSUMO_ERROR_TECNICO",
        actor: actor.email,
        actorSector: actor.sector,
        metadata: { orderNumber: fresh.orderNumber, error: err instanceof Error ? err.message : String(err) },
      });
    } catch (e) {
      console.error("[orders] no se pudo registrar el error técnico del descuento de MP", e);
    }
  }

  async settleMpConsumption(
    id: string,
    actor: OrdersActor,
    opts?: {
      rows?: Array<{ rowId: string; codigoMp?: string; lote?: string; kgReal?: number | null }>;
      allowNegativeMpStock?: boolean;
      negativeMpStockReason?: string;
    }
  ) {
    const current = await this.requireOrder(id);
    assertOeNotDeleted(current);
    if (current.type !== "OE" || current.formData.kind !== "OE") throw new OrdersValidationError("Solo las OE descuentan materias primas.");
    const sectorOk = canOrderAction("OE", "edit", actor.sector) || canAuthorizeOeMpShortage(actor.sector);
    if (!sectorOk) throw new OrdersForbiddenError("Tu sector no puede regularizar el descuento de materias primas.");
    if (current.status !== "COMPLETA" && current.status !== "COMPLETA_CON_PENDIENTES") {
      throw new OrdersValidationError("La OE todavía no fue entregada: el descuento se procesa al entregarla.");
    }
    const fd = current.formData;
    const record = fd.completion;
    const isPending = Boolean(record?.pendingAtCompletion.includes(MP_CONSUMO_PENDIENTE) && !record.resolved.some((r) => r.field === MP_CONSUMO_PENDIENTE));
    if (!isPending) throw new OrdersValidationError("El descuento de materias primas de esta OE ya fue procesado.");

    const ts = nowIso();
    const patches = new Map((opts?.rows ?? []).map((r) => [r.rowId, r]));
    const changes: Array<{ rowId: string; campo: string; antes: unknown; despues: unknown }> = [];
    const patchRow = <T extends { id: string; codigoMp: string; lote: string; kgReal: number | null }>(m: T): T => {
      const pr = patches.get(m.id);
      if (!pr) return m;
      const next = { ...m };
      if (pr.codigoMp !== undefined && pr.codigoMp.trim() !== m.codigoMp) {
        changes.push({ rowId: m.id, campo: "codigoMp", antes: m.codigoMp, despues: pr.codigoMp.trim() });
        next.codigoMp = pr.codigoMp.trim();
      }
      if (pr.lote !== undefined && pr.lote.trim() !== m.lote) {
        changes.push({ rowId: m.id, campo: "lote", antes: m.lote, despues: pr.lote.trim() });
        next.lote = pr.lote.trim();
      }
      if (pr.kgReal !== undefined && pr.kgReal !== m.kgReal) {
        if (pr.kgReal != null && !(Number.isFinite(pr.kgReal) && pr.kgReal >= 0)) throw new OrdersValidationError("KG REAL UTILIZADO no puede ser negativo.");
        changes.push({ rowId: m.id, campo: "kgReal", antes: m.kgReal, despues: pr.kgReal });
        next.kgReal = pr.kgReal;
      }
      return next;
    };
    let content: OeContent = fd;
    if (patches.size > 0) {
      content = { ...fd, materials: fd.materials.map(patchRow), sheets: fd.sheets?.map((sh) => ({ ...sh, materials: sh.materials.map(patchRow) })) };
    }
    const resolveMarker = (c: OeContent): OeContent => {
      const rec = c.completion ?? { pendingAtCompletion: [], confirmedBy: actor.email, confirmedAt: ts, resolved: [] };
      return normalizeOrderContent({ ...c, completion: { ...rec, resolved: [...rec.resolved, { field: MP_CONSUMO_PENDIENTE, by: actor.email, at: ts }] } }) as OeContent;
    };
    const { runOeStockOp, consumeOeStock } = await import("@/lib/orders/oe-stock-op");
    const out = await runOeStockOp(actor, async (ctx) => {
      const r = await consumeOeStock(ctx, actor, {
        oeId: id,
        orderNumber: current.orderNumber,
        materials: consumptionMaterials(content),
        authorizeNegative: opts?.allowNegativeMpStock ? { reason: opts.negativeMpStockReason ?? "" } : null,
        // Una MP incompleta nunca impide descontar las demás: lo identificable se descuenta y lo incompleto sigue pendiente.
        soft: true,
        commitOrder: async (stillPending) => {
          const u = await this.repo.updateOrderOptimistic(id, current.version, { updatedBy: actor.email, formData: stillPending ? content : resolveMarker(content) });
          if (!u) {
            const fresh = await this.repo.getOrder(id);
            throw new OrdersConflictError("Conflicto al regularizar el descuento de MP.", fresh!);
          }
          return u;
        },
      });
      await this.repo.appendAudit({
        orderId: id,
        eventType: "OE_MP_CONSUMO",
        actor: actor.email,
        actorSector: actor.sector,
        metadata: {
          orderNumber: current.orderNumber,
          oeVersion: r.order.version,
          regularizacion: true,
          cambiosDeFilas: changes,
          consumos: r.result!.lines.map((l) => ({ codigo: l.codigo, lote: l.lote, kgReal: l.kg, materiaPrima: l.materiaPrima })),
          movimientos: r.result!.applied,
          lotes: r.result!.lots,
          stockNegativo: r.result!.shortages.length > 0 ? { faltantes: r.result!.shortages } : null,
        },
      });
      return r;
    });
    return out.order;
  }

  /**
   * Completa DESPUÉS los datos secundarios que quedaron pendientes al completar una OE (fecha, procedimiento, cantidad
   * obtenida, fecha de finalización). Solo llena campos que siguen vacíos; no reabre la elaboración, no toca materias
   * primas, lotes ni kg reales y no genera movimientos de stock. Queda auditado.
   */
  async completePendingFields(
    id: string,
    actor: OrdersActor,
    patch: { date?: string; fechaFin?: string; cantidadObtenida?: number | null; client?: string; quantityKg?: number | null; lot?: string }
  ) {
    const current = await this.requireOrder(id);
    assertOeNotDeleted(current);
    if (current.type !== "OE" || current.formData.kind !== "OE") throw new OrdersValidationError("Solo las OE tienen datos pendientes por completar.");
    if (current.status !== "COMPLETA" && current.status !== "COMPLETA_CON_PENDIENTES") throw new OrdersValidationError("La OE todavía no está completada: editala normalmente.");
    const sectorOk = canOrderAction("OE", "edit", actor.sector) || actor.sector === "PRODUCCION" || actor.sector === "DIRECCION";
    if (!sectorOk) throw new OrdersForbiddenError("Tu sector no puede completar datos pendientes de la OE.");
    const fd = current.formData;
    const filled: string[] = [];
    const next: OeContent = { ...fd, header: { ...fd.header }, processControl: { ...fd.processControl } };
    if (patch.date !== undefined && patch.date.trim() && !fd.header.date.trim()) {
      next.header.date = patch.date.trim();
      filled.push("Fecha");
    }
    if (patch.fechaFin !== undefined && patch.fechaFin.trim() && !fd.processControl.fechaFin.trim()) {
      next.processControl.fechaFin = patch.fechaFin.trim();
      filled.push("Fecha de finalización");
    }
    if (patch.cantidadObtenida != null && Number.isFinite(patch.cantidadObtenida) && patch.cantidadObtenida >= 0 && fd.processControl.cantidadObtenida == null) {
      next.processControl.cantidadObtenida = patch.cantidadObtenida;
      filled.push("Cantidad obtenida");
    }
    if (patch.client !== undefined && patch.client.trim() && !fd.header.client.trim()) {
      next.header.client = patch.client.trim();
      filled.push("Cliente");
    }
    if (patch.quantityKg != null && Number.isFinite(patch.quantityKg) && patch.quantityKg > 0 && fd.header.quantityKg == null) {
      next.header.quantityKg = patch.quantityKg;
      filled.push("Cantidad");
    }
    if (patch.lot !== undefined && patch.lot.trim() && !fd.header.lot.trim()) {
      next.header.lot = patch.lot.trim();
      filled.push("Lote");
    }
    if (filled.length === 0) throw new OrdersValidationError("No hay datos nuevos para guardar: solo se completan campos pendientes que sigan vacíos.");
    const ts = nowIso();
    const record = fd.completion ?? { pendingAtCompletion: [], confirmedBy: actor.email, confirmedAt: ts, resolved: [] };
    const finalContent = normalizeOrderContent({ ...next, completion: { ...record, resolved: [...record.resolved, ...filled.map((field) => ({ field, by: actor.email, at: ts }))] } });
    const updated = await this.repo.updateOrderOptimistic(id, current.version, { updatedBy: actor.email, formData: finalContent });
    if (!updated) {
      const fresh = await this.repo.getOrder(id);
      throw new OrdersConflictError("Conflicto al completar los datos pendientes.", fresh!);
    }
    await this.repo.appendAudit({
      orderId: id,
      eventType: "OE_DATOS_PENDIENTES_COMPLETADOS",
      actor: actor.email,
      actorSector: actor.sector,
      metadata: { orderNumber: current.orderNumber, fields: filled, stockMovements: 0 },
    });
    return updated;
  }

  async saveAsMaster(
    orderId: string,
    actor: OrdersActor,
    changeReason: string,
    confirm: boolean
  ) {
    if (!confirm) {
      throw new OrdersValidationError(
        "Confirmación requerida: Los cambios se utilizarán en las próximas órdenes."
      );
    }
    if (!changeReason.trim()) {
      throw new OrdersValidationError("Motivo de modificación obligatorio.");
    }
    const order = await this.repo.getOrder(orderId);
    if (!order) throw new OrdersNotFoundError("Orden no encontrada.");
    assertOeNotDeleted(order);

    const canDirect = ["CALIDAD", "PRODUCCION", "DIRECCION"].includes(actor.sector);
    if (!canDirect) {
      assertCanAccessAssignedOrder(
        order.type,
        order.assignedSector,
        actor,
        "propose_master"
      );
      return this.proposeMaster(order, actor, changeReason);
    }

    assertCanOrderAction(order.type, "save_as_master", actor);
    const currentTemplate = await this.repo.getTemplate(order.templateId);
    if (!currentTemplate) throw new OrdersNotFoundError("Plantilla no encontrada.");

    const newContent = normalizeOrderContent(order.formData);
    const diff = summarizeContentDiff(currentTemplate.content, newContent);
    await this.repo.markTemplateObsolete(currentTemplate.id);
    const ts = nowIso();
    const next: OrderTemplateRecord = {
      id: randomUUID(),
      type: currentTemplate.type,
      productId: currentTemplate.productId,
      productName: currentTemplate.productName,
      productCode: currentTemplate.productCode,
      brandClient: currentTemplate.brandClient,
      version: currentTemplate.version + 1,
      status: "VIGENTE",
      content: newContent,
      changeReason: changeReason.trim(),
      previousVersionId: currentTemplate.id,
      createdBy: actor.email,
      updatedBy: actor.email,
      createdAt: ts,
      updatedAt: ts,
    };
    const saved = await this.repo.insertTemplate(next);
    await this.repo.appendAudit({
      orderId,
      eventType: "TEMPLATE_MASTER_UPDATED",
      actor: actor.email,
      actorSector: actor.sector,
      metadata: {
        previousTemplateId: currentTemplate.id,
        newTemplateId: saved.id,
        version: saved.version,
        diff,
        orderUnchanged: true,
      },
    });
    // No modifica la orden actual ni órdenes anteriores
    return { template: saved, diff, proposal: null as TemplateChangeProposalRecord | null };
  }

  private async proposeMaster(
    order: OperationalOrderRecord,
    actor: OrdersActor,
    changeReason: string
  ) {
    const proposal: TemplateChangeProposalRecord = {
      id: randomUUID(),
      templateId: order.templateId,
      orderId: order.id,
      proposedChanges: normalizeOrderContent(order.formData),
      proposedBy: actor.email,
      proposedAt: nowIso(),
      status: "PENDIENTE",
      decidedBy: null,
      decidedAt: null,
      decisionReason: changeReason,
    };
    const saved = await this.repo.insertProposal(proposal);
    await this.repo.appendAudit({
      orderId: order.id,
      eventType: "TEMPLATE_CHANGE_PROPOSED",
      actor: actor.email,
      actorSector: actor.sector,
      metadata: { proposalId: saved.id },
    });
    await notify(this.repo, {
      kind: "template_proposal",
      title: "Propuesta de cambio de plantilla maestra",
      message: `${order.orderNumber} · ${order.product} · propuesta por ${actor.displayName}`,
      sectors: ["CALIDAD", "PRODUCCION"],
      href: `/os?view=ordenes&proposalId=${saved.id}`,
      orderId: order.id,
    });
    return { template: null, diff: summarizeContentDiff(order.templateSnapshot, order.formData), proposal: saved };
  }

  async decideProposal(
    proposalId: string,
    actor: OrdersActor,
    decision: "APROBADA" | "RECHAZADA",
    decisionReason: string
  ) {
    assertCanOrderAction("OE", "approve_master", actor);
    // approve_master is on both OE and OA maps for calidad/prod
    const proposal = await this.repo.getProposal(proposalId);
    if (!proposal) throw new OrdersNotFoundError("Propuesta no encontrada.");
    if (proposal.status !== "PENDIENTE") {
      throw new OrdersValidationError("La propuesta ya fue decidida.");
    }
    const template = await this.repo.getTemplate(proposal.templateId);
    if (!template) throw new OrdersNotFoundError("Plantilla no encontrada.");

    const ts = nowIso();
    if (decision === "RECHAZADA") {
      const updated = await this.repo.updateProposal(proposalId, {
        status: "RECHAZADA",
        decidedBy: actor.email,
        decidedAt: ts,
        decisionReason,
      });
      await notify(this.repo, {
        kind: "template_proposal_rejected",
        title: "Propuesta de plantilla rechazada",
        message: decisionReason || "Sin observaciones",
        sectors: ["CALIDAD", "PRODUCCION", "ELABORACION", "ENVASADO_MASIVO", "ENVASADO_PREMIUM"],
        href: null,
        orderId: proposal.orderId,
      });
      return { proposal: updated!, template: null };
    }

    await this.repo.markTemplateObsolete(template.id);
    const next: OrderTemplateRecord = {
      id: randomUUID(),
      type: template.type,
      productId: template.productId,
      productName: template.productName,
      productCode: template.productCode,
      brandClient: template.brandClient,
      version: template.version + 1,
      status: "VIGENTE",
      content: normalizeOrderContent(proposal.proposedChanges),
      changeReason: decisionReason || proposal.decisionReason || "Aprobación de propuesta",
      previousVersionId: template.id,
      createdBy: actor.email,
      updatedBy: actor.email,
      createdAt: ts,
      updatedAt: ts,
    };
    const savedTemplate = await this.repo.insertTemplate(next);
    const updated = await this.repo.updateProposal(proposalId, {
      status: "APROBADA",
      decidedBy: actor.email,
      decidedAt: ts,
      decisionReason,
    });
    await this.repo.appendAudit({
      orderId: proposal.orderId,
      eventType: "TEMPLATE_PROPOSAL_APPROVED",
      actor: actor.email,
      actorSector: actor.sector,
      metadata: { proposalId, newTemplateId: savedTemplate.id, version: savedTemplate.version },
    });
    await notify(this.repo, {
      kind: "template_proposal_approved",
      title: "Propuesta de plantilla aprobada",
      message: `Nueva versión v${savedTemplate.version} vigente para próximas órdenes.`,
      sectors: ["CALIDAD", "PRODUCCION", "ELABORACION", "ENVASADO_MASIVO", "ENVASADO_PREMIUM"],
      href: null,
      orderId: proposal.orderId,
    });
    return { proposal: updated!, template: savedTemplate };
  }

  async returnForCorrection(id: string, actor: OrdersActor, reason: string) {
    assertCanOrderAction(
      (await this.requireOrder(id)).type,
      "return",
      actor
    );
    const trimmed = normalizeOptionalReason(reason);
    const current = await this.requireOrder(id);
    assertOeNotDeleted(current);
    if (current.status !== "COMPLETA") {
      throw new OrdersValidationError("Solo se pueden devolver órdenes completas.");
    }
    // Conserva versión entregada
    await this.repo.insertOrderVersion({
      id: randomUUID(),
      orderId: id,
      version: current.revision,
      snapshot: current,
      event: "return_keep_delivered",
      reason: trimmed,
      createdBy: actor.email,
      createdAt: nowIso(),
    });
    const commitReturn = async () => {
      const u = await this.repo.updateOrderOptimistic(id, current.version, {
        status: "DEVUELTA_PARA_CORRECCION",
        revision: current.revision + 1,
        updatedBy: actor.email,
        completedAt: null,
        completedBy: null,
        reviewedAt: null,
        reviewedBy: null,
      });
      if (!u) {
        const fresh = await this.repo.getOrder(id);
        throw new OrdersConflictError("Conflicto al devolver.", fresh!);
      }
      return u;
    };
    let updated: Awaited<ReturnType<typeof commitReturn>>;
    if (current.type === "OE") {
      // Devolución = reverso EXPLÍCITO del consumo de MP (libro mayor + lotes), junto con el cambio de estado.
      const { runOeStockOp, reverseOeStock } = await import("@/lib/orders/oe-stock-op");
      updated = (
        await runOeStockOp(actor, (ctx) =>
          reverseOeStock(ctx, actor, { oeId: id, orderNumber: current.orderNumber, reason: `Devolución: ${trimmed}`, commitOrder: commitReturn })
        )
      ).order;
    } else {
      updated = await commitReturn();
    }
    if (current.type === "OA") {
      const { getInventoryService, memoryInventoryRepo } = await import(
        "@/lib/inventory/get-inventory-service"
      );
      const { hydrateInventoryFromNeon, persistInventorySnapshot } = await import(
        "@/lib/inventory/neon-persist"
      );
      const { reverseOaMeSalidas } = await import("@/lib/inventory/me-oa-bridge");
      await hydrateInventoryFromNeon(memoryInventoryRepo);
      reverseOaMeSalidas(
        getInventoryService(),
        actor,
        id,
        `Devolución OA: ${trimmed}`
      );
      await persistInventorySnapshot(memoryInventoryRepo);
    }
    await this.repo.appendAudit({
      orderId: id,
      eventType: "ORDER_RETURNED",
      actor: actor.email,
      actorSector: actor.sector,
      metadata: { reason: trimmed, preservedRevision: current.revision },
    });
    await notify(this.repo, {
      kind: "order_returned",
      title: "Orden devuelta para corrección",
      message: `${updated.orderNumber}: ${trimmed}`,
      sectors: [
        ...(updated.assignedSector !== SIN_ASIGNAR ? [updated.assignedSector] : []),
        "PRODUCCION",
      ],
      href: `/os?orderId=${id}`,
      orderId: id,
    });
    return updated;
  }

  async markReviewed(id: string, actor: OrdersActor) {
    const current = await this.requireOrder(id);
    assertOeNotDeleted(current);
    assertCanOrderAction(current.type, "review", actor);
    if (current.status !== "COMPLETA") {
      throw new OrdersValidationError("Solo se revisan órdenes completas.");
    }
    const updated = await this.repo.updateOrderOptimistic(id, current.version, {
      reviewedAt: nowIso(),
      reviewedBy: actor.email,
      updatedBy: actor.email,
    });
    if (!updated) {
      const fresh = await this.repo.getOrder(id);
      throw new OrdersConflictError("Conflicto al revisar.", fresh!);
    }
    await this.repo.appendAudit({
      orderId: id,
      eventType: "ORDER_REVIEWED",
      actor: actor.email,
      actorSector: actor.sector,
      metadata: null,
    });
    return updated;
  }

  async archive(id: string, actor: OrdersActor) {
    const current = await this.requireOrder(id);
    assertOeNotDeleted(current);
    assertCanOrderAction(current.type, "archive", actor);
    if (current.status === "ARCHIVADA") return current;
    if (current.status === "ANULADA") {
      throw new OrdersValidationError("Una orden anulada no se archiva; consultá el historial.");
    }
    if (current.status === "BORRADOR") {
      throw new OrdersValidationError("Los borradores se eliminan; no se archivan.");
    }
    const updated = await this.repo.updateOrderOptimistic(id, current.version, {
      status: "ARCHIVADA",
      updatedBy: actor.email,
    });
    if (!updated) {
      const fresh = await this.repo.getOrder(id);
      throw new OrdersConflictError("Conflicto al archivar.", fresh!);
    }
    await this.repo.appendAudit({
      orderId: id,
      eventType: "ORDER_ARCHIVED",
      actor: actor.email,
      actorSector: actor.sector,
      metadata: { previousStatus: current.status },
    });
    return updated;
  }

  /**
   * Restaura una orden archivada al estado previo operativo (COMPLETA por defecto).
   * No re-aplica ni revierte stock: el archivado no tocó ledger.
   */
  async restore(id: string, actor: OrdersActor) {
    const current = await this.requireOrder(id);
    assertOeNotDeleted(current);
    assertCanOrderAction(current.type, "archive", actor);
    if (current.status !== "ARCHIVADA") {
      throw new OrdersValidationError("Solo se restauran órdenes archivadas.");
    }
    const updated = await this.repo.updateOrderOptimistic(id, current.version, {
      status: "COMPLETA",
      updatedBy: actor.email,
    });
    if (!updated) {
      const fresh = await this.repo.getOrder(id);
      throw new OrdersConflictError("Conflicto al restaurar.", fresh!);
    }
    await this.repo.appendAudit({
      orderId: id,
      eventType: "ORDER_RESTORED",
      actor: actor.email,
      actorSector: actor.sector,
      metadata: { restoredTo: "COMPLETA" },
    });
    const { recordLifecycleEvent } = await import("@/lib/lifecycle");
    recordLifecycleEvent({
      entityKind: current.type === "OE" ? "oe" : "oa",
      entityId: id,
      action: "restaurar",
      actor: { email: actor.email, sector: actor.sector },
    });
    return updated;
  }

  async annul(id: string, actor: OrdersActor, reason: string) {
    const current = await this.requireOrder(id);
    assertOeNotDeleted(current);
    assertCanOrderAction(current.type, "annul", actor);
    const trimmed = normalizeOptionalReason(reason);
    // Idempotencia: ya anulada → no repetir reversos de stock.
    if (current.status === "ANULADA") {
      return current;
    }
    if (current.status === "BORRADOR") {
      throw new OrdersValidationError(
        "Los borradores se eliminan; no se anulan. Usá eliminar borrador vacío."
      );
    }
    if (current.status === "ARCHIVADA") {
      throw new OrdersValidationError(
        "Restaurá la orden archivada antes de anularla."
      );
    }

    const commitAnnul = async () => {
      const u = await this.repo.updateOrderOptimistic(id, current.version, {
        status: "ANULADA",
        updatedBy: actor.email,
      });
      if (!u) {
        const fresh = await this.repo.getOrder(id);
        throw new OrdersConflictError("Conflicto al anular.", fresh!);
      }
      return u;
    };
    let updated: Awaited<ReturnType<typeof commitAnnul>>;
    let mpReversed = 0;
    let meReversed = 0;
    if (current.type === "OE") {
      // Anulación = reverso EXPLÍCITO del consumo de MP (libro mayor + lotes), junto con el cambio de estado.
      const { runOeStockOp, reverseOeStock } = await import("@/lib/orders/oe-stock-op");
      const out = await runOeStockOp(actor, (ctx) =>
        reverseOeStock(ctx, actor, { oeId: id, orderNumber: current.orderNumber, reason: `Anulación: ${trimmed}`, commitOrder: commitAnnul })
      );
      updated = out.order;
      mpReversed = out.applied.length;
    } else {
      updated = await commitAnnul();
    }

    if (current.type === "OE") {
      const { recordLifecycleEvent } = await import("@/lib/lifecycle");
      recordLifecycleEvent({
        entityKind: "oe",
        entityId: id,
        action: "anular",
        actor: { email: actor.email, sector: actor.sector },
        reason: trimmed,
        impact: { mpReversedCodes: mpReversed },
      });
    }

    if (current.type === "OA") {
      const { getInventoryService, memoryInventoryRepo } = await import(
        "@/lib/inventory/get-inventory-service"
      );
      const { hydrateInventoryFromNeon, persistInventorySnapshot } = await import(
        "@/lib/inventory/neon-persist"
      );
      const { reverseOaMeSalidas } = await import("@/lib/inventory/me-oa-bridge");
      await hydrateInventoryFromNeon(memoryInventoryRepo);
      meReversed = reverseOaMeSalidas(
        getInventoryService(),
        actor,
        id,
        `Anulación OA: ${trimmed}`
      );
      await persistInventorySnapshot(memoryInventoryRepo);
      const { recordLifecycleEvent } = await import("@/lib/lifecycle");
      recordLifecycleEvent({
        entityKind: "oa",
        entityId: id,
        action: "anular",
        actor: { email: actor.email, sector: actor.sector },
        reason: trimmed,
        impact: { meReversedSalidas: meReversed },
      });
    }

    await this.repo.appendAudit({
      orderId: id,
      eventType: "ORDER_ANNULLED",
      actor: actor.email,
      actorSector: actor.sector,
      metadata: { reason: trimmed, mpReversed, meReversed },
    });
    await notify(this.repo, {
      kind: "order_annulled",
      title: "Orden anulada",
      message: `${updated.orderNumber}: ${trimmed}`,
      sectors: [
        ...(updated.assignedSector !== SIN_ASIGNAR ? [updated.assignedSector] : []),
        "PRODUCCION",
      ],
      href: null,
      orderId: id,
    });
    return updated;
  }

  /**
   * Elimina una OA (soft-delete/tombstone — nunca DELETE físico, ver
   * migración 0030). Distinto de deleteEmptyDraft: esto cubre CUALQUIER OA
   * viva que Calidad/Producción/Dirección elijan — completa, con lote/VTO,
   * con operarios, vinculada a un trabajo, creada hace tiempo, lo que sea —
   * exige únicamente motivo obligatorio. Es soft-delete puro (deletedAt/
   * deletedBy/deleteReason): nunca borra ni modifica el work_item, pedido,
   * remito, entrega o historial de Calidad vinculados — esos quedan
   * exactamente como estaban, la OA simplemente deja de aparecer en las
   * vistas operativas normales (repo.listOrders excluye deletedAt por
   * defecto) y sigue accesible para auditoría/historial vía includeDeleted.
   * "No alcanza con ocultar el botón": esta validación (RBAC + motivo) es
   * la autoridad real, el RBAC de UI es solo conveniencia visual.
   */
  async deleteOa(id: string, actor: OrdersActor, reason: string) {
    const current = await this.requireOrder(id);
    if (current.type !== "OA") {
      throw new OrdersValidationError("Esta acción solo aplica a OA.");
    }
    if (!canDeleteOa(actor.sector)) {
      throw new OrdersForbiddenError(ORDERS_DENIED_MESSAGE);
    }
    // El motivo es opcional (se registra usuario, fecha y operación automáticamente).
    const trimmed = normalizeOptionalReason(reason);
    if (current.deletedAt) {
      return current; // idempotente
    }
    // Relaciones al momento de eliminar (constancia en la auditoría; nunca se tocan).
    const refs = await this.repo.findOaReferences({
      id: current.id,
      orderNumber: current.orderNumber,
    });
    const finished =
      current.status === "COMPLETA" || current.status === "COMPLETA_CON_PENDIENTES" || current.status === "ARCHIVADA";
    const hasHistory = finished || refs.hasQualityDecision || refs.activeDeliveryCount > 0;
    if (finished || refs.hasQualityDecision) {
      throw new OrdersValidationError(
        "Esta OA ya tiene producción, entregas o decisión de Calidad registradas: se conserva completa. No hay una parte pendiente para cancelar."
      );
    }
    if (hasHistory) {
      if (current.status === "ANULADA") return current; // ya cancelada: idempotente
      // Tiene entregas registradas pero sigue en curso: se cancela SOLO lo pendiente (estado ANULADA). Las entregas,
      // remitos, facturas y movimientos quedan exactamente como están.
      const cancelled = await this.repo.updateOrderOptimistic(id, current.version, {
        status: "ANULADA",
        updatedBy: actor.email,
      });
      if (!cancelled) {
        const fresh = await this.repo.getOrder(id);
        throw new OrdersConflictError("Conflicto al cancelar.", fresh!);
      }
      await this.repo.appendAudit({
        orderId: id,
        eventType: "ORDER_OA_CANCELLED_SAFE",
        actor: actor.email,
        actorSector: actor.sector,
        metadata: {
          reason: trimmed,
          orderNumber: current.orderNumber,
          previousStatus: current.status,
          hadActiveDeliveries: refs.activeDeliveryCount,
          at: nowIso(),
        },
      });
      return cancelled;
    }

    const updated = await this.repo.updateOrderOptimistic(id, current.version, {
      deletedAt: nowIso(),
      deletedBy: actor.email,
      deleteReason: trimmed,
      updatedBy: actor.email,
    });
    if (!updated) {
      const fresh = await this.repo.getOrder(id);
      throw new OrdersConflictError("Conflicto al eliminar.", fresh!);
    }
    await this.repo.appendAudit({
      orderId: id,
      eventType: "ORDER_OA_DELETED",
      actor: actor.email,
      actorSector: actor.sector,
      metadata: {
        reason: trimmed,
        orderNumber: current.orderNumber,
        lot: current.lot,
        product: current.product,
        client: current.client,
        previousStatus: current.status,
        hadActiveWorkItems: refs.activeWorkItemCount,
        hadActiveDeliveries: refs.activeDeliveryCount,
        hadQualityDecision: refs.hasQualityDecision,
      },
    });
    const { recordLifecycleEvent } = await import("@/lib/lifecycle");
    recordLifecycleEvent({
      entityKind: "oa",
      entityId: id,
      action: "eliminar",
      actor: { email: actor.email, sector: actor.sector },
      reason: trimmed,
    });
    return updated;
  }

  /**
   * Elimina una OE en CUALQUIER estado (borrador, pendiente, en proceso, completa, entregada, archivada, anulada).
   * Soft-delete (deletedAt/deletedBy/deleteReason), nunca DELETE físico: se conservan versiones, auditoría y el
   * trabajo vinculado. NO toca el stock: si la OE ya descontó MP, los movimientos quedan como están (una corrección
   * de stock se hace con un ajuste explícito). Desde acá ninguna acción la modifica (assertOeNotDeleted) y no puede
   * volver a vincularse a un trabajo (ensure-oe-on-assign / corrección de OE del trabajo).
   */
  async deleteOe(id: string, actor: OrdersActor, reason: string) {
    const current = await this.requireOrder(id);
    if (current.type !== "OE") {
      throw new OrdersValidationError("Esta acción solo aplica a OE.");
    }
    if (!canDeleteOe(actor.sector)) {
      throw new OrdersForbiddenError(ORDERS_DENIED_MESSAGE);
    }
    if (!sanitizeOptionalReason(reason)) {
      throw new OrdersValidationError("El motivo es obligatorio para eliminar una OE.");
    }
    const trimmed = normalizeOptionalReason(reason);
    if (current.deletedAt) {
      return current; // idempotente: un segundo pedido no cambia nada
    }

    // Solo informativo (auditoría): qué consumo de MP había registrado. No se revierte.
    let stockMovementsKept: Array<{ codigo: string; kg: number }> = [];
    try {
      const { getMpStockLedger } = await import("@/lib/mp-stock/mp-stock-ledger");
      const movs = await getMpStockLedger().listMovementsForRef("oe", id);
      const byCode = new Map<string, number>();
      for (const m of movs) byCode.set(m.codigo, Math.round(((byCode.get(m.codigo) ?? 0) + m.quantity) * 1000) / 1000);
      stockMovementsKept = [...byCode].filter(([, kg]) => kg !== 0).map(([codigo, kg]) => ({ codigo, kg }));
    } catch {
      stockMovementsKept = [];
    }

    const updated = await this.repo.updateOrderOptimistic(id, current.version, {
      deletedAt: nowIso(),
      deletedBy: actor.email,
      deleteReason: trimmed,
      updatedBy: actor.email,
    });
    if (!updated) {
      const fresh = await this.repo.getOrder(id);
      throw new OrdersConflictError("Conflicto al eliminar.", fresh!);
    }
    await this.repo.appendAudit({
      orderId: id,
      eventType: "ORDER_OE_DELETED",
      actor: actor.email,
      actorSector: actor.sector,
      metadata: {
        reason: trimmed,
        orderNumber: current.orderNumber,
        lot: current.lot,
        product: current.product,
        client: current.client,
        previousStatus: current.status,
        linkedWorkItemId: current.linkedWorkItemId ?? null,
        // Movimientos de stock MP que la OE ya había generado: se conservan sin cambios.
        stockMovementsKept,
        stockReverted: false,
      },
    });
    const { recordLifecycleEvent } = await import("@/lib/lifecycle");
    recordLifecycleEvent({
      entityKind: "oe",
      entityId: id,
      action: "eliminar",
      actor: { email: actor.email, sector: actor.sector },
      reason: trimmed,
    });
    return updated;
  }

  async recordDownload(id: string, actor: OrdersActor, format: string) {
    const order = await this.requireOrder(id);
    assertCanAccessAssignedOrder(order.type, order.assignedSector, actor, "download");
    await this.repo.appendAudit({
      orderId: id,
      eventType: "ORDER_DOWNLOADED",
      actor: actor.email,
      actorSector: actor.sector,
      metadata: { format },
    });
    return order;
  }

  listNotifications(
    actor: OrdersActor,
    options?: { includeDismissed?: boolean; allForSector?: boolean }
  ) {
    return this.repo.listNotificationsForSector(actor.sector, actor.email, options);
  }

  markNotificationRead(id: string, actor: OrdersActor) {
    return this.repo.markNotificationRead(id, actor.email);
  }

  dismissNotification(id: string, actor: OrdersActor) {
    return this.repo.dismissNotification(id, actor.email);
  }

  restoreNotification(id: string, actor: OrdersActor) {
    return this.repo.restoreNotification(id, actor.email);
  }

  markAllNotificationsRead(actor: OrdersActor) {
    return this.repo.markAllNotificationsRead(actor.sector, actor.email);
  }

  dismissReadNotifications(actor: OrdersActor) {
    return this.repo.dismissReadNotifications(actor.sector, actor.email);
  }

  deleteAllNotifications(actor: OrdersActor) {
    return this.repo.deleteAllNotificationsForActor(actor.sector, actor.email);
  }

  private async requireOrder(id: string) {
    const order = await this.repo.getOrder(id);
    if (!order) throw new OrdersNotFoundError("Orden no encontrada.");
    return order;
  }
}

/** Una OE eliminada (soft-delete) queda solo para consulta: ninguna acción la modifica ni mueve stock. */
function assertOeNotDeleted(order: { type: string; deletedAt?: string | null; orderNumber: string }) {
  if (order.type === "OE" && order.deletedAt) {
    throw new OrdersValidationError(`La ${order.orderNumber} fue eliminada: solo se puede consultar.`);
  }
}
