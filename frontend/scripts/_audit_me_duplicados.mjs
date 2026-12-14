// AUDITORÍA DE SOLO LECTURA: posibles materiales ME duplicados / creados por consumos OA. No modifica, fusiona ni elimina nada.
// Uso: DATABASE_URL=... node scripts/_audit_me_duplicados.mjs
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { Pool, neonConfig } = require("@neondatabase/serverless");
neonConfig.webSocketConstructor = require("ws");
const url = process.env.DATABASE_URL;
if (!url) throw new Error("Falta DATABASE_URL");
const pool = new Pool({ connectionString: url });
const norm = (c) => String(c ?? "").trim().toUpperCase().replace(/\s+/g, " ");
const mats = (await pool.query("select id::text, payload from inv_me_materials")).rows;
const ing = (await pool.query("select payload->>'materialId' m, count(*)::int n from inv_me_ingresos group by 1")).rows;
const sal = (await pool.query("select payload->>'materialId' m, count(*)::int n from inv_me_salidas where payload->>'origen' = 'OA' group by 1")).rows;
const nIng = new Map(ing.map((r) => [r.m, r.n])), nOa = new Map(sal.map((r) => [r.m, r.n]));
const byCode = new Map();
for (const m of mats) byCode.set(norm(m.payload.codigo), [...(byCode.get(norm(m.payload.codigo)) ?? []), m]);
console.log("== A) Códigos con más de un material (posible duplicado)");
for (const [c, l] of byCode) if (l.length > 1) console.log(c, l.map((m) => ({ id: m.id, descripcion: m.payload.descripcion, archivado: !!m.payload.archived, ingresos: nIng.get(m.id) ?? 0, consumosOA: nOa.get(m.id) ?? 0 })));
console.log("== B) Materiales sin ningún ingreso pero con consumos OA (posible alta automática por consumo)");
for (const m of mats) if (!(nIng.get(m.id) ?? 0) && (nOa.get(m.id) ?? 0) > 0) console.log({ id: m.id, codigo: m.payload.codigo, descripcion: m.payload.descripcion, consumosOA: nOa.get(m.id) });
await pool.end();
