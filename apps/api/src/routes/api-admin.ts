import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { fromCents } from "@facturacion/core";
import { auditEntry } from "../lib/audit";
import { newApiKey } from "../lib/api-keys";
import { uuidParam } from "../lib/schemas";
import { zv } from "../lib/validator";
import { requirePermission } from "../middleware/tenant";
import type { AppEnv } from "../types";

/** Administración de la API de emisión desde el panel (con sesión): llaves, webhook y lo emitido por la API. */
export const apiAdmin = new Hono<AppEnv>()
  .use(requirePermission("api.administrar"))
  .get("/keys", async (c) => {
    const keys = await c.get("db").apiKey.findMany({ orderBy: { createdAt: "desc" }, select: { id: true, name: true, prefix: true, lastUsedAt: true, revokedAt: true, createdAt: true } });
    return c.json({ data: keys });
  })
  // Crea una llave. La llave completa se devuelve UNA sola vez: después solo queda su prefijo.
  .post("/keys", zv("json", z.object({ name: z.string().trim().min(1, "Ponle un nombre a la llave").max(80) })), async (c) => {
    const { name } = c.req.valid("json");
    const organizationId = c.get("organizationId");
    const created = await c.get("run")(async (tx) => {
      const profile = await tx.companyProfile.findFirst({ select: { environment: true } });
      const k = newApiKey(profile?.environment === "PROD");
      const row = await tx.apiKey.create({ data: { organizationId, name, prefix: k.prefix, hash: k.hash, createdById: c.get("user").id } });
      await tx.auditLog.create({ data: auditEntry(c, "api.key_create", "api_key", row.id, { name, prefix: k.prefix }) });
      return { id: row.id, name, prefix: k.prefix, key: k.key, createdAt: row.createdAt };
    });
    return c.json({ data: created }, 201);
  })
  .delete("/keys/:id", zv("param", uuidParam), async (c) => {
    const { id } = c.req.valid("param");
    await c.get("run")(async (tx) => {
      const { count } = await tx.apiKey.updateMany({ where: { id, revokedAt: null }, data: { revokedAt: new Date() } });
      if (!count) throw new HTTPException(404, { message: "La llave no existe o ya está revocada" });
      await tx.auditLog.create({ data: auditEntry(c, "api.key_revoke", "api_key", id) });
    });
    return c.body(null, 204);
  })
  .get("/webhook", async (c) => {
    const hook = await c.get("db").apiWebhook.findFirst();
    return c.json({ data: hook ? { url: hook.url, active: hook.active, secret: hook.secret } : null });
  })
  // Guarda la dirección del webhook. El secreto se genera la primera vez (o con rotateSecret).
  .put(
    "/webhook",
    zv("json", z.object({ url: z.url("Dirección inválida").refine((u) => u.startsWith("https://") || u.startsWith("http://localhost"), "El webhook debe ser https"), active: z.boolean().default(true), rotateSecret: z.boolean().default(false) })),
    async (c) => {
      const { url, active, rotateSecret } = c.req.valid("json");
      const organizationId = c.get("organizationId");
      const hook = await c.get("run")(async (tx) => {
        const current = await tx.apiWebhook.findFirst();
        const secret = !current || rotateSecret ? `whsec_${randomBytes(24).toString("base64url")}` : current.secret;
        const saved = current
          ? await tx.apiWebhook.update({ where: { id: current.id }, data: { url, active, secret } })
          : await tx.apiWebhook.create({ data: { organizationId, url, active, secret } });
        await tx.auditLog.create({ data: auditEntry(c, "api.webhook_update", "api_webhook", saved.id, { url, active, rotated: rotateSecret }) });
        return saved;
      });
      return c.json({ data: { url: hook.url, active: hook.active, secret: hook.secret } });
    },
  )
  // Lo emitido por la API (para verlo desde el panel).
  .get("/documents", async (c) => {
    const rows = await c.get("db").apiDocument.findMany({ orderBy: { createdAt: "desc" }, take: 100, include: { fiscalSubmission: true } });
    return c.json({
      data: rows.map((d) => ({
        id: d.id,
        type: d.type,
        encf: d.encf,
        status: d.status,
        total: fromCents(d.total),
        buyerRnc: d.buyerRnc,
        createdAt: d.createdAt,
        dgiiStatus: d.fiscalSubmission?.dgiiStatus ?? null,
        error: d.fiscalSubmission?.lastError ?? null,
      })),
    });
  });
