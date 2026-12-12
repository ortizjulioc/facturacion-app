import { randomUUID } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import { z } from "zod";
import { MODULES, type Permission } from "@facturacion/core";
import { withTenant, type DbClient } from "@facturacion/db";

/**
 * Prepara una instancia nueva (una por cliente): la empresa, el súper admin (el proveedor del sistema), el dueño y
 * unos roles de ejemplo. Es idempotente: si ya existen no los toca (ni contraseñas, ni módulos, ni roles), así puede
 * correr en cada arranque del contenedor. Con `resetPasswords` (`pnpm instance:init --reset-passwords`) les pone a
 * los dos usuarios las contraseñas de las variables aunque ya existan.
 */

const PASSWORD_MIN = 10;

export const instanceInput = z.object({
  INSTANCE_COMPANY_NAME: z.string().trim().min(1, "Falta el nombre de la empresa"),
  SUPERADMIN_EMAIL: z.email().trim().toLowerCase(),
  SUPERADMIN_PASSWORD: z.string().min(PASSWORD_MIN, `Debe tener al menos ${PASSWORD_MIN} caracteres`),
  SUPERADMIN_NAME: z.string().trim().min(1).default("Soporte"),
  ADMIN_EMAIL: z.email().trim().toLowerCase(),
  ADMIN_PASSWORD: z.string().min(PASSWORD_MIN, `Debe tener al menos ${PASSWORD_MIN} caracteres`),
  ADMIN_NAME: z.string().trim().min(1).default("Administrador"),
  /** Módulos encendidos al crear la empresa, separados por coma (vacío = todos). Después se cambian desde el panel. */
  INSTANCE_MODULES: z
    .string()
    .optional()
    .transform((v, ctx) => {
      const list = (v ?? "")
        .split(",")
        .map((m) => m.trim())
        .filter(Boolean);
      const unknown = list.filter((m) => !(MODULES as readonly string[]).includes(m));
      if (unknown.length) ctx.addIssue({ code: "custom", message: `Módulos desconocidos: ${unknown.join(", ")}. Válidos: ${MODULES.join(", ")}` });
      return list.length ? MODULES.filter((m) => list.includes(m)) : [...MODULES];
    }),
});
export type InstanceInput = z.infer<typeof instanceInput>;

export function readInstanceInput(source: NodeJS.ProcessEnv): InstanceInput {
  const parsed = instanceInput.safeParse(source);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `  - ${i.path.join(".") || "INSTANCE_MODULES"}: ${i.message}`);
    throw new Error(`Variables de la instancia inválidas:\n${detail.join("\n")}`);
  }
  if (parsed.data.SUPERADMIN_EMAIL === parsed.data.ADMIN_EMAIL) {
    throw new Error("El súper admin y el administrador deben tener correos distintos");
  }
  return parsed.data;
}

/**
 * Roles de ejemplo con los que arranca la empresa (el dueño los edita o borra). Los permisos que cada uno trae consigo
 * (p. ej. «ver facturas» al emitir) se suman solos al calcular el acceso.
 */
export const STARTER_ROLES: { name: string; permissions: Permission[] }[] = [
  { name: "Cajero", permissions: ["facturas.emitir", "clientes.editar", "caja.usar"] },
  { name: "Mesero", permissions: ["restaurante.usar"] },
  {
    name: "Supervisor",
    permissions: [
      "facturas.emitir",
      "facturas.dgii",
      "clientes.editar",
      "reportes.ver",
      "inventario.ajustar",
      "caja.usar",
      "turnos.supervisar",
    ],
  },
  { name: "Contador", permissions: ["reportes.ver", "compras.gestionar"] },
  { name: "Recepción", permissions: ["citas.usar", "citas.aprobar", "clientes.editar"] },
  { name: "Administrador de agenda", permissions: ["citas.ver", "citas.usar", "citas.aprobar", "citas.administrar"] },
];

const slugOf = (name: string) =>
  name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40) || "empresa";

async function ensureUser(
  prisma: DbClient,
  data: { email: string; name: string; password: string; isSuperAdmin: boolean },
  resetPassword = false,
) {
  const existing = await prisma.user.findUnique({ where: { email: data.email }, select: { id: true, isSuperAdmin: true } });
  if (existing) {
    if (data.isSuperAdmin && !existing.isSuperAdmin) {
      await prisma.user.update({ where: { id: existing.id }, data: { isSuperAdmin: true } });
    }
    if (resetPassword) {
      const password = await hashPassword(data.password);
      const account = await prisma.account.findFirst({ where: { userId: existing.id, providerId: "credential" }, select: { id: true } });
      if (account) await prisma.account.update({ where: { id: account.id }, data: { password } });
      else await prisma.account.create({ data: { id: randomUUID(), accountId: existing.id, providerId: "credential", userId: existing.id, password } });
    }
    return { id: existing.id, created: false, passwordReset: resetPassword };
  }
  const id = randomUUID();
  await prisma.user.create({
    data: { id, name: data.name, email: data.email, emailVerified: true, isSuperAdmin: data.isSuperAdmin },
  });
  await prisma.account.create({
    data: { id: randomUUID(), accountId: id, providerId: "credential", userId: id, password: await hashPassword(data.password) },
  });
  return { id, created: true, passwordReset: false };
}

async function ensureOwner(prisma: DbClient, organizationId: string, userId: string) {
  const member = await prisma.member.findUnique({
    where: { organizationId_userId: { organizationId, userId } },
    select: { id: true },
  });
  if (!member) await prisma.member.create({ data: { id: randomUUID(), organizationId, userId, role: "owner" } });
}

export async function initInstance(prisma: DbClient, input: InstanceInput, opts: { resetPasswords?: boolean } = {}) {
  // La empresa de la instancia es la del súper admin o la del dueño; si ninguno tiene, se crea.
  let org = await prisma.organization.findFirst({
    where: { members: { some: { user: { email: { in: [input.SUPERADMIN_EMAIL, input.ADMIN_EMAIL] } } } } },
    orderBy: { createdAt: "asc" },
    select: { id: true, name: true },
  });
  const createdOrg = !org;
  if (!org) {
    org = await prisma.organization.create({
      data: { id: randomUUID(), name: input.INSTANCE_COMPANY_NAME, slug: slugOf(input.INSTANCE_COMPANY_NAME), modules: input.INSTANCE_MODULES },
      select: { id: true, name: true },
    });
    await withTenant(prisma, org.id).staffRole.createMany({
      data: STARTER_ROLES.map((r) => ({ organizationId: org!.id, ...r })),
    });
  }

  const superAdmin = await ensureUser(prisma, {
    email: input.SUPERADMIN_EMAIL,
    name: input.SUPERADMIN_NAME,
    password: input.SUPERADMIN_PASSWORD,
    isSuperAdmin: true,
  }, opts.resetPasswords);
  const admin = await ensureUser(prisma, {
    email: input.ADMIN_EMAIL,
    name: input.ADMIN_NAME,
    password: input.ADMIN_PASSWORD,
    isSuperAdmin: false,
  }, opts.resetPasswords);
  await ensureOwner(prisma, org.id, superAdmin.id);
  await ensureOwner(prisma, org.id, admin.id);

  return {
    organization: { ...org, created: createdOrg },
    superAdmin: { email: input.SUPERADMIN_EMAIL, created: superAdmin.created, passwordReset: superAdmin.passwordReset },
    admin: { email: input.ADMIN_EMAIL, created: admin.created, passwordReset: admin.passwordReset },
  };
}
