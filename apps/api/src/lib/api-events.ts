import { createHmac } from "node:crypto";
import { tenantTransaction } from "@facturacion/db";
import type { FiscalDeps } from "./fiscal";

/**
 * Avisos (webhooks) de la API de emisión: cuando la DGII responde por un comprobante emitido por la API, se le avisa al
 * sistema del cliente con un POST JSON a la dirección que configuró. Cada aviso va firmado: cabecera
 * `X-Firma: sha256=<HMAC-SHA256 del cuerpo con su secreto>`. Si su servidor no responde 2xx, se reintenta con espera.
 */

/** Esperas (segundos) entre reintentos de un aviso; la última se repite. */
export const EVENT_BACKOFF_SECONDS = [60, 300, 1_800, 3_600];
export const MAX_EVENT_ATTEMPTS = 20;
const LOCK_SECONDS = 60;

const later = (now: Date, seconds: number) => new Date(now.getTime() + seconds * 1000);
const iso = (d: Date) => d.toISOString();

/** Firma de un aviso: lo que el sistema del cliente debe comprobar con su secreto. */
export const signEvent = (secret: string, body: string) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

async function deliverEvent(deps: FiscalDeps, organizationId: string, id: string, now: Date) {
  const { event, hook } = await tenantTransaction(deps.prisma, organizationId, async (tx) => ({
    event: await tx.apiEvent.findFirst({ where: { id } }),
    hook: await tx.apiWebhook.findFirst({ where: { active: true } }),
  }));
  if (!event || event.state !== "PENDING") return;
  const save = (data: Parameters<typeof deps.prisma.apiEvent.update>[0]["data"]) =>
    tenantTransaction(deps.prisma, organizationId, (tx) => tx.apiEvent.update({ where: { id }, data: { ...data, lockedUntil: null } }));
  const attempts = event.attempts + 1;
  if (!hook) return save({ state: "FAILED", attempts, lastError: "No hay un webhook activo" });

  const body = JSON.stringify({ id: event.id, ...(event.payload as object), fecha: event.createdAt });
  let error: string | null = null;
  try {
    const doFetch = deps.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init));
    const res = await doFetch(hook.url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-evento": event.type, "x-firma": signEvent(hook.secret, body) },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) error = `El servidor respondió ${res.status}`;
  } catch {
    error = "No se pudo conectar con el webhook";
  }
  if (!error) return save({ state: "DELIVERED", attempts, lastError: null, deliveredAt: now });
  if (attempts >= MAX_EVENT_ATTEMPTS) return save({ state: "FAILED", attempts, lastError: error });
  return save({ attempts, lastError: error, nextAttemptAt: later(now, EVENT_BACKOFF_SECONDS[Math.min(attempts - 1, EVENT_BACKOFF_SECONDS.length - 1)]!) });
}

/** Entrega los avisos que ya tocan (todas las empresas): lo llama el trabajador del servidor. Nunca lanza. */
export async function processApiEvents(deps: FiscalDeps, now: Date = new Date(), limit = 20, organizationId?: string): Promise<number> {
  const until = later(now, LOCK_SECONDS);
  const rows = await deps.prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.system', 'fiscal-worker', TRUE)`;
    return tx.$queryRaw<{ id: string; organizationId: string }[]>`
      UPDATE "api_event" SET "lockedUntil" = ${iso(until)}::timestamp
      WHERE "id" IN (
        SELECT "id" FROM "api_event"
        WHERE "state" = 'PENDING'::"ApiEventState"
          AND "nextAttemptAt" <= ${iso(now)}::timestamp
          AND ("lockedUntil" IS NULL OR "lockedUntil" < ${iso(now)}::timestamp)
          AND (${organizationId ?? null}::text IS NULL OR "organizationId" = ${organizationId ?? null}::text)
        ORDER BY "createdAt"
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING "id", "organizationId"`;
  });
  for (const r of rows) {
    await deliverEvent(deps, r.organizationId, r.id, now).catch((err) => deps.logger.error({ err, eventId: r.id }, "fallo entregando un aviso de la API"));
  }
  return rows.length;
}
