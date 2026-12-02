import {
  bigint,
  boolean,
  check,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

export const planningWeekStatusEnum = pgEnum("planning_week_status", [
  "DRAFT",
  "PUBLISHED",
]);

export const workItemSectorEnum = pgEnum("work_item_sector", [
  "ELABORACION",
  "ENVASADO_MASIVO",
  "ENVASADO_PREMIUM",
  "CODIFICADO",
]);

export const workItemStatusEnum = pgEnum("work_item_status", [
  "BORRADOR",
  "PLANIFICADO",
  "PUBLICADO",
  "ESPERANDO_MATERIALES",
  "LISTO_PARA_INICIAR",
  "EN_PROCESO",
  "BLOQUEADO",
  "TERMINADO_SECTOR",
  "PENDIENTE_CALIDAD",
  "RECHAZADO_CALIDAD",
  "APROBADO_CALIDAD",
  "LIBERADO",
  "CANCELADO",
]);

export const workItemSourceEnum = pgEnum("work_item_source", [
  "native",
  "import_sheets",
]);

export const workItemPriorityEnum = pgEnum("work_item_priority", [
  "URGENTE",
  "HOY",
  "ESTA_SEMANA",
  "NORMAL",
  "BAJA",
]);

export const orderDocTypeEnum = pgEnum("order_doc_type", ["OE", "OA"]);

export const orderTemplateStatusEnum = pgEnum("order_template_status", [
  "VIGENTE",
  "OBSOLETA",
]);

export const operationalOrderStatusEnum = pgEnum("operational_order_status", [
  "BORRADOR",
  "PENDIENTE",
  "EN_PROCESO",
  "COMPLETA",
  "COMPLETA_CON_PENDIENTES",
  "DEVUELTA_PARA_CORRECCION",
  "ANULADA",
  "ARCHIVADA",
]);

export const templateProposalStatusEnum = pgEnum("template_proposal_status", [
  "PENDIENTE",
  "APROBADA",
  "RECHAZADA",
]);

export const planningWeeks = pgTable(
  "planning_weeks",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    weekStart: date("week_start").notNull(),
    label: text("label").notNull(),
    status: planningWeekStatusEnum("status").notNull().default("DRAFT"),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    createdBy: text("created_by").notNull(),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("planning_weeks_week_start_uidx").on(table.weekStart),
    check(
      "planning_weeks_week_start_monday",
      sql`EXTRACT(ISODOW FROM ${table.weekStart}) = 1`
    ),
  ]
);

export const workItems = pgTable(
  "work_items",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    /** NULL = trabajo sin fecha asignada (0072): no pertenece a ninguna semana. */
    planningWeekId: uuid("planning_week_id").references(() => planningWeeks.id, { onDelete: "cascade" }),
    /** NULL = sin fecha asignada (0072). Nunca se inventa una fecha por defecto. */
    plannedDate: date("planned_date"),
    /** Fin inclusive del rango de aparición en Semana (nullable = solo plannedDate). */
    plannedDateTo: date("planned_date_to"),
    client: text("client").notNull(),
    product: text("product").notNull(),
    plannedQuantity: text("planned_quantity").notNull(),
    unit: text("unit").notNull().default("KG"),
    sector: workItemSectorEnum("sector").notNull(),
    line: text("line"),
    branchOwner: text("branch_owner"),
    priority: workItemPriorityEnum("priority").notNull().default("NORMAL"),
    notes: text("notes"),
    /** Embalaje asignado (columnas aditivas 0014) — no viven en notes. */
    packagingLote: text("packaging_lote"),
    packagingVto: text("packaging_vto"),
    /** Vínculo persistente con el registro de Asignación de Lotes (0067). AUTO = coincidencia única; MANUAL = elegido; CONCILIACION = históricos. */
    asignacionLoteId: text("asignacion_lote_id"),
    loteLinkMethod: text("lote_link_method"),
    loteLinkedAt: timestamp("lote_linked_at", { withTimezone: true }),
    loteLinkedBy: text("lote_linked_by"),
    packagingTotalUnits: doublePrecision("packaging_total_units"),
    packingGroups: jsonb("packing_groups"),
    /**
     * Cierre físico de acondicionamiento (0024). packingGroups sigue siendo
     * la fuente canónica de la distribución en cajas — no se duplica en una
     * tabla nueva (ver decisión documentada en el informe de esta fase).
     * sampleUnits/deliverableUnits/packagingClosedAt/By son nullable sin
     * default: un trabajo histórico sin cierre registrado es "desconocido",
     * nunca "0" — no se infiere retroactivamente.
     */
    sampleUnits: integer("sample_units"),
    /** Snapshot al cerrar: SUM(packingGroups) en ese momento — ver AUDIT_TRAZABILIDAD. */
    deliverableUnits: doublePrecision("deliverable_units"),
    packagingClosedAt: timestamp("packaging_closed_at", { withTimezone: true }),
    packagingClosedBy: text("packaging_closed_by"),
    /** Flujo Codificado (0014/0021). */
    sentToCodificadoAt: timestamp("sent_to_codificado_at", { withTimezone: true }),
    sentToCodificadoBy: text("sent_to_codificado_by"),
    codificadoOriginSector: text("codificado_origin_sector"),
    viaCodificado: boolean("via_codificado").notNull().default(false),
    deliveredFromCodificadoAt: timestamp("delivered_from_codificado_at", {
      withTimezone: true,
    }),
    deliveredFromCodificadoBy: text("delivered_from_codificado_by"),
    codificadoObservation: text("codificado_observation"),
    bulkRemainderKg: doublePrecision("bulk_remainder_kg"),
    bulkRemainderObservation: text("bulk_remainder_observation"),
    bulkRemainderId: text("bulk_remainder_id"),
    homeLine: text("home_line"),
    homeBranchOwner: text("home_branch_owner"),
    codificadoRevision: integer("codificado_revision").notNull().default(0),
    codificadoCancelledAt: timestamp("codificado_cancelled_at", { withTimezone: true }),
    codificadoCancelledBy: text("codificado_cancelled_by"),
    codificadoCancelReason: text("codificado_cancel_reason"),
    productionPedidoId: uuid("production_pedido_id"),
    /** Referencia orden (0020). */
    orderId: uuid("order_id"),
    orderNumber: text("order_number"),
    deliveryDate: date("delivery_date"),
    status: workItemStatusEnum("status").notNull().default("BORRADOR"),
    publishedAt: timestamp("published_at", { withTimezone: true }),
    createdBy: text("created_by").notNull(),
    source: workItemSourceEnum("source").notNull().default("native"),
    originRef: text("origin_ref"),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    /**
     * Avance operativo durable (0023) — reemplaza el overlay en memoria de
     * server-operational-state.ts. Vocabulario propio (WORK_ITEM_STATUSES en
     * types/operational/work-item.ts), independiente del status de asignación
     * de arriba: éste versiona el ciclo de vida del work item como plan; el de
     * abajo versiona el avance real reportado por el sector ejecutor.
     */
    operationalStatus: text("operational_status").notNull().default("pendiente"),
    /** Cantidad realizada declarada por el sector (texto — mismo formato que plannedQuantity). */
    finishedQty: text("finished_qty"),
    /** Observación de avance libre (distinta de notes = nota de asignación original). */
    operationalObservation: text("operational_observation"),
    /** Observación obligatoria cuando cantidad producida != total embalado (packingGroups). */
    packingMismatchObservation: text("packing_mismatch_observation"),
    progressUpdatedAt: timestamp("progress_updated_at", { withTimezone: true }),
    progressUpdatedBy: text("progress_updated_by"),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    completedBy: text("completed_by"),
    operationalCancelledAt: timestamp("operational_cancelled_at", { withTimezone: true }),
    operationalCancelledBy: text("operational_cancelled_by"),
    operationalCancelReason: text("operational_cancel_reason"),
    /** Decisión de Calidad sobre este work item (pendiente/aprobado/rechazado). */
    qualityStatus: text("quality_status").notNull().default("pendiente"),
    qualityDecidedAt: timestamp("quality_decided_at", { withTimezone: true }),
    qualityDecidedBy: text("quality_decided_by"),
    qualityDecidedBySector: text("quality_decided_by_sector"),
    qualityObservation: text("quality_observation"),
    qualityChangeReason: text("quality_change_reason"),
    /**
     * Borrado por Producción (0025) — siempre tombstone, nunca DELETE físico:
     * preserva OA, packing_groups, muestras, decisiones de Calidad,
     * operational_events y work_item_deliveries intactos (la fila nunca se
     * destruye). Las vistas operativas activas excluyen deletedAt IS NOT NULL.
     */
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    deletedBy: text("deleted_by"),
    deleteReason: text("delete_reason"),
    /**
     * Rehacer (0027) — Calidad o Producción devuelve el trabajo al sector
     * que lo envió (sector no cambia; solo se reabre). Distinto de
     * qualityStatus='rechazado': no es una decisión formal, es "corregí
     * esto y volvé a enviarlo". Se limpia (vuelve a null) cuando el sector
     * completa/entrega de nuevo — ver completeWorkDurable/
     * deliverFromCodificadoDurable.
     */
    reworkRequestedAt: timestamp("rework_requested_at", { withTimezone: true }),
    reworkRequestedBy: text("rework_requested_by"),
    reworkRequestedBySector: text("rework_requested_by_sector"),
    reworkReason: text("rework_reason"),
    /** Control de ME por Depósito (0083): NULL = Sin info · OK = ✅ · NO_OK = ❌. Informativo; sin movimientos de stock. */
    meStatus: text("me_status"),
    meObservation: text("me_observation"),
    meUpdatedBy: text("me_updated_by"),
    meUpdatedAt: timestamp("me_updated_at", { withTimezone: true }),
    /** 0061 — programación de la MISMA OE/OA en otro día: apunta a la programación original. null = original/única. */
    scheduleRootId: uuid("schedule_root_id"),
    /** 0077 — trabajo de Codificado que recibe entregas parciales de este otro trabajo (de Envasado). NULL = trabajo normal. */
    parentWorkItemId: uuid("parent_work_item_id"),
    /** 0061 — solo en la original: cantidad total de la orden a repartir entre sus programaciones. */
    scheduleTotal: text("schedule_total"),
    /** 0098 — cliente del portal (portal_clients.id): vínculo principal por ID. NULL = histórico (se vincula por alias). */
    portalClientId: uuid("portal_client_id"),
  },
  (table) => [
    index("work_items_portal_client_idx").on(table.portalClientId),
    check(
      "work_items_branch_owner_values",
      sql`${table.branchOwner} IS NULL OR ${table.branchOwner} IN ('Cristian', 'Nicolás')`
    ),
    check(
      "work_items_line_values",
      sql`${table.line} IS NULL OR ${table.line} IN ('Línea 1', 'Línea 2', 'Línea 3', 'Línea 4')`
    ),
    check(
      "work_items_sector_assignment",
      sql`(
        (${table.sector} = 'ELABORACION' AND ${table.line} IS NULL AND ${table.branchOwner} IS NOT NULL)
        OR (${table.sector} = 'ENVASADO_MASIVO' AND ${table.branchOwner} IS NULL AND ${table.line} IN ('Línea 1', 'Línea 2', 'Línea 3', 'Línea 4'))
        OR (${table.sector} = 'ENVASADO_PREMIUM' AND ${table.branchOwner} IS NULL AND ${table.line} IN ('Línea 1', 'Línea 2'))
        OR (${table.sector} = 'CODIFICADO' AND ${table.line} IS NULL AND ${table.branchOwner} IS NULL)
      )`
    ),
    check(
      "work_items_operational_status_values",
      sql`${table.operationalStatus} IN ('pendiente', 'en_curso', 'bloqueado', 'completo', 'revision', 'entregado', 'cancelado')`
    ),
    check(
      "work_items_quality_status_values",
      sql`${table.qualityStatus} IN ('pendiente', 'aprobado', 'rechazado')`
    ),
  ]
);

export const workItemDeliveryStatusEnum = pgEnum("work_item_delivery_status", [
  "ENTREGADO",
  "ANULADO",
  "REGISTRO_ELIMINADO",
]);

/** Entregas operativas (0023) — reemplaza delivery-repository.ts (localStorage). */
export const workItemDeliveries = pgTable(
  "work_item_deliveries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workItemId: uuid("work_item_id")
      .notNull()
      .references(() => workItems.id, { onDelete: "cascade" }),
    qualityItemId: text("quality_item_id"),
    product: text("product").notNull(),
    codigo: text("codigo"),
    client: text("client"),
    lote: text("lote"),
    /** Snapshot histórico — 0028. El work_item vive y su VTO puede corregirse
     * después (ver updateWorkItemLoteVtoDurable); esta entrega ya se hizo con
     * el VTO vigente en ese momento, así que se congela acá, no se relee. */
    vto: text("vto"),
    /** Snapshot histórico — 0028. Referencia OA/OE al momento de la entrega. */
    orderNumber: text("order_number"),
    /** Snapshot histórico — 0028. Distribución de cajas al momento de la entrega. */
    packingGroups: jsonb("packing_groups"),
    /**
     * Snapshot histórico — 0031 (auditoría de integridad end-to-end del
     * WorkItem). Cantidad teórica/asignada original — nunca la pisa la
     * cantidad final.
     */
    plannedQuantity: text("planned_quantity"),
    /** Snapshot histórico — 0031. Cantidad final declarada por el sector ejecutor. */
    finishedQty: text("finished_qty"),
    /** Snapshot histórico — 0031. Muestras (PARTE A) al momento de la entrega. */
    sampleUnits: integer("sample_units"),
    /** Snapshot histórico — 0031. SUM(packingGroups) al momento de la entrega. */
    deliverableUnits: doublePrecision("deliverable_units"),
    /** Snapshot histórico — 0031. Sobrante de granel (ELABORACION), si aplica. */
    bulkRemainderKg: doublePrecision("bulk_remainder_kg"),
    bulkRemainderObservation: text("bulk_remainder_observation"),
    /** Snapshot histórico — 0031. Referencia de Pedido/OP al momento de la entrega. */
    productionPedidoId: uuid("production_pedido_id"),
    pedidoOp: text("pedido_op"),
    sourceSector: text("source_sector").notNull(),
    quantity: text("quantity"),
    unit: text("unit"),
    plannedDeliveryDate: date("planned_delivery_date"),
    actualDeliveredAt: timestamp("actual_delivered_at", { withTimezone: true }).notNull(),
    remito: text("remito"),
    receivedBy: text("received_by"),
    observations: text("observations"),
    status: workItemDeliveryStatusEnum("status").notNull().default("ENTREGADO"),
    deliveredBy: text("delivered_by").notNull(),
    deliveredBySector: text("delivered_by_sector").notNull(),
    archived: boolean("archived").notNull().default(false),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    archivedBy: text("archived_by"),
    annulledAt: timestamp("annulled_at", { withTimezone: true }),
    annulledBy: text("annulled_by"),
    annulReason: text("annul_reason"),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    deletedBy: text("deleted_by"),
    deleteReason: text("delete_reason"),
    /**
     * Entregas parciales (0047). `quantity` acumula lo entregado; mientras
     * `deliveryComplete` sea false quedan `pendingBalance` unidades por
     * entregar. Filas históricas: true / null (entrega completa, sin saldo).
     */
    deliveryComplete: boolean("delivery_complete").notNull().default(true),
    pendingBalance: doublePrecision("pending_balance"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("work_item_deliveries_work_item_idx").on(table.workItemId),
    index("work_item_deliveries_status_idx").on(table.status),
  ]
);

/**
 * Entregas físicas individuales (0047) — una línea inmutable por entrega,
 * parcial o final, con clave de idempotencia propia (único por trabajo). La
 * fila agregada de work_item_deliveries (única activa por trabajo) acumula la
 * suma de las líneas ACTIVAS vinculadas por delivery_id.
 */
/** Historial del control de ME (0083): quién cambió el estado, cuándo, desde qué estado y con qué observación. */
export const workItemMeHistory = pgTable("work_item_me_history", {
  id: uuid("id").defaultRandom().primaryKey(),
  workItemId: uuid("work_item_id").notNull().references(() => workItems.id, { onDelete: "cascade" }),
  fromStatus: text("from_status"),
  toStatus: text("to_status"),
  observation: text("observation"),
  actorEmail: text("actor_email").notNull(),
  actorName: text("actor_name"),
  actorSector: text("actor_sector").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const workItemDeliveryLines = pgTable(
  "work_item_delivery_lines",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workItemId: uuid("work_item_id")
      .notNull()
      .references(() => workItems.id),
    deliveryId: uuid("delivery_id").references(() => workItemDeliveries.id),
    idempotencyKey: text("idempotency_key").notNull(),
    sequence: integer("sequence").notNull().default(1),
    quantity: doublePrecision("quantity").notNull(),
    unit: text("unit"),
    kind: text("kind").notNull().default("PARCIAL"),
    status: text("status").notNull().default("ACTIVA"),
    sourceSector: text("source_sector").notNull(),
    deliveredBy: text("delivered_by").notNull(),
    deliveredBySector: text("delivered_by_sector").notNull(),
    actualDeliveredAt: timestamp("actual_delivered_at", { withTimezone: true }).notNull(),
    remito: text("remito"),
    receivedBy: text("received_by"),
    observations: text("observations"),
    cumulativeAfter: doublePrecision("cumulative_after"),
    pendingAfter: doublePrecision("pending_after"),
    /** 0059 — cajas de ESTA entrega: [{cajas, unidadesPorCaja}] (distintas cantidades por caja). null = sin detalle. */
    packingGroups: jsonb("packing_groups"),
    annulledAt: timestamp("annulled_at", { withTimezone: true }),
    annulledBy: text("annulled_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("work_item_delivery_lines_key_uidx").on(table.workItemId, table.idempotencyKey),
    index("work_item_delivery_lines_delivery_idx").on(table.deliveryId),
  ]
);

export const operationalEvents = pgTable("operational_events", {
  id: uuid("id").defaultRandom().primaryKey(),
  workItemId: uuid("work_item_id").references(() => workItems.id, {
    onDelete: "set null",
  }),
  planningWeekId: uuid("planning_week_id").references(() => planningWeeks.id, {
    onDelete: "set null",
  }),
  type: text("type").notNull(),
  fromStatus: text("from_status"),
  toStatus: text("to_status"),
  actorEmail: text("actor_email").notNull(),
  actorSector: text("actor_sector").notNull(),
  note: text("note"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/** Plantilla maestra versionada por producto (OE/OA). Nunca se sobrescribe sin historial. */
export const orderTemplates = pgTable(
  "order_templates",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    type: orderDocTypeEnum("type").notNull(),
    productId: text("product_id").notNull(),
    productName: text("product_name").notNull(),
    productCode: text("product_code").notNull(),
    brandClient: text("brand_client"),
    version: integer("version").notNull().default(1),
    status: orderTemplateStatusEnum("status").notNull().default("VIGENTE"),
    content: jsonb("content").notNull(),
    changeReason: text("change_reason"),
    previousVersionId: uuid("previous_version_id"),
    createdBy: text("created_by").notNull(),
    updatedBy: text("updated_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("order_templates_product_type_version_uidx").on(
      table.productId,
      table.type,
      table.version
    ),
  ]
);

/** Orden operativa con snapshot inmutable de la plantilla usada. */
export const operationalOrders = pgTable(
  "operational_orders",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    orderNumber: text("order_number").notNull(),
    type: orderDocTypeEnum("type").notNull(),
    templateId: uuid("template_id")
      .notNull()
      .references(() => orderTemplates.id),
    templateVersion: integer("template_version").notNull(),
    templateSnapshot: jsonb("template_snapshot").notNull(),
    product: text("product").notNull(),
    client: text("client").notNull(),
    code: text("code").notNull(),
    lot: text("lot").notNull(),
    assignedSector: text("assigned_sector").notNull(),
    formulaProductId: uuid("formula_product_id"),
    formulaVersionId: uuid("formula_version_id"),
    formulaVersionHash: text("formula_version_hash"),
    status: operationalOrderStatusEnum("status").notNull().default("PENDIENTE"),
    formData: jsonb("form_data").notNull(),
    completionPercentage: integer("completion_percentage").notNull().default(0),
    revision: integer("revision").notNull().default(1),
    version: integer("version").notNull().default(1),
    linkedWorkItemId: text("linked_work_item_id"),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    reviewedBy: text("reviewed_by"),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    completedBy: text("completed_by"),
    createdBy: text("created_by").notNull(),
    updatedBy: text("updated_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    /**
     * Borrado (0030) — mismo patrón tombstone que work_items (0025): nunca
     * DELETE físico, siempre marca deleted_at/deleted_by/delete_reason. Las
     * vistas activas excluyen deleted_at IS NOT NULL; order_versions y
     * order_audit_events quedan intactos (no dependen de esta columna).
     */
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    deletedBy: text("deleted_by"),
    deleteReason: text("delete_reason"),
    /**
     * Identidad funcional PEDIDO + PRODUCTO + LOTE (0036) — ver
     * order-identity.ts. Nullable: solo se completa cuando la OA/OE nace
     * desde un Pedido vinculado (Asignar trabajo); las OA/OE creadas desde
     * el flujo manual de Órdenes, o legacy, quedan sin estas columnas y
     * siguen identificándose solo por `order_number` (sin cambios).
     */
    pedidoId: uuid("pedido_id"),
    /** Código canónico si existe, si no texto normalizado — ver computeProductIdentityKey. */
    productIdentityKey: text("product_identity_key"),
    /** id de Asignación de Lotes si existe, si no texto normalizado, si no null (SIN_LOTE) — ver computeLoteIdentityKey. */
    loteIdentityKey: text("lote_identity_key"),
  },
  (table) => [
    uniqueIndex("operational_orders_number_uidx").on(table.orderNumber),
    /**
     * Reutilización con lote conocido: a lo sumo UNA OA/OE activa por
     * (tipo, pedido, producto, lote). Protege contra duplicados incluso en
     * asignaciones concurrentes (constraint real de Postgres, no solo
     * aplicativo) — ver ensure-oa-on-assign.ts/ensure-oe-on-assign.ts.
     */
    uniqueIndex("operational_orders_identity_with_lote_uidx")
      .on(table.type, table.pedidoId, table.productIdentityKey, table.loteIdentityKey)
      .where(
        sql`${table.pedidoId} IS NOT NULL AND ${table.loteIdentityKey} IS NOT NULL AND ${table.deletedAt} IS NULL`
      ),
    /**
     * SIN_LOTE: a lo sumo UNA OA/OE provisional activa por (tipo, pedido,
     * producto) mientras no se conozca el lote — sección 5 del pedido.
     */
    uniqueIndex("operational_orders_identity_no_lote_uidx")
      .on(table.type, table.pedidoId, table.productIdentityKey)
      .where(
        sql`${table.pedidoId} IS NOT NULL AND ${table.loteIdentityKey} IS NULL AND ${table.deletedAt} IS NULL`
      ),
  ]
);

export const orderVersions = pgTable("order_versions", {
  id: uuid("id").defaultRandom().primaryKey(),
  orderId: uuid("order_id")
    .notNull()
    .references(() => operationalOrders.id, { onDelete: "cascade" }),
  version: integer("version").notNull(),
  snapshot: jsonb("snapshot").notNull(),
  event: text("event").notNull(),
  reason: text("reason"),
  createdBy: text("created_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const templateChangeProposals = pgTable("template_change_proposals", {
  id: uuid("id").defaultRandom().primaryKey(),
  templateId: uuid("template_id")
    .notNull()
    .references(() => orderTemplates.id),
  orderId: uuid("order_id").references(() => operationalOrders.id, {
    onDelete: "set null",
  }),
  proposedChanges: jsonb("proposed_changes").notNull(),
  proposedBy: text("proposed_by").notNull(),
  proposedAt: timestamp("proposed_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  status: templateProposalStatusEnum("status").notNull().default("PENDIENTE"),
  decidedBy: text("decided_by"),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
  decisionReason: text("decision_reason"),
});

export const orderAuditEvents = pgTable("order_audit_events", {
  id: uuid("id").defaultRandom().primaryKey(),
  orderId: uuid("order_id").references(() => operationalOrders.id, {
    onDelete: "set null",
  }),
  eventType: text("event_type").notNull(),
  actor: text("actor").notNull(),
  actorSector: text("actor_sector").notNull(),
  metadata: jsonb("metadata"),
  timestamp: timestamp("timestamp", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/** Secuencia atómica por tipo+año — nunca COUNT+1. */
export const orderNumberSequences = pgTable(
  "order_number_sequences",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    type: orderDocTypeEnum("type").notNull(),
    year: integer("year").notNull(),
    lastValue: integer("last_value").notNull().default(0),
  },
  (table) => [
    uniqueIndex("order_number_sequences_type_year_uidx").on(table.type, table.year),
  ]
);

/** 0060 — destinatarios individuales de un aviso (estado leído/archivado propio de cada persona). */
export const osInternalMessageUsers = pgTable(
  "os_internal_message_users",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    messageId: uuid("message_id").notNull(),
    userEmail: text("user_email").notNull(),
    userName: text("user_name").notNull().default(""),
    sector: text("sector").notNull(),
    /** USUARIO = elegido por nombre; RESPONSABLE = resuelto como responsable de un sector. */
    via: text("via").notNull().default("USUARIO"),
    readAt: timestamp("read_at", { withTimezone: true }),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("os_internal_message_users_msg_email_uq").on(table.messageId, table.userEmail),
    index("os_internal_message_users_email_idx").on(table.userEmail),
  ]
);

export const osNotifications = pgTable("os_notifications", {
  id: uuid("id").defaultRandom().primaryKey(),
  kind: text("kind").notNull(),
  title: text("title").notNull(),
  message: text("message").notNull(),
  sectors: jsonb("sectors").notNull(),
  href: text("href"),
  orderId: uuid("order_id").references(() => operationalOrders.id, {
    onDelete: "set null",
  }),
  readBy: jsonb("read_by").notNull().default([]),
  dismissedBy: jsonb("dismissed_by").notNull().default([]),
  /** Emails que eliminaron el aviso de forma definitiva (no restaurable). */
  deletedBy: jsonb("deleted_by").notNull().default([]),
  /** 0060 — destinatarios individuales (emails). null = todo el sector, como siempre. */
  targetEmails: jsonb("target_emails"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

/** Tombstones por usuario/evento — impiden regenerar avisos eliminados. */
export const osNotificationUserTombstones = pgTable(
  "os_notification_user_tombstones",
  {
    userEmail: text("user_email").notNull(),
    eventKey: text("event_key").notNull(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.userEmail, table.eventKey] }),
  ]
);

/** Inventario ME/MP — documento JSON por fila (columnas comerciales en payload). */
export const invMeIngresos = pgTable("inv_me_ingresos", {
  id: uuid("id").primaryKey(),
  payload: jsonb("payload").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),  /** Orden manual de la hoja (0068): IDENTITY asignado al insertar; editar NO lo toca. */
  loadSeq: bigint("load_seq", { mode: "number" }).generatedByDefaultAsIdentity(),
  seqCriterio: text("seq_criterio").default("alta"),
});

/**
 * Fotos/archivos de remito adjuntos a un ingreso de MP o de ME (0044). Tabla aparte (no en el payload del ingreso):
 * editar el ingreso reconstruye su payload y no debe perder fotos. El archivo vive en Blob privado (storage_key);
 * quitar una foto es soft-delete (el archivo se conserva). No se relaciona con stock.
 */
export const inventoryIngresoAdjuntos = pgTable(
  "inventory_ingreso_adjuntos",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    /** "MP" (Ingresos de MP) | "ME" (Ingresos de ME, Depósito). */
    module: text("module").notNull(),
    ingresoId: uuid("ingreso_id").notNull(),
    storageProvider: text("storage_provider").notNull(),
    storageKey: text("storage_key").notNull(),
    fileName: text("file_name").notNull(),
    contentType: text("content_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    sha256: text("sha256").notNull(),
    uploadedBy: text("uploaded_by").notNull(),
    uploadedBySector: text("uploaded_by_sector").notNull(),
    uploadedAt: timestamp("uploaded_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    deletedBy: text("deleted_by"),
    /** 0056 — recepción con remito a la que pertenece el archivo (borrador o confirmada). null = foto suelta de un ingreso. */
    receiptId: uuid("receipt_id"),
  },
  (table) => [
    index("inventory_ingreso_adjuntos_ingreso_idx").on(table.module, table.ingresoId),
    uniqueIndex("inventory_ingreso_adjuntos_storage_key_uidx").on(table.storageKey),
    index("inventory_ingreso_adjuntos_receipt_idx").on(table.receiptId),
    index("inventory_ingreso_adjuntos_sha_idx").on(table.module, table.sha256),
  ]
);

/**
 * Recepciones con foto de remito (0056): el borrador de revisión y, una vez confirmada, el vínculo con los ingresos de
 * stock que se crearon por el mecanismo existente (MP: servicio + libro mayor; ME: inv_me_ingresos). El stock NO vive acá.
 */
export const inventoryReceipts = pgTable(
  "inventory_receipts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    module: text("module").notNull(),
    status: text("status").notNull().default("BORRADOR"),
    supplier: text("supplier").notNull().default(""),
    supplierKey: text("supplier_key").notNull().default(""),
    remitoNumber: text("remito_number").notNull().default(""),
    remitoKey: text("remito_key").notNull().default(""),
    remitoDate: text("remito_date").notNull().default(""),
    receivedDate: text("received_date").notNull().default(""),
    notes: text("notes").notNull().default(""),
    payload: jsonb("payload").notNull().default({}),
    version: integer("version").notNull().default(1),
    parentReceiptId: uuid("parent_receipt_id"),
    confirmKey: text("confirm_key"),
    ingresoIds: jsonb("ingreso_ids").notNull().default([]),
    createdBy: text("created_by").notNull(),
    createdBySector: text("created_by_sector").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    confirmedBy: text("confirmed_by"),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    discardedBy: text("discarded_by"),
    discardedAt: timestamp("discarded_at", { withTimezone: true }),
  },
  (table) => [
    index("inventory_receipts_remito_idx").on(table.module, table.supplierKey, table.remitoKey),
    index("inventory_receipts_status_idx").on(table.module, table.status, table.createdAt),
    uniqueIndex("inventory_receipts_confirm_key_uidx").on(table.confirmKey).where(sql`${table.confirmKey} is not null`),
  ]
);

export const inventoryReceiptLines = pgTable(
  "inventory_receipt_lines",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    receiptId: uuid("receipt_id").notNull(),
    module: text("module").notNull(),
    lineNo: integer("line_no").notNull(),
    supplierCode: text("supplier_code").notNull().default(""),
    supplierCodeKey: text("supplier_code_key").notNull().default(""),
    description: text("description").notNull().default(""),
    materialCode: text("material_code").notNull(),
    materialLabel: text("material_label").notNull().default(""),
    remitoQuantity: doublePrecision("remito_quantity"),
    quantity: doublePrecision("quantity").notNull(),
    unit: text("unit").notNull().default(""),
    packages: doublePrecision("packages"),
    lote: text("lote").notNull().default(""),
    vencimiento: text("vencimiento").notNull().default(""),
    notes: text("notes").notNull().default(""),
    ingresoId: uuid("ingreso_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("inventory_receipt_lines_receipt_idx").on(table.receiptId, table.lineNo),
    uniqueIndex("inventory_receipt_lines_ingreso_uidx").on(table.module, table.ingresoId),
    index("inventory_receipt_lines_material_idx").on(table.module, table.materialCode),
  ]
);

/**
 * Objetivos de los indicadores del Dashboard operativo (0046). NO hay objetivos por defecto: la tabla nace vacía y
 * Producción/Dirección los definen desde el Dashboard. direction 'min' = mejor cuanto más alto; 'max' = cuanto más bajo.
 */
export const dashboardKpiTargets = pgTable("dashboard_kpi_targets", {
  key: text("key").primaryKey(),
  targetValue: doublePrecision("target_value").notNull(),
  direction: text("direction").notNull(),
  unit: text("unit").notNull(),
  updatedBy: text("updated_by").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const invMeSalidas = pgTable("inv_me_salidas", {
  id: uuid("id").primaryKey(),
  payload: jsonb("payload").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),  /** Orden manual de la hoja (0068): IDENTITY asignado al insertar; editar NO lo toca. */
  loadSeq: bigint("load_seq", { mode: "number" }).generatedByDefaultAsIdentity(),
  seqCriterio: text("seq_criterio").default("alta"),
});

export const invMeMaterials = pgTable("inv_me_materials", {
  id: uuid("id").primaryKey(),
  payload: jsonb("payload").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),  /** Orden manual de la hoja (0068): IDENTITY asignado al insertar; editar NO lo toca. */
  loadSeq: bigint("load_seq", { mode: "number" }).generatedByDefaultAsIdentity(),
  seqCriterio: text("seq_criterio").default("alta"),
});

export const invMeAlerts = pgTable("inv_me_alerts", {
  id: uuid("id").primaryKey(),
  payload: jsonb("payload").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const invMeAlertReads = pgTable(
  "inv_me_alert_reads",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    alertId: uuid("alert_id").notNull(),
    actorEmail: text("actor_email").notNull(),
    payload: jsonb("payload").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("inv_me_alert_reads_alert_email_uidx").on(table.alertId, table.actorEmail),
  ]
);

export const invMpStock = pgTable("inv_mp_stock", {
  id: uuid("id").primaryKey(),
  payload: jsonb("payload").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  /** Orden de carga estable (0049): IDENTITY asignado por la base al insertar; nunca cambia al editar la fila. */
  loadSeq: bigint("load_seq", { mode: "number" }).generatedByDefaultAsIdentity(),
  /** NULL = fila histórica sin ordenar todavía; 'alta' = fila nueva; 'historico:*' = ordenada por el servicio de backfill. */
  seqCriterio: text("seq_criterio"),
});

export const invMpIngresos = pgTable("inv_mp_ingresos", {
  id: uuid("id").primaryKey(),
  payload: jsonb("payload").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  /** Orden de carga estable (0049): IDENTITY asignado por la base al insertar; nunca cambia al editar la fila. */
  loadSeq: bigint("load_seq", { mode: "number" }).generatedByDefaultAsIdentity(),
  /** NULL = fila histórica sin ordenar todavía; 'alta' = fila nueva; 'historico:*' = ordenada por el servicio de backfill. */
  seqCriterio: text("seq_criterio"),
});

export const invMpControl = pgTable("inv_mp_control", {
  id: uuid("id").primaryKey(),
  payload: jsonb("payload").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  /** Orden de carga estable (0049): IDENTITY asignado por la base al insertar; nunca cambia al editar la fila. */
  loadSeq: bigint("load_seq", { mode: "number" }).generatedByDefaultAsIdentity(),
  /** NULL = fila histórica sin ordenar todavía; 'alta' = fila nueva; 'historico:*' = ordenada por el servicio de backfill. */
  seqCriterio: text("seq_criterio"),
});

export const invMpCompras = pgTable("inv_mp_compras", {
  id: uuid("id").primaryKey(),
  payload: jsonb("payload").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  /** Orden de carga estable (0049): IDENTITY asignado por la base al insertar; nunca cambia al editar la fila. */
  loadSeq: bigint("load_seq", { mode: "number" }).generatedByDefaultAsIdentity(),
  /** NULL = fila histórica sin ordenar todavía; 'alta' = fila nueva; 'historico:*' = ordenada por el servicio de backfill. */
  seqCriterio: text("seq_criterio"),
});

export const invAjustes = pgTable("inv_ajustes", {
  id: uuid("id").primaryKey(),
  payload: jsonb("payload").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const invAudit = pgTable("inv_audit", {
  id: uuid("id").primaryKey(),
  payload: jsonb("payload").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Borradores de filas incompletas de las hojas de Insumos (0101). NO son inventario: no suman stock ni generan movimientos.
 * `id` = clave de fila generada en el cliente (es también el id del registro real al confirmar: reintentos no duplican).
 */
export const invSheetDrafts = pgTable(
  "inv_sheet_drafts",
  {
    resource: text("resource").notNull(),
    id: uuid("id").notNull(),
    values: jsonb("values").notNull().default({}),
    version: integer("version").notNull().default(1),
    status: text("status").notNull().default("DRAFT"),
    createdBy: text("created_by").notNull(),
    updatedBy: text("updated_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    claimedBy: text("claimed_by"),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    confirmedBy: text("confirmed_by"),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    deletedBy: text("deleted_by"),
    importedFrom: text("imported_from"),
  },
  (t) => [primaryKey({ columns: [t.resource, t.id] })]
);

export type PlanningWeekRow = typeof planningWeeks.$inferSelect;
export type WorkItemRow = typeof workItems.$inferSelect;
export type OperationalEventRow = typeof operationalEvents.$inferSelect;
export type OrderTemplateRow = typeof orderTemplates.$inferSelect;
export type OperationalOrderRow = typeof operationalOrders.$inferSelect;
export type OrderVersionRow = typeof orderVersions.$inferSelect;
export type TemplateChangeProposalRow = typeof templateChangeProposals.$inferSelect;
export type OrderAuditEventRow = typeof orderAuditEvents.$inferSelect;
export type OsNotificationRow = typeof osNotifications.$inferSelect;

/** Banco privado de fórmulas (Neon) — sin endpoint de listado completo. */
export const formulaProducts = pgTable(
  "formula_products",
  {
    id: uuid("id").primaryKey(),
    normalizedClient: text("normalized_client").notNull(),
    normalizedProduct: text("normalized_product").notNull(),
    displayClient: text("display_client").notNull(),
    displayProduct: text("display_product").notNull(),
    productCode: text("product_code"),
    activeVersionId: uuid("active_version_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("formula_products_norm_uidx").on(t.normalizedClient, t.normalizedProduct),
  ]
);

export const formulaVersions = pgTable("formula_versions", {
  id: uuid("id").primaryKey(),
  productId: uuid("product_id")
    .notNull()
    .references(() => formulaProducts.id, { onDelete: "cascade" }),
  version: integer("version").notNull(),
  status: text("status").notNull(), // VIGENTE | HISTORICA | CONFLICTO | BORRADOR_PROPUESTA
  sourceFile: text("source_file"),
  sourceSheet: text("source_sheet"),
  sourceModifiedAt: timestamp("source_modified_at", { withTimezone: true }),
  sourceHash: text("source_hash").notNull(),
  semanticHash: text("semantic_hash").notNull(),
  importedAt: timestamp("imported_at", { withTimezone: true }).notNull().defaultNow(),
  percentageTotal: text("percentage_total"),
  validationStatus: text("validation_status").notNull().default("OK"),
  warnings: jsonb("warnings").notNull().default([]),
  previousVersionId: uuid("previous_version_id"),
  conflictCode: text("conflict_code"),
  altSourcePaths: jsonb("alt_source_paths").notNull().default([]),
});

export const formulaIngredients = pgTable("formula_ingredients", {
  id: uuid("id").primaryKey(),
  formulaVersionId: uuid("formula_version_id")
    .notNull()
    .references(() => formulaVersions.id, { onDelete: "cascade" }),
  position: integer("position").notNull(),
  materialName: text("material_name").notNull(),
  materialCodeOrPhase: text("material_code_or_phase"),
  percentage: text("percentage"),
  notes: text("notes"),
});

export const formulaProcedureSteps = pgTable("formula_procedure_steps", {
  id: uuid("id").primaryKey(),
  formulaVersionId: uuid("formula_version_id")
    .notNull()
    .references(() => formulaVersions.id, { onDelete: "cascade" }),
  position: integer("position").notNull(),
  instruction: text("instruction").notNull(),
});

export const formulaSpecifications = pgTable("formula_specifications", {
  id: uuid("id").primaryKey(),
  formulaVersionId: uuid("formula_version_id")
    .notNull()
    .references(() => formulaVersions.id, { onDelete: "cascade" }),
  type: text("type").notNull(),
  name: text("name").notNull(),
  expectedValue: text("expected_value"),
  unit: text("unit"),
  notes: text("notes"),
});

export const formulaImportRuns = pgTable("formula_import_runs", {
  id: uuid("id").primaryKey(),
  sourceArchiveHash: text("source_archive_hash").notNull(),
  startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  status: text("status").notNull(),
  filesScanned: integer("files_scanned").notNull().default(0),
  formulasDetected: integer("formulas_detected").notNull().default(0),
  inserted: integer("inserted").notNull().default(0),
  duplicated: integer("duplicated").notNull().default(0),
  warnings: jsonb("warnings").notNull().default([]),
  errors: jsonb("errors").notNull().default([]),
});

export const formulaProposals = pgTable("formula_proposals", {
  id: uuid("id").primaryKey(),
  productId: uuid("product_id")
    .notNull()
    .references(() => formulaProducts.id, { onDelete: "cascade" }),
  proposedVersionId: uuid("proposed_version_id").references(() => formulaVersions.id, {
    onDelete: "set null",
  }),
  status: text("status").notNull().default("PENDIENTE"),
  reason: text("reason"),
  createdBy: text("created_by").notNull(),
  createdBySector: text("created_by_sector").notNull(),
  decidedBy: text("decided_by"),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
  payload: jsonb("payload").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Avisos internos (mensajería por sector) — migración 0005. */
export const osInternalMessages = pgTable("os_internal_messages", {
  id: uuid("id").defaultRandom().primaryKey(),
  title: text("title").notNull(),
  body: text("body").notNull(),
  priority: text("priority").notNull().default("NORMAL"),
  fromSector: text("from_sector").notNull(),
  fromEmail: text("from_email").notNull(),
  toSectors: jsonb("to_sectors").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  audit: jsonb("audit").notNull().default({}),
});

export const osInternalMessageRecipients = pgTable(
  "os_internal_message_recipients",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    messageId: uuid("message_id")
      .notNull()
      .references(() => osInternalMessages.id, { onDelete: "cascade" }),
    sector: text("sector").notNull(),
    readAt: timestamp("read_at", { withTimezone: true }),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("os_internal_message_recipients_msg_sector_uidx").on(
      table.messageId,
      table.sector
    ),
  ]
);

/** Control semanal MP v2 — migración 0005. */
export const mpWeeklyControls = pgTable("mp_weekly_controls", {
  id: uuid("id").defaultRandom().primaryKey(),
  status: text("status").notNull().default("BORRADOR"),
  client: text("client").notNull().default(""),
  product: text("product").notNull().default(""),
  quantityKg: doublePrecision("quantity_kg"),
  linkedOeId: uuid("linked_oe_id"),
  driveFileId: text("drive_file_id"),
  driveModifiedTime: text("drive_modified_time"),
  driveChecksum: text("drive_checksum"),
  formulaSnapshot: jsonb("formula_snapshot"),
  source: text("source"),
  createdBy: text("created_by").notNull(),
  updatedBy: text("updated_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  audit: jsonb("audit").notNull().default({}),
});

export const mpWeeklyControlLines = pgTable("mp_weekly_control_lines", {
  id: uuid("id").defaultRandom().primaryKey(),
  controlId: uuid("control_id")
    .notNull()
    .references(() => mpWeeklyControls.id, { onDelete: "cascade" }),
  sortOrder: integer("sort_order").notNull().default(0),
  codigo: text("codigo").notNull().default(""),
  materiaPrima: text("materia_prima").notNull().default(""),
  formulaPct: doublePrecision("formula_pct"),
  kgNecesarios: doublePrecision("kg_necesarios"),
  kgEditados: doublePrecision("kg_editados"),
  stockActual: doublePrecision("stock_actual"),
  stockProyectado: doublePrecision("stock_proyectado"),
  diferencia: doublePrecision("diferencia"),
  estado: text("estado").notNull().default("Sin código"),
  lote: text("lote").notNull().default(""),
  preparado: boolean("preparado").notNull().default(false),
  observacion: text("observacion").notNull().default(""),
  payload: jsonb("payload").notNull().default({}),
});

/** Equivalencias aprobadas de MP (migración 0057): fórmula/código de otro proveedor → código maestro de inventario. */
export const mpMasterLinks = pgTable(
  "mp_master_links",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    kind: text("kind").notNull(),
    key: text("key").notNull(),
    masterCode: text("master_code").notNull(),
    approvedBy: text("approved_by").notNull(),
    approvedAt: timestamp("approved_at", { withTimezone: true }).notNull().defaultNow(),
    note: text("note").notNull().default(""),
  },
  (t) => [uniqueIndex("mp_master_links_kind_key_uq").on(t.kind, t.key)]
);

/** Estado administrativo del Control semanal de MP por semana y MP (migración 0058): exclusión, observación y gestión. */
export const mpWeeklyRowState = pgTable(
  "mp_weekly_row_state",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    weekStart: date("week_start").notNull(),
    rowKey: text("row_key").notNull(),
    materialLabel: text("material_label").notNull().default(""),
    excluded: boolean("excluded").notNull().default(false),
    excludedBy: text("excluded_by"),
    excludedAt: timestamp("excluded_at", { withTimezone: true }),
    excludedProductionIds: jsonb("excluded_production_ids").notNull().default([]),
    excludedRequerido: doublePrecision("excluded_requerido"),
    observacion: text("observacion").notNull().default(""),
    observacionBy: text("observacion_by"),
    observacionAt: timestamp("observacion_at", { withTimezone: true }),
    gestion: text("gestion").notNull().default(""),
    gestionBy: text("gestion_by"),
    gestionAt: timestamp("gestion_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("mp_weekly_row_state_week_key_uq").on(t.weekStart, t.rowKey)]
);

/** Reemplazos manuales de MP del Control semanal TOTAL (migración 0075): clave de origen → código de inventario destino. */
export const mpWeeklyTotalReplacements = pgTable(
  "mp_weekly_total_replacements",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    sourceKey: text("source_key").notNull(),
    sourceLabel: text("source_label").notNull().default(""),
    targetCode: text("target_code").notNull(),
    targetLabel: text("target_label").notNull().default(""),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("mp_weekly_total_replacements_source_uq").on(t.sourceKey)]
);

/** Producciones excluidas del cálculo de una semana del Control semanal (migración 0058). */
export const mpWeeklyProductionExclusions = pgTable(
  "mp_weekly_production_exclusions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    weekStart: date("week_start").notNull(),
    workItemId: text("work_item_id").notNull(),
    label: text("label").notNull().default(""),
    excludedBy: text("excluded_by").notNull(),
    excludedAt: timestamp("excluded_at", { withTimezone: true }).notNull().defaultNow(),
    reason: text("reason").notNull().default(""),
  },
  (t) => [uniqueIndex("mp_weekly_production_exclusions_uq").on(t.weekStart, t.workItemId)]
);

/** Ledger stock MP — migración 0005. */
export const mpStockBalances = pgTable("mp_stock_balances", {
  codigo: text("codigo").primaryKey(),
  descripcion: text("descripcion").notNull().default(""),
  saldoInicial: doublePrecision("saldo_inicial").notNull().default(0),
  saldoInicialSeededAt: timestamp("saldo_inicial_seeded_at", { withTimezone: true }),
  stockActual: doublePrecision("stock_actual").notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  payload: jsonb("payload").notNull().default({}),
});

export const mpStockMovements = pgTable(
  "mp_stock_movements",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    codigo: text("codigo").notNull(),
    kind: text("kind").notNull(),
    quantity: doublePrecision("quantity").notNull(),
    balanceAfter: doublePrecision("balance_after"),
    reason: text("reason").notNull().default(""),
    refType: text("ref_type"),
    refId: text("ref_id"),
    lote: text("lote"),
    proveedor: text("proveedor"),
    documento: text("documento"),
    actorEmail: text("actor_email").notNull(),
    actorSector: text("actor_sector").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    reversed: boolean("reversed").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    payload: jsonb("payload").notNull().default({}),
  },
  (table) => [
    uniqueIndex("mp_stock_movements_idempotency_uidx").on(table.idempotencyKey),
  ]
);

/** Asignación de lotes — migración 0012 (+ deleted_reason en 0020). */
export const asignacionLotes = pgTable(
  "asignacion_lotes",
  {
    id: text("id").primaryKey(),
    lote: text("lote").notNull(),
    /**
     * Nullable (0026) — carga flexible desde Excel/clipboard: una fila sin
     * fecha se importa igual, nunca se infiere. Antes NOT NULL bloqueaba
     * cualquier importación masiva con esa celda vacía.
     */
    fecha: date("fecha"),
    producto: text("producto").notNull(),
    codigo: text("codigo").notNull(),
    marca: text("marca").notNull().default(""),
    cantidades: numeric("cantidades").notNull().default("0"),
    vto: date("vto"),
    muestras: text("muestras").notNull().default(""),
    cjMuestra: text("cj_muestra").notNull().default(""),
    fechaAnalisis: date("fecha_analisis"),
    observaciones: text("observaciones").notNull().default(""),
    archived: boolean("archived").notNull().default(false),
    deletedReason: text("deleted_reason"),
    /**
     * Nullable (0032) — null = carga manual o "Pegar desde Excel" (sin
     * cambios). Solo lo setea el sync de Google Sheets — permite mostrar
     * "Origen: Google Sheets · <fuente>" y detectar conflicto entre fuentes.
     */
    sourceId: text("source_id"),
    /** Nullable (0033) — de qué hoja/tab salió este registro dentro de la fuente. Solo diagnóstico/auditoría. */
    sourceSheetTab: text("source_sheet_tab"),
    /**
     * 0038 (hotfix "sigue perdiendo lotes") — true cuando el N° LOTE es real
     * pero uno o más campos secundarios (PRODUCTO/VTO/FECHA ANALISIS/etc.)
     * no se pudieron leer de la fuente. El lote NUNCA se descarta por esto
     * — se importa igual y queda marcado para revisión humana.
     */
    datosIncompletos: boolean("datos_incompletos").notNull().default(false),
    /** 0038 — qué campos exactos quedaron incompletos (ej. ["producto","vto"]). Null si datosIncompletos=false. */
    camposIncompletos: jsonb("campos_incompletos"),
    /**
     * 0043 — identidad del registro TAL COMO ESTÁ EN LA PLANILLA (lote, código, producto). El sync encuentra el
     * registro por acá aunque GENUS haya corregido lote/código/producto. Null = carga manual o registro previo a 0043
     * (se usa lote/código/producto).
     */
    sourceLote: text("source_lote"),
    sourceCodigo: text("source_codigo"),
    sourceProducto: text("source_producto"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    createdBy: text("created_by").notNull().default(""),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedBy: text("updated_by").notNull().default(""),
  },
  (table) => [
    /**
     * 0038 — ampliado de (lote,codigo) a (lote,codigo,producto). Causa
     * demostrada con datos reales (AGOSTO 2026, lote G26042): dos productos
     * DISTINTOS ("MILKY TONNER"/THE MINIMAL CO y "CREMA FACIAL"/KORIDERM)
     * comparten el mismo lote y ambos tienen CODIGO vacío — con (lote,
     * codigo) ambos colapsan a la misma identidad y uno pisa/descarta al
     * otro. Agregar producto a la clave los distingue sin afectar los casos
     * donde codigo ya era suficiente (ahí producto es redundante, no daña).
     */
    uniqueIndex("asignacion_lotes_lote_codigo_producto_active_uidx")
      .on(table.lote, table.codigo, table.producto)
      .where(sql`${table.archived} = false`),
    index("asignacion_lotes_fecha_idx").on(table.fecha),
    index("asignacion_lotes_source_id_idx").on(table.sourceId),
  ]
);

/**
 * 0040 — Auditoría de edición por celda de Asignación de Lotes (grilla tipo
 * Excel): una fila por celda modificada, con valor anterior y nuevo. Se
 * escribe en la MISMA transacción que el UPDATE: si la auditoría falla, el
 * cambio no se persiste (nunca hay un cambio sin rastro).
 */
export const asignacionLotesCellAudit = pgTable(
  "asignacion_lotes_cell_audit",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    batchId: text("batch_id").notNull(),
    recordId: text("record_id").notNull(),
    lote: text("lote").notNull().default(""),
    field: text("field").notNull(),
    oldValue: text("old_value"),
    newValue: text("new_value"),
    actorEmail: text("actor_email").notNull(),
    actorSector: text("actor_sector").notNull(),
    actorName: text("actor_name").notNull().default(""),
    /** 0043 — motivo de la corrección cuando se informó. */
    reason: text("reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("asignacion_lotes_cell_audit_record_idx").on(table.recordId, table.createdAt),
    index("asignacion_lotes_cell_audit_batch_idx").on(table.batchId),
  ]
);

/**
 * 0043 — Ediciones de GENUS sobre registros sincronizados desde Google Sheets. Una fila abierta (resolved_at null) por
 * registro+campo: `local_value` es lo que vale en GENUS; `sheet_value` lo que tenía la planilla cuando se editó.
 * status ACTIVE = el sync no pisa ese campo; CONFLICT = la planilla cambió el mismo campo después (conflict_sheet_value)
 * y espera que una persona decida. Resolver (mantener GENUS / usar planilla / volver a la planilla) cierra la fila.
 */
export const asignacionLotesLocalEdits = pgTable(
  "asignacion_lotes_local_edits",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    recordId: text("record_id").notNull(),
    field: text("field").notNull(),
    sheetValue: text("sheet_value"),
    localValue: text("local_value"),
    status: text("status").notNull().default("ACTIVE"),
    conflictSheetValue: text("conflict_sheet_value"),
    createdBy: text("created_by").notNull(),
    createdByName: text("created_by_name").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    resolvedBy: text("resolved_by"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolution: text("resolution"),
  },
  (table) => [
    uniqueIndex("asignacion_lotes_local_edits_open_uidx").on(table.recordId, table.field).where(sql`${table.resolvedAt} is null`),
    index("asignacion_lotes_local_edits_record_idx").on(table.recordId),
  ]
);

/**
 * 0040 — Bitácora idempotente de escrituras de vuelta a Google Sheets
 * (opción C). status: pending | google_done | confirmed | failed | conflict.
 */
export const asignacionLotesWritebackOps = pgTable(
  "asignacion_lotes_writeback_ops",
  {
    id: text("id").primaryKey(),
    idempotencyKey: text("idempotency_key").notNull(),
    recordId: text("record_id").notNull(),
    lote: text("lote").notNull().default(""),
    field: text("field").notNull(),
    spreadsheetId: text("spreadsheet_id").notNull(),
    sheetTab: text("sheet_tab").notNull(),
    a1: text("a1"),
    oldValue: text("old_value"),
    newValue: text("new_value"),
    status: text("status").notNull(),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    actorEmail: text("actor_email").notNull(),
    actorSector: text("actor_sector").notNull(),
    actorName: text("actor_name").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("asignacion_lotes_writeback_ops_idem_uidx").on(table.idempotencyKey),
    uniqueIndex("asignacion_lotes_writeback_ops_open_uidx")
      .on(table.recordId, table.field)
      .where(sql`${table.status} in ('pending','google_done')`),
    index("asignacion_lotes_writeback_ops_record_idx").on(table.recordId, table.status),
  ]
);

/** 0040 — Bitácora de ediciones de celdas de SEMANAS 2026 (la Sheet es la fuente de verdad). */
export const sheetCellEdits = pgTable(
  "sheet_cell_edits",
  {
    id: text("id").primaryKey(),
    idempotencyKey: text("idempotency_key").notNull(),
    spreadsheetId: text("spreadsheet_id").notNull(),
    sheetTab: text("sheet_tab").notNull(),
    a1: text("a1").notNull(),
    oldValue: text("old_value"),
    newValue: text("new_value"),
    status: text("status").notNull(),
    lastError: text("last_error"),
    actorEmail: text("actor_email").notNull(),
    actorSector: text("actor_sector").notNull(),
    actorName: text("actor_name").notNull().default(""),
    reason: text("reason"),
    affectsIndicators: boolean("affects_indicators").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("sheet_cell_edits_open_uidx")
      .on(table.spreadsheetId, table.sheetTab, table.a1)
      .where(sql`${table.status} = 'pending'`),
    uniqueIndex("sheet_cell_edits_idem_uidx").on(table.idempotencyKey),
    index("sheet_cell_edits_cell_idx").on(table.spreadsheetId, table.sheetTab, table.a1),
  ]
);

/**
 * 0041 — Prioridad operativa (URGENTE / IMPORTANTE / NORMAL) de las tareas de Producción → Semanas.
 * Dato de GENUS: jamás se escribe en la Sheet. Identidad = `task_key` (contenido + fecha), respaldo `pos_key`.
 */
export const semanasTaskPriorities = pgTable(
  "semanas_task_priorities",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    spreadsheetId: text("spreadsheet_id").notNull(),
    tab: text("tab").notNull(),
    taskKey: text("task_key").notNull(),
    posKey: text("pos_key").notNull().default(""),
    taskDate: text("task_date"),
    summary: text("summary").notNull().default(""),
    priority: text("priority").notNull().default("NORMAL"),
    version: integer("version").notNull().default(1),
    updatedBy: text("updated_by").notNull(),
    updatedBySector: text("updated_by_sector").notNull(),
    updatedByName: text("updated_by_name").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("semanas_task_priorities_key_uidx").on(table.spreadsheetId, table.tab, table.taskKey),
    index("semanas_task_priorities_pos_idx").on(table.spreadsheetId, table.tab, table.posKey),
  ]
);

export const semanasTaskPriorityEvents = pgTable(
  "semanas_task_priority_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    spreadsheetId: text("spreadsheet_id").notNull(),
    tab: text("tab").notNull(),
    taskKey: text("task_key").notNull(),
    summary: text("summary").notNull().default(""),
    fromPriority: text("from_priority").notNull(),
    toPriority: text("to_priority").notNull(),
    actorEmail: text("actor_email").notNull(),
    actorSector: text("actor_sector").notNull(),
    actorName: text("actor_name").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("semanas_task_priority_events_task_idx").on(table.spreadsheetId, table.tab, table.taskKey, table.createdAt)]
);

/**
 * Vínculo EXPLÍCITO tarea de Semanas ↔ work item (0042). Lo confirma Producción; nunca se infiere. Un work item tiene a lo
 * sumo un vínculo activo (índice único parcial); desvincular es lógico (`unlinkedAt`). La clave de la tarea se re-asocia
 * igual que las prioridades (texto corregido / traslado de día inequívoco).
 */
export const semanasTaskLinks = pgTable(
  "semanas_task_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    spreadsheetId: text("spreadsheet_id").notNull(),
    tab: text("tab").notNull(),
    taskKey: text("task_key").notNull(),
    posKey: text("pos_key").notNull().default(""),
    taskDate: text("task_date"),
    summary: text("summary").notNull().default(""),
    workItemId: uuid("work_item_id").notNull(),
    version: integer("version").notNull().default(1),
    linkedBy: text("linked_by").notNull(),
    linkedByName: text("linked_by_name").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    unlinkedAt: timestamp("unlinked_at", { withTimezone: true }),
    unlinkedBy: text("unlinked_by"),
  },
  (table) => [
    uniqueIndex("semanas_task_links_active_work_item_uidx").on(table.workItemId).where(sql`${table.unlinkedAt} IS NULL`),
    index("semanas_task_links_task_idx").on(table.spreadsheetId, table.tab, table.taskKey),
  ]
);

export const semanasTaskLinkEvents = pgTable(
  "semanas_task_link_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    spreadsheetId: text("spreadsheet_id").notNull(),
    tab: text("tab").notNull(),
    taskKey: text("task_key").notNull(),
    workItemId: uuid("work_item_id").notNull(),
    action: text("action").notNull(),
    summary: text("summary").notNull().default(""),
    workItemSummary: text("work_item_summary").notNull().default(""),
    reason: text("reason"),
    actorEmail: text("actor_email").notNull(),
    actorSector: text("actor_sector").notNull(),
    actorName: text("actor_name").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("semanas_task_link_events_task_idx").on(table.spreadsheetId, table.tab, table.taskKey, table.createdAt),
    index("semanas_task_link_events_work_item_idx").on(table.workItemId, table.createdAt),
  ]
);

/**
 * Fuentes configurables de Asignación de Lotes (0032) — Google Sheets como
 * fuente externa. Nunca hardcodeado a un spreadsheetId: conectar una
 * planilla nueva (ej. 2027) es una fila acá, no un deploy.
 */
export const asignacionLoteSources = pgTable(
  "asignacion_lote_sources",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    period: text("period").notNull().default(""),
    spreadsheetId: text("spreadsheet_id").notNull(),
    /** Nullable (0033) — vacío = descubrir e importar TODAS las hojas compatibles del spreadsheet. */
    sheetTab: text("sheet_tab"),
    enabled: boolean("enabled").notNull().default(true),
    priority: integer("priority").notNull().default(0),
    lastSyncAt: timestamp("last_sync_at", { withTimezone: true }),
    lastSuccessfulSyncAt: timestamp("last_successful_sync_at", { withTimezone: true }),
    syncStatus: text("sync_status").notNull().default("nunca_sincronizado"),
    lastError: text("last_error"),
    createdBy: text("created_by").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("asignacion_lote_sources_enabled_idx").on(table.enabled)]
);

/** Auditoría por ejecución de sync (ISO 9001) — a nivel fuente, no WorkItem. */
export const asignacionLoteSyncRuns = pgTable(
  "asignacion_lote_sync_runs",
  {
    id: text("id").primaryKey(),
    sourceId: text("source_id").references(() => asignacionLoteSources.id, { onDelete: "cascade" }),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    status: text("status").notNull().default("en_progreso"),
    rowsRead: integer("rows_read").notNull().default(0),
    createdCount: integer("created_count").notNull().default(0),
    updatedCount: integer("updated_count").notNull().default(0),
    unchangedCount: integer("unchanged_count").notNull().default(0),
    invalidCount: integer("invalid_count").notNull().default(0),
    archivedCount: integer("archived_count").notNull().default(0),
    conflictCount: integer("conflict_count").notNull().default(0),
    /** Reconciliación obligatoria (0034) — ver SyncRunSummary. */
    blankCount: integer("blank_count").notNull().default(0),
    /** Filas sin N° LOTE pero con contenido (notas/filas auxiliares) — 0035. */
    auxiliaryCount: integer("auxiliary_count").notNull().default(0),
    duplicateCount: integer("duplicate_count").notNull().default(0),
    /** 0038 — filas CON lote importadas (created/updated/unchanged) pero con 1+ campo secundario incompleto/no parseable. Subconjunto informativo, no suma aparte en la reconciliación. */
    incompleteCount: integer("incomplete_count").notNull().default(0),
    reconciled: boolean("reconciled").notNull().default(true),
    ignoredTabs: jsonb("ignored_tabs"),
    sheetsTotal: integer("sheets_total"),
    /** Detalle por hoja de una corrida multi-tab (0037) — ver SyncRunSummary#tabBreakdown. */
    tabBreakdown: jsonb("tab_breakdown"),
    conflictSamples: jsonb("conflict_samples"),
    invalidSamples: jsonb("invalid_samples"),
    /** 0038 — detalle de filas incompletas (lote+campos faltantes) para la UI "VER DETALLE" (máx. 20). */
    incompleteSamples: jsonb("incomplete_samples"),
    errorMessage: text("error_message"),
    triggeredBy: text("triggered_by").notNull().default(""),
    triggerKind: text("trigger_kind").notNull().default("manual"),
  },
  (table) => [index("asignacion_lote_sync_runs_source_idx").on(table.sourceId, table.startedAt)]
);

/** COA metadata — binarios en Drive; migración 0005. */
export const coaFolders = pgTable(
  "coa_folders",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    parentId: uuid("parent_id"),
    name: text("name").notNull(),
    driveFolderId: text("drive_folder_id").notNull(),
    path: text("path").notNull().default("/"),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    archived: boolean("archived").notNull().default(false),
    audit: jsonb("audit").notNull().default({}),
  },
  (table) => [
    uniqueIndex("coa_folders_drive_folder_uidx").on(table.driveFolderId),
  ]
);

export const coaFiles = pgTable(
  "coa_files",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    folderId: uuid("folder_id")
      .notNull()
      .references(() => coaFolders.id, { onDelete: "restrict" }),
    name: text("name").notNull(),
    mimeType: text("mime_type").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull().default(0),
    driveFileId: text("drive_file_id").notNull(),
    currentVersion: integer("current_version").notNull().default(1),
    createdBy: text("created_by").notNull(),
    updatedBy: text("updated_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    archived: boolean("archived").notNull().default(false),
    audit: jsonb("audit").notNull().default({}),
  },
  (table) => [uniqueIndex("coa_files_drive_file_uidx").on(table.driveFileId)]
);

export const coaFileVersions = pgTable(
  "coa_file_versions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    fileId: uuid("file_id")
      .notNull()
      .references(() => coaFiles.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    driveFileId: text("drive_file_id").notNull(),
    mimeType: text("mime_type").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull().default(0),
    uploadedBy: text("uploaded_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    checksum: text("checksum"),
  },
  (table) => [
    uniqueIndex("coa_file_versions_file_version_uidx").on(table.fileId, table.version),
  ]
);

export const featureAuditEvents = pgTable("feature_audit_events", {
  id: uuid("id").defaultRandom().primaryKey(),
  domain: text("domain").notNull(),
  action: text("action").notNull(),
  actorEmail: text("actor_email").notNull(),
  actorSector: text("actor_sector").notNull(),
  entityId: text("entity_id"),
  idempotencyKey: text("idempotency_key"),
  payload: jsonb("payload").notNull().default({}),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Remitos — migración 0006 (diferida). Packaging fields viven en work items JSON. */
export const remitos = pgTable(
  "remitos",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    remitoNumber: text("remito_number"),
    /** Nombre elegido por Producción (migración 0007). */
    displayName: text("display_name"),
    clientIdNormalized: text("client_id_normalized").notNull(),
    clientDisplay: text("client_display").notNull(),
    deliveryDate: date("delivery_date").notNull(),
    status: text("status").notNull().default("BORRADOR"),
    version: integer("version").notNull().default(1),
    totalUnits: doublePrecision("total_units").notNull().default(0),
    totalCajas: doublePrecision("total_cajas").notNull().default(0),
    totalBultos: doublePrecision("total_bultos").notNull().default(0),
    snapshot: jsonb("snapshot").notNull().default({}),
    createdBy: text("created_by"),
    createdBySector: text("created_by_sector"),
    updatedBy: text("updated_by"),
    generatedBy: text("generated_by"),
    audit: jsonb("audit").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    generatedAt: timestamp("generated_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("remitos_client_date_version_uidx").on(
      table.clientIdNormalized,
      table.deliveryDate,
      table.version
    ),
  ]
);

export const remitoLines = pgTable(
  "remito_lines",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    remitoId: uuid("remito_id")
      .notNull()
      .references(() => remitos.id, { onDelete: "cascade" }),
    workItemId: text("work_item_id").notNull(),
    product: text("product").notNull().default(""),
    lote: text("lote").notNull().default(""),
    vto: text("vto").notNull().default(""),
    totalUnits: doublePrecision("total_units").notNull().default(0),
    cajas1: integer("cajas1").notNull().default(0),
    unidades1: integer("unidades1").notNull().default(0),
    cajas2: integer("cajas2").notNull().default(0),
    unidades2: integer("unidades2").notNull().default(0),
    sortOrder: integer("sort_order").notNull().default(0),
    payload: jsonb("payload").notNull().default({}),
  },
  (table) => [
    uniqueIndex("remito_lines_remito_work_uidx").on(table.remitoId, table.workItemId),
  ]
);

export const remitoWorkLinks = pgTable(
  "remito_work_links",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    remitoId: uuid("remito_id")
      .notNull()
      .references(() => remitos.id, { onDelete: "cascade" }),
    workItemId: text("work_item_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex("remito_work_links_work_item_uidx").on(table.workItemId)]
);

export const remitoVersions = pgTable(
  "remito_versions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    remitoId: uuid("remito_id")
      .notNull()
      .references(() => remitos.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    /** Motivo de edición / nueva versión (migración 0007). */
    motivo: text("motivo"),
    driveFileIdXlsx: text("drive_file_id_xlsx"),
    driveFileIdPdf: text("drive_file_id_pdf"),
    snapshot: jsonb("snapshot").notNull().default({}),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("remito_versions_remito_version_uidx").on(table.remitoId, table.version),
  ]
);

export const remitoFiles = pgTable(
  "remito_files",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    remitoId: uuid("remito_id")
      .notNull()
      .references(() => remitos.id, { onDelete: "cascade" }),
    versionId: uuid("version_id").references(() => remitoVersions.id, {
      onDelete: "set null",
    }),
    kind: text("kind").notNull(),
    driveFileId: text("drive_file_id").notNull(),
    fileName: text("file_name").notNull(),
    mimeType: text("mime_type").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull().default(0),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    audit: jsonb("audit").notNull().default({}),
  },
  (table) => [uniqueIndex("remito_files_drive_file_uidx").on(table.driveFileId)]
);

/** Preferencias "Archivar de mi vista" — migración 0007 (diferida). */
export const workViewArchives = pgTable(
  "work_view_archives",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    sector: text("sector").notNull(),
    workItemId: text("work_item_id").notNull(),
    actorEmail: text("actor_email").notNull(),
    archivedAt: timestamp("archived_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("work_view_archives_sector_work_actor_uidx").on(
      table.sector,
      table.workItemId,
      table.actorEmail
    ),
  ]
);

/** Pedidos nativos de Producción — migración 0018. No mezclar con OE/OA. */
export const productionPedidos = pgTable(
  "production_pedidos",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    op: text("op"),
    fecha: date("fecha"),
    nroOc: text("nro_oc"),
    cliente: text("cliente"),
    producto: text("producto"),
    s: text("s"),
    q: doublePrecision("q"),
    ml: doublePrecision("ml"),
    kg: doublePrecision("kg"),
    estado: text("estado"),
    createdBy: text("created_by"),
    createdBySector: text("created_by_sector"),
    updatedBy: text("updated_by"),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    deletedBy: text("deleted_by"),
    deleteReason: text("delete_reason"),
    /** 0098 — cliente del portal (portal_clients.id): vínculo principal por ID. NULL = histórico (se vincula por alias). */
    portalClientId: uuid("portal_client_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("production_pedidos_portal_client_idx").on(table.portalClientId),
    index("production_pedidos_fecha_idx").on(table.fecha),
    index("production_pedidos_estado_idx").on(table.estado),
    index("production_pedidos_op_idx").on(table.op),
    index("production_pedidos_nro_oc_idx").on(table.nroOc),
    index("production_pedidos_deleted_at_idx").on(table.deletedAt),
  ]
);

/** Auditoría de transiciones de estado de Pedidos nativos (0021). */
export const productionPedidoStatusEvents = pgTable(
  "production_pedido_status_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    pedidoId: uuid("pedido_id").notNull(),
    workItemId: uuid("work_item_id"),
    fromEstado: text("from_estado"),
    toEstado: text("to_estado").notNull(),
    actorEmail: text("actor_email").notNull(),
    actorSector: text("actor_sector").notNull(),
    event: text("event").notNull(),
    motivo: text("motivo"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("production_pedido_status_events_pedido_idx").on(table.pedidoId),
    index("production_pedido_status_events_work_item_idx").on(table.workItemId),
  ]
);

/** Depósito Graneles — sobrantes de granel; migración 0014. */
export const depositoGraneles = pgTable(
  "deposito_graneles",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workItemId: text("work_item_id"),
    originSector: text("origin_sector"),
    product: text("product").notNull().default(""),
    client: text("client").notNull().default(""),
    bulkLot: text("bulk_lot").notNull().default(""),
    kgAvailable: numeric("kg_available").notNull().default("0"),
    intakeDate: date("intake_date").notNull(),
    reportedBy: text("reported_by").notNull(),
    observation: text("observation").notNull().default(""),
    location: text("location").notNull().default(""),
    status: text("status").notNull().default("DISPONIBLE"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    annulledAt: timestamp("annulled_at", { withTimezone: true }),
    annulledBy: text("annulled_by"),
    annulReason: text("annul_reason"),
  },
  (table) => [
    uniqueIndex("deposito_graneles_work_item_active_uidx")
      .on(table.workItemId)
      .where(
        sql`${table.workItemId} is not null and ${table.status} not in ('ANULADO', 'ARCHIVADO')`
      ),
    index("deposito_graneles_status_idx").on(table.status),
  ]
);

export const depositoGranelesAudit = pgTable(
  "deposito_graneles_audit",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    granelId: text("granel_id").notNull(),
    action: text("action").notNull(),
    actorSector: text("actor_sector").notNull(),
    actorName: text("actor_name").notNull(),
    reason: text("reason"),
    beforeKg: numeric("before_kg"),
    afterKg: numeric("after_kg"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("deposito_graneles_audit_granel_idx").on(table.granelId)]
);


/** Depósito «Entregas Producción» — despachos de producto terminado (migración 0073). Registro operativo: no mueve stock ni MP. */
export const depositoDespachos = pgTable(
  "deposito_despachos",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    fecha: date("fecha"),
    remito: text("remito").notNull().default(""),
    cliente: text("cliente").notNull().default(""),
    producto: text("producto").notNull().default(""),
    bultos: numeric("bultos").notNull().default("0"),
    cantidadTotal: numeric("cantidad_total").notNull().default("0"),
    pedidoOp: text("pedido_op").notNull().default(""),
    // Migración 0082 (planilla «SALIDAS PROD.»): EGRESO N°, CANTIDAD por bulto (null = pendiente), COMENTARIOS y casillas CONTROL / ENTREGADO.
    egreso: text("egreso").notNull().default(""),
    cantidad: numeric("cantidad"),
    comentarios: text("comentarios").notNull().default(""),
    control: boolean("control").notNull().default(false),
    controlBy: text("control_by"),
    controlAt: timestamp("control_at", { withTimezone: true }),
    entregado: boolean("entregado").notNull().default(false),
    entregadoBy: text("entregado_by"),
    entregadoAt: timestamp("entregado_at", { withTimezone: true }),
    // Migración 0084: vínculo con el stock de ME. NULL/HISTORICO = no impacta stock hasta aplicarlo de forma explícita.
    meCodigo: text("me_codigo"),
    meSalidaId: text("me_salida_id"),
    meStockStatus: text("me_stock_status").default("HISTORICO"),
    idempotencyKey: text("idempotency_key"),
    createdBy: text("created_by").notNull(),
    createdBySector: text("created_by_sector").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedBy: text("updated_by"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    deletedBy: text("deleted_by"),
  },
  (table) => [
    index("deposito_despachos_egreso_idx").on(table.egreso),
    uniqueIndex("deposito_despachos_idem_uidx")
      .on(table.idempotencyKey)
      .where(sql`${table.idempotencyKey} is not null`),
    index("deposito_despachos_fecha_idx").on(table.fecha),
    index("deposito_despachos_remito_idx").on(table.remito),
    index("deposito_despachos_pedido_idx").on(table.pedidoOp),
  ]
);

export const depositoDespachosAudit = pgTable(
  "deposito_despachos_audit",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    despachoId: text("despacho_id").notNull(),
    action: text("action").notNull(),
    field: text("field"),
    beforeValue: text("before_value"),
    afterValue: text("after_value"),
    actorEmail: text("actor_email").notNull(),
    actorSector: text("actor_sector").notNull(),
    actorName: text("actor_name").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("deposito_despachos_audit_despacho_idx").on(table.despachoId)]
);

/** Control de facturación (0062): facturas emitidas FUERA del sistema, registradas por Administración. Sin importes. */
export const billingInvoices = pgTable(
  "billing_invoices",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    client: text("client").notNull(),
    clientNorm: text("client_norm").notNull(),
    invoiceNumber: text("invoice_number").notNull(),
    invoiceNumberNorm: text("invoice_number_norm").notNull(),
    invoiceDate: date("invoice_date").notNull(),
    observations: text("observations"),
    status: text("status").notNull().default("ACTIVA"),
    idempotencyKey: text("idempotency_key"),
    createdBy: text("created_by").notNull(),
    createdBySector: text("created_by_sector").notNull(),
    annulledAt: timestamp("annulled_at", { withTimezone: true }),
    annulledBy: text("annulled_by"),
    annulReason: text("annul_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("billing_invoices_client_number_uidx").on(table.clientNorm, table.invoiceNumberNorm),
    uniqueIndex("billing_invoices_idem_uidx").on(table.idempotencyKey),
    index("billing_invoices_date_idx").on(table.invoiceDate),
  ]
);

/** Unidades de UNA entrega real (work_item_delivery_lines) cubiertas por una factura. Sin FKs (trazabilidad por id). */
export const billingInvoiceLines = pgTable(
  "billing_invoice_lines",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    invoiceId: uuid("invoice_id").notNull(),
    deliveryLineId: uuid("delivery_line_id").notNull(),
    workItemId: uuid("work_item_id").notNull(),
    quantity: doublePrecision("quantity").notNull(),
    status: text("status").notNull().default("ACTIVA"),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("billing_invoice_lines_invoice_idx").on(table.invoiceId),
    index("billing_invoice_lines_delivery_idx").on(table.deliveryLineId),
    index("billing_invoice_lines_work_item_idx").on(table.workItemId),
  ]
);

export const billingInvoiceEvents = pgTable(
  "billing_invoice_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    invoiceId: uuid("invoice_id").notNull(),
    eventType: text("event_type").notNull(),
    actorEmail: text("actor_email").notNull(),
    actorSector: text("actor_sector").notNull(),
    detail: jsonb("detail").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("billing_invoice_events_invoice_idx").on(table.invoiceId)]
);

/** Observaciones de Administración por trabajo (editable; no toca el trabajo ni la entrega). */
export const billingWorkNotes = pgTable("billing_work_notes", {
  workItemId: uuid("work_item_id").primaryKey(),
  observations: text("observations"),
  updatedBy: text("updated_by").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Vínculo material ME ↔ pedido de Producción con consumo por producto (0070). Solo cálculo de DIFERENCIA; no mueve stock. */
export const meMaterialPedidoLinks = pgTable(
  "me_material_pedido_links",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    materialId: uuid("material_id").notNull(),
    pedidoId: uuid("pedido_id").notNull(),
    unitsPerProduct: doublePrecision("units_per_product"),
    createdBy: text("created_by"),
    updatedBy: text("updated_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("me_material_pedido_links_uidx").on(table.materialId, table.pedidoId),
    index("me_material_pedido_links_pedido_idx").on(table.pedidoId),
  ]
);

// ───────────────────────── Pedidos desde email (piloto Gmail, migración 0071) ─────────────────────────

/** Conexión OAuth a la casilla de pedidos (solo lectura). El refresh token se guarda CIFRADO (AES-256-GCM); jamás llega al navegador. */
export const emailIntegrations = pgTable("email_integrations", {
  id: text("id").primaryKey(),
  provider: text("provider").notNull().default("gmail"),
  accountEmail: text("account_email").notNull(),
  refreshTokenEnc: text("refresh_token_enc"),
  scope: text("scope").notNull().default(""),
  status: text("status").notNull().default("desconectado"),
  connectedBy: text("connected_by"),
  connectedAt: timestamp("connected_at", { withTimezone: true }),
  disconnectedBy: text("disconnected_by"),
  disconnectedAt: timestamp("disconnected_at", { withTimezone: true }),
  lastError: text("last_error"),
  lastAnalyzedAt: timestamp("last_analyzed_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Un registro por correo de Gmail analizado (ID estable): evita reprocesar y pedidos duplicados. No guarda el cuerpo del correo. */
export const emailOrderMessages = pgTable(
  "email_order_messages",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    gmailMessageId: text("gmail_message_id").notNull(),
    gmailThreadId: text("gmail_thread_id"),
    fromAddr: text("from_addr"),
    subject: text("subject"),
    receivedAt: timestamp("received_at", { withTimezone: true }),
    classification: text("classification"),
    outcome: text("outcome").notNull(),
    attachments: jsonb("attachments").notNull().default([]),
    error: text("error"),
    aiMs: integer("ai_ms"),
    analyzedBy: text("analyzed_by"),
    analyzedAt: timestamp("analyzed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("email_order_messages_gmail_uidx").on(t.gmailMessageId), index("email_order_messages_thread_idx").on(t.gmailThreadId)]
);

/** Borrador de pedido(s) interpretado de un correo. Solo Producción lo aprueba; recién ahí se crean pedidos con el flujo existente. */
export const emailOrderDrafts = pgTable(
  "email_order_drafts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    gmailMessageId: text("gmail_message_id").notNull(),
    gmailThreadId: text("gmail_thread_id"),
    kind: text("kind").notNull().default("NUEVO"),
    status: text("status").notNull().default("PENDIENTE"),
    payload: jsonb("payload").notNull(),
    original: jsonb("original").notNull(),
    source: jsonb("source").notNull().default({}),
    related: jsonb("related").notNull().default({}),
    version: integer("version").notNull().default(1),
    wasEdited: boolean("was_edited").notNull().default(false),
    reviewedBy: text("reviewed_by"),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    discardReason: text("discard_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("email_order_drafts_gmail_uidx").on(t.gmailMessageId),
    index("email_order_drafts_status_idx").on(t.status, t.createdAt),
    index("email_order_drafts_thread_idx").on(t.gmailThreadId),
  ]
);

/** Una fila por corrida de sincronización de pedidos por email (manual, automática o de recuperación): lo que REALMENTE pasó (migración 0081). */
export const emailOrderSyncRuns = pgTable(
  "email_order_sync_runs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    trigger: text("trigger").notNull(),
    actor: text("actor"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    windowDays: integer("window_days"),
    status: text("status").notNull(),
    reason: text("reason"),
    accountEmail: text("account_email"),
    found: integer("found").notNull().default(0),
    scanned: integer("scanned").notNull().default(0),
    analyzed: integer("analyzed").notNull().default(0),
    drafts: integer("drafts").notNull().default(0),
    omitted: integer("omitted").notNull().default(0),
    excluded: integer("excluded").notNull().default(0),
    withoutOrder: integer("without_order").notNull().default(0),
    alreadyProcessed: integer("already_processed").notNull().default(0),
    errors: integer("errors").notNull().default(0),
    errorItems: jsonb("error_items").notNull().default([]),
  },
  (t) => [index("email_order_sync_runs_started_idx").on(t.startedAt)]
);


// ───────────────────────── Control inteligente de ME (migración 0076) ─────────────────────────

/** Materiales de empaque por producto (cliente + producto). `materialCodigo` NULL = rol pendiente de identificar. */
export const meProductMaterials = pgTable(
  "me_product_materials",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    clientKey: text("client_key").notNull(),
    productKey: text("product_key").notNull(),
    client: text("client").notNull().default(""),
    product: text("product").notNull().default(""),
    materialCodigo: text("material_codigo"),
    role: text("role").notNull().default("OTRO"),
    qtyPerUnit: doublePrecision("qty_per_unit").notNull().default(1),
    required: boolean("required").notNull().default(true),
    status: text("status").notNull().default("SUGERIDO"),
    source: text("source").notNull().default("MANUAL"),
    reason: text("reason").notNull().default(""),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedBy: text("updated_by"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    confirmedBy: text("confirmed_by"),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
  },
  (table) => [index("me_product_materials_product_idx").on(table.clientKey, table.productKey)]
);

/** Compatibilidades envase ↔ cierre/dispensador registradas por una persona. */
export const meMaterialCompat = pgTable(
  "me_material_compat",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    baseCodigo: text("base_codigo").notNull(),
    accessoryCodigo: text("accessory_codigo").notNull(),
    status: text("status").notNull().default("COMPATIBLE"),
    note: text("note").notNull().default(""),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex("me_material_compat_uq").on(table.baseCodigo, table.accessoryCodigo)]
);

/** Alertas persistentes del control de ME. Una por (semana, cliente, producto). */
export const meControlAlerts = pgTable(
  "me_control_alerts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    alertKey: text("alert_key").notNull(),
    weekStart: text("week_start").notNull(),
    client: text("client").notNull().default(""),
    product: text("product").notNull().default(""),
    status: text("status").notNull().default("ABIERTA"),
    versionHash: text("version_hash").notNull().default(""),
    payload: jsonb("payload").notNull().default({}),
    reopenCount: integer("reopen_count").notNull().default(0),
    closedBy: text("closed_by"),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    closedVersionHash: text("closed_version_hash"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("me_control_alerts_key_uq").on(table.alertKey),
    index("me_control_alerts_status_idx").on(table.status, table.weekStart),
  ]
);


/** Entregas parciales de Envasado a Codificado (0077): un movimiento interno por entrega. No es una entrega al cliente ni mueve stock. */
export const workItemCodificadoTransfers = pgTable(
  "work_item_codificado_transfers",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workItemId: uuid("work_item_id").notNull(),
    codificadoItemId: uuid("codificado_item_id").notNull(),
    seq: integer("seq").notNull(),
    quantity: doublePrecision("quantity").notNull(),
    cumulative: doublePrecision("cumulative").notNull(),
    pending: doublePrecision("pending").notNull(),
    originSector: text("origin_sector").notNull(),
    lote: text("lote"),
    vto: text("vto"),
    deliveredBy: text("delivered_by").notNull(),
    deliveredByName: text("delivered_by_name"),
    deliveredBySector: text("delivered_by_sector").notNull(),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }).notNull().defaultNow(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").notNull().default("ACTIVA"),
    note: text("note"),
    /** 0080 — cajas de ESTA entrega: [{cajas, unidadesPorCaja}] (cantidades distintas por caja). null = sin detalle. */
    packingGroups: jsonb("packing_groups"),
  },
  (table) => [
    uniqueIndex("work_item_codificado_transfers_idem_uq").on(table.idempotencyKey),
    uniqueIndex("work_item_codificado_transfers_seq_uq").on(table.workItemId, table.seq),
    index("work_item_codificado_transfers_dest_idx").on(table.codificadoItemId),
  ]
);

/** Comentarios del equipo por trabajo (0078). Inmutables; la autoría sale de la sesión. Vinculados al id estable del trabajo. */
export const workItemComments = pgTable(
  "work_item_comments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    workItemId: uuid("work_item_id")
      .notNull()
      .references(() => workItems.id, { onDelete: "cascade" }),
    body: text("body").notNull(),
    authorEmail: text("author_email").notNull(),
    authorName: text("author_name").notNull(),
    authorSector: text("author_sector").notNull(),
    authorSectorLabel: text("author_sector_label").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    clientRequestId: text("client_request_id").notNull(),
  },
  (table) => [
    uniqueIndex("work_item_comments_idem_uq").on(table.workItemId, table.authorEmail, table.clientRequestId),
    index("work_item_comments_item_idx").on(table.workItemId, table.createdAt),
  ]
);

/** Correcciones de entregas internas (0079): una fila inmutable por edición o cancelación, con valores anteriores y nuevos. */
/** Salud de los proveedores de lectura de remitos (0086): circuit breaker compartido entre instancias. */
export const aiProviderHealth = pgTable("ai_provider_health", {
  provider: text("provider").primaryKey(),
  consecutiveFailures: integer("consecutive_failures").notNull().default(0),
  openUntil: timestamp("open_until", { withTimezone: true }),
  lastKind: text("last_kind"),
  lastHttp: integer("last_http"),
  lastFailureAt: timestamp("last_failure_at", { withTimezone: true }),
  lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
  totalSuccess: integer("total_success").notNull().default(0),
  totalFailure: integer("total_failure").notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** «Quitar del listado» de Entregados (0085): soft-hide operativo por sector; nunca modifica la entrega. */
export const internalDeliveryHides = pgTable(
  "internal_delivery_hides",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    kind: text("kind").notNull(),
    deliveryId: uuid("delivery_id").notNull(),
    sector: text("sector").notNull(),
    hidden: boolean("hidden").notNull().default(true),
    hiddenBy: text("hidden_by").notNull(),
    hiddenAt: timestamp("hidden_at", { withTimezone: true }).notNull().defaultNow(),
    restoredBy: text("restored_by"),
    restoredAt: timestamp("restored_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("internal_delivery_hides_unique").on(table.kind, table.deliveryId, table.sector),
    index("internal_delivery_hides_sector_idx").on(table.sector, table.hidden),
  ]
);

export const internalDeliveryChanges = pgTable(
  "internal_delivery_changes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    kind: text("kind").notNull(),
    deliveryId: uuid("delivery_id").notNull(),
    workItemId: uuid("work_item_id").notNull(),
    action: text("action").notNull(),
    oldQuantity: doublePrecision("old_quantity"),
    newQuantity: doublePrecision("new_quantity"),
    oldObservations: text("old_observations"),
    newObservations: text("new_observations"),
    finishedBefore: text("finished_before"),
    finishedAfter: text("finished_after"),
    oldPacking: jsonb("old_packing"),
    newPacking: jsonb("new_packing"),
    reason: text("reason"),
    actorEmail: text("actor_email").notNull(),
    actorName: text("actor_name"),
    actorSector: text("actor_sector").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("internal_delivery_changes_delivery_idx").on(table.kind, table.deliveryId, table.createdAt),
    index("internal_delivery_changes_item_idx").on(table.workItemId, table.createdAt),
  ]
);

// ───────────────────────── CAJAS GENUS (migración 0087) ─────────────────────────

/** Una sola fila (`main`): umbral de alerta, inicio del seguimiento y estado/episodio de la alerta de stock crítico. */
export const cajasGenusConfig = pgTable("cajas_genus_config", {
  id: text("id").primaryKey().default("main"),
  lowStockThreshold: integer("low_stock_threshold").notNull().default(300),
  trackingStartedAt: timestamp("tracking_started_at", { withTimezone: true }).notNull().defaultNow(),
  alertState: text("alert_state").notNull().default("NORMAL"),
  alertEpisode: integer("alert_episode").notNull().default(0),
  alertSince: timestamp("alert_since", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Libro de movimientos del stock de cajas propias. Nunca se borra: un ingreso se ANULA (status) y una entrega se corrige con movimientos de diferencia. */
export const cajasGenusMovements = pgTable(
  "cajas_genus_movements",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity().notNull(),
    /** STOCK_INICIAL | INGRESO | EGRESO_ENTREGA | AJUSTE_ENTREGA | AJUSTE_MANUAL */
    kind: text("kind").notNull(),
    /** Con signo: ingresos (+), egresos (−); STOCK_INICIAL = la base absoluta. */
    delta: integer("delta").notNull(),
    occurredOn: date("occurred_on").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
    status: text("status").notNull().default("ACTIVO"),
    idempotencyKey: text("idempotency_key").notNull(),
    bultos: integer("bultos"),
    cantidadPorBulto: integer("cantidad_por_bulto"),
    deliveryLineId: uuid("delivery_line_id"),
    workItemId: uuid("work_item_id"),
    clientKey: text("client_key"),
    clientName: text("client_name"),
    detail: jsonb("detail").notNull().default({}),
    note: text("note"),
    createdBy: text("created_by").notNull(),
    createdBySector: text("created_by_sector").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    voidedBy: text("voided_by"),
    voidReason: text("void_reason"),
  },
  (table) => [
    uniqueIndex("cajas_genus_movements_idem_uidx").on(table.idempotencyKey),
    uniqueIndex("cajas_genus_movements_seq_uidx").on(table.seq),
    index("cajas_genus_movements_line_idx").on(table.deliveryLineId),
    index("cajas_genus_movements_kind_idx").on(table.kind, table.status),
    index("cajas_genus_movements_day_idx").on(table.occurredOn),
  ]
);

/** Entregas finales que no se pudieron descontar (sin cliente o sin detalle de cajas): pendientes de revisión de Administración. */
export const cajasGenusLineReview = pgTable(
  "cajas_genus_line_review",
  {
    deliveryLineId: uuid("delivery_line_id").primaryKey(),
    workItemId: uuid("work_item_id"),
    reason: text("reason").notNull(),
    clientName: text("client_name"),
    detail: jsonb("detail").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedBy: text("resolved_by"),
    resolution: text("resolution"),
  },
  (table) => [index("cajas_genus_line_review_open_idx").on(table.resolvedAt)]
);

/** «UTILIZA CAJAS PROPIAS» por cliente. Clave = nombre normalizado y compacto; `portal_client_id` vincula con el maestro de clientes del portal. */
export const cajasGenusClientSettings = pgTable("cajas_genus_client_settings", {
  clientKey: text("client_key").primaryKey(),
  displayName: text("display_name").notNull(),
  usesOwnBoxes: boolean("uses_own_boxes").notNull().default(false),
  portalClientId: uuid("portal_client_id"),
  source: text("source").notNull().default("ADMIN"),
  updatedBy: text("updated_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Auditoría inmutable de acciones administrativas sobre las cajas Genus. */
export const cajasGenusAudit = pgTable(
  "cajas_genus_audit",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    action: text("action").notNull(),
    targetId: text("target_id"),
    before: jsonb("before"),
    after: jsonb("after"),
    reason: text("reason"),
    actorEmail: text("actor_email").notNull(),
    actorSector: text("actor_sector").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("cajas_genus_audit_at_idx").on(table.createdAt)]
);

// ───────────────────────── Módulo INSUMOS (migración 0088) ─────────────────────────
// Retiro y consumo de insumos por sector. Solo consumo: no toca stock general, MP ni ME.

export const insumoItems = pgTable(
  "insumo_items",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    active: boolean("active").notNull().default(true),
    sortOrder: integer("sort_order").notNull().default(0),
    /** Migración 0090 — unidad de medida, stock mínimo y estado/episodio de la alerta de stock bajo. */
    unit: text("unit").notNull().default("unidades"),
    minStock: integer("min_stock").notNull().default(0),
    alertState: text("alert_state").notNull().default("NORMAL"),
    alertEpisode: integer("alert_episode").notNull().default(0),
    alertSince: timestamp("alert_since", { withTimezone: true }),
    createdBy: text("created_by"),
    updatedBy: text("updated_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex("insumo_items_name_uidx").on(sql`lower(${table.name})`)]
);

export const insumoResponsables = pgTable(
  "insumo_responsables",
  {
    id: text("id").primaryKey(),
    sector: text("sector").notNull(),
    name: text("name").notNull(),
    active: boolean("active").notNull().default(true),
    sortOrder: integer("sort_order").notNull().default(0),
    createdBy: text("created_by"),
    updatedBy: text("updated_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("insumo_responsables_sector_name_uidx").on(table.sector, sql`lower(${table.name})`),
    index("insumo_responsables_sector_idx").on(table.sector, table.active, table.sortOrder),
  ]
);

export const insumoRetiros = pgTable(
  "insumo_retiros",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    clientRequestId: text("client_request_id").notNull(),
    sector: text("sector").notNull(),
    responsableId: text("responsable_id").notNull().references(() => insumoResponsables.id),
    responsableName: text("responsable_name").notNull(),
    registradoPorEmail: text("registrado_por_email").notNull(),
    registradoPorName: text("registrado_por_name").notNull(),
    registradoPorSector: text("registrado_por_sector").notNull(),
    status: text("status").notNull().default("ACTIVO"),
    anuladoAt: timestamp("anulado_at", { withTimezone: true }),
    anuladoBy: text("anulado_by"),
    anuladoMotivo: text("anulado_motivo"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("insumo_retiros_client_request_uidx").on(table.clientRequestId),
    index("insumo_retiros_created_idx").on(table.createdAt),
    index("insumo_retiros_sector_idx").on(table.sector, table.createdAt),
    index("insumo_retiros_responsable_idx").on(table.responsableId, table.createdAt),
  ]
);

export const insumoRetiroItems = pgTable(
  "insumo_retiro_items",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    retiroId: uuid("retiro_id").notNull().references(() => insumoRetiros.id),
    insumoId: text("insumo_id").notNull().references(() => insumoItems.id),
    insumoName: text("insumo_name").notNull(),
    cantidad: integer("cantidad").notNull(),
  },
  (table) => [
    uniqueIndex("insumo_retiro_items_retiro_insumo_uidx").on(table.retiroId, table.insumoId),
    index("insumo_retiro_items_insumo_idx").on(table.insumoId),
  ]
);

/** Eventos INMUTABLES (solo se insertan): creado, corregido, anulado. */
export const insumoRetiroEvents = pgTable(
  "insumo_retiro_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    retiroId: uuid("retiro_id").notNull().references(() => insumoRetiros.id),
    action: text("action").notNull(),
    actorEmail: text("actor_email").notNull(),
    actorName: text("actor_name").notNull(),
    actorSector: text("actor_sector").notNull(),
    motivo: text("motivo"),
    beforeData: jsonb("before_data"),
    afterData: jsonb("after_data"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("insumo_retiro_events_retiro_idx").on(table.retiroId, table.createdAt)]
);

/** Observaciones de Producción «vistas por usuario» (0089): solo cuándo vio cada ámbito (FEED o id de trabajo); nunca guarda el texto. */
export const productionObservationSeen = pgTable(
  "production_observation_seen",
  {
    userKey: text("user_key").notNull(),
    scope: text("scope").notNull(),
    seenAt: timestamp("seen_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.userKey, table.scope] })]
);

// ───────────────────────── INSUMOS: control de stock (migración 0090) ─────────────────────────

export const insumoStockConfig = pgTable("insumo_stock_config", {
  id: text("id").primaryKey().default("main"),
  /** Los retiros anteriores a este instante no descuentan solos: su historial se conserva intacto. */
  trackingStartedAt: timestamp("tracking_started_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Libro de movimientos por insumo. Nunca se borra: se anula. STOCK_INICIAL = base absoluta; el resto con signo. */
export const insumoStockMovements = pgTable(
  "insumo_stock_movements",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity().notNull(),
    insumoId: text("insumo_id").notNull().references(() => insumoItems.id),
    /** STOCK_INICIAL | INGRESO | EGRESO_RETIRO | AJUSTE_RETIRO | AJUSTE_MANUAL */
    kind: text("kind").notNull(),
    delta: integer("delta").notNull(),
    occurredOn: date("occurred_on").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull().defaultNow(),
    status: text("status").notNull().default("ACTIVO"),
    idempotencyKey: text("idempotency_key").notNull(),
    retiroId: uuid("retiro_id"),
    note: text("note"),
    detail: jsonb("detail").notNull().default(sql`'{}'::jsonb`),
    createdBy: text("created_by").notNull(),
    createdByName: text("created_by_name"),
    createdBySector: text("created_by_sector").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    voidedBy: text("voided_by"),
    voidReason: text("void_reason"),
  },
  (table) => [
    uniqueIndex("insumo_stock_movements_idem_uidx").on(table.idempotencyKey),
    uniqueIndex("insumo_stock_movements_seq_uidx").on(table.seq),
    index("insumo_stock_movements_insumo_idx").on(table.insumoId, table.seq),
    index("insumo_stock_movements_retiro_idx").on(table.retiroId),
    index("insumo_stock_movements_day_idx").on(table.occurredOn),
  ]
);

export const insumoStockAudit = pgTable(
  "insumo_stock_audit",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    action: text("action").notNull(),
    insumoId: text("insumo_id"),
    targetId: text("target_id"),
    beforeData: jsonb("before_data"),
    afterData: jsonb("after_data"),
    reason: text("reason"),
    actorEmail: text("actor_email").notNull(),
    actorName: text("actor_name"),
    actorSector: text("actor_sector").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("insumo_stock_audit_insumo_idx").on(table.insumoId, table.createdAt), index("insumo_stock_audit_at_idx").on(table.createdAt)]
);

// ───────────────────────── DEPÓSITO › UBICACIONES (migración 0092) ─────────────────────────

/** Lienzo del plano (una fila `main`). */
export const depositoMapaConfig = pgTable("deposito_mapa_config", {
  id: text("id").primaryKey().default("main"),
  viewWidth: doublePrecision("view_width").notNull().default(400),
  viewHeight: doublePrecision("view_height").notNull().default(740),
  title: text("title").notNull().default("Planta alta · Depósito de material de envase y empaque"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  updatedBy: text("updated_by"),
});

/** Contorno en L, pasillos, escalera y vacío del plano. Configurables; se desactivan, no se borran. */
export const depositoMapaShapes = pgTable("deposito_mapa_shapes", {
  id: text("id").primaryKey(),
  /** CONTORNO | PASILLO | ESCALERA | VACIO */
  kind: text("kind").notNull(),
  label: text("label").notNull().default(""),
  sublabel: text("sublabel").notNull().default(""),
  x: doublePrecision("x").notNull().default(0),
  y: doublePrecision("y").notNull().default(0),
  w: doublePrecision("w").notNull().default(0),
  h: doublePrecision("h").notNull().default(0),
  /** Polígono `[[x,y],…]` (el contorno en L); null = rectángulo x/y/w/h. */
  points: jsonb("points"),
  rotation: integer("rotation").notNull().default(0),
  sortOrder: integer("sort_order").notNull().default(0),
  active: boolean("active").notNull().default(true),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  updatedBy: text("updated_by"),
});

/** Posiciones físicas de pallets. Nunca se eliminan: se desactivan (solo vacías). `version` = bloqueo optimista. */
export const depositoUbicaciones = pgTable(
  "deposito_ubicaciones",
  {
    id: text("id").primaryKey(),
    code: text("code").notNull(),
    zone: text("zone").notNull().default(""),
    x: doublePrecision("x").notNull().default(0),
    y: doublePrecision("y").notNull().default(0),
    w: doublePrecision("w").notNull().default(50),
    h: doublePrecision("h").notNull().default(36),
    sortOrder: integer("sort_order").notNull().default(0),
    active: boolean("active").notNull().default(true),
    version: integer("version").notNull().default(1),
    observations: text("observations").notNull().default(""),
    lastContentAt: timestamp("last_content_at", { withTimezone: true }),
    lastContentBy: text("last_content_by"),
    lastContentByName: text("last_content_by_name"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedBy: text("updated_by"),
  },
  (table) => [index("deposito_ubicaciones_order_idx").on(table.sortOrder)]
);

/** Contenido ACTUAL de cada posición. Una fila por (posición, cliente, material). No es stock: solo dónde está cada cosa. */
export const depositoUbicacionItems = pgTable(
  "deposito_ubicacion_items",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    locationId: text("location_id").notNull().references(() => depositoUbicaciones.id),
    clientKey: text("client_key").notNull(),
    clientName: text("client_name").notNull(),
    materialKey: text("material_key").notNull(),
    materialName: text("material_name").notNull(),
    /** Código del material ME vinculado (normalizado); null = material libre por texto. */
    codigo: text("codigo"),
    meMaterialId: text("me_material_id"),
    unit: text("unit").notNull().default("u"),
    quantity: numeric("quantity", { precision: 16, scale: 3 }),
    ingresoId: text("ingreso_id"),
    /** Identidad de un renglón LIBRE (sin vínculo ME); null en renglones anteriores (usan su id). Verificado ⇔ meMaterialId no nulo. */
    lotKey: text("lot_key"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedBy: text("updated_by"),
  },
  (table) => [
    uniqueIndex("deposito_ubicacion_items_slot_uidx").on(table.locationId, table.clientKey, table.materialKey),
    index("deposito_ubicacion_items_codigo_idx").on(table.codigo),
  ]
);

/** Historial INMUTABLE de movimientos (solo INSERT). Guarda snapshot de los códigos y de las líneas afectadas. */
export const depositoUbicacionMovements = pgTable(
  "deposito_ubicacion_movements",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity().notNull(),
    kind: text("kind").notNull(),
    fromLocationId: text("from_location_id"),
    fromCode: text("from_code"),
    toLocationId: text("to_location_id"),
    toCode: text("to_code"),
    lines: jsonb("lines").notNull().default(sql`'[]'::jsonb`),
    note: text("note"),
    detail: jsonb("detail").notNull().default(sql`'{}'::jsonb`),
    idempotencyKey: text("idempotency_key").notNull(),
    actorEmail: text("actor_email").notNull(),
    actorName: text("actor_name"),
    actorSector: text("actor_sector").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("deposito_ubicacion_movements_idem_uidx").on(table.idempotencyKey),
    uniqueIndex("deposito_ubicacion_movements_seq_uidx").on(table.seq),
    index("deposito_ubicacion_movements_from_idx").on(table.fromLocationId, table.seq),
    index("deposito_ubicacion_movements_to_idx").on(table.toLocationId, table.seq),
  ]
);

/** Registro persistente por ingreso ME ubicado (0093): fuente de verdad de «este ingreso ya fue ubicado X en Y» (idempotencia por ingresoId). */
export const depositoIngresoUbicacion = pgTable(
  "deposito_ingreso_ubicacion",
  {
    ingresoId: text("ingreso_id").primaryKey(),
    locationId: text("location_id").notNull().references(() => depositoUbicaciones.id),
    locationCode: text("location_code").notNull(),
    /** UBICADO | RETIRADO */
    status: text("status").notNull().default("UBICADO"),
    appliedQuantity: numeric("applied_quantity", { precision: 16, scale: 3 }).notNull().default("0"),
    rev: integer("rev").notNull().default(1),
    clientKey: text("client_key").notNull(),
    clientName: text("client_name").notNull(),
    materialName: text("material_name").notNull(),
    codigo: text("codigo"),
    meMaterialId: text("me_material_id"),
    lotKey: text("lot_key"),
    unit: text("unit").notNull().default("u"),
    movementId: uuid("movement_id"),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("deposito_ingreso_ubicacion_loc_idx").on(table.locationId)]
);

/** Clientes asignados DIRECTAMENTE a una posición (0094), independientes de los materiales. ≥ 1 ⇒ la posición está OCUPADA. Única por (posición, cliente). */
export const depositoUbicacionClientes = pgTable(
  "deposito_ubicacion_clientes",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    locationId: text("location_id").notNull().references(() => depositoUbicaciones.id),
    clientKey: text("client_key").notNull(),
    clientName: text("client_name").notNull(),
    assignedBy: text("assigned_by").notNull(),
    assignedByName: text("assigned_by_name"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [uniqueIndex("deposito_ubicacion_clientes_uidx").on(table.locationId, table.clientKey), index("deposito_ubicacion_clientes_key_idx").on(table.clientKey)]
);

/** 0104 — Detector periódico de inconsistencias del circuito (solo lo escribe `/api/cron/circuito-integridad`). Una fila por corrida. */
export const circuitIntegrityRuns = pgTable(
  "circuit_integrity_runs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    mode: text("mode").notNull().default("light"),
    ok: boolean("ok"),
    error: text("error"),
    summary: jsonb("summary"),
  },
  (table) => [index("circuit_integrity_runs_started_idx").on(table.startedAt)]
);

/** 0104 — Hallazgos del detector. `dedupe_key` + índice único parcial (status = 'ABIERTO'): una inconsistencia abierta = una fila. */
export const circuitIntegrityFindings = pgTable(
  "circuit_integrity_findings",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ruleCode: text("rule_code").notNull(),
    severity: text("severity").notNull(),
    subjectType: text("subject_type").notNull(),
    subjectId: text("subject_id").notNull(),
    clientId: uuid("client_id"),
    title: text("title").notNull().default(""),
    dedupeKey: text("dedupe_key").notNull(),
    details: jsonb("details").notNull().default({}),
    status: text("status").notNull().default("ABIERTO"),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
    occurrences: integer("occurrences").notNull().default(1),
    alertId: uuid("alert_id"),
    lastAlertedAt: timestamp("last_alerted_at", { withTimezone: true }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedBy: text("resolved_by"),
    resolution: text("resolution"),
  },
  (table) => [
    uniqueIndex("circuit_integrity_findings_open_uidx").on(table.dedupeKey).where(sql`${table.status} = 'ABIERTO'`),
    index("circuit_integrity_findings_status_idx").on(table.status, table.ruleCode),
    index("circuit_integrity_findings_subject_idx").on(table.subjectType, table.subjectId),
    index("circuit_integrity_findings_key_idx").on(table.dedupeKey),
  ]
);

/** 0104 — Bitácora de autocorrecciones (solo con CIRCUITO_INTEGRIDAD_AUTOFIX=on): qué había, qué quedó, quién y cuándo. */
export const circuitIntegrityCorrections = pgTable(
  "circuit_integrity_corrections",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    findingId: uuid("finding_id").notNull().references(() => circuitIntegrityFindings.id),
    ruleCode: text("rule_code").notNull(),
    action: text("action").notNull(),
    before: jsonb("before"),
    after: jsonb("after"),
    appliedAt: timestamp("applied_at", { withTimezone: true }).notNull().defaultNow(),
    appliedBy: text("applied_by").notNull().default("cron"),
  },
  (table) => [index("circuit_integrity_corrections_finding_idx").on(table.findingId)]
);

/** 0105 — Pedidos ENTREGADOS que el cliente archivó en el Portal. Solo visual: no cambia estado, cantidades, stock ni avisos. */
export const portalArchivedOrders = pgTable(
  "portal_archived_orders",
  {
    clientId: uuid("client_id").notNull(),
    orderId: text("order_id").notNull(),
    archivedAt: timestamp("archived_at", { withTimezone: true }).notNull().defaultNow(),
    archivedBy: text("archived_by"),
  },
  (table) => [primaryKey({ columns: [table.clientId, table.orderId] }), index("portal_archived_orders_client_idx").on(table.clientId, table.archivedAt)]
);
