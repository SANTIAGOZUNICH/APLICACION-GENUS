/**
 * CI: verifica que TODAS las migraciones del journal de Drizzle quedaron aplicadas en la base de prueba
 * (registradas en drizzle.__drizzle_migrations por hash) y que no hay archivos .sql huérfanos nuevos.
 *
 *   GENUS_E2E_CONFIRM_DISPOSABLE_DB=yes GENUS_E2E_DATABASE_URL=postgres://u:p@localhost/db \
 *   NODE_EXTRA_CA_CERTS=<ca-bundle> node scripts/e2e/verify-migrations-applied.mjs
 *
 * Los archivos .sql que NO están en el journal se listan en KNOWN_ORPHANS (hoy solo 0002, absorbida por 0011).
 * Un archivo huérfano nuevo (migración generada y no registrada) hace fallar el chequeo.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { assertE2eEnvironment } from "./e2e-safety.mjs";

const require = createRequire(import.meta.url);
const { Pool, neonConfig } = require("@neondatabase/serverless");
neonConfig.webSocketConstructor = require("ws");

const KNOWN_ORPHANS = new Set(["0002_completa_con_pendientes"]);
assertE2eEnvironment();

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../drizzle");
const journal = JSON.parse(fs.readFileSync(path.join(dir, "meta/_journal.json"), "utf8")).entries;
const files = fs.readdirSync(dir).filter((f) => f.endsWith(".sql")).map((f) => f.slice(0, -4));
const problems = [];

const orphans = files.filter((f) => !journal.some((e) => e.tag === f) && !KNOWN_ORPHANS.has(f));
if (orphans.length) problems.push(`archivos .sql fuera del journal (migración no registrada): ${orphans.join(", ")}`);
const missing = journal.filter((e) => !files.includes(e.tag)).map((e) => e.tag);
if (missing.length) problems.push(`entradas del journal sin archivo .sql: ${missing.join(", ")}`);

const pool = new Pool({ connectionString: process.env.GENUS_E2E_DATABASE_URL });
try {
  const applied = new Set((await pool.query('select hash from "drizzle"."__drizzle_migrations"')).rows.map((r) => r.hash));
  const notApplied = journal
    .filter((e) => !applied.has(createHash("sha256").update(fs.readFileSync(path.join(dir, `${e.tag}.sql`), "utf8")).digest("hex")))
    .map((e) => e.tag);
  if (notApplied.length) problems.push(`migraciones del journal NO aplicadas: ${notApplied.join(", ")}`);
  const version = (await pool.query("show server_version")).rows[0].server_version;
  console.log(`[verify-migrations] PostgreSQL ${version}; journal: ${journal.length}; aplicadas: ${journal.length - notApplied.length}; última: ${journal.at(-1).tag}`);
} finally {
  await pool.end();
}
if (problems.length) {
  console.error(`[verify-migrations] FALLO:\n - ${problems.join("\n - ")}`);
  process.exit(1);
}
console.log("[verify-migrations] OK: todas las migraciones aplican limpias sobre una base vacía.");
