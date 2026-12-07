import { Hono } from "hono";
import { z } from "zod";
import { MODULES } from "@facturacion/core";
import { auditEntry } from "../lib/audit";
import { zv } from "../lib/validator";
import { requireSuperAdmin } from "../middleware/tenant";
import type { AppEnv } from "../types";

/** Módulos de la instancia: cualquiera los consulta, solo el súper admin los enciende o apaga. */
export const instance = new Hono<AppEnv>()
  .get("/modules", (c) => c.json({ data: { modules: c.get("modules") } }))
  .put(
    "/modules",
    requireSuperAdmin,
    zv("json", z.object({ modules: z.array(z.enum(MODULES)).transform((m) => MODULES.filter((k) => m.includes(k))) })),
    async (c) => {
      const { modules } = c.req.valid("json");
      const organizationId = c.get("organizationId");
      await c.get("deps").prisma.organization.update({ where: { id: organizationId }, data: { modules } });
      await c.get("run")((tx) =>
        tx.auditLog.create({ data: auditEntry(c, "instance.modules", "organization", organizationId, { modules }) }),
      );
      return c.json({ data: { modules } });
    },
  );
