import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import {
  ACTIVE_APPOINTMENT_STATUSES,
  BLOCKING_APPOINTMENT_STATUSES,
  BOOKING_MAX_DAYS_LIMIT,
  BOOKING_SLOT_OPTIONS,
  MAX_REMINDER_OFFSETS,
  REMINDER_OFFSET_MAX,
  REMINDER_OFFSET_MIN,
  cleanReminderOffsets,
  cleanWeeklyHours,
  formatTime,
  isIsoDate,
  fromCents,
  normalizePhone,
  toCents,
  type AppointmentStatus,
} from "@facturacion/core";
import type { Prisma } from "@facturacion/db";
import {
  cancelPendingNotices,
  loadSettings,
  newPublicToken,
  notifierOf,
  remindNow,
  scheduleCancellation,
  scheduleNotices,
} from "../lib/appointments";
import { auditEntry } from "../lib/audit";
import { NoticeError } from "../lib/notify";
import { money, optionalText, uuidParam } from "../lib/schemas";
import { zv } from "../lib/validator";
import { hasPermission, requirePermission } from "../middleware/tenant";
import type { AppEnv, TenantTx } from "../types";

/**
 * Agenda: citas (`/v1/appointments`) y su configuración (`/v1/agenda`: servicios, ajustes de recordatorios y estado de
 * los canales). Los avisos por correo y WhatsApp los programa `lib/appointments.ts` y los envía el trabajador.
 */

const MINUTE = 60_000;
/** Rango máximo de una consulta de la agenda (una vista de mes con margen). */
const MAX_RANGE_DAYS = 62;

const STATUSES = ["REQUESTED", "SCHEDULED", "CONFIRMED", "COMPLETED", "CANCELLED", "NO_SHOW"] as const;
/** A los que el panel puede pasar una cita (REQUESTED solo lo pone el portal). */
const SETTABLE_STATUSES = ["SCHEDULED", "CONFIRMED", "COMPLETED", "CANCELLED", "NO_SHOW"] as const;
const isActive = (s: string) => ACTIVE_APPOINTMENT_STATUSES.includes(s as AppointmentStatus);

/** Ver la agenda (lo traen consigo los demás permisos de citas). */
const canSee = requirePermission("citas.ver");
/** Agendar, mover, cambiar el estado de una cita y mandar recordatorios. */
const canUse = requirePermission("citas.usar");
const canAdmin = requirePermission("citas.administrar");

const dateTime = z.iso.datetime({ offset: true, message: "Fecha y hora inválidas" });
const phoneField = z
  .string()
  .trim()
  .max(30)
  .nullish()
  .transform((v, ctx) => {
    if (!v) return null;
    const n = normalizePhone(v);
    if (!n) {
      ctx.addIssue({ code: "custom", message: "Teléfono inválido: escribe los 10 dígitos (809…) o el código de país" });
      return z.NEVER;
    }
    return n;
  });
const emailField = z
  .string()
  .trim()
  .max(200)
  .nullish()
  .transform((v) => (v ? v.toLowerCase() : null))
  .pipe(z.email("Correo inválido").nullable());

const appointmentFields = z.object({
  startsAt: dateTime,
  durationMinutes: z.number().int().min(5).max(1440).optional(),
  serviceId: z.uuid().nullish(),
  staffUserId: z.string().trim().min(1).max(100).nullish(),
  branchId: z.uuid().nullish(),
  customerId: z.uuid().nullish(),
  contactName: z.string().trim().max(200).nullish(),
  // `.optional()` por fuera: si el campo no viene, queda sin tocar (la transformación convertiría la ausencia en null).
  contactPhone: phoneField.optional(),
  contactEmail: emailField.optional(),
  notes: optionalText(1000).optional(),
  remindByEmail: z.boolean().optional(),
  remindByWhatsapp: z.boolean().optional(),
  /** Agendar aunque quien atiende ya tenga otra cita a esa hora. */
  allowOverlap: z.boolean().optional(),
});
const createAppointment = appointmentFields;
const updateAppointment = appointmentFields.partial();

const listQuery = z.object({
  from: dateTime,
  to: dateTime,
  staffUserId: z.string().trim().min(1).optional(),
  status: z.enum(STATUSES).optional(),
  q: z.string().trim().max(100).optional(),
});

const appointmentInclude = {
  service: { select: { id: true, name: true, color: true, durationMinutes: true } },
  staff: { select: { id: true, name: true } },
  customer: { select: { id: true, name: true } },
  branch: { select: { id: true, name: true } },
} satisfies Prisma.AppointmentInclude;

type AppointmentRow = Prisma.AppointmentGetPayload<{ include: typeof appointmentInclude }>;

/** El token del enlace público no sale en los listados: solo quien ve el detalle puede copiar el enlace. */
const serialize = ({ publicToken: _token, ...a }: AppointmentRow) => a;

/** Miembros de la empresa que pueden atender citas (el súper admin solo lo ve él mismo). */
async function staffOf(c: Context<AppEnv>) {
  const members = await c.get("deps").prisma.member.findMany({
    where: { organizationId: c.get("organizationId") },
    select: { user: { select: { id: true, name: true, email: true, isSuperAdmin: true } } },
    orderBy: { createdAt: "asc" },
  });
  return members
    .map((m) => m.user)
    .filter((u) => !u.isSuperAdmin || c.get("isSuperAdmin"))
    .map((u) => ({ id: u.id, name: u.name || u.email }));
}

type Resolved = {
  startsAt: Date;
  endsAt: Date;
  serviceId: string | null;
  staffUserId: string | null;
  branchId: string | null;
  customerId: string | null;
  contactName: string;
  contactPhone: string | null;
  contactEmail: string | null;
};

/** Completa y valida lo que se va a guardar (cliente, servicio, sucursal, quien atiende y que no choque). */
async function resolveAppointment(
  c: Context<AppEnv>,
  tx: TenantTx,
  input: z.infer<typeof updateAppointment>,
  current: (Resolved & { id: string }) | null,
): Promise<Resolved> {
  const serviceId = input.serviceId !== undefined ? (input.serviceId ?? null) : (current?.serviceId ?? null);
  const service = serviceId ? await tx.appointmentService.findFirst({ where: { id: serviceId } }) : null;
  if (serviceId && !service) throw new HTTPException(422, { message: "El servicio no existe" });
  if (service && !service.active && serviceId !== current?.serviceId) {
    throw new HTTPException(422, { message: "Ese servicio está desactivado" });
  }

  const branchId = input.branchId !== undefined ? (input.branchId ?? null) : (current?.branchId ?? null);
  if (branchId && !(await tx.branch.findFirst({ where: { id: branchId }, select: { id: true } }))) {
    throw new HTTPException(422, { message: "La sucursal no existe" });
  }

  const staffUserId = input.staffUserId !== undefined ? (input.staffUserId ?? null) : (current?.staffUserId ?? null);
  if (staffUserId && staffUserId !== current?.staffUserId && !(await staffOf(c)).some((s) => s.id === staffUserId)) {
    throw new HTTPException(422, { message: "Esa persona no es parte de la empresa" });
  }

  // Cliente registrado: sus datos son los de contacto, salvo lo que se escriba a mano.
  const customerId = input.customerId !== undefined ? (input.customerId ?? null) : (current?.customerId ?? null);
  const customer =
    customerId && customerId !== current?.customerId ? await tx.customer.findFirst({ where: { id: customerId } }) : null;
  if (customerId && customerId !== current?.customerId && !customer) throw new HTTPException(422, { message: "El cliente no existe" });
  const customerPhone = customer?.phone ? normalizePhone(customer.phone) : null;

  const contactName =
    (input.contactName !== undefined ? input.contactName : null) || customer?.name || current?.contactName || "";
  if (!contactName) throw new HTTPException(422, { message: "Indica el nombre de la persona" });
  const contactPhone = input.contactPhone !== undefined ? input.contactPhone : (customerPhone ?? current?.contactPhone ?? null);
  const contactEmail =
    input.contactEmail !== undefined ? input.contactEmail : (customer?.email?.toLowerCase() ?? current?.contactEmail ?? null);

  const startsAt = input.startsAt ? new Date(input.startsAt) : current!.startsAt;
  const minutes =
    input.durationMinutes ??
    (input.serviceId && service ? service.durationMinutes : null) ??
    (current ? Math.round((current.endsAt.getTime() - current.startsAt.getTime()) / MINUTE) : null) ??
    service?.durationMinutes ??
    30;
  const endsAt = new Date(startsAt.getTime() + minutes * MINUTE);

  if (staffUserId && !input.allowOverlap) await assertNoClash(tx, { staffUserId, startsAt, endsAt }, current?.id ?? null);

  return { startsAt, endsAt, serviceId, staffUserId, branchId, customerId, contactName, contactPhone, contactEmail };
}

/** 409 si quien atiende ya tiene otra cita (o una solicitud por aprobar) que se cruza. */
async function assertNoClash(tx: TenantTx, a: { staffUserId: string; startsAt: Date; endsAt: Date }, exceptId: string | null) {
  const clash = await tx.appointment.findFirst({
    where: {
      staffUserId: a.staffUserId,
      status: { in: [...BLOCKING_APPOINTMENT_STATUSES] },
      startsAt: { lt: a.endsAt },
      endsAt: { gt: a.startsAt },
      ...(exceptId ? { id: { not: exceptId } } : {}),
    },
    include: { staff: { select: { name: true } } },
    orderBy: { startsAt: "asc" },
  });
  if (clash) {
    const what = clash.status === "REQUESTED" ? "una solicitud por aprobar" : "una cita";
    throw new HTTPException(409, {
      message: `${clash.staff?.name ?? "Esa persona"} ya tiene ${what} de ${formatTime(clash.startsAt)} a ${formatTime(clash.endsAt)} con ${clash.contactName}`,
    });
  }
}

const loadAppointment = async (tx: TenantTx, id: string) => {
  const a = await tx.appointment.findFirst({ where: { id }, include: appointmentInclude });
  if (!a) throw new HTTPException(404, { message: "Cita no encontrada" });
  return a;
};

export const appointments = new Hono<AppEnv>()
  .use("*", canSee)
  .get("/staff", async (c) => c.json({ data: await staffOf(c) }))
  /** Solicitudes del portal que esperan aprobación (las que aún no pasaron), de la más próxima a la más lejana. */
  .get("/requests", async (c) => {
    const rows = await c.get("db").appointment.findMany({
      where: { status: "REQUESTED", startsAt: { gt: new Date(Date.now() - 86_400_000) } },
      include: appointmentInclude,
      orderBy: { startsAt: "asc" },
      take: 200,
    });
    return c.json({ data: rows.map(serialize) });
  })
  .get("/", zv("query", listQuery), async (c) => {
    const { from, to, staffUserId, status, q } = c.req.valid("query");
    const start = new Date(from);
    const end = new Date(to);
    if (end <= start) throw new HTTPException(400, { message: "El rango de fechas está al revés" });
    if (end.getTime() - start.getTime() > MAX_RANGE_DAYS * 86_400_000) {
      throw new HTTPException(400, { message: `El rango no puede pasar de ${MAX_RANGE_DAYS} días` });
    }
    const rows = await c.get("db").appointment.findMany({
      where: {
        startsAt: { lt: end },
        endsAt: { gt: start },
        ...(staffUserId ? { staffUserId } : {}),
        ...(status ? { status } : {}),
        ...(q
          ? {
              OR: [
                { contactName: { contains: q, mode: "insensitive" } },
                { contactPhone: { contains: q.replace(/\D/g, "") || q } },
                { contactEmail: { contains: q, mode: "insensitive" } },
              ],
            }
          : {}),
      },
      include: appointmentInclude,
      orderBy: { startsAt: "asc" },
      take: 1000,
    });
    return c.json({ data: rows.map(serialize) });
  })
  .get("/:id", zv("param", uuidParam), async (c) => {
    const { id } = c.req.valid("param");
    const data = await c.get("run")(async (tx) => {
      const a = await loadAppointment(tx, id);
      const notices = await tx.appointmentNotice.findMany({
        where: { appointmentId: id },
        orderBy: [{ sendAt: "asc" }, { createdAt: "asc" }],
        select: { id: true, channel: true, kind: true, recipient: true, sendAt: true, state: true, attempts: true, lastError: true, sentAt: true },
      });
      return { ...a, notices };
    });
    return c.json({ data });
  })
  .post("/", canUse, zv("json", createAppointment), async (c) => {
    const input = c.req.valid("json");
    const orgId = c.get("organizationId");
    const created = await c.get("run")(async (tx) => {
      const r = await resolveAppointment(c, tx, input, null);
      const appt = await tx.appointment.create({
        data: {
          ...r,
          organizationId: orgId,
          notes: input.notes ?? null,
          remindByEmail: input.remindByEmail ?? true,
          remindByWhatsapp: input.remindByWhatsapp ?? true,
          publicToken: newPublicToken(),
          createdById: c.get("user").id,
        },
      });
      await scheduleNotices(tx, orgId, appt, await loadSettings(tx), "CONFIRMATION");
      await tx.auditLog.create({
        data: auditEntry(c, "appointment.create", "appointment", appt.id, { startsAt: appt.startsAt.toISOString(), contact: appt.contactName }),
      });
      return loadAppointment(tx, appt.id);
    });
    return c.json({ data: { ...serialize(created), publicToken: created.publicToken } }, 201);
  })
  .patch("/:id", canUse, zv("param", uuidParam), zv("json", updateAppointment), async (c) => {
    const { id } = c.req.valid("param");
    const input = c.req.valid("json");
    const orgId = c.get("organizationId");
    const updated = await c.get("run")(async (tx) => {
      const current = await loadAppointment(tx, id);
      const requested = current.status === "REQUESTED";
      if (!isActive(current.status) && !requested) {
        throw new HTTPException(409, { message: "Solo se modifican citas agendadas o confirmadas; reactívala primero" });
      }
      const r = await resolveAppointment(c, tx, input, current);
      const appt = await tx.appointment.update({
        where: { id },
        data: {
          ...r,
          ...(input.notes !== undefined ? { notes: input.notes } : {}),
          ...(input.remindByEmail !== undefined ? { remindByEmail: input.remindByEmail } : {}),
          ...(input.remindByWhatsapp !== undefined ? { remindByWhatsapp: input.remindByWhatsapp } : {}),
        },
      });
      const moved = appt.startsAt.getTime() !== current.startsAt.getTime();
      const contactChanged =
        appt.contactPhone !== current.contactPhone ||
        appt.contactEmail !== current.contactEmail ||
        appt.remindByEmail !== current.remindByEmail ||
        appt.remindByWhatsapp !== current.remindByWhatsapp;
      // Una solicitud no tiene recordatorios todavía: se programan al aprobarla.
      if ((moved || contactChanged) && !requested) {
        await scheduleNotices(tx, orgId, appt, await loadSettings(tx), moved ? "RESCHEDULE" : null);
      }
      await tx.auditLog.create({
        data: auditEntry(c, "appointment.update", "appointment", id, { fields: Object.keys(input), moved }),
      });
      return loadAppointment(tx, id);
    });
    return c.json({ data: serialize(updated) });
  })
  .post(
    "/:id/status",
    zv("param", uuidParam),
    zv("json", z.object({ status: z.enum(SETTABLE_STATUSES), reason: optionalText(300), allowOverlap: z.boolean().optional() })),
    async (c) => {
      const { id } = c.req.valid("param");
      const { status, reason, allowOverlap } = c.req.valid("json");
      const orgId = c.get("organizationId");
      const updated = await c.get("run")(async (tx) => {
        const current = await loadAppointment(tx, id);
        if (current.status === status) return current;
        const wasRequest = current.status === "REQUESTED";
        // Aprobar o rechazar una solicitud de reserva es un permiso aparte; lo demás es manejar la agenda.
        const needed = wasRequest ? "citas.aprobar" : "citas.usar";
        if (!hasPermission(c.get("permissions"), needed)) {
          throw new HTTPException(403, {
            message: wasRequest ? "No puedes aprobar ni rechazar solicitudes de reserva" : "Permisos insuficientes",
          });
        }
        if (wasRequest && (status === "COMPLETED" || status === "NO_SHOW")) {
          throw new HTTPException(409, { message: "Primero aprueba la solicitud" });
        }
        // Aprobar una solicitud o reactivar una cita vuelve a ocupar el horario: no puede chocar con otra.
        if (!isActive(current.status) && isActive(status) && current.staffUserId && !allowOverlap) {
          await assertNoClash(tx, { staffUserId: current.staffUserId, startsAt: current.startsAt, endsAt: current.endsAt }, id);
        }
        const appt = await tx.appointment.update({
          where: { id },
          data: {
            status,
            cancelReason: status === "CANCELLED" ? (reason ?? null) : null,
            ...(status === "CONFIRMED" ? { confirmedAt: new Date() } : {}),
          },
        });
        const settings = await loadSettings(tx);
        if (status === "CANCELLED") {
          await scheduleCancellation(tx, orgId, appt, settings, new Date(), wasRequest ? "REQUEST_DECLINED" : "CANCELLATION");
        } else if (status === "COMPLETED" || status === "NO_SHOW") {
          await cancelPendingNotices(tx, id, status === "COMPLETED" ? "La cita se atendió" : "El cliente no asistió");
        } else if (!isActive(current.status)) {
          // Aprobada o reactivada: vuelve a tener recordatorios (sin el aviso de agendado si solo se deshizo un error).
          await scheduleNotices(tx, orgId, appt, settings, current.status === "CANCELLED" || wasRequest ? "CONFIRMATION" : null);
        }
        await tx.auditLog.create({
          data: auditEntry(c, wasRequest ? "appointment.request" : "appointment.status", "appointment", id, {
            from: current.status,
            to: status,
            reason: reason ?? null,
          }),
        });
        return loadAppointment(tx, id);
      });
      return c.json({ data: serialize(updated) });
    },
  )
  .post(
    "/:id/remind",
    canUse,
    zv("param", uuidParam),
    zv("json", z.object({ channels: z.array(z.enum(["EMAIL", "WHATSAPP"])).min(1, "Elige al menos un canal") })),
    async (c) => {
      const { id } = c.req.valid("param");
      const { channels } = c.req.valid("json");
      const count = await c.get("run")(async (tx) => {
        const appt = await loadAppointment(tx, id);
        if (!isActive(appt.status)) throw new HTTPException(409, { message: "La cita no está activa" });
        if (appt.startsAt.getTime() <= Date.now()) throw new HTTPException(409, { message: "La cita ya pasó" });
        const n = await remindNow(tx, c.get("organizationId"), appt, channels);
        if (n === 0) throw new HTTPException(422, { message: "La cita no tiene teléfono ni correo para esos canales" });
        await tx.auditLog.create({ data: auditEntry(c, "appointment.remind", "appointment", id, { channels }) });
        return n;
      });
      return c.json({ data: { queued: count } }, 202);
    },
  )
  .get("/:id/link", canUse, zv("param", uuidParam), async (c) => {
    const a = await c.get("db").appointment.findFirst({ where: { id: c.req.valid("param").id }, select: { publicToken: true } });
    if (!a) throw new HTTPException(404, { message: "Cita no encontrada" });
    return c.json({ data: { token: a.publicToken } });
  });

// ───────────── Configuración de la agenda ─────────────

const serviceFields = z.object({
  name: z.string().trim().min(1, "Escribe el nombre").max(120),
  durationMinutes: z.number().int().min(5).max(1440),
  price: money.nullish(),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, "Color inválido")
    .optional(),
  description: optionalText(300).optional(),
  bookable: z.boolean().optional(),
  staffUserIds: z.array(z.string().trim().min(1).max(100)).max(100).optional(),
});

const serializeService = <T extends { price: bigint | null }>(s: T) => ({
  ...s,
  price: s.price === null ? null : fromCents(s.price),
});

const settingsInput = z
  .object({
    reminderOffsets: z
      .array(z.number().int().min(REMINDER_OFFSET_MIN).max(REMINDER_OFFSET_MAX))
      .max(MAX_REMINDER_OFFSETS, `Como mucho ${MAX_REMINDER_OFFSETS} recordatorios`),
    sendConfirmation: z.boolean(),
    emailEnabled: z.boolean(),
    whatsappEnabled: z.boolean(),
    extraMessage: optionalText(500),
    dayStartMinutes: z.number().int().min(0).max(1439),
    dayEndMinutes: z.number().int().min(1).max(1440),
  })
  .refine((s) => s.dayStartMinutes < s.dayEndMinutes, { message: "La agenda debe terminar después de empezar", path: ["dayEndMinutes"] });

const phoneOrNull = z
  .string()
  .trim()
  .max(30)
  .nullish()
  .transform((v, ctx) => {
    if (!v) return null;
    const n = normalizePhone(v);
    if (!n) {
      ctx.addIssue({ code: "custom", message: "Teléfono inválido" });
      return z.NEVER;
    }
    return n;
  });

const bookingInput = z.object({
  bookingEnabled: z.boolean(),
  bookingRequiresApproval: z.boolean(),
  bookingSlotMinutes: z.number().int().refine((n) => (BOOKING_SLOT_OPTIONS as readonly number[]).includes(n), "Intervalo inválido"),
  bookingMinNoticeMinutes: z.number().int().min(0).max(10_080),
  bookingMaxDays: z.number().int().min(1).max(BOOKING_MAX_DAYS_LIMIT),
  bookingMessage: optionalText(600),
  bookingStaffIds: z.array(z.string().trim().min(1).max(100)).max(100),
  weeklyHours: z.unknown().transform((v, ctx) => {
    const clean = cleanWeeklyHours(v);
    if (!clean) {
      ctx.addIssue({ code: "custom", message: "Horario inválido: revisa que cada tramo termine después de empezar y no se crucen" });
      return z.NEVER;
    }
    return clean;
  }),
  closedDates: z.array(z.string().refine(isIsoDate, "Fecha inválida")).max(366),
  alertEmail: emailField,
  alertPhone: phoneOrNull,
});

export const agenda = new Hono<AppEnv>()
  .use("*", canSee)
  .get("/settings", async (c) => c.json({ data: await c.get("run")((tx) => loadSettings(tx)) }))
  .put("/settings", canAdmin, zv("json", settingsInput), async (c) => {
    const input = { ...c.req.valid("json") };
    input.reminderOffsets = cleanReminderOffsets(input.reminderOffsets);
    const orgId = c.get("organizationId");
    const data = await c.get("run")(async (tx) => {
      await tx.appointmentSettings.upsert({ where: { organizationId: orgId }, create: { ...input, organizationId: orgId }, update: input });
      await tx.auditLog.create({ data: auditEntry(c, "agenda.settings", "appointment_settings", orgId, input) });
      return loadSettings(tx);
    });
    return c.json({ data });
  })
  /** Portal de reservas: horario, modo (con aprobación o directo), quiénes reciben reservas y a dónde avisar. */
  .put("/booking", canAdmin, zv("json", bookingInput), async (c) => {
    const input = c.req.valid("json");
    const orgId = c.get("organizationId");
    const staff = new Set((await staffOf(c)).map((s) => s.id));
    const data = {
      ...input,
      bookingStaffIds: [...new Set(input.bookingStaffIds)].filter((id) => staff.has(id)),
      closedDates: [...new Set(input.closedDates)].sort(),
    };
    const saved = await c.get("run")(async (tx) => {
      await tx.appointmentSettings.upsert({ where: { organizationId: orgId }, create: { ...data, organizationId: orgId }, update: data });
      await tx.auditLog.create({
        data: auditEntry(c, "agenda.booking", "appointment_settings", orgId, { enabled: data.bookingEnabled, approval: data.bookingRequiresApproval }),
      });
      return loadSettings(tx);
    });
    return c.json({ data: saved });
  })
  /** Dirección del portal de esta empresa (el slug es fijo). */
  .get("/booking/link", async (c) => {
    const org = await c.get("deps").prisma.organization.findUnique({ where: { id: c.get("organizationId") }, select: { slug: true } });
    return c.json({ data: { slug: org?.slug ?? null } });
  })
  .get("/services", async (c) => {
    const rows = await c.get("db").appointmentService.findMany({ orderBy: [{ active: "desc" }, { name: "asc" }] });
    return c.json({ data: rows.map(serializeService) });
  })
  .post("/services", canAdmin, zv("json", serviceFields), async (c) => {
    const { price, ...rest } = c.req.valid("json");
    const created = await c.get("run")(async (tx) => {
      const s = await tx.appointmentService.create({
        data: { ...rest, price: price ? toCents(price) : null, organizationId: c.get("organizationId") },
      });
      await tx.auditLog.create({ data: auditEntry(c, "agenda.service.create", "appointment_service", s.id, { name: s.name }) });
      return s;
    });
    return c.json({ data: serializeService(created) }, 201);
  })
  .patch(
    "/services/:id",
    canAdmin,
    zv("param", uuidParam),
    zv("json", serviceFields.partial().extend({ active: z.boolean().optional() })),
    async (c) => {
      const { id } = c.req.valid("param");
      const { price, ...rest } = c.req.valid("json");
      const updated = await c.get("run")(async (tx) => {
        const s = await tx.appointmentService.update({
          where: { id },
          data: { ...rest, ...(price !== undefined ? { price: price ? toCents(price) : null } : {}) },
        });
        await tx.auditLog.create({ data: auditEntry(c, "agenda.service.update", "appointment_service", id, { fields: Object.keys(c.req.valid("json")) }) });
        return s;
      });
      return c.json({ data: serializeService(updated) });
    },
  )
  /** Estado de los canales (correo configurado, WhatsApp conectado y su QR para vincularlo). */
  .get("/channels", canAdmin, async (c) => {
    const notifier = notifierOf(c.get("deps"));
    const env = c.get("deps").env;
    const whatsapp = notifier.whatsapp.configured ? await notifier.whatsapp.status() : null;
    return c.json({
      data: {
        email: { configured: notifier.email.configured, from: env.SMTP_FROM ?? env.SMTP_USER ?? null },
        whatsapp: {
          configured: notifier.whatsapp.configured,
          reachable: whatsapp !== null,
          state: whatsapp?.estado ?? null,
          number: whatsapp?.numero ?? null,
          qr: whatsapp?.qr ?? null,
        },
      },
    });
  })
  /** Mensaje de prueba, enviado en el momento (no pasa por la cola) para comprobar la configuración. */
  .post(
    "/test",
    canAdmin,
    zv("json", z.object({ channel: z.enum(["EMAIL", "WHATSAPP"]), to: z.string().trim().min(3).max(200) })),
    async (c) => {
      const { channel, to } = c.req.valid("json");
      const notifier = notifierOf(c.get("deps"));
      const company = await c.get("run")((tx) => tx.companyProfile.findFirst({ select: { tradeName: true, legalName: true } }));
      const name = company?.tradeName || company?.legalName || "La agenda";
      const text = `Mensaje de prueba de ${name}: los recordatorios de citas ya pueden salir por este medio.`;
      try {
        if (channel === "EMAIL") {
          const email = z.email().safeParse(to);
          if (!email.success) throw new HTTPException(422, { message: "Correo inválido" });
          await notifier.email.send({ to: email.data, fromName: name, subject: "Prueba de recordatorios", text, html: `<p>${text}</p>` });
        } else {
          const phone = normalizePhone(to);
          if (!phone) throw new HTTPException(422, { message: "Teléfono inválido" });
          await notifier.whatsapp.send(phone, text);
        }
      } catch (err) {
        if (err instanceof NoticeError) throw new HTTPException(502, { message: err.message });
        throw err;
      }
      await c.get("run")((tx) => tx.auditLog.create({ data: auditEntry(c, "agenda.test", "appointment_settings", c.get("organizationId"), { channel }) }));
      return c.json({ data: { sent: true } });
    },
  );

