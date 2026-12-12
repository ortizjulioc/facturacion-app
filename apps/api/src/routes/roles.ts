import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { PERMISSIONS } from "@facturacion/core";
import { auditEntry } from "../lib/audit";
import { uuidParam } from "../lib/schemas";
import { zv } from "../lib/validator";
import { requirePermission } from "../middleware/tenant";
import { assertCanGrant } from "./users";
import type { AppEnv } from "../types";

/** Roles de trabajo: un nombre y los permisos que da (ver PERMISSIONS en @facturacion/core). */

const roleBody = z.object({
  name: z.string().trim().min(1, "Ponle un nombre al rol").max(60),
  permissions: z.array(z.enum(PERMISSIONS)).max(PERMISSIONS.length).transform((p) => [...new Set(p)]),
});

export const roles = new Hono<AppEnv>()
  .use("*", requirePermission("usuarios.administrar"))
  .get("/", async (c) => {
    const { prisma } = c.get("deps");
    const [rows, counts] = await Promise.all([
      c.get("db").staffRole.findMany({ orderBy: { name: "asc" } }),
      prisma.member.groupBy({
        by: ["staffRoleId"],
        where: { organizationId: c.get("organizationId"), staffRoleId: { not: null } },
        _count: { _all: true },
      }),
    ]);
    const used = new Map(counts.map((r) => [r.staffRoleId, r._count._all]));
    return c.json({
      data: rows.map((r) => ({
        id: r.id,
        name: r.name,
        permissions: r.permissions,
        members: used.get(r.id) ?? 0,
        updatedAt: r.updatedAt,
      })),
    });
  })
  .post("/", zv("json", roleBody), async (c) => {
    const body = c.req.valid("json");
    const organizationId = c.get("organizationId");
    assertCanGrant(c, body.permissions);
    const role = await c.get("run")(async (tx) => {
      const created = await tx.staffRole.create({ data: { organizationId, ...body } });
      await tx.auditLog.create({ data: auditEntry(c, "role.create", "staff_role", created.id, body) });
      return created;
    });
    return c.json({ data: { id: role.id } }, 201);
  })
  .put("/:id", zv("param", uuidParam), zv("json", roleBody), async (c) => {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    await c.get("run")(async (tx) => {
      const current = await tx.staffRole.findUnique({ where: { id }, select: { permissions: true } });
      if (!current) throw new HTTPException(404, { message: "Ese rol no existe" });
      // Solo cuenta lo que se agrega: el rol puede conservar permisos que quien lo edita no tiene.
      assertCanGrant(c, body.permissions.filter((p) => !current.permissions.includes(p)));
      await tx.staffRole.update({ where: { id }, data: body });
      await tx.auditLog.create({ data: auditEntry(c, "role.update", "staff_role", id, body) });
    });
    return c.body(null, 204);
  })
  .delete("/:id", zv("param", uuidParam), async (c) => {
    const { id } = c.req.valid("param");
    const inUse = await c.get("deps").prisma.member.count({
      where: { organizationId: c.get("organizationId"), staffRoleId: id },
    });
    if (inUse > 0) {
      throw new HTTPException(409, {
        message: `Ese rol lo tienen ${inUse} usuario(s): cámbiales el rol antes de borrarlo`,
      });
    }
    await c.get("run")(async (tx) => {
      await tx.staffRole.delete({ where: { id } });
      await tx.auditLog.create({ data: auditEntry(c, "role.delete", "staff_role", id) });
    });
    return c.body(null, 204);
  });
