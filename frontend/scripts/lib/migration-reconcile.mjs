/**
 * Reconciliación de migraciones salteadas por orden de merge — ENDURECIDA.
 *
 * PROBLEMA: Drizzle aplica solo entradas del journal con `when` mayor al `created_at` más alto ya
 * aplicado; una migración mergeada después con `when` menor se saltea en silencio.
 *
 * QUÉ HACE ESTE PASO (corre después de `migrate()`): para cada migración de una LISTA EXPLÍCITA
 * (`ALLOWED_RECONCILE_MIGRATIONS`) que no figure en `drizzle.__drizzle_migrations` (por hash), la aplica
 * y la registra. NO es un ejecutor genérico de SQL:
 *   1. Lista explícita tag → sha256 EXACTO del archivo. Un archivo que no esté en la lista, o cuyo
 *      contenido difiera del hash fijado, NUNCA se ejecuta (se informa y se omite).
 *   2. Cada sentencia debe pasar una validación estricta: solo DDL ADITIVO e idempotente
 *      (CREATE TABLE/INDEX IF NOT EXISTS, ALTER TABLE … ADD COLUMN IF NOT EXISTS). Cualquier otra
 *      cosa (DROP, DELETE, UPDATE, INSERT, TRUNCATE, DO, GRANT, comentarios que oculten sentencias,
 *      varias sentencias en una) aborta ANTES de ejecutar nada de esa migración.
 *   3. Registro de ejecución: tabla `genus_migration_reconcile_log` (tag, hash, applied_at, statements)
 *      además del registro estándar de Drizzle.
 *   4. Nunca modifica ni borra datos: solo crea objetos nuevos.
 * Agregar una migración nueva a la lista es una decisión explícita de revisión (hay un test que obliga
 * a que toda migración posterior a 0038 esté en la lista con su hash).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** tag → sha256 del archivo .sql EXACTO. Cambiar el SQL exige re-pinar el hash en una revisión. */
export const ALLOWED_RECONCILE_MIGRATIONS = Object.freeze({
  "0039_me_remito_ai": "0ea9de391d7ede8d07a0b40d8e749ca646c467e4c03215970dcc89b1ea159e92",
  "0039_asignacion_lotes_adoption_reconciliation": "17f87ae7f5656ea23271e12219199c5754c4ca6c92ee530a5795d60616b5f184",
  "0040_asignacion_lotes_cell_audit": "e5572cbca6585d6bd29b22414609ccea8dfda8730a0d476e8561d3ebc03031fb",
  "0041_semanas_task_priorities": "b610bd6e4e5913bb2ccd2e9d1640ac9b835bed1946b7bc5a3154fffffb933c19",
  "0042_semanas_task_links": "028846d48272e2132b1cfa098820a13fa48f5217a21515f52066fb1b6b3507b7",
  "0043_asignacion_lotes_local_edits": "18bb43cd0bdfeac06d935dcbf23923900186b2cc4ad9b515655f8a9921171be5",
  "0044_inventory_ingreso_adjuntos": "22fffe21358b2565689f38e1407f0af382f7acc24e281735e8c5d7910cb9d201",
  "0045_scheduled_deliveries": "5e0e8f0f071ac386f5d6fad39ae1e623ec930565c2dd76f94f7956a690ecbbc7",
  "0046_dashboard_kpi_targets": "aef737a752f0556501448cfd6377c47ebdc02e834a494534b3fa7f7135c9b9c7",
  "0047_work_item_delivery_lines": "8e087db051df1b9ce194103839561404f88fb1df77f9eba002b0179252cd0fc5",
  "0049_mp_load_order": "d34b39584f6cae250bbc72a6d29676a78d4c9c369ffffe0458b0c9583c7ed059",
  "0050_entregas_correcciones": "48d39276bc1d97698ef8ff9f5d06ccba68b4c1ce18dfe8a3094c204044195ec4",
  "0051_formula_drive_index": "fd438ee5d8cd4a95ab853aca736ddb9d05ef9047318b08259337bc91a2093380",
  "0052_portal_clientes": "3d48d8521e8e79b650abc2447b89be852c71fb3923f7760a83729d141bb6d963",
  "0053_portal_demo": "220318a3a2141c735a393975d980cbf3d34ee5a964b69d30b8ed402c28641f28",
  "0054_portal_disponibilidad": "4804620344578a89c7d0bb6bb91d2d648734cde3084020c6bc609b660786364d",
  "0055_portal_codigos_automaticos": "cf5d091671a794dc1a2d1fdb5140c37a5d60e94e9a682b8ef7d8a478fb47b206",
  "0056_ingreso_con_remito": "c40657cdbe9c1e19491674e8cba1d1ea8b3c4cb34857677a4e40f2d5e70182f1",
  "0058_mp_weekly_row_state": "ff82c5bf6f9c312aa3192aee72f8634490279a049b7b3adfc27eda2b7bb5319d",
  "0061_work_item_schedules": "7e31268a5fd1c1082f7a8724145483b3aeb4fbeb50947b901d79837feaa06482",
  "0063_admin_account_activation": "4b3dca40deb514c5c58438f9f3cfa02a6579038afc17602a14252d3380cc5f70",
  "0064_delivery_remito_marks": "e476630b11436863697d83eb538ea136b7b6f496ef181c6e0382ebde96adc4de",
  "0065_mp_weekly_saved_controls": "7047eb2e043f69e620a5aa14dee380b00262e20046d81acf57fd80fd6f3a207f",
  "0066_mp_weekly_saved_product_controls": "7873b1aa830bd86315d148775b7640c558302f87110984aa9f6ff7af6b185b7d",
  "0067_work_item_lote_link": "9d6f05486e88ef73d219d7e1d0b7c02b06cb5c5fc49eae935f880e97dd29c223",
  // 0068 reordena datos con UPDATE: rejectStatement lo rechaza a propósito, así que la reconciliación NUNCA lo ejecuta
  // (solo la aplica Drizzle en orden del journal; su `when` es monotónico). Figura acá con su hash pinado para la guarda de revisión.
  "0068_me_load_order": "adee86e5f65f59e2725fea7a9ddda1ba16f11828d9dc1b7625d40464063764ec",
  "0069_scheduled_delivery_immovable": "55c8696434e68273d361fd181b45ef41b35f43f3b121637a88d7c3aa02e476ab",
  "0070_me_material_pedido_links": "11f24856bec974c0121c72d9a277be8f47fc854ec002cb49d6a06f13bccb9aa8",
  "0071_email_orders": "3fa5294fe522bee90f0241fb5f9eef047f2caab16135f8dc4ef52678454008bd",
  "0072_work_item_optional_date": "f27bed0fed06c301d0aa84be652da954abd36cc8b4a99903d6b2a3397c0b66a6",
  "0073_deposito_despachos": "e37868829641b3f375e19427b5a09d31121bdefb815428442279b8a51e5e6511",
  "0074_despachos_fecha_opcional": "624336d5b62805b488d2b28eaa0f85da5c725cd9f09c1911fb3ff0bc7c9df156",
  "0075_mp_weekly_total_replacements": "01cd4a532b0f4b364d943c3aa45d6f4d2cec1e94f7085bba4d31f55232b17574",
  "0080_delivery_boxes": "2eb7cfdaf246d9aa4678a77166e477afa224975f953538fbb36f254bfed292ab",
  "0081_email_order_sync_runs": "ae728e00f57a384285ccfb7f818741defaea7ff86da230ca936cf64a6b25ffb8",
  "0082_despachos_planilla": "5923cf1486ce83d47e6bb72cebb7b6b7986ad4316467ff8f7a10775eca8875ee",
  "0090_insumos_stock": "9c169dbad43cb5d20af518762509a354d4e4868d522708f06180e713f5a9435b",
  "0091_insumos_deposito": "b529c00ef7756a3778be93b3447efcceebfdce7fd3a91240d306b1dd38b97b63",
  "0092_ubicaciones_deposito": "9f3fb1110dbf2006406769762aee44fd130052247ac0e216a32044b0849a97d5",
  "0093_ubicaciones_integridad": "f535611829a939de230336dc938d9d7f3da7456c56006a251ee513ef0cc9791b",
  "0094_ubicaciones_clientes": "bc6c2a4c16b7c7094500c28b906e0e54adcd86f8073dcc7960c37055da29a1fe",
  "0096_portal_usuarios": "07d16d1f4ddc3c210c9093b22c50bb409da26a04ad8d2c4beaabe6ea9b7c23e4",
  "0097_portal_push": "1e394d04c49a334ab04df74e09cc804d9b355dfcc625ae91e8de2c40a8b59ccb",
  "0098_portal_vinculo_id": "85e0724ca39e73ec133f26e92527035b574d0987538e6cd487d9efb3b83f5f9d",
  "0099_portal_push_heartbeat": "be884d2f881f87378f64c433d7994be0e83faeb30cea56c52ecae2d099858a45",
  "0100_portal_push_envio_real": "c6050294f0a90e9f16581a453320bce6cce4d8656c4be40f36395e0789231447",
  "0101_inv_sheet_drafts": "4601214267b9543058c8b3ba756293e15cb92ab41e8d2b3c0801c891c56948d5",
  "0102_pedido_client_deliveries": "8e6ecf1729bd66dbce63bda64c2f02e53beb698f6bfbdf64fab4bc31b646ec84",
  "0103_pedido_regularizacion": "4932a35f5afb5c778c4b082f507188af9376648f22fe9da15b5316877471c370",
  "0104_circuito_integridad": "81bd0aa46b80250d320e280dfe50574b1eb035ae18a2405151e4ced92ede4b38",
  "0106_parciales_correlativos": "789ea2b3a69ee110731519d8301b64cf81a6f69264072d5afa28adcd5117ed48",
  "0107_ubicaciones_columna_izquierda": "0c04a9f937e3ef4681c6a1dbeb3942d2f5f8f82948f6fcc2631756f21d8cd4ff",
  // 0109 reinicia Inventario ME con UPDATE/DELETE: rejectStatement la rechaza a propósito; solo la aplica Drizzle, una vez y en orden.
  "0109_me_reinicio_inventario": "3b08e603e4b434c06bcdb480da8dde3efef8b27355ce266f669672d48dcda124",
  "0108_insumos_cofias": "839d96f453ae433edbf58f501d3f04b6e2ca7368b8376cb538f19d6e443b4556",
  "0105_portal_pedidos_archivados": "19838e70cb56af62fb286159e9ce46d907218841fe86152c84a1ecd22e00ea51",
  "0088_insumos": "da0ac29be241a4982af061b05c63b201384c9913643462c062577a4b189ca27f",
  "0086_ai_provider_health": "56670f811247894b932dbd34ad9af19feb7001856fc72bc12739de97719e1188",
  "0087_cajas_genus": "036d6191eba83300f212926967a934e7e6e8135c4ed0cbd8324b18d6b97f402e",
  "0089_production_observation_seen": "64cbaf744f8bd86f24c851cb92ff9ec4b50a9f47534a2d030597db2e0bb4fde6",
  "0085_envasado_delivery_list_hides": "f4424e82725c2725027bb9041b3317855afe3da18643a840498c667d7047569d",
  "0084_despachos_stock_me": "b9f472c48532a8dd132025e94ee68e6fcd28d68302aced72318aa8ff735786ab",
  "0083_work_item_me_control": "8cfe056099646b1bec12b5eee54094cb6324ccd3111a7e2bfdf9bd5dade6021a",
  "0079_internal_delivery_changes": "757602c8d3ed0f604e1335c92e3ac0cd3056b8efabd2abba0d506f4c2c110a47",
  "0078_work_item_comments": "cb190662ad2a9247fca35d954ed8b0c8304aaaab46aa1498f3efc6e1ffef29fb",
  "0077_codificado_transfers": "3924d24ce611160d54810f13dfa237ee2e10f88fa8c3929037b9e092ee72e9cc",
  "0076_me_control": "9e8c13ed09b20155bb6cc27cf1e2ad9555d6a6e8b48ca728a50cde6b4550eda1",
  "0062_billing_control": "0d0d6a356759bb57b0f8dd2d9663d74a1f7b6841d493196e9059be0eb586c68f",
  "0060_aviso_user_recipients": "164ac0c7a37f5deeb64c52b08ceb40314451505d4863376a1664ee6f1404c270",
  "0059_delivery_line_packing": "b041d7bd272e73038789695982af2eead8642b1b387c1967ff38c2684eba58f5",
  "0057_mp_master_links": "cfc8e0bab7aa96e9fd2c7109285117899f9e69388831e9ce406b874c37c18f35",
});

export const RECONCILE_LOG_TABLE = "genus_migration_reconcile_log";

export function drizzleHash(sqlText) {
  return crypto.createHash("sha256").update(sqlText).digest("hex");
}

export function splitStatements(sqlText) {
  return sqlText
    .split("--> statement-breakpoint")
    .map((chunk) =>
      // Se descartan comentarios de línea completos; una sentencia queda en una sola unidad.
      chunk
        .split("\n")
        .filter((line) => !/^\s*--/.test(line))
        .join("\n")
        .trim()
    )
    .filter(Boolean);
}

const IDENT = String.raw`"?[a-z_][a-z0-9_]*"?`;
/** Relajar una restricción (NOT NULL → nullable) es idempotente y no toca datos: único `alter column` permitido, sentencia exacta. */
const DROP_NOT_NULL = new RegExp(String.raw`^alter\s+table\s+${IDENT}\s+alter\s+column\s+${IDENT}\s+drop\s+not\s+null$`, "i");
const ALLOWED_STATEMENT_PATTERNS = [
  new RegExp(String.raw`^create\s+table\s+if\s+not\s+exists\s+${IDENT}\s*\(`, "i"),
  new RegExp(String.raw`^create\s+(unique\s+)?index\s+if\s+not\s+exists\s+${IDENT}\s+on\s+${IDENT}\s*\(`, "i"),
  new RegExp(String.raw`^alter\s+table\s+${IDENT}\s+add\s+column\s+if\s+not\s+exists\s+${IDENT}\s+`, "i"),
  DROP_NOT_NULL,
];
/** Siembra de catálogo: INSERT … VALUES … ON CONFLICT DO NOTHING (idempotente; nunca pisa filas existentes). */
const SEED_INSERT = new RegExp(String.raw`^insert\s+into\s+${IDENT}\s*\([^)]*\)\s*values\s*\([\s\S]*\)\s*on\s+conflict\s+do\s+nothing$`, "i");
const FORBIDDEN = /\b(drop|delete|truncate|update|insert|grant|revoke|copy|do|execute|call|vacuum|reindex|rename|alter\s+type|alter\s+column|set\s+not\s+null)\b/i;

/** Devuelve un motivo de rechazo o null si la sentencia es DDL aditivo permitido. */
export function rejectStatement(stmt) {
  const body = stmt.replace(/;\s*$/, "");
  const noQuotedAll = body.replace(/'(?:[^']|'')*'/g, "''").replace(/"[^"]*"/g, '""');
  if (SEED_INSERT.test(body)) {
    if (noQuotedAll.includes(";")) return "varias sentencias en una";
    // Se quitan el INSERT INTO y el ON CONFLICT DO NOTHING propios de la siembra; el resto no puede traer verbos prohibidos ni subconsultas.
    const rest = noQuotedAll.replace(/^insert\s+into/i, "").replace(/on\s+conflict\s+do\s+nothing$/i, "");
    if (FORBIDDEN.test(rest) || /\bselect\b/i.test(rest)) return "contiene una palabra prohibida";
    return null;
  }
  if (body.includes(";")) return "varias sentencias en una";
  if (!ALLOWED_STATEMENT_PATTERNS.some((re) => re.test(body))) return "no es DDL aditivo idempotente permitido";
  // Se ignoran palabras dentro de literales/identificadores citados al buscar verbos prohibidos.
  // Las acciones referenciales de una FK (ON DELETE CASCADE, etc.) no son sentencias DELETE/UPDATE: se ignoran al buscar verbos.
  const noQuoted = body
    .replace(/'(?:[^']|'')*'/g, "''")
    .replace(/"[^"]*"/g, '""')
    .replace(/\bon\s+(?:delete|update)\s+(?:cascade|restrict|no\s+action|set\s+null|set\s+default)\b/gi, " ");
  if (!DROP_NOT_NULL.test(body) && FORBIDDEN.test(noQuoted)) return "contiene una palabra prohibida";
  return null;
}

/**
 * @param {{ folder: string, query: (text: string, params?: unknown[]) => Promise<any[]>, transaction?: (stmts: Array<{text:string, params?:unknown[]}>) => Promise<void>, log?: (m: string) => void, allowed?: Record<string,string> }} opts
 */
export async function reconcileMigrations({ folder, query, transaction, log = () => {}, allowed = ALLOWED_RECONCILE_MIGRATIONS }) {
  const journal = JSON.parse(fs.readFileSync(path.join(folder, "meta", "_journal.json"), "utf8"));
  const tx =
    transaction ??
    (async (stmts) => {
      for (const s of stmts) await query(s.text, s.params);
    });

  const exists = await query(
    "select 1 as ok from information_schema.tables where table_schema = 'drizzle' and table_name = '__drizzle_migrations'"
  );
  if (!exists.length) return { applied: [], skipped: [], rejected: [] };

  const rows = await query('select hash from "drizzle"."__drizzle_migrations"');
  const known = new Set(rows.map((r) => r.hash));
  const applied = [];
  const skipped = [];
  const rejected = [];

  for (const entry of journal.entries ?? []) {
    const pinned = allowed[entry.tag];
    if (!pinned) continue; // no está en la lista explícita: Drizzle decide, esto no la toca
    const file = path.join(folder, `${entry.tag}.sql`);
    if (!fs.existsSync(file)) {
      rejected.push({ tag: entry.tag, reason: "archivo inexistente" });
      continue;
    }
    const text = fs.readFileSync(file, "utf8");
    const hash = drizzleHash(text);
    if (hash !== pinned) {
      rejected.push({ tag: entry.tag, reason: `hash distinto al autorizado (${hash.slice(0, 12)}…)` });
      log(`[db:migrate] RECHAZADA ${entry.tag}: el contenido no coincide con el hash autorizado — no se ejecuta.`);
      continue;
    }
    if (known.has(hash)) {
      skipped.push(entry.tag);
      continue;
    }
    const statements = splitStatements(text);
    const bad = statements.map((s) => ({ s, why: rejectStatement(s) })).find((x) => x.why);
    if (bad) {
      rejected.push({ tag: entry.tag, reason: `sentencia rechazada: ${bad.why}` });
      log(`[db:migrate] RECHAZADA ${entry.tag}: ${bad.why}.`);
      continue;
    }
    const stmts = [
      { text: `create table if not exists "${RECONCILE_LOG_TABLE}" ("tag" text not null, "hash" text not null, "applied_at" timestamptz not null default now(), "statements" integer not null, primary key ("tag","hash"))` },
      ...statements.map((t) => ({ text: t })),
      { text: 'insert into "drizzle"."__drizzle_migrations" ("hash", "created_at") values ($1, $2)', params: [hash, entry.when] },
      { text: `insert into "${RECONCILE_LOG_TABLE}" ("tag","hash","statements") values ($1,$2,$3) on conflict do nothing`, params: [entry.tag, hash, statements.length] },
    ];
    await tx(stmts);
    known.add(hash);
    applied.push(entry.tag);
    log(`[db:migrate] reconciliada migración salteada por orden de merge: ${entry.tag}`);
  }
  return { applied, skipped, rejected };
}

/**
 * Objetos de esquema que el código desplegado NECESITA (tabla o tabla.columna), con la migración que los crea.
 * Se verifica después de `migrate()` + reconciliación: si falta alguno, la migración quedó salteada en silencio
 * (p. ej. Drizzle la omitió por orden de `when` y la reconciliación la rechazó con solo un aviso). En Production el
 * build se corta: es preferible conservar el deploy anterior que publicar código que no puede listar ni guardar.
 * Solo lectura (information_schema); nunca crea ni modifica nada.
 */
export const REQUIRED_SCHEMA_OBJECTS = Object.freeze([
  { migration: "0043_asignacion_lotes_local_edits", object: "asignacion_lotes.source_lote" },
  { migration: "0043_asignacion_lotes_local_edits", object: "asignacion_lotes.source_codigo" },
  { migration: "0043_asignacion_lotes_local_edits", object: "asignacion_lotes.source_producto" },
  { migration: "0043_asignacion_lotes_local_edits", object: "asignacion_lotes_cell_audit.reason" },
  { migration: "0043_asignacion_lotes_local_edits", object: "asignacion_lotes_local_edits" },
  { migration: "0044_inventory_ingreso_adjuntos", object: "inventory_ingreso_adjuntos" },
  { migration: "0045_scheduled_deliveries", object: "scheduled_deliveries" },
  { migration: "0045_scheduled_deliveries", object: "scheduled_delivery_items" },
  { migration: "0045_scheduled_deliveries", object: "scheduled_delivery_links" },
  { migration: "0046_dashboard_kpi_targets", object: "dashboard_kpi_targets" },
  { migration: "0047_work_item_delivery_lines", object: "work_item_delivery_lines" },
  { migration: "0047_work_item_delivery_lines", object: "work_item_deliveries.delivery_complete" },
  { migration: "0047_work_item_delivery_lines", object: "work_item_deliveries.pending_balance" },
  { migration: "0049_mp_load_order", object: "inv_mp_stock.load_seq" },
  { migration: "0073_deposito_despachos", object: "deposito_despachos" },
  { migration: "0073_deposito_despachos", object: "deposito_despachos_audit" },
  { migration: "0075_mp_weekly_total_replacements", object: "mp_weekly_total_replacements" },
  { migration: "0076_me_control", object: "me_product_materials" },
  { migration: "0076_me_control", object: "me_material_compat" },
  { migration: "0076_me_control", object: "me_control_alerts" },
  { migration: "0077_codificado_transfers", object: "work_item_codificado_transfers" },
  { migration: "0077_codificado_transfers", object: "work_items.parent_work_item_id" },
  { migration: "0078_work_item_comments", object: "work_item_comments" },
  { migration: "0079_internal_delivery_changes", object: "internal_delivery_changes" },
  { migration: "0080_delivery_boxes", object: "work_item_codificado_transfers.packing_groups" },
  { migration: "0080_delivery_boxes", object: "internal_delivery_changes.old_packing" },
  { migration: "0080_delivery_boxes", object: "internal_delivery_changes.new_packing" },
  { migration: "0081_email_order_sync_runs", object: "email_order_sync_runs" },
  { migration: "0082_despachos_planilla", object: "deposito_despachos.egreso" },
  { migration: "0082_despachos_planilla", object: "deposito_despachos.control_by" },
  { migration: "0082_despachos_planilla", object: "deposito_despachos.entregado_by" },
  { migration: "0083_work_item_me_control", object: "work_items.me_status" },
  { migration: "0083_work_item_me_control", object: "work_item_me_history" },
  { migration: "0084_despachos_stock_me", object: "deposito_despachos.me_stock_status" },
  { migration: "0085_envasado_delivery_list_hides", object: "internal_delivery_hides" },
  { migration: "0086_ai_provider_health", object: "ai_provider_health" },
  { migration: "0087_cajas_genus", object: "cajas_genus_movements" },
  { migration: "0088_insumos", object: "insumo_items" },
  { migration: "0088_insumos", object: "insumo_responsables" },
  { migration: "0088_insumos", object: "insumo_retiros" },
  { migration: "0088_insumos", object: "insumo_retiro_items" },
  { migration: "0088_insumos", object: "insumo_retiro_events" },
  { migration: "0090_insumos_stock", object: "insumo_stock_config" },
  { migration: "0090_insumos_stock", object: "insumo_stock_movements" },
  { migration: "0090_insumos_stock", object: "insumo_stock_audit" },
  { migration: "0090_insumos_stock", object: "insumo_items.unit" },
  { migration: "0090_insumos_stock", object: "insumo_items.min_stock" },
  { migration: "0090_insumos_stock", object: "insumo_items.alert_state" },
  { migration: "0092_ubicaciones_deposito", object: "deposito_mapa_config" },
  { migration: "0092_ubicaciones_deposito", object: "deposito_mapa_shapes" },
  { migration: "0092_ubicaciones_deposito", object: "deposito_ubicaciones" },
  { migration: "0092_ubicaciones_deposito", object: "deposito_ubicacion_items" },
  { migration: "0092_ubicaciones_deposito", object: "deposito_ubicacion_movements" },
  { migration: "0093_ubicaciones_integridad", object: "deposito_ingreso_ubicacion" },
  { migration: "0093_ubicaciones_integridad", object: "deposito_ubicacion_items.lot_key" },
  { migration: "0094_ubicaciones_clientes", object: "deposito_ubicacion_clientes" },
  { migration: "0096_portal_usuarios", object: "portal_users" },
  { migration: "0096_portal_usuarios", object: "portal_sessions.user_id" },
  { migration: "0097_portal_push", object: "portal_push_settings" },
  { migration: "0097_portal_push", object: "portal_push_client_pilot" },
  { migration: "0097_portal_push", object: "portal_push_subscriptions" },
  { migration: "0097_portal_push", object: "portal_push_order_state" },
  { migration: "0097_portal_push", object: "portal_push_outbox" },
  { migration: "0097_portal_push", object: "portal_push_reads" },
  { migration: "0098_portal_vinculo_id", object: "production_pedidos.portal_client_id" },
  { migration: "0098_portal_vinculo_id", object: "work_items.portal_client_id" },
  { migration: "0099_portal_push_heartbeat", object: "portal_push_worker_runs" },
  { migration: "0100_portal_push_envio_real", object: "portal_push_deliveries" },
  { migration: "0100_portal_push_envio_real", object: "portal_push_client_pilot.real_send_enabled" },
  { migration: "0100_portal_push_envio_real", object: "portal_push_subscriptions.last_verified_at" },
  { migration: "0100_portal_push_envio_real", object: "portal_push_worker_runs.last_cron_ok" },
  { migration: "0101_inv_sheet_drafts", object: "inv_sheet_drafts" },
  { migration: "0102_pedido_client_deliveries", object: "production_pedido_client_deliveries" },
  { migration: "0103_pedido_regularizacion", object: "production_pedido_production_adjustments" },
  { migration: "0103_pedido_regularizacion", object: "production_pedido_client_deliveries.origin" },
  { migration: "0103_pedido_regularizacion", object: "production_pedido_client_deliveries.source_key" },
  { migration: "0104_circuito_integridad", object: "circuit_integrity_runs" },
  { migration: "0104_circuito_integridad", object: "circuit_integrity_findings" },
  { migration: "0104_circuito_integridad", object: "circuit_integrity_corrections" },
  { migration: "0105_portal_pedidos_archivados", object: "portal_archived_orders" },
  { migration: "0106_parciales_correlativos", object: "production_pedido_client_deliveries.partial_no" },
  { migration: "0106_parciales_correlativos", object: "production_pedido_client_deliveries.pedido_op" },
  { migration: "0106_parciales_correlativos", object: "production_pedido_client_deliveries.lot" },
  { migration: "0089_production_observation_seen", object: "production_observation_seen" },
  { migration: "0049_mp_load_order", object: "inv_mp_stock.seq_criterio" },
  { migration: "0049_mp_load_order", object: "inv_mp_ingresos.load_seq" },
  { migration: "0049_mp_load_order", object: "inv_mp_ingresos.seq_criterio" },
  { migration: "0049_mp_load_order", object: "inv_mp_compras.load_seq" },
  { migration: "0049_mp_load_order", object: "inv_mp_compras.seq_criterio" },
  { migration: "0049_mp_load_order", object: "inv_mp_control.load_seq" },
  { migration: "0049_mp_load_order", object: "inv_mp_control.seq_criterio" },
  { migration: "0050_entregas_correcciones", object: "delivery_calendar_hidden" },
  { migration: "0050_entregas_correcciones", object: "scheduled_delivery_items.deleted_reason" },
  { migration: "0051_formula_drive_index", object: "formula_drive_sync_runs" },
  { migration: "0051_formula_drive_index", object: "formula_drive_index" },
  { migration: "0051_formula_drive_index", object: "formula_drive_links" },
  { migration: "0052_portal_clientes", object: "portal_clients" },
  { migration: "0052_portal_clientes", object: "portal_client_aliases" },
  { migration: "0052_portal_clientes", object: "portal_authorized_emails" },
  { migration: "0052_portal_clientes", object: "portal_login_challenges" },
  { migration: "0052_portal_clientes", object: "portal_sessions" },
  { migration: "0052_portal_clientes", object: "portal_rate_limits" },
  { migration: "0052_portal_clientes", object: "portal_email_outbox" },
  { migration: "0052_portal_clientes", object: "portal_notifications" },
  { migration: "0052_portal_clientes", object: "portal_receipt_confirmations" },
  { migration: "0052_portal_clientes", object: "portal_audit_events" },
  { migration: "0052_portal_clientes", object: "portal_holiday_overrides" },
  { migration: "0053_portal_demo", object: "portal_demo_tokens" },
  { migration: "0053_portal_demo", object: "portal_demo_sessions" },
  { migration: "0054_portal_disponibilidad", object: "portal_availability_marks" },
  { migration: "0054_portal_disponibilidad", object: "portal_availability_audit" },
  { migration: "0055_portal_codigos_automaticos", object: "portal_clients.access_enabled" },
  { migration: "0055_portal_codigos_automaticos", object: "portal_clients.origin" },
  { migration: "0055_portal_codigos_automaticos", object: "portal_auto_code_settings" },
  { migration: "0056_ingreso_con_remito", object: "inventory_receipts" },
  { migration: "0056_ingreso_con_remito", object: "inventory_receipt_lines" },
  { migration: "0056_ingreso_con_remito", object: "inventory_ingreso_adjuntos.receipt_id" },
  { migration: "0057_mp_master_links", object: "mp_master_links" },
  { migration: "0058_mp_weekly_row_state", object: "mp_weekly_row_state" },
  { migration: "0058_mp_weekly_row_state", object: "mp_weekly_production_exclusions" },
  { migration: "0059_delivery_line_packing", object: "work_item_delivery_lines.packing_groups" },
  { migration: "0060_aviso_user_recipients", object: "os_internal_message_users" },
  { migration: "0060_aviso_user_recipients", object: "os_notifications.target_emails" },
  { migration: "0061_work_item_schedules", object: "work_items.schedule_root_id" },
  { migration: "0061_work_item_schedules", object: "work_items.schedule_total" },
  { migration: "0062_billing_control", object: "billing_invoices" },
  { migration: "0062_billing_control", object: "billing_invoice_lines" },
  { migration: "0062_billing_control", object: "billing_invoice_events" },
  { migration: "0062_billing_control", object: "billing_work_notes" },
  { migration: "0063_admin_account_activation", object: "genus_auth_activations" },
  { migration: "0064_delivery_remito_marks", object: "delivery_remito_marks" },
  { migration: "0064_delivery_remito_marks", object: "delivery_remito_mark_events" },
  { migration: "0065_mp_weekly_saved_controls", object: "mp_weekly_saved_controls" },
  { migration: "0066_mp_weekly_saved_product_controls", object: "mp_weekly_saved_product_controls" },
  { migration: "0067_work_item_lote_link", object: "work_items.asignacion_lote_id" },
  { migration: "0068_me_load_order", object: "inv_me_ingresos.load_seq" },
  { migration: "0068_me_load_order", object: "inv_me_salidas.load_seq" },
  { migration: "0068_me_load_order", object: "inv_me_materials.load_seq" },
]);

/** @param {{ query: (text: string, params?: unknown[]) => Promise<any[]>, required?: ReadonlyArray<{migration: string, object: string}> }} opts */
export async function verifyRequiredSchema({ query, required = REQUIRED_SCHEMA_OBJECTS }) {
  const tables = [...new Set(required.map((r) => r.object.split(".")[0]))];
  const present = new Set();
  for (const row of await query(
    "select table_name as t from information_schema.tables where table_schema = current_schema() and table_name = any($1)",
    [tables]
  )) present.add(row.t);
  for (const row of await query(
    "select table_name as t, column_name as c from information_schema.columns where table_schema = current_schema() and table_name = any($1)",
    [tables]
  )) present.add(`${row.t}.${row.c}`);
  const missing = required.filter((r) => !present.has(r.object));
  return { ok: missing.length === 0, missing };
}
