import { randomBytes } from "node:crypto";
import {
  ACTIVE_APPOINTMENT_STATUSES,
  DEFAULT_WEEKLY_HOURS,
  cleanWeeklyHours,
  noticeRecipients,
  planAppointmentNotices,
  renderBookingAlert,
  planCancellationNotices,
  renderNotice,
  whatsappText,
  type AppointmentStatus,
  type NoticeKind,
  type PlannedNotice,
  type WeeklyHours,
} from "@facturacion/core";
import { tenantTransaction, type DbClient, type Prisma } from "@facturacion/db";
import { webPublicUrl, type Env } from "../env";
import type { Logger } from "../logger";
import type { TenantTx } from "../types";
import { NoticeError, createNotifier, type Notifier } from "./notify";

/**
 * Avisos de la agenda. Cada aviso es una fila de `appointment_notice` con la hora a la que debe salir; el trabajador del
 * servidor (el mismo de la DGII) toma las que ya tocan y las envía. Así un envío lento o caído nunca frena a quien está
 * agendando, y lo que falla se reintenta solo.
 */

export type NoticeDeps = { env: Env; prisma: DbClient; logger: Logger; notifier?: Notifier };

/** Esperas (segundos) entre reintentos de un aviso; la última se repite. */
export const NOTICE_BACKOFF_SECONDS = [60, 300, 900, 1_800, 3_600];
export const MAX_NOTICE_ATTEMPTS = 8;
const LOCK_SECONDS = 120;

const later = (now: Date, seconds: number) => new Date(now.getTime() + seconds * 1000);
const iso = (d: Date) => d.toISOString();

/** Token del enlace público de una cita: 32 bytes al azar, imposible de adivinar. */
export const newPublicToken = () => randomBytes(32).toString("base64url");

const notifiers = new WeakMap<object, Notifier>();
/** El de las pruebas, o uno real creado una sola vez por configuración. */
export function notifierOf(deps: { env: Env; notifier?: Notifier }): Notifier {
  if (deps.notifier) return deps.notifier;
  let n = notifiers.get(deps.env);
  if (!n) {
    n = createNotifier(deps.env);
    notifiers.set(deps.env, n);
  }
  return n;
}

export const DEFAULT_SETTINGS = {
  reminderOffsets: [1440, 120],
  sendConfirmation: true,
  emailEnabled: true,
  whatsappEnabled: true,
  extraMessage: null as string | null,
  dayStartMinutes: 480,
  dayEndMinutes: 1200,
  bookingEnabled: false,
  bookingRequiresApproval: true,
  bookingSlotMinutes: 30,
  bookingMinNoticeMinutes: 120,
  bookingMaxDays: 30,
  bookingMessage: null as string | null,
  bookingStaffIds: [] as string[],
  weeklyHours: DEFAULT_WEEKLY_HOURS as WeeklyHours,
  closedDates: [] as string[],
  alertEmail: null as string | null,
  alertPhone: null as string | null,
};

export type AgendaSettings = typeof DEFAULT_SETTINGS;

export async function loadSettings(tx: TenantTx): Promise<AgendaSettings> {
  const row = await tx.appointmentSettings.findFirst();
  if (!row) return { ...DEFAULT_SETTINGS };
  return {
    reminderOffsets: row.reminderOffsets,
    sendConfirmation: row.sendConfirmation,
    emailEnabled: row.emailEnabled,
    whatsappEnabled: row.whatsappEnabled,
    extraMessage: row.extraMessage,
    dayStartMinutes: row.dayStartMinutes,
    dayEndMinutes: row.dayEndMinutes,
    bookingEnabled: row.bookingEnabled,
    bookingRequiresApproval: row.bookingRequiresApproval,
    bookingSlotMinutes: row.bookingSlotMinutes,
    bookingMinNoticeMinutes: row.bookingMinNoticeMinutes,
    bookingMaxDays: row.bookingMaxDays,
    bookingMessage: row.bookingMessage,
    bookingStaffIds: row.bookingStaffIds,
    weeklyHours: cleanWeeklyHours(row.weeklyHours) ?? DEFAULT_WEEKLY_HOURS,
    closedDates: row.closedDates,
    alertEmail: row.alertEmail,
    alertPhone: row.alertPhone,
  };
}

type ApptForNotices = {
  id: string;
  startsAt: Date;
  contactEmail: string | null;
  contactPhone: string | null;
  remindByEmail: boolean;
  remindByWhatsapp: boolean;
};

const targetsOf = (a: ApptForNotices, s: AgendaSettings) => ({
  email: a.contactEmail,
  phone: a.contactPhone,
  emailEnabled: s.emailEnabled && a.remindByEmail,
  whatsappEnabled: s.whatsappEnabled && a.remindByWhatsapp,
});

async function insertNotices(tx: TenantTx, organizationId: string, appointmentId: string, plan: PlannedNotice[]) {
  if (plan.length === 0) return;
  await tx.appointmentNotice.createMany({
    data: plan.map((n) => ({
      organizationId,
      appointmentId,
      channel: n.channel,
      kind: n.kind,
      recipient: n.recipient,
      sendAt: n.sendAt,
      nextAttemptAt: n.sendAt,
    })),
  });
}

/** Cancela los avisos que aún no salieron (al mover o cancelar la cita). */
export async function cancelPendingNotices(tx: TenantTx, appointmentId: string, reason: string) {
  await tx.appointmentNotice.updateMany({
    where: { appointmentId, state: "PENDING" },
    data: { state: "CANCELLED", lastError: reason, lockedUntil: null },
  });
}

/**
 * Vuelve a programar los avisos de una cita: anula los pendientes y crea los que tocan. `immediate` es el aviso que
 * sale ya (al agendar o al cambiar la fecha); null al cambiar solo los datos de contacto.
 */
export async function scheduleNotices(
  tx: TenantTx,
  organizationId: string,
  appt: ApptForNotices,
  settings: AgendaSettings,
  immediate: "CONFIRMATION" | "RESCHEDULE" | null,
  now: Date = new Date(),
) {
  await cancelPendingNotices(tx, appt.id, "Reemplazado por los avisos nuevos de la cita");
  const plan = planAppointmentNotices({
    startsAt: appt.startsAt,
    now,
    offsets: settings.reminderOffsets,
    sendConfirmation: settings.sendConfirmation,
    immediate,
    targets: targetsOf(appt, settings),
  });
  await insertNotices(tx, organizationId, appt.id, plan);
  return plan.length;
}

/**
 * Al cancelar la cita: anula lo pendiente y, si la empresa avisa los cambios, programa el aviso de cancelación (o el de
 * solicitud rechazada, si era una solicitud del portal).
 */
export async function scheduleCancellation(
  tx: TenantTx,
  organizationId: string,
  appt: ApptForNotices,
  settings: AgendaSettings,
  now: Date = new Date(),
  kind: "CANCELLATION" | "REQUEST_DECLINED" = "CANCELLATION",
) {
  await cancelPendingNotices(tx, appt.id, kind === "CANCELLATION" ? "La cita se canceló" : "La solicitud se rechazó");
  const plan = planCancellationNotices({
    startsAt: appt.startsAt,
    now,
    sendConfirmation: settings.sendConfirmation,
    targets: targetsOf(appt, settings),
    kind,
  });
  await insertNotices(tx, organizationId, appt.id, plan);
}

/** Solicitud del portal: el cliente recibe «recibimos tu solicitud» (sin recordatorios hasta que la aprueben). */
export async function scheduleRequestReceived(
  tx: TenantTx,
  organizationId: string,
  appt: ApptForNotices,
  settings: AgendaSettings,
  now: Date = new Date(),
) {
  const plan = noticeRecipients(targetsOf(appt, settings)).map((r) => ({ ...r, kind: "REQUEST_RECEIVED" as const, sendAt: now }));
  await insertNotices(tx, organizationId, appt.id, plan);
}

/** Aviso a la empresa (correo y WhatsApp de alertas de los ajustes) de una reserva o solicitud del portal. */
export async function scheduleBookingAlert(
  tx: TenantTx,
  organizationId: string,
  appointmentId: string,
  settings: AgendaSettings,
  now: Date = new Date(),
) {
  const plan: PlannedNotice[] = [];
  if (settings.alertPhone) plan.push({ channel: "WHATSAPP", kind: "BOOKING_ALERT", recipient: settings.alertPhone, sendAt: now });
  if (settings.alertEmail) plan.push({ channel: "EMAIL", kind: "BOOKING_ALERT", recipient: settings.alertEmail, sendAt: now });
  await insertNotices(tx, organizationId, appointmentId, plan);
}

/** Recordatorio manual («enviar ahora») por los canales pedidos que tengan destino. */
export async function remindNow(
  tx: TenantTx,
  organizationId: string,
  appt: ApptForNotices,
  channels: ("EMAIL" | "WHATSAPP")[],
  now: Date = new Date(),
) {
  const plan: PlannedNotice[] = [];
  if (channels.includes("WHATSAPP") && appt.contactPhone) plan.push({ channel: "WHATSAPP", kind: "REMINDER", recipient: appt.contactPhone, sendAt: now });
  if (channels.includes("EMAIL") && appt.contactEmail) plan.push({ channel: "EMAIL", kind: "REMINDER", recipient: appt.contactEmail, sendAt: now });
  await insertNotices(tx, organizationId, appt.id, plan);
  return plan.length;
}

// ───────────── Envío ─────────────

const isActive = (s: AppointmentStatus) => ACTIVE_APPOINTMENT_STATUSES.includes(s);

/** Envía un aviso. Nunca lanza por la red o el destino: lo anota en la fila. */
export async function deliverNotice(deps: NoticeDeps, organizationId: string, id: string, now: Date = new Date()) {
  const loaded = await tenantTransaction(deps.prisma, organizationId, async (tx) => {
    const notice = await tx.appointmentNotice.findFirst({
      where: { id },
      include: {
        appointment: {
          include: {
            service: { select: { name: true } },
            staff: { select: { name: true } },
            branch: { select: { name: true, address: true } },
          },
        },
      },
    });
    if (!notice) return null;
    const [settings, profile, org] = await Promise.all([
      loadSettings(tx),
      tx.companyProfile.findFirst({ select: { tradeName: true, legalName: true, address: true } }),
      tx.organization.findFirst({ where: { id: organizationId }, select: { name: true } }),
    ]);
    return { notice, settings, profile, orgName: org?.name ?? "" };
  });
  if (!loaded || loaded.notice.state !== "PENDING") return;
  const { notice, settings, profile } = loaded;
  const appt = notice.appointment;

  const save = (data: Prisma.AppointmentNoticeUncheckedUpdateInput) =>
    tenantTransaction(deps.prisma, organizationId, (tx) =>
      tx.appointmentNotice.update({ where: { id }, data: { ...data, lockedUntil: null } }),
    );
  const attempts = notice.attempts + 1;

  // Lo que pasó entre que se programó y ahora.
  const kind = notice.kind as NoticeKind;
  const status = appt.status as AppointmentStatus;
  const closing = kind === "CANCELLATION" || kind === "REQUEST_DECLINED";
  const stillValid =
    closing ||
    (kind === "REQUEST_RECEIVED" ? status === "REQUESTED" : kind === "BOOKING_ALERT" ? status !== "CANCELLED" : isActive(status));
  if (!stillValid) {
    return save({ state: "CANCELLED", lastError: kind === "REQUEST_RECEIVED" ? "La solicitud ya se atendió" : "La cita ya no está activa" });
  }
  if (!closing && appt.startsAt.getTime() <= now.getTime()) {
    return save({ state: "SKIPPED", lastError: "La cita ya empezó" });
  }
  // Los canales apagados son los avisos al cliente; el aviso a la empresa sale si tiene destino.
  if (
    kind !== "BOOKING_ALERT" &&
    ((notice.channel === "EMAIL" && !settings.emailEnabled) || (notice.channel === "WHATSAPP" && !settings.whatsappEnabled))
  ) {
    return save({ state: "SKIPPED", lastError: "El canal está apagado en los ajustes de la agenda" });
  }

  const businessName = profile?.tradeName || profile?.legalName || loaded.orgName || "Tu cita";
  const base = webPublicUrl(deps.env);
  const content = {
    businessName,
    contactName: appt.contactName,
    serviceName: appt.service?.name ?? null,
    staffName: appt.staff?.name ?? null,
    startsAt: appt.startsAt,
    place: appt.branch?.address || profile?.address || null,
    extraMessage: settings.extraMessage,
    link: base ? `${base}/cita/${appt.publicToken}` : null,
    reason: appt.cancelReason,
  };

  const notifier = notifierOf(deps);
  try {
    if (kind === "BOOKING_ALERT") {
      const r = renderBookingAlert(
        {
          businessName,
          contactName: appt.contactName,
          contactPhone: appt.contactPhone,
          contactEmail: appt.contactEmail,
          serviceName: content.serviceName,
          staffName: content.staffName,
          startsAt: appt.startsAt,
          notes: appt.notes,
          needsApproval: appt.status === "REQUESTED",
          link: base ? `${base}/panel/agenda?cita=${appt.id}` : null,
        },
        now,
      );
      if (notice.channel === "EMAIL") {
        await notifier.email.send({ to: notice.recipient, fromName: businessName, subject: r.subject, text: r.text, html: r.html });
      } else {
        await notifier.whatsapp.send(notice.recipient, r.text);
      }
    } else if (notice.channel === "EMAIL") {
      const r = renderNotice(kind, content, now);
      await notifier.email.send({ to: notice.recipient, fromName: businessName, subject: r.subject, text: r.text, html: r.html });
    } else {
      await notifier.whatsapp.send(notice.recipient, whatsappText(kind, content, now));
    }
  } catch (err) {
    const e = err instanceof NoticeError ? err : new NoticeError(err instanceof Error ? err.message : "Error al enviar", false);
    if (!(err instanceof NoticeError)) deps.logger.error({ err, noticeId: id }, "fallo inesperado enviando un aviso de cita");
    const next = later(now, NOTICE_BACKOFF_SECONDS[Math.min(attempts - 1, NOTICE_BACKOFF_SECONDS.length - 1)]!);
    // Un recordatorio que ya no llegaría antes de la cita no se reintenta.
    const tooLate = !closing && next.getTime() >= appt.startsAt.getTime();
    if (e.permanent || attempts >= MAX_NOTICE_ATTEMPTS || tooLate) {
      return save({ state: "FAILED", attempts, lastError: e.message });
    }
    return save({ attempts, lastError: e.message, nextAttemptAt: next });
  }
  return save({ state: "SENT", attempts, lastError: null, sentAt: now });
}

/** Envía los avisos que ya tocan (todas las empresas): lo llama el trabajador del servidor. Nunca lanza. */
export async function processAppointmentNotices(
  deps: NoticeDeps,
  now: Date = new Date(),
  limit = 20,
  organizationId?: string,
): Promise<number> {
  const until = later(now, LOCK_SECONDS);
  const rows = await deps.prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.system', 'fiscal-worker', TRUE)`;
    return tx.$queryRaw<{ id: string; organizationId: string }[]>`
      UPDATE "appointment_notice" SET "lockedUntil" = ${iso(until)}::timestamp, "updatedAt" = now()
      WHERE "id" IN (
        SELECT "id" FROM "appointment_notice"
        WHERE "state" = 'PENDING'::"NoticeState"
          AND "nextAttemptAt" <= ${iso(now)}::timestamp
          AND ("lockedUntil" IS NULL OR "lockedUntil" < ${iso(now)}::timestamp)
          AND (${organizationId ?? null}::text IS NULL OR "organizationId" = ${organizationId ?? null}::text)
        ORDER BY "nextAttemptAt"
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED
      )
      RETURNING "id", "organizationId"`;
  });
  for (const r of rows) {
    await deliverNotice(deps, r.organizationId, r.id, now).catch((err) =>
      deps.logger.error({ err, noticeId: r.id }, "fallo enviando un aviso de cita"),
    );
  }
  return rows.length;
}
