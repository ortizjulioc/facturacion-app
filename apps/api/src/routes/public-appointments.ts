import { Hono, type Context } from "hono";
import { getConnInfo } from "@hono/node-server/conninfo";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { ACTIVE_APPOINTMENT_STATUSES, type AppointmentStatus } from "@facturacion/core";
import { tenantTransaction } from "@facturacion/db";
import { cancelPendingNotices, loadSettings } from "../lib/appointments";
import { RateLimiter } from "../lib/rate-limit";
import { zv } from "../lib/validator";
import type { AppEnv } from "../types";

/**
 * Enlace de los avisos (`/cita/<token>` en el panel): sin sesión, la persona ve su cita y la confirma o la cancela.
 * El token (32 bytes al azar) es la única llave; se busca declarando app.system = 'appointment-link', que en Postgres
 * solo permite LEER citas, y todo cambio se hace después dentro de la empresa de la cita.
 */

const MINUTE = 60_000;
/** Lo que se puede cambiar desde el enlace: citas en pie y solicitudes por aprobar (estas solo se cancelan). */
const CHANGEABLE: readonly AppointmentStatus[] = [...ACTIVE_APPOINTMENT_STATUSES, "REQUESTED"];
const PER_MINUTE = 30;
const tokenParam = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{20,100}$/, "Enlace inválido") });

export function createPublicAppointments() {
  const limiter = new RateLimiter();

  const clientIp = (c: Context<AppEnv>): string => {
    if (c.get("deps").env.TRUST_PROXY === "true") {
      const forwarded = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
      if (forwarded) return forwarded;
    }
    try {
      return getConnInfo(c).remote.address ?? "desconocida";
    } catch {
      return "desconocida";
    }
  };

  /** La cita del token, o 404 (el mismo error si no existe o si el enlace está mal: no se distingue). */
  const find = async (c: Context<AppEnv>, token: string) => {
    const { prisma } = c.get("deps");
    const found = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.system', 'appointment-link', TRUE)`;
      return tx.appointment.findFirst({ where: { publicToken: token }, select: { id: true, organizationId: true } });
    });
    if (!found) throw new HTTPException(404, { message: "No encontramos esa cita. Revisa el enlace o contacta al negocio." });
    return found;
  };

  const view = (c: Context<AppEnv>, organizationId: string, id: string) =>
    tenantTransaction(c.get("deps").prisma, organizationId, async (tx) => {
      const [a, profile, org, settings] = await Promise.all([
        tx.appointment.findFirstOrThrow({
          where: { id },
          include: { service: { select: { name: true } }, staff: { select: { name: true } }, branch: { select: { name: true, address: true } } },
        }),
        tx.companyProfile.findFirst({ select: { tradeName: true, legalName: true, address: true, phone: true } }),
        tx.organization.findFirst({ where: { id: organizationId }, select: { name: true, slug: true, modules: true } }),
        loadSettings(tx),
      ]);
      return {
        businessName: profile?.tradeName || profile?.legalName || org?.name || "",
        businessPhone: profile?.phone ?? null,
        contactName: a.contactName,
        serviceName: a.service?.name ?? null,
        staffName: a.staff?.name ?? null,
        place: a.branch?.address || profile?.address || null,
        startsAt: a.startsAt,
        endsAt: a.endsAt,
        status: a.status,
        /** Se puede confirmar o cancelar (una solicitud, solo cancelar): sigue en pie y no ha empezado. */
        canChange: CHANGEABLE.includes(a.status as AppointmentStatus) && a.startsAt.getTime() > Date.now(),
        /** Slug del portal de reservas (para «Reservar otra cita»), o null si el portal está apagado. */
        bookingSlug: org?.modules.includes("citas") && settings.bookingEnabled ? org.slug : null,
      };
    });

  const change = (to: "CONFIRMED" | "CANCELLED") => async (c: Context<AppEnv>) => {
    const token = c.req.param("token") ?? "";
    if (!tokenParam.safeParse({ token }).success) throw new HTTPException(404, { message: "Enlace inválido" });
    const { id, organizationId } = await find(c, token);
    await tenantTransaction(c.get("deps").prisma, organizationId, async (tx) => {
      const a = await tx.appointment.findFirstOrThrow({ where: { id } });
      if (!CHANGEABLE.includes(a.status as AppointmentStatus) || a.startsAt.getTime() <= Date.now()) {
        throw new HTTPException(409, { message: "Esta cita ya no se puede cambiar desde el enlace. Contacta al negocio." });
      }
      if (to === "CONFIRMED" && a.status === "REQUESTED") {
        throw new HTTPException(409, { message: "Tu solicitud todavía espera la aprobación del negocio" });
      }
      if (a.status === to) return;
      await tx.appointment.update({
        where: { id },
        data: to === "CONFIRMED" ? { status: "CONFIRMED", confirmedAt: new Date() } : { status: "CANCELLED", cancelReason: "Cancelada por el cliente desde el enlace" },
      });
      // Quien cancela ya lo sabe: no se le manda aviso de cancelación, solo se anulan los recordatorios.
      if (to === "CANCELLED") await cancelPendingNotices(tx, id, "El cliente canceló desde el enlace");
      await tx.auditLog.create({
        data: {
          organizationId,
          actorUserId: null,
          action: `appointment.link.${to === "CONFIRMED" ? "confirm" : "cancel"}`,
          entity: "appointment",
          entityId: id,
        },
      });
    });
    return c.json({ data: await view(c, organizationId, id) });
  };

  return new Hono<AppEnv>()
    .use("*", async (c, next) => {
      const hit = limiter.hit(`cita:${clientIp(c)}`, PER_MINUTE, MINUTE);
      if (!hit.allowed) return c.json({ error: "Demasiados pedidos: intenta de nuevo en un momento" }, 429, { "retry-after": String(hit.retryAfterSeconds) });
      await next();
    })
    .get("/:token", zv("param", tokenParam), async (c) => {
      const { id, organizationId } = await find(c, c.req.valid("param").token);
      return c.json({ data: await view(c, organizationId, id) });
    })
    .post("/:token/confirm", change("CONFIRMED"))
    .post("/:token/cancel", change("CANCELLED"));
}
