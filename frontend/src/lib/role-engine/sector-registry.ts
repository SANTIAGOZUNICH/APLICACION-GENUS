import { defineSector } from "@/lib/role-engine/sector-definition";
import type { SectorDefinition } from "@/lib/role-engine/types";
import type { SectorId } from "@/types/operational/sector";

const BASE_SECTOR_DEFINITIONS: SectorDefinition[] = [
  defineSector({
    id: "ENVASADO_MASIVO",
    title: "Envasado Masivo",
    description: "Acondicionar PT línea consumo masivo según plan semanal.",
    homeLayout: "packaging_lines",
    visiblePanels: [
      "header_greeting",
      "date_navigator",
      "summary_strip",
      "line_work_cards",
      "week_plan",
      "context_panel",
    ],
    quickActions: ["open_oa", "create_oa", "mark_done", "report_problem"],
    visibleEntities: ["work_item", "oa", "pedido", "plan_semanal"],
    workItemSources: ["semanas_2026"],
    allowedActions: [
      "Crear OA",
      "Abrir OA",
      "Entregar",
      "Reportar problema",
      "Registrar avance",
    ],
    sidebarItems: ["mi_trabajo", "ordenes_acondicionamiento", "entregas", "historial", "avisos", "entregas_internas", "vista_mensual", "dashboard", "procedimientos", "metricas", "insumos"],
    creamyContext: {
      role: "Copiloto de envasado masivo",
      topics: ["prioridades", "OA", "bloqueos", "insumos", "entregas"],
      defaultHint:
        "Sin trabajo asignado. Puedo ayudarte a revisar el plan semanal o consultar un pedido.",
      baseSuggestions: ["Ver plan semanal", "Consultar pedido", "Revisar bloqueos"],
    },
    emptyState: {
      title: "Sin trabajo asignado",
      message: "No hay trabajos para este día en SEMANAS 2026.",
    },
    homeViewKey: "envasado-masivo-home",
    dataMode: "work_items",
  }),

  defineSector({
    id: "ENVASADO_PREMIUM",
    title: "Envasado Premium",
    description: "Acondicionar PT línea productos premium — aislado de Masivo.",
    homeLayout: "packaging_lines",
    visiblePanels: [
      "header_greeting",
      "date_navigator",
      "summary_strip",
      "line_work_cards",
      "week_plan",
      "context_panel",
    ],
    quickActions: ["open_oa", "create_oa", "mark_done", "report_problem"],
    visibleEntities: ["work_item", "oa", "pedido", "plan_semanal"],
    workItemSources: ["semanas_2026"],
    allowedActions: [
      "Crear OA",
      "Abrir OA",
      "Entregar",
      "Reportar problema",
    ],
    sidebarItems: ["mi_trabajo", "ordenes_acondicionamiento", "entregas", "historial", "avisos", "entregas_internas", "vista_mensual", "dashboard", "procedimientos", "metricas", "insumos"],
    creamyContext: {
      role: "Copiloto de envasado premium",
      topics: ["prioridades", "OA", "lotes premium", "insumos", "entregas"],
      defaultHint: "Revisemos el plan premium de la semana o consultemos un pedido.",
      baseSuggestions: ["Ver plan semanal", "Consultar pedido", "Ver línea premium"],
    },
    emptyState: {
      title: "Sin trabajo premium",
      message: "No hay trabajos premium asignados para este día.",
    },
    homeViewKey: "envasado-premium-home",
    dataMode: "work_items",
  }),

  defineSector({
    id: "ELABORACION",
    title: "Elaboración",
    description: "Ejecutar elaboraciones planificadas; producir granel conforme OE.",
    homeLayout: "work_blocks",
    visiblePanels: ["header_greeting", "summary_strip", "work_block_list", "context_panel"],
    quickActions: ["open_oe", "create_oe", "mark_started", "mark_finished", "report_problem"],
    visibleEntities: ["work_item", "oe", "lote", "plan_semanal"],
    workItemSources: ["semanas_2026"],
    allowedActions: [
      "Abrir OE",
      "Crear OE",
      "Marcar iniciada",
      "Marcar terminada",
      "Observaciones",
    ],
    sidebarItems: ["mi_trabajo", "ordenes_elaboracion", "historial", "avisos", "entregas_internas", "vista_mensual", "dashboard", "procedimientos", "insumos"],
    creamyContext: {
      role: "Copiloto de elaboración",
      topics: ["OE", "kg", "responsable", "lotes", "prioridades"],
      defaultHint: "¿Qué elaboración arrancamos hoy? Puedo guiarte con la OE.",
      baseSuggestions: ["Abrir OE", "Ver kg del día", "Consultar lote"],
    },
    emptyState: {
      title: "Sin elaboraciones",
      message: "No hay elaboraciones planificadas para hoy.",
    },
    homeViewKey: "elaboracion-home",
    dataMode: "work_items",
  }),

  defineSector({
    id: "CODIFICADO",
    title: "Codificado",
    description: "Gestionar codificación y trazabilidad de producto terminado.",
    homeLayout: "encoding_queue",
    visiblePanels: ["header_greeting", "summary_strip", "work_block_list", "context_panel"],
    quickActions: ["mark_done", "report_problem", "consult_entity"],
    visibleEntities: ["work_item", "oa", "lote", "pedido"],
    workItemSources: ["semanas_2026"],
    allowedActions: ["Marcar codificado", "Reportar problema", "Consultar lote", "Gestionar asignación de lotes"],
    sidebarItems: ["mi_trabajo", "ordenes_acondicionamiento", "asignacion_lotes", "consulta", "plan_semanal", "entregas", "avisos", "entregas_internas", "vista_mensual", "dashboard", "procedimientos", "insumos"],
    creamyContext: {
      role: "Copiloto de codificado",
      topics: ["cola de codificación", "lotes", "OA", "asignación de lotes"],
      defaultHint: "Puedo ayudarte con la cola de codificación y la asignación de lotes.",
      baseSuggestions: ["Ver asignación de lotes", "Consultar lote", "Buscá Creamy en asignación de lotes"],
    },
    emptyState: {
      title: "Sin trabajos de codificado",
      message: "No hay ítems en cola. Podés gestionar Asignación de lotes desde el menú.",
    },
    homeViewKey: "codificado-home",
    dataMode: "work_items",
  }),

  defineSector({
    id: "CALIDAD",
    title: "Calidad",
    // Calidad salió del circuito operativo (ya no aprueba ni libera trabajos). El sector se conserva SOLO para que
    // las cuentas existentes sigan entrando: consulta de historial (incluye decisiones históricas) y órdenes.
    description: "Consulta de historial y órdenes (solo lectura). Sin aprobaciones en el circuito operativo.",
    homeLayout: "lab_bench",
    visiblePanels: ["header_greeting", "summary_strip", "context_panel"],
    quickActions: ["consult_entity"],
    visibleEntities: ["lote", "oe", "oa", "pedido"],
    workItemSources: ["asignacion_lotes_2026"],
    allowedActions: ["Consultar historial", "Consultar órdenes"],
    sidebarItems: [
      "historial",
      "ordenes_elaboracion",
      "ordenes_acondicionamiento",
      "asignacion_lotes",
      "avisos",
      "vista_mensual",
      "dashboard",
      "procedimientos",
    ],
    creamyContext: {
      role: "Copiloto de consulta",
      topics: ["historial", "OE", "OA", "lotes", "asignación de lotes"],
      defaultHint: "Podés consultar el historial, las órdenes y la asignación de lotes.",
      baseSuggestions: ["Ver historial", "Consultar lote", "Buscá en asignación de lotes"],
    },
    emptyState: {
      title: "Modo consulta",
      message: "Calidad ya no interviene en el circuito operativo. Consultá el historial desde el menú.",
    },
    homeViewKey: "calidad-home",
    dataMode: "mock",
  }),

  defineSector({
    id: "DEPOSITO",
    title: "Depósito",
    description: "Preparar insumos por pedido — envases, tapas, etiquetas, cajas.",
    homeLayout: "prep_checklist",
    visiblePanels: ["header_greeting", "summary_strip", "insumo_checklist", "context_panel"],
    quickActions: ["prepare_insumos", "report_problem", "consult_entity"],
    visibleEntities: ["pedido", "insumo", "oa", "work_item"],
    workItemSources: ["semanas_2026"],
    allowedActions: [
      "Registrar preparados",
      "Reportar faltante",
      "Consultar pedido",
    ],
    sidebarItems: [
      "ingresos_me",
      "salidas_me",
      "inventario_me",
      "control_me",
      "me_envasado",
      "deposito_graneles",
      "entregas_produccion",
      "pedidos_deposito",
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
    ],
    creamyContext: {
      role: "Copiloto de depósito",
      topics: ["ingresos ME", "salidas ME", "inventario ME", "graneles", "avisos", "semanas"],
      defaultHint: "¿Cargamos un ingreso ME, graneles o revisamos el inventario?",
      baseSuggestions: ["Nuevo ingreso ME", "Depósito Graneles", "Ver avisos"],
    },
    emptyState: {
      title: "Depósito listo",
      message: "Ingresos ME, salidas ME y avisos comienzan vacíos. Sin datos históricos importados.",
    },
    homeViewKey: "deposito-home",
    dataMode: "mock",
  }),

  defineSector({
    id: "MATERIA_PRIMA",
    title: "Depósito General",
    description: "Materias primas, materiales de envase y gestión de depósito (incluye remitos).",
    homeLayout: "supply_prep",
    visiblePanels: ["header_greeting", "summary_strip", "work_block_list", "context_panel"],
    quickActions: ["prepare_insumos", "report_problem", "consult_entity"],
    visibleEntities: ["insumo", "oe", "lote", "pedido"],
    workItemSources: ["semanas_2026"],
    allowedActions: ["Registrar entrega MP", "Reportar faltante", "Consultar OE"],
    sidebarItems: ["stock", "mp_ingresos", "control_mp", "mp_compras", "ordenes_elaboracion", "historial", "plan_semanal", "ingresos_me", "salidas_me", "inventario_me", "control_me", "me_envasado", "deposito_graneles", "entregas_produccion", "pedidos_deposito", "entregas", "semanas_produccion", "expedicion", "ingreso_cajas_genus", "ubicaciones", "remitos", "avisos", "vista_mensual", "dashboard", "procedimientos", "insumos"],
    creamyContext: {
      role: "Copiloto de materia prima",
      topics: ["stock MP", "ingresos MP", "control semanal", "compras MP"],
      defaultHint: "¿Stock, ingreso, control semanal o compras MP?",
      baseSuggestions: ["Ver stock", "Nuevo ingreso MP", "Control semanal"],
    },
    emptyState: {
      title: "Sin materias primas cargadas",
      message: "Las tablas MP comienzan vacías. No se importaron registros históricos.",
    },
    homeViewKey: "materia-prima-home",
    dataMode: "work_items",
  }),

  defineSector({
    id: "COMERCIAL",
    title: "Comercial",
    description: "Seguimiento comercial de pedidos, entregas y compromisos con clientes.",
    homeLayout: "commercial_pipeline",
    visiblePanels: ["header_greeting", "summary_strip", "work_block_list", "context_panel"],
    quickActions: ["consult_entity", "view_plan", "report_problem"],
    visibleEntities: ["pedido", "oa", "oe", "plan_semanal"],
    workItemSources: ["pedidos_2026"],
    allowedActions: ["Consultar pedido", "Ver entregas", "Ver plan semanal"],
    sidebarItems: ["mi_trabajo", "consulta", "plan_semanal", "configuracion", "vista_mensual", "dashboard", "procedimientos"],
    creamyContext: {
      role: "Copiloto comercial",
      topics: ["pedidos", "entregas", "clientes", "compromisos"],
      defaultHint: "Sector en preparación. Creamy ayudará con pedidos y entregas.",
      baseSuggestions: ["Consultar pedido", "Ver entregas", "Ver clientes"],
    },
    emptyState: {
      title: "Sector en preparación",
      message: "La Home comercial se migrará al Role Engine próximamente.",
    },
    homeViewKey: "comercial-home",
    dataMode: "placeholder",
  }),

  defineSector({
    id: "PRODUCCION",
    title: "Producción",
    description: "Centro de control — cuellos de botella, carga y planificación.",
    homeLayout: "control_tower",
    visiblePanels: [
      "header_greeting",
      "summary_strip",
      "load_bars",
      "problem_feed",
      "week_plan",
      "context_panel",
    ],
    quickActions: ["resolve_blocker", "view_plan", "consult_entity"],
    visibleEntities: ["work_item", "oe", "oa", "lote", "pedido", "plan_semanal"],
    workItemSources: ["semanas_2026", "pedidos_2026", "asignacion_lotes_2026"],
    allowedActions: [
      "Ver carga por sector",
      "Resolver bloqueo",
      "Ver plan semanal",
      "Priorizar trabajo",
      "Asignar trabajo",
      "Reasignar trabajo",
    ],
    // Producción consulta todas las OA en su propia pestaña «Órdenes de Acondicionamiento» (buscar, filtrar, eliminar de forma segura).
    // Sin «Panel general» ni la pestaña general «Semanas» (retiradas): Producción aterriza en Pedidos. Las vistas
    // semanales de cada sector (Envasado, Elaboración, Codificado…) siguen dentro de su «Mi trabajo» / «Ver …».
    sidebarItems: [
      "pedidos",
      "ordenes_elaboracion",
      "ordenes_acondicionamiento",
      "pendientes",
      "entregados",
      "entregas",
      "entregas_produccion",
      "asignacion_lotes",
      "ingresos_me",
      "portal_clientes",
      "ver_elaboracion",
      "ver_envasado_masivo",
      "ver_envasado_premium",
      "ver_codificado",
      "ver_materia_prima",
      "remitos",
      "avisos",
      "entregas_internas",
      "dashboard",
      "procedimientos",
      "metricas",
      "observaciones_produccion",
    ],
    creamyContext: {
      role: "Copiloto de producción",
      topics: [
        "cuellos de botella",
        "prioridades",
        "carga de trabajo",
        "planificación",
        "bloqueos",
        "asignación de lotes",
        "fecha de entrega",
      ],
      defaultHint:
        "¿Qué sector necesita atención ahora? Revisemos cuellos de botella, entregas y lotes.",
      baseSuggestions: ["Ver bloqueos", "Ver carga", "Buscá en asignación de lotes", "Ver plan semanal"],
    },
    emptyState: {
      title: "Sin señales activas",
      message: "No hay problemas operativos detectados en este momento.",
    },
    homeViewKey: "produccion-home",
    dataMode: "mock",
  }),

  defineSector({
    id: "DIRECCION",
    title: "Dirección",
    description: "Panorama ejecutivo — estado general sin operación directa.",
    homeLayout: "executive_signals",
    visiblePanels: ["header_greeting", "executive_signals", "context_panel"],
    quickActions: ["view_plan", "consult_entity"],
    visibleEntities: ["pedido", "plan_semanal", "lote"],
    workItemSources: ["semanas_2026", "pedidos_2026"],
    allowedActions: ["Ver panorama", "Consultar pedido", "Ver alertas"],
    sidebarItems: ["mi_trabajo", "consulta", "plan_semanal", "pendientes", "entregas", "entregas_produccion", "portal_clientes", "configuracion", "entregas_internas", "vista_mensual", "dashboard", "procedimientos", "observaciones_produccion", "ubicaciones"],
    restrictedSidebarItems: ["direccion"],
    creamyContext: {
      role: "Copiloto ejecutivo",
      topics: ["KPIs", "entregas", "riesgos", "alertas", "panorama"],
      defaultHint: "Panorama general del laboratorio. ¿Qué área revisamos?",
      baseSuggestions: ["Ver alertas", "Ver entregas", "Ver producción"],
    },
    emptyState: {
      title: "Sin señales",
      message: "No hay alertas ejecutivas en este momento.",
    },
    homeViewKey: "direccion-home",
    dataMode: "mock",
  }),
  defineSector({
    id: "ADMINISTRACION",
    title: "Administración / Facturación",
    description: "Consulta de entregas y remitos para facturar; recibe avisos de mercadería lista y entregas registradas.",
    homeLayout: "executive_signals",
    visiblePanels: ["header_greeting", "context_panel"],
    quickActions: ["consult_entity"],
    visibleEntities: ["pedido", "oa", "oe"],
    workItemSources: ["pedidos_2026"],
    allowedActions: ["Consultar entregas", "Consultar remitos", "Consultar cantidades entregadas", "Registrar facturación", "Consultar facturación"],
    sidebarItems: ["control_facturacion", "dashboard", "entregados", "entregas", "remitos", "avisos", "portal_clientes", "configuracion"],
    creamyContext: {
      role: "Copiloto administrativo",
      topics: ["entregas", "remitos", "facturación"],
      defaultHint: "Entregas y remitos para facturación.",
      baseSuggestions: ["Ver entregas", "Ver remitos"],
    },
    emptyState: {
      title: "Sin novedades",
      message: "Acá vas a ver las entregas registradas listas para facturar.",
    },
    homeViewKey: "direccion-home",
    dataMode: "placeholder",
  }),
];

/** Id único de la pestaña UBICACIONES y el id anterior que se reemplaza (Envasado › «Ubicación de materiales»). */
export const UBICACIONES_SIDEBAR_ID = "ubicaciones" as const;
export const LEGACY_UBICACION_MATERIALES_ID = "ubicacion_materiales" as const;

/**
 * UBICACIONES la ven TODOS los sectores del registro, sin excepción: se agrega acá (una sola vez, al final) en vez de repetirla a mano en cada
 * definición, así un sector nuevo la recibe solo y nunca queda duplicada ni con el id viejo. Solo lectura salvo Depósito (lo decide el servidor).
 */
function withUbicaciones(definition: SectorDefinition): SectorDefinition {
  const items = (definition.sidebarItems as string[]).filter((i) => i !== UBICACIONES_SIDEBAR_ID && i !== LEGACY_UBICACION_MATERIALES_ID);
  return defineSector({ ...definition, sidebarItems: [...items, UBICACIONES_SIDEBAR_ID] as SectorDefinition["sidebarItems"] });
}

/**
 * PEDIDOS la ven TODOS los sectores: Producción la conserva como primera pestaña (vista completa) y el resto la recibe en SOLO LECTURA (el servidor
 * impide cualquier escritura que no sea de Producción). Depósito pasa de «Pedidos (consulta mínima)» a esta misma pestaña única, sin duplicarla.
 */
function withPedidos(definition: SectorDefinition): SectorDefinition {
  const raw = definition.sidebarItems as string[];
  const dep = raw.indexOf("pedidos_deposito");
  // Depósito: la pestaña «Pedidos» ocupa el lugar de la consulta mínima anterior (misma posición, sin duplicarla).
  const items = raw.map((i) => (i === "pedidos_deposito" ? "pedidos" : i)).filter((i, idx, a) => i !== "pedidos" || a.indexOf("pedidos") === idx);
  const next = definition.id === "PRODUCCION" ? ["pedidos", ...items.filter((i) => i !== "pedidos")] : dep >= 0 || items.includes("pedidos") ? items : [...items, "pedidos"];
  return defineSector({ ...definition, sidebarItems: next as SectorDefinition["sidebarItems"] });
}

export const SECTOR_DEFINITIONS: SectorDefinition[] = BASE_SECTOR_DEFINITIONS.map(withUbicaciones).map(withPedidos);

export const SECTOR_REGISTRY: ReadonlyMap<SectorId, SectorDefinition> = new Map(
  SECTOR_DEFINITIONS.map((definition) => [definition.id, definition])
);

export function getSectorDefinition(sectorId: SectorId): SectorDefinition | undefined {
  return SECTOR_REGISTRY.get(sectorId);
}

export function getAllSectorDefinitions(): SectorDefinition[] {
  return [...SECTOR_DEFINITIONS];
}

export function assertSectorDefinition(sectorId: SectorId): SectorDefinition {
  const definition = getSectorDefinition(sectorId);
  if (!definition) {
    throw new Error(`Sector no registrado en Role Engine: ${sectorId}`);
  }
  return definition;
}
