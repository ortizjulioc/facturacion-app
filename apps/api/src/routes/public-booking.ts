import { Hono, type Context } from "hono";
import { getConnInfo } from "@hono/node-server/conninfo";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import {
  BLOCKING_APPOINTMENT_STATUSES,
  availableSlots,
  fromCents,
  isIsoDate,
  normalizePhone,
  openBookingDays,
  pickStaff,
  rdDate,
  rdInstant,
  type BookingRules,
  type BusyInterval,
} from "@facturacion/core";
import { tenantTransaction } from "@facturacion/db";
import {
  loadSettings,
  newPublicToken,
  scheduleBookingAlert,
  scheduleNotices,
  scheduleRequestReceived,
  type AgendaSettings,
} from "../lib/appointments";
import { RateLimiter } from "../lib/rate-limit";
import { zv } from "../lib/validator";
import type { AppEnv, TenantTx } from "../types";

/**
 * Portal de reservas (`/reservar/<slug>` en la web): sin sesión, un cliente ve los servicios, elige quién lo atiende,
 * un día y una hora libre, y deja sus datos. Según los ajustes, la cita queda agendada al momento o como solicitud que
 * la empresa aprueba desde la agenda. Se apaga desde los ajustes de la agenda o con el módulo `citas`.
 *
 * La empresa se busca por su slug en `organization` (sin RLS); todo lo demás se lee y se escribe dentro de su empresa.
 */

const MINUTE = 60_000;
const READS_PER_MINUTE = 60;
/** Reservas por IP y negocio cada 10 minutos. */
const BOOKINGS_PER_WINDOW = 10;
/** Reservas futuras (o solicitudes) que puede tener a la vez un mismo teléfono desde el portal. */
const MAX_OPEN_PER_PHONE = 3;

const slugParam = z.object({ slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,80}$/, "Enlace inválido") });

const NOT_AVAILABLE = "Las reservas en línea no están disponibles para este negocio";

type Org = { id: string; name: string };

const rulesOf = (s: AgendaSettings): BookingRules => ({
  weeklyHours: s.weeklyHours,
  closedDates: s.closedDates,
  slotMinutes: s.bookingSlotMinutes,
  minNoticeMinutes: s.bookingMinNoticeMinutes,
  maxDays: s.bookingMaxDays,
});

/** Quiénes pueden atender un servicio en el portal; null = agenda de un solo recurso (nadie configurado). */
function candidatesFor(service: { staffUserIds: string[] }, bookable: string[]): string[] | null {
  if (bookable.length === 0) return null;
  if (service.staffUserIds.length === 0) return bookable;
  return bookable.filter((id) => service.staffUserIds.includes(id));
}

const bookingBody = z.object({
  serviceId: z.uuid("Elige un servicio"),
  /** null o ausente = cualquiera. */
  staffUserId: z.string().trim().min(1).max(100).nullish(),
  startsAt: z.iso.datetime({ offset: true, message: "Hora inválida" }),
  name: z.string().trim().min(2, "Escribe tu nombre").max(120),
  /** Opcional: sin él no hay avisos por WhatsApp (la persona conserva el enlace de su cita). */
  phone: z
    .string()
    .trim()
    .max(30)
    .nullish()
    .transform((v, ctx) => {
      if (!v) return null;
      const n = normalizePhone(v);
      if (!n) {
        ctx.addIssue({ code: "custom", message: "Teléfono inválido: escribe los 10 dígitos (809…)" });
        return z.NEVER;
      }
      return n;
    }),
  email: z
    .string()
    .trim()
    .max(200)
    .nullish()
    .transform((v) => (v ? v.toLowerCase() : null))
    .pipe(z.email("Correo inválido").nullable()),
  notes: z.string().trim().max(500).nullish(),
  /** Trampa para robots: un campo oculto que una persona deja vacío. */
  website: z.string().max(200).optional(),
});

export function createPublicBooking() {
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

  const limit = (c: Context<AppEnv>, key: string, max: number, windowMs: number) => {
    const hit = limiter.hit(`${key}:${clientIp(c)}`, max, windowMs);
    if (!hit.allowed) {
      c.header("retry-after", String(hit.retryAfterSeconds));
      throw new HTTPException(429, { message: "Demasiados pedidos: intenta de nuevo en un momento" });
    }
  };

  /** La empresa del slug con el portal encendido (y el módulo de citas), o 404. */
  const findOrg = async (c: Context<AppEnv>, slug: string): Promise<{ org: Org; settings: AgendaSettings }> => {
    const { prisma } = c.get("deps");
    const org = await prisma.organization.findUnique({ where: { slug }, select: { id: true, name: true, modules: true } });
    if (!org || !org.modules.includes("citas")) throw new HTTPException(404, { message: NOT_AVAILABLE });
    const settings = await tenantTransaction(prisma, org.id, (tx) => loadSettings(tx));
    if (!settings.bookingEnabled) throw new HTTPException(404, { message: NOT_AVAILABLE });
    return { org: { id: org.id, name: org.name }, settings };
  };

  /** Miembros de la empresa que reciben reservas (los de los ajustes que sigan en la empresa), con su nombre. */
  const bookableStaff = async (c: Context<AppEnv>, orgId: string, settings: AgendaSettings) => {
    if (settings.bookingStaffIds.length === 0) return [];
    const members = await c.get("deps").prisma.member.findMany({
      where: { organizationId: orgId, userId: { in: settings.bookingStaffIds } },
      select: { user: { select: { id: true, name: true, email: true } } },
    });
    const byId = new Map(members.map((m) => [m.user.id, m.user.name || m.user.email.split("@")[0]!]));
    return settings.bookingStaffIds.filter((id) => byId.has(id)).map((id) => ({ id, name: byId.get(id)! }));
  };

  const busyOn = async (tx: TenantTx, date: string): Promise<BusyInterval[]> =>
    tx.appointment.findMany({
      where: {
        status: { in: [...BLOCKING_APPOINTMENT_STATUSES] },
        startsAt: { lt: rdInstant(date, 1440) },
        endsAt: { gt: rdInstant(date, 0) },
      },
      select: { staffUserId: true, startsAt: true, endsAt: true },
    });

  const loadService = async (tx: TenantTx, id: string) => {
    const service = await tx.appointmentService.findFirst({ where: { id, active: true, bookable: true } });
    if (!service) throw new HTTPException(422, { message: "Ese servicio no se puede reservar en línea" });
    return service;
  };

  return (
    new Hono<AppEnv>()
      /** Instancias de un solo negocio: `/reservar` sin slug lleva al único portal encendido. */
      .get("/", async (c) => {
        limit(c, "reservas-lectura", READS_PER_MINUTE, MINUTE);
        const { prisma } = c.get("deps");
        const orgs = await prisma.organization.findMany({ where: { modules: { has: "citas" } }, select: { id: true, slug: true }, take: 50 });
        const open: string[] = [];
        for (const o of orgs) {
          const s = await tenantTransaction(prisma, o.id, (tx) => loadSettings(tx));
          if (s.bookingEnabled) open.push(o.slug);
        }
        if (open.length !== 1) throw new HTTPException(404, { message: "Usa el enlace de reservas que te compartió el negocio" });
        return c.json({ data: { slug: open[0]! } });
      })
      .get("/:slug", zv("param", slugParam), async (c) => {
        limit(c, "reservas-lectura", READS_PER_MINUTE, MINUTE);
        const { org, settings } = await findOrg(c, c.req.valid("param").slug);
        const staff = await bookableStaff(c, org.id, settings);
        const staffIds = staff.map((s) => s.id);
        const { profile, services } = await tenantTransaction(c.get("deps").prisma, org.id, async (tx) => ({
          profile: await tx.companyProfile.findFirst({ select: { tradeName: true, legalName: true, address: true, phone: true } }),
          services: await tx.appointmentService.findMany({ where: { active: true, bookable: true }, orderBy: { name: "asc" } }),
        }));
        return c.json({
          data: {
            businessName: profile?.tradeName || profile?.legalName || org.name,
            businessPhone: profile?.phone ?? null,
            address: profile?.address ?? null,
            message: settings.bookingMessage,
            requiresApproval: settings.bookingRequiresApproval,
            weeklyHours: settings.weeklyHours,
            days: openBookingDays(rulesOf(settings), new Date()),
            staff,
            services: services
              .map((s) => ({
                id: s.id,
                name: s.name,
                description: s.description,
                durationMinutes: s.durationMinutes,
                price: s.price === null ? null : fromCents(s.price),
                color: s.color,
                /** Quiénes lo atienden (vacío en una agenda sin personas). */
                staffIds: candidatesFor(s, staffIds) ?? [],
              }))
              // Un servicio que nadie de los que reciben reservas atiende no se ofrece.
              .filter((s) => staffIds.length === 0 || s.staffIds.length > 0),
          },
        });
      })
      .get(
        "/:slug/horas",
        zv("param", slugParam),
        zv(
          "query",
          z.object({
            date: z.string().refine(isIsoDate, "Fecha inválida"),
            serviceId: z.uuid(),
            staffUserId: z.string().trim().min(1).max(100).optional(),
          }),
        ),
        async (c) => {
          limit(c, "reservas-lectura", READS_PER_MINUTE, MINUTE);
          const { org, settings } = await findOrg(c, c.req.valid("param").slug);
          const { date, serviceId, staffUserId } = c.req.valid("query");
          const staffIds = (await bookableStaff(c, org.id, settings)).map((s) => s.id);
          const slots = await tenantTransaction(c.get("deps").prisma, org.id, async (tx) => {
            const service = await loadService(tx, serviceId);
            let candidates = candidatesFor(service, staffIds);
            if (staffUserId && candidates) candidates = candidates.filter((id) => id === staffUserId);
            return availableSlots({
              date,
              durationMinutes: service.durationMinutes,
              rules: rulesOf(settings),
              staffIds: candidates,
              busy: await busyOn(tx, date),
              now: new Date(),
            });
          });
          return c.json({ data: slots.map((s) => ({ startsAt: s.startsAt, endsAt: s.endsAt, staffIds: s.staffIds })) });
        },
      )
      .post("/:slug", zv("param", slugParam), zv("json", bookingBody), async (c) => {
        limit(c, `reservas-envio:${c.req.valid("param").slug}`, BOOKINGS_PER_WINDOW, 10 * MINUTE);
        const input = c.req.valid("json");
        // Un robot llenó el campo oculto: se responde como si nada, sin guardar.
        if (input.website) throw new HTTPException(422, { message: "No pudimos procesar la reserva" });
        const { org, settings } = await findOrg(c, c.req.valid("param").slug);
        const staffIds = (await bookableStaff(c, org.id, settings)).map((s) => s.id);
        const startsAt = new Date(input.startsAt);
        const date = rdDate(startsAt);
        const now = new Date();

        const created = await tenantTransaction(c.get("deps").prisma, org.id, async (tx) => {
          // Una reserva a la vez por empresa: dos personas que piden la misma hora no pueden quedarse ambas con ella.
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`booking:${org.id}`}))`;
          const service = await loadService(tx, input.serviceId);
          let candidates = candidatesFor(service, staffIds);
          if (input.staffUserId && candidates) {
            if (!candidates.includes(input.staffUserId)) throw new HTTPException(422, { message: "Esa persona no atiende ese servicio en línea" });
            candidates = [input.staffUserId];
          }
          const busy = await busyOn(tx, date);
          const slot = availableSlots({ date, durationMinutes: service.durationMinutes, rules: rulesOf(settings), staffIds: candidates, busy, now }).find(
            (s) => s.startsAt.getTime() === startsAt.getTime(),
          );
          if (!slot) throw new HTTPException(409, { message: "Esa hora ya no está disponible. Elige otra." });

          // Sin teléfono no hay a quién contarle las pendientes: queda el límite de envíos por dirección.
          const open = input.phone
            ? await tx.appointment.count({
                where: { contactPhone: input.phone, bookedOnline: true, status: { in: [...BLOCKING_APPOINTMENT_STATUSES] }, startsAt: { gt: now } },
              })
            : 0;
          if (open >= MAX_OPEN_PER_PHONE) {
            throw new HTTPException(409, {
              message: `Ya tienes ${open} citas o solicitudes pendientes con este teléfono. Si necesitas otra, comunícate con el negocio.`,
            });
          }

          // Si el cliente ya está registrado (mismo teléfono), la cita queda ligada a su ficha.
          const phone = input.phone;
          const customers = phone
            ? await tx.customer.findMany({ where: { phone: { contains: phone.slice(-4) } }, select: { id: true, phone: true }, take: 200 })
            : [];
          const customer = customers.find((cu) => cu.phone && normalizePhone(cu.phone) === phone);

          const status = settings.bookingRequiresApproval ? "REQUESTED" : "SCHEDULED";
          const appt = await tx.appointment.create({
            data: {
              organizationId: org.id,
              serviceId: service.id,
              staffUserId: candidates === null ? null : pickStaff(slot.staffIds, busy, date),
              customerId: customer?.id ?? null,
              contactName: input.name,
              contactPhone: input.phone,
              contactEmail: input.email,
              startsAt: slot.startsAt,
              endsAt: slot.endsAt,
              status,
              notes: input.notes || null,
              bookedOnline: true,
              publicToken: newPublicToken(),
            },
          });
          if (status === "REQUESTED") await scheduleRequestReceived(tx, org.id, appt, settings, now);
          else await scheduleNotices(tx, org.id, appt, settings, "CONFIRMATION", now);
          await scheduleBookingAlert(tx, org.id, appt.id, settings, now);
          await tx.auditLog.create({
            data: {
              organizationId: org.id,
              actorUserId: null,
              action: status === "REQUESTED" ? "appointment.portal.request" : "appointment.portal.book",
              entity: "appointment",
              entityId: appt.id,
              data: { startsAt: appt.startsAt.toISOString(), contact: appt.contactName },
            },
          });
          return appt;
        });
        return c.json({ data: { token: created.publicToken, status: created.status } }, 201);
      })
  );
}
