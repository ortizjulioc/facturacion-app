import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import { tenantTransaction, withTenant } from "@facturacion/db";
import { hashApiKey } from "../lib/api-keys";
import { RateLimiter } from "../lib/rate-limit";
import type { AppEnv } from "../types";

const limiter = new RateLimiter();
const MINUTE = 60_000;

/**
 * Autentica la API de emisión con una llave (`Authorization: Bearer fe_…` o `X-Api-Key: fe_…`): la busca por su
 * resumen sin conocer la empresa (política `api_auth_lookup`), rechaza las revocadas, limita el uso por llave y entrega
 * `c.var.db`/`c.var.run` atados a la empresa dueña, como el resto de la API.
 */
export const requireApiKey = createMiddleware<AppEnv>(async (c, next) => {
  const { prisma, env } = c.get("deps");
  const header = c.req.header("authorization") ?? "";
  const key = (header.toLowerCase().startsWith("bearer ") ? header.slice(7) : c.req.header("x-api-key") ?? "").trim();
  if (!/^fe_(test|live)_[A-Za-z0-9_-]{20,}$/.test(key)) {
    throw new HTTPException(401, { message: "Falta la llave de la API (Authorization: Bearer fe_…)" });
  }
  const hash = hashApiKey(key);
  const row = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.system', 'api-auth', TRUE)`;
    return tx.apiKey.findUnique({ where: { hash }, select: { id: true, organizationId: true, revokedAt: true, lastUsedAt: true } });
  });
  if (!row || row.revokedAt) throw new HTTPException(401, { message: "Llave de la API inválida o revocada" });

  const hit = limiter.hit(`key:${row.id}`, env.ECF_API_RATE_LIMIT_PER_MINUTE, MINUTE);
  if (!hit.allowed) {
    c.header("Retry-After", String(hit.retryAfterSeconds));
    throw new HTTPException(429, { message: "Demasiadas peticiones con esta llave: espera un momento" });
  }

  const organizationId = row.organizationId;
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { modules: true } });
  if (!org?.modules.includes("api")) {
    throw new HTTPException(403, { message: "La API de emisión no está activa para esta empresa" });
  }
  c.set("organizationId", organizationId);
  c.set("role", "api");
  c.set("isSuperAdmin", false);
  c.set("permissions", new Set());
  c.set("modules", org.modules);
  c.set("apiKeyId", row.id);
  c.set("db", withTenant(prisma, organizationId));
  c.set("run", (fn) => tenantTransaction(prisma, organizationId, fn));
  // Se anota el último uso como mucho una vez por minuto (no una escritura por petición).
  if (!row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() > MINUTE) {
    await tenantTransaction(prisma, organizationId, (tx) => tx.apiKey.update({ where: { id: row.id }, data: { lastUsedAt: new Date() } }));
  }
  await next();
});
