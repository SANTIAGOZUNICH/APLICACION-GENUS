/**
 * Detector periódico de inconsistencias del circuito productivo — tipos compartidos (PUROS, sin E/S).
 * Ver `docs/circuito-integridad.md` (catálogo de reglas, banderas y operación) y `docs/circuito-estabilizacion-plan.md` §5.
 */

export type Severity = "BAJA" | "MEDIA" | "ALTA" | "CRITICA";

export const RULE_CODES = [
  "R01", "R02", "R03", "R04", "R05a", "R05b", "R05c", "R06", "R06b", "R07a", "R07b", "R07c", "R07d", "R08", "R09a", "R09b", "R09c", "R10", "R11", "R12", "R13", "R14", "R15", "R16", "R17", "R18",
] as const;
export type RuleCode = (typeof RULE_CODES)[number];

export type SubjectType = "pedido" | "work" | "outbox" | "client" | "cron" | "nombre";

/**
 * Autocorrecciones deterministas y SEGURAS (las únicas que existen). Solo se ejecutan con `CIRCUITO_INTEGRIDAD_AUTOFIX=on`.
 * Ninguna toca stock, cantidades originales (`q`), entregas entre sectores ni envía avisos retroactivos.
 */
export type Autofix =
  | { kind: "VOID_CLIENT_DELIVERIES"; pedidoId: string; keepId: string; ids: string[] }
  | { kind: "RUN_PUSH_WORKER"; clientId: string }
  | { kind: "LINK_PEDIDO"; pedidoId: string; clientId: string }
  | { kind: "ALIGN_WORK_CLIENT"; workId: string; pedidoId: string; clientId: string };

export type Candidate = {
  ruleCode: RuleCode;
  severity: Severity;
  subjectType: SubjectType;
  subjectId: string;
  clientId?: string | null;
  title: string;
  /** `regla|sujeto|huella`: la huella son los valores que DEFINEN el problema; si cambian, es otro hallazgo. */
  dedupeKey: string;
  details: Record<string, unknown>;
  autofix?: Autofix | null;
};

export const RULE_CATALOG: Record<RuleCode, { label: string; severity: Severity; autofix: boolean }> = {
  R01: { label: "Pedido cerrado con producción sin registrar", severity: "ALTA", autofix: false },
  R02: { label: "Entregado al cliente excede lo producido", severity: "ALTA", autofix: false },
  R03: { label: "Excedente: producido supera lo solicitado (legítimo)", severity: "BAJA", autofix: false },
  R04: { label: "Estado guardado incompatible con la evidencia", severity: "MEDIA", autofix: false },
  R05a: { label: "Entregas finales duplicadas", severity: "ALTA", autofix: false },
  R05b: { label: "Entregas al cliente duplicadas", severity: "MEDIA", autofix: true },
  R05c: { label: "Tránsito Envasado → Codificado contado dos veces", severity: "ALTA", autofix: false },
  R06: { label: "Pedido programado vencido sin aviso", severity: "MEDIA", autofix: true },
  R06b: { label: "Pedido guardado como ingreso con fecha programada vencida", severity: "BAJA", autofix: false },
  R07a: { label: "Aviso push varado en la cola", severity: "ALTA", autofix: true },
  R07b: { label: "Aviso push fallido o perdido", severity: "ALTA", autofix: false },
  R07c: { label: "Cron de notificaciones caído", severity: "CRITICA", autofix: false },
  R07d: { label: "Cliente con envío real y sin dispositivos", severity: "BAJA", autofix: false },
  R08: { label: "Diferencia GENUS OS vs Portal", severity: "ALTA", autofix: false },
  R09a: { label: "Pedido sin ID de cliente con nombre inequívoco", severity: "MEDIA", autofix: true },
  R09b: { label: "Pedido sin ID con nombre ambiguo o sin coincidencia", severity: "MEDIA", autofix: false },
  R09c: { label: "ID de cliente del trabajo distinto al del pedido", severity: "BAJA", autofix: true },
  R10: { label: "Pedido guardado «listo» sin evidencia de cierre", severity: "MEDIA", autofix: false },
  R11: { label: "Objetivo de cantidad divergente (embaladas < finalizadas)", severity: "BAJA", autofix: false },
  R12: { label: "Pedido ENTREGADO sin evidencia de entrega al cliente", severity: "ALTA", autofix: false },
  R13: { label: "Trabajo asociado a un pedido de otro producto o cliente", severity: "MEDIA", autofix: false },
  R14: { label: "Pedidos duplicados (mismo cliente, OP, producto y cantidad)", severity: "ALTA", autofix: false },
  R17: { label: "Saldo de Materia Prima negativo", severity: "ALTA", autofix: false },
  R18: { label: "Movimientos de stock MP duplicados", severity: "ALTA", autofix: false },
  R16: { label: "OP compartido por clientes distintos", severity: "ALTA", autofix: false },
  R15: { label: "Trabajo huérfano (sin pedido o con pedido eliminado)", severity: "BAJA", autofix: false },
};

/** Sectores que reciben la alerta interna (`os_notifications`). BAJA queda solo en la tabla de hallazgos. */
export function alertSectorsFor(severity: Severity): string[] {
  if (severity === "ALTA" || severity === "CRITICA") return ["PRODUCCION", "ADMINISTRACION", "DIRECCION"];
  if (severity === "MEDIA") return ["PRODUCCION"];
  return [];
}

export const SEVERITY_ORDER: Record<Severity, number> = { BAJA: 0, MEDIA: 1, ALTA: 2, CRITICA: 3 };
