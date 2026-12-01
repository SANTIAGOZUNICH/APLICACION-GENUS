import { NextResponse } from "next/server";
import { runCircuitoIntegridad } from "@/lib/circuito-integridad/runner";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** La corrida tiene su propio presupuesto de ~45 s (consultas acotadas, lotes de 150 pedidos): holgura sin acercarse al tope del plan. */
export const maxDuration = 60;

/**
 * Detector periódico de inconsistencias del circuito productivo (Vercel Cron, cada 15 min: `7,22,37,52 * * * *` — ver vercel.json). El minuto 7 de
 * cada hora corre la modalidad COMPLETA (ventana larga + R08 GENUS OS vs Portal rotando clientes); las demás, la liviana.
 * Mismo esquema de seguridad que los otros crons: `Authorization: Bearer ${CRON_SECRET}`. Por defecto SOLO DETECTA (hallazgos + alertas internas);
 * las autocorrecciones seguras requieren `CIRCUITO_INTEGRIDAD_AUTOFIX=on`. Desacoplado de Producción: un fallo se informa acá y nunca afecta una operación.
 * `?mode=full|light` fuerza la modalidad (útil para una corrida manual con el secreto).
 */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) return NextResponse.json({ error: "CRON_SECRET no configurado." }, { status: 500 });
  if (request.headers.get("authorization") !== `Bearer ${secret}`) return NextResponse.json({ error: "No autorizado." }, { status: 401 });
  const forced = new URL(request.url).searchParams.get("mode");
  const now = new Date();
  const mode = forced === "full" || forced === "light" ? forced : now.getUTCMinutes() < 15 ? "full" : "light";
  try {
    const summary = await runCircuitoIntegridad({ mode, now });
    return NextResponse.json({ ok: summary.ok, summary }, { status: summary.ok ? 200 : 500 });
  } catch (err) {
    console.error("[circuito-integridad] el detector falló (sin efecto sobre Producción)", err);
    return NextResponse.json({ ok: false, error: "El detector de integridad falló; se reintenta en la próxima corrida." }, { status: 500 });
  }
}
