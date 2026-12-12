import { randomUUID } from "node:crypto";
import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { hashPassword } from "better-auth/crypto";
import { z } from "zod";
import { PERMISSIONS, isAdminRole, type Permission } from "@facturacion/core";
import { auditEntry } from "../lib/audit";
import { zv } from "../lib/validator";
import { requirePermission } from "../middleware/tenant";
import type { AppEnv } from "../types";

/**
 * Usuarios de la empresa. En una instancia nadie se registra solo: el súper admin, el dueño o quien tenga
 * «usuarios.administrar» los crea con su contraseña y les da acceso de administrador o un rol de trabajo.
 *
 * Reglas: al súper admin solo lo toca otro súper admin (y no aparece en la lista de los demás); al dueño, el dueño o el
 * súper admin; dar, quitar o tocar el acceso de administrador requiere ser administrador; nadie cambia su propio acceso
 * ni se quita a sí mismo.
 */

const PASSWORD_MIN = 10;
const password = z.string().min(PASSWORD_MIN, `La contraseña debe tener al menos ${PASSWORD_MIN} caracteres`).max(128);
/** "admin" = administrador; un uuid = rol de trabajo; "member" = cajero básico (sin rol). */
const access = z.union([z.literal("admin"), z.literal("member"), z.uuid()]);

/** Excepciones sobre el rol: permisos que se suman y que se quitan (no se puede sumar y quitar el mismo). */
const permissionList = z.array(z.enum(PERMISSIONS)).max(PERMISSIONS.length).transform((p) => [...new Set(p)]);
const exceptions = z
  .object({ granted: permissionList, revoked: permissionList })
  .refine((e) => !e.granted.some((p) => e.revoked.includes(p)), "Un permiso no puede estar a la vez sumado y quitado");

const createBody = z.object({
  name: z.string().trim().min(1).max(120),
  email: z.email().trim().toLowerCase(),
  password,
  access,
  exceptions: exceptions.optional(),
});
const updateBody = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  password: password.optional(),
  access: access.optional(),
  exceptions: exceptions.optional(),
});
const userParam = z.object({ userId: z.string().min(1).max(64) });

type Target = { userId: string; role: string; isSuperAdmin: boolean };

const isOwner = (role: string) => role.split(",").some((r) => r.trim() === "owner");
/** Quien actúa tiene acceso de administrador (dueño, administrador o súper admin). */
const actorIsAdmin = (c: Context<AppEnv>) => c.get("isSuperAdmin") || isAdminRole(c.get("role"));

function assertCanManage(c: Context<AppEnv>, target: Target) {
  if (target.userId === c.get("user").id) {
    throw new HTTPException(403, { message: "No puedes cambiar tu propio acceso ni quitarte de la empresa" });
  }
  if (target.isSuperAdmin && !c.get("isSuperAdmin")) {
    throw new HTTPException(403, { message: "Solo el súper administrador puede cambiar a otro súper administrador" });
  }
  if (isOwner(target.role) && !c.get("isSuperAdmin") && !isOwner(c.get("role"))) {
    throw new HTTPException(403, { message: "Solo el dueño puede cambiar al dueño" });
  }
  if (isAdminRole(target.role) && !actorIsAdmin(c)) {
    throw new HTTPException(403, { message: "Solo un administrador puede cambiar a otro administrador" });
  }
}

/** Traduce el acceso pedido a lo que se guarda en `member` (verificando que el rol sea de esta empresa). */
async function resolveAccess(c: Context<AppEnv>, value: z.infer<typeof access>) {
  if (value === "admin") {
    if (!actorIsAdmin(c)) throw new HTTPException(403, { message: "Solo un administrador puede dar acceso de administrador" });
    return { role: "admin", staffRoleId: null };
  }
  if (value === "member") return { role: "member", staffRoleId: null };
  // La llave foránea no ve RLS: se comprueba con el cliente de la empresa que el rol es suyo.
  const role = await c.get("db").staffRole.findUnique({ where: { id: value }, select: { id: true } });
  if (!role) throw new HTTPException(404, { message: "Ese rol no existe" });
  return { role: "member", staffRoleId: role.id };
}

/**
 * Quien no es administrador solo puede sumar como excepción permisos que él mismo tiene (así no reparte más poder del
 * que tiene). Quitar sí puede cualquiera con «usuarios.administrar».
 */
export function assertCanGrant(c: Context<AppEnv>, wanted: readonly Permission[]) {
  if (actorIsAdmin(c)) return;
  const own = c.get("permissions");
  const missing = wanted.filter((p) => !own.has(p));
  if (missing.length) {
    throw new HTTPException(403, { message: `No puedes dar permisos que tú no tienes (${missing.join(", ")})` });
  }
}

/** Las excepciones solo aplican a quien trabaja con un rol (o como cajero básico); a un administrador no. */
function exceptionData(c: Context<AppEnv>, role: string, value: z.infer<typeof exceptions> | undefined) {
  if (value === undefined) return {};
  if (isAdminRole(role) && (value.granted.length || value.revoked.length)) {
    throw new HTTPException(409, { message: "Un administrador ya tiene todos los permisos: no lleva excepciones" });
  }
  assertCanGrant(c, value.granted);
  return { grantedPermissions: value.granted, revokedPermissions: value.revoked };
}

async function setPassword(c: Context<AppEnv>, userId: string, plain: string) {
  const { prisma } = c.get("deps");
  const hash = await hashPassword(plain);
  const account = await prisma.account.findFirst({ where: { userId, providerId: "credential" }, select: { id: true } });
  if (account) await prisma.account.update({ where: { id: account.id }, data: { password: hash } });
  else await prisma.account.create({ data: { id: randomUUID(), accountId: userId, providerId: "credential", userId, password: hash } });
}

async function findTarget(c: Context<AppEnv>, userId: string) {
  const member = await c.get("deps").prisma.member.findUnique({
    where: { organizationId_userId: { organizationId: c.get("organizationId"), userId } },
    select: { id: true, role: true, user: { select: { isSuperAdmin: true } } },
  });
  // Un súper admin es invisible para los demás: para ellos, no existe.
  if (!member || (member.user.isSuperAdmin && !c.get("isSuperAdmin"))) {
    throw new HTTPException(404, { message: "Ese usuario no pertenece a la empresa" });
  }
  return { memberId: member.id, target: { userId, role: member.role, isSuperAdmin: member.user.isSuperAdmin } };
}

export const users = new Hono<AppEnv>()
  .use("*", requirePermission("usuarios.administrar"))
  .get("/", async (c) => {
    const { prisma } = c.get("deps");
    const organizationId = c.get("organizationId");
    const [members, roles, pins] = await Promise.all([
      prisma.member.findMany({
        where: { organizationId, ...(c.get("isSuperAdmin") ? {} : { user: { isSuperAdmin: false } }) },
        include: { user: { select: { id: true, name: true, email: true, isSuperAdmin: true } } },
        orderBy: { createdAt: "asc" },
      }),
      c.get("db").staffRole.findMany({ select: { id: true, name: true } }),
      c.get("db").cashierPin.findMany({ select: { userId: true } }),
    ]);
    const roleName = new Map(roles.map((r) => [r.id, r.name]));
    const withPin = new Set(pins.map((p) => p.userId));
    return c.json({
      data: members.map((m) => ({
        userId: m.userId,
        name: m.user.name,
        email: m.user.email,
        isSuperAdmin: m.user.isSuperAdmin,
        role: m.role,
        staffRole: m.staffRoleId ? { id: m.staffRoleId, name: roleName.get(m.staffRoleId) ?? "—" } : null,
        exceptions: { granted: m.grantedPermissions, revoked: m.revokedPermissions },
        hasPin: withPin.has(m.userId),
        createdAt: m.createdAt,
        self: m.userId === c.get("user").id,
      })),
    });
  })
  .post("/", zv("json", createBody), async (c) => {
    const body = c.req.valid("json");
    const { prisma } = c.get("deps");
    const organizationId = c.get("organizationId");
    const grant = await resolveAccess(c, body.access);
    const extra = exceptionData(c, grant.role, body.exceptions);

    const existing = await prisma.user.findUnique({
      where: { email: body.email },
      select: { id: true, isSuperAdmin: true, members: { where: { organizationId }, select: { id: true } } },
    });
    if (existing?.members.length) throw new HTTPException(409, { message: "Ya hay un usuario con ese correo" });
    if (existing?.isSuperAdmin) throw new HTTPException(409, { message: "Ese correo no se puede usar" });

    // Un correo que ya existía (alguien que se quitó antes) se vuelve a usar con la contraseña nueva.
    const userId = existing?.id ?? randomUUID();
    if (!existing) {
      await prisma.user.create({ data: { id: userId, name: body.name, email: body.email, emailVerified: true } });
    } else {
      await prisma.user.update({ where: { id: userId }, data: { name: body.name } });
    }
    await setPassword(c, userId, body.password);
    await prisma.member.create({ data: { id: randomUUID(), organizationId, userId, ...grant, ...extra } });
    await c.get("run")((tx) =>
      tx.auditLog.create({
        data: auditEntry(c, "user.create", "user", userId, {
          email: body.email,
          access: body.access,
          ...(body.exceptions ? { exceptions: body.exceptions } : {}),
        }),
      }),
    );
    return c.json({ data: { userId } }, 201);
  })
  .patch("/:userId", zv("param", userParam), zv("json", updateBody), async (c) => {
    const { userId } = c.req.valid("param");
    const body = c.req.valid("json");
    const { prisma } = c.get("deps");
    const { memberId, target } = await findTarget(c, userId);
    const self = userId === c.get("user").id;
    // Cambiar el nombre o la contraseña propios no es cambiar el acceso.
    const changesAccess = body.access !== undefined || body.exceptions !== undefined;
    if (!self || changesAccess) assertCanManage(c, target);

    if (changesAccess) {
      if (target.isSuperAdmin || isOwner(target.role)) {
        throw new HTTPException(409, { message: "El acceso del dueño y del súper administrador no se cambia" });
      }
      const grant = body.access !== undefined ? await resolveAccess(c, body.access) : null;
      // Al pasar a administrador, las excepciones se borran (no aplican).
      const extra =
        grant?.role === "admin" && body.exceptions === undefined
          ? { grantedPermissions: [], revokedPermissions: [] }
          : exceptionData(c, grant?.role ?? target.role, body.exceptions);
      await prisma.member.update({ where: { id: memberId }, data: { ...grant, ...extra } });
    }
    if (body.name !== undefined) await prisma.user.update({ where: { id: userId }, data: { name: body.name } });
    if (body.password !== undefined) {
      await setPassword(c, userId, body.password);
      // Con contraseña nueva, se cierran sus otras sesiones.
      if (!self) await prisma.session.deleteMany({ where: { userId } });
    }
    await c.get("run")((tx) =>
      tx.auditLog.create({
        data: auditEntry(c, "user.update", "user", userId, {
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.access !== undefined ? { access: body.access } : {}),
          ...(body.exceptions !== undefined ? { exceptions: body.exceptions } : {}),
          ...(body.password !== undefined ? { password: "cambiada" } : {}),
        }),
      }),
    );
    return c.body(null, 204);
  })
  .delete("/:userId", zv("param", userParam), async (c) => {
    const { userId } = c.req.valid("param");
    const { prisma } = c.get("deps");
    const { memberId, target } = await findTarget(c, userId);
    assertCanManage(c, target);
    if (isOwner(target.role) && !c.get("isSuperAdmin")) {
      throw new HTTPException(409, { message: "Al dueño no se le quita de la empresa" });
    }
    // Se quita el acceso y se cierran sus sesiones; la cuenta queda para que sus comprobantes sigan atribuidos.
    await prisma.member.delete({ where: { id: memberId } });
    await prisma.session.deleteMany({ where: { userId } });
    await c.get("run")(async (tx) => {
      await tx.cashierPin.deleteMany({ where: { userId } });
      await tx.auditLog.create({ data: auditEntry(c, "user.remove", "user", userId) });
    });
    return c.body(null, 204);
  });
