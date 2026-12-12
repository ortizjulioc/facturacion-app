import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import { tenantTransaction, withTenant, type DbClient } from "@facturacion/db";
import { MODULE_INFO, effectivePermissions, type ModuleKey, type Permission } from "@facturacion/core";
import type { AppEnv } from "../types";

/** Lo que una persona puede hacer en una empresa: su rol, permisos efectivos y los módulos encendidos. */
export async function loadAccess(prisma: DbClient, organizationId: string, userId: string) {
  const member = await prisma.member.findUnique({
    where: { organizationId_userId: { organizationId, userId } },
    select: {
      role: true,
      staffRoleId: true,
      grantedPermissions: true,
      revokedPermissions: true,
      user: { select: { isSuperAdmin: true } },
      organization: { select: { modules: true } },
    },
  });
  if (!member) return null;
  // El rol vive en una tabla con RLS: se lee con el cliente atado a la empresa.
  const staffRole = member.staffRoleId
    ? await withTenant(prisma, organizationId).staffRole.findUnique({
        where: { id: member.staffRoleId },
        select: { id: true, name: true, permissions: true },
      })
    : null;
  const modules = member.organization.modules;
  const isSuperAdmin = member.user.isSuperAdmin;
  return {
    role: member.role,
    staffRole,
    exceptions: { granted: member.grantedPermissions, revoked: member.revokedPermissions },
    isSuperAdmin,
    modules,
    permissions: effectivePermissions({
      isSuperAdmin,
      memberRole: member.role,
      rolePermissions: staffRole?.permissions ?? null,
      granted: member.grantedPermissions,
      revoked: member.revokedPermissions,
      modules,
    }),
  };
}

/**
 * Exige sesión + empresa activa, verifica que el usuario sea miembro y entrega `c.var.db` (cliente ya atado al tenant
 * por RLS), su rol, sus permisos efectivos y los módulos encendidos.
 */
export const requireTenant = createMiddleware<AppEnv>(async (c, next) => {
  const { auth, prisma } = c.get("deps");
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session) throw new HTTPException(401, { message: "No autenticado" });

  const organizationId = session.session.activeOrganizationId;
  if (!organizationId) {
    throw new HTTPException(409, { message: "Selecciona una empresa activa" });
  }

  const access = await loadAccess(prisma, organizationId, session.user.id);
  if (!access) throw new HTTPException(403, { message: "No perteneces a esta empresa" });

  c.set("user", session.user);
  c.set("organizationId", organizationId);
  c.set("role", access.role);
  c.set("isSuperAdmin", access.isSuperAdmin);
  c.set("permissions", new Set(access.permissions));
  c.set("modules", access.modules);
  c.set("db", withTenant(prisma, organizationId));
  c.set("run", (fn) => tenantTransaction(prisma, organizationId, fn));
  await next();
});

/** Basta con tener uno de los permisos indicados. */
export const requirePermission = (...allowed: Permission[]) =>
  createMiddleware<AppEnv>(async (c, next) => {
    if (!hasPermission(c.get("permissions"), ...allowed)) {
      throw new HTTPException(403, { message: "Permisos insuficientes" });
    }
    await next();
  });

export const hasPermission = (permissions: ReadonlySet<Permission> | undefined, ...wanted: Permission[]) =>
  wanted.some((p) => permissions?.has(p) ?? false);

/** Rechaza las rutas de un módulo apagado en esta instancia. */
export const requireModule = (module: ModuleKey) =>
  createMiddleware<AppEnv>(async (c, next) => {
    if (!c.get("modules").includes(module)) {
      throw new HTTPException(403, { message: `El módulo «${MODULE_INFO[module].label}» no está activo` });
    }
    await next();
  });

/** Solo el súper admin de la instancia. */
export const requireSuperAdmin = createMiddleware<AppEnv>(async (c, next) => {
  if (!c.get("isSuperAdmin")) throw new HTTPException(403, { message: "Solo el súper administrador puede hacer esto" });
  await next();
});
