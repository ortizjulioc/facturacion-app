/**
 * Prepara la instancia de un cliente: `pnpm instance:init` (local) o al arrancar el contenedor si hay SUPERADMIN_EMAIL.
 * Lee las variables INSTANCE_COMPANY_NAME, SUPERADMIN_*, ADMIN_* e INSTANCE_MODULES (ver .env.example).
 * `--reset-passwords`: si los usuarios ya existen, les pone las contraseñas de las variables.
 */
import { createPrisma } from "@facturacion/db";
import { initInstance, readInstanceInput } from "./lib/instance-init";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("Falta DATABASE_URL");
  process.exit(1);
}

const prisma = createPrisma({ connectionString: url, max: 1 });
try {
  const resetPasswords = process.argv.includes("--reset-passwords");
  const result = await initInstance(prisma, readInstanceInput(process.env), { resetPasswords });
  const mark = (created: boolean, reset: boolean) => (created ? "creado" : reset ? "ya existía; contraseña restablecida" : "ya existía");
  console.log(`[instancia] Empresa «${result.organization.name}»: ${result.organization.created ? "creada" : "ya existía"}`);
  console.log(`[instancia] Súper admin ${result.superAdmin.email}: ${mark(result.superAdmin.created, result.superAdmin.passwordReset)}`);
  console.log(`[instancia] Administrador ${result.admin.email}: ${mark(result.admin.created, result.admin.passwordReset)}`);
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
