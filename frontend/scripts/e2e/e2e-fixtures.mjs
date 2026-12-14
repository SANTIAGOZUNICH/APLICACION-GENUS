/** Usuarios de prueba del E2E local. Solo existen en bases marcadas por setup-e2e-db.mjs (dominio .test, no reales). */
export const E2E_PASSWORD = process.env.GENUS_E2E_PASSWORD || "E2e-Genus-Local-1!";

export const E2E_USERS = {
  produccion: { email: "e2e-produccion@genus.test", sector: "PRODUCCION", displayName: "E2E Producción", role: "ROL-SU", roleLabel: "Supervisora", sectorLabel: "Producción" },
  envasado: { email: "e2e-envasado@genus.test", sector: "ENVASADO_MASIVO", displayName: "E2E Envasado", role: "ROL-OP", roleLabel: "Operario", sectorLabel: "Envasado Masivo" },
  envasadoPremium: { email: "e2e-envasado-premium@genus.test", sector: "ENVASADO_PREMIUM", displayName: "E2E Envasado Premium", role: "ROL-OP", roleLabel: "Operario", sectorLabel: "Envasado Premium" },
  elaboracion: { email: "e2e-elaboracion@genus.test", sector: "ELABORACION", displayName: "E2E Elaboración", role: "ROL-OP", roleLabel: "Operario", sectorLabel: "Elaboración" },
  deposito: { email: "e2e-deposito@genus.test", sector: "DEPOSITO", displayName: "E2E Depósito", role: "ROL-OP", roleLabel: "Operario", sectorLabel: "Depósito" },
  materiaPrima: { email: "e2e-mp@genus.test", sector: "MATERIA_PRIMA", displayName: "E2E Materia Prima", role: "ROL-OP", roleLabel: "Operario", sectorLabel: "Depósito General" },
  calidad: { email: "e2e-calidad@genus.test", sector: "CALIDAD", displayName: "E2E Calidad", role: "ROL-CA", roleLabel: "Calidad", sectorLabel: "Calidad" },
  codificado: { email: "e2e-codificado@genus.test", sector: "CODIFICADO", displayName: "E2E Codificado", role: "ROL-OP", roleLabel: "Operario", sectorLabel: "Codificado" },
  envasadoPremium: { email: "e2e-envasado-premium@genus.test", sector: "ENVASADO_PREMIUM", displayName: "E2E Envasado Premium", role: "ROL-OP", roleLabel: "Operario", sectorLabel: "Envasado Premium" },
  envasadoResp: { email: "e2e-envasado-resp@genus.test", sector: "ENVASADO_MASIVO", displayName: "E2E Responsable Envasado", role: "ROL-SU", roleLabel: "Supervisora", sectorLabel: "Envasado Masivo" },
  administracion: { email: "e2e-administracion@genus.test", sector: "ADMINISTRACION", displayName: "E2E Administración", role: "ROL-SU", roleLabel: "Administración", sectorLabel: "Administración / Facturación" },
  comercial: { email: "e2e-comercial@genus.test", sector: "COMERCIAL", displayName: "E2E Comercial", role: "ROL-OP", roleLabel: "Operario", sectorLabel: "Comercial" },
  direccion: { email: "e2e-direccion@genus.test", sector: "DIRECCION", displayName: "E2E Dirección", role: "ROL-SU", roleLabel: "Dirección", sectorLabel: "Dirección" },
};
