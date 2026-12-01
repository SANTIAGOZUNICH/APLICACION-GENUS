import { goneResponse } from "@/lib/portal/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Método de ingreso ELIMINADO: el único acceso al portal es usuario + contraseña (/entregas/api/auth/login). No envía correos ni toca la base. */
export const POST = () => goneResponse();
export const GET = () => goneResponse();
