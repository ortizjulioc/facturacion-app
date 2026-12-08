/**
 * Agenda: teléfonos, cuándo sale cada aviso de una cita y qué dice. Lógica pura (sin base de datos ni red): la usan la
 * API al agendar, el trabajador al enviar y el panel para mostrar.
 */

/** Zona horaria de la República Dominicana (UTC−4, sin horario de verano). */
export const APP_TIME_ZONE = "America/Santo_Domingo";

export type NoticeChannel = "EMAIL" | "WHATSAPP";
export type NoticeKind =
  | "CONFIRMATION"
  | "REMINDER"
  | "RESCHEDULE"
  | "CANCELLATION"
  | "REQUEST_RECEIVED"
  | "REQUEST_DECLINED"
  | "BOOKING_ALERT";
export type AppointmentStatus = "REQUESTED" | "SCHEDULED" | "CONFIRMED" | "COMPLETED" | "CANCELLED" | "NO_SHOW";

export const APPOINTMENT_STATUS_LABEL: Record<AppointmentStatus, string> = {
  REQUESTED: "Por aprobar",
  SCHEDULED: "Agendada",
  CONFIRMED: "Confirmada",
  COMPLETED: "Atendida",
  CANCELLED: "Cancelada",
  NO_SHOW: "No asistió",
};

/** Estados en que la cita sigue en pie (ocupa el horario y recibe recordatorios). */
export const ACTIVE_APPOINTMENT_STATUSES: readonly AppointmentStatus[] = ["SCHEDULED", "CONFIRMED"];

/** Estados que apartan el horario: las activas y las solicitudes que esperan aprobación. */
export const BLOCKING_APPOINTMENT_STATUSES: readonly AppointmentStatus[] = ["REQUESTED", "SCHEDULED", "CONFIRMED"];

// ───────────── Teléfonos ─────────────

/**
 * Deja el número en dígitos con código de país ("18095551234"), que es lo que WhatsApp necesita, o null si no parece
 * utilizable. Diez dígitos se toman como número dominicano sin el 1 (809/829/849 + siete), que es como lo escribe todo
 * el mundo; E.164 admite hasta 15 dígitos.
 */
export function normalizePhone(raw: string, defaultCountry = "1"): string | null {
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 10) return `${defaultCountry}${digits}`;
  if (digits.length < 8 || digits.length > 15) return null;
  return digits;
}

/** "+1 809 555 1234". */
export function formatPhone(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("1")) {
    return `+1 ${digits.slice(1, 4)} ${digits.slice(4, 7)} ${digits.slice(7)}`;
  }
  return `+${digits}`;
}

// ───────────── Cuándo sale cada aviso ─────────────

/** Recordatorios permitidos: de 5 minutos a 7 días antes, como mucho 4 distintos. */
export const REMINDER_OFFSET_MIN = 5;
export const REMINDER_OFFSET_MAX = 7 * 24 * 60;
export const MAX_REMINDER_OFFSETS = 4;
/**
 * Un recordatorio que saldría a menos de esta distancia del aviso de agendado se omite: si se agenda a las 10:00 una
 * cita de las 12:30 con recordatorio de 2 horas, mandar dos mensajes en media hora sobra.
 */
export const REMINDER_MIN_GAP_MINUTES = 60;

export type PlannedNotice = { channel: NoticeChannel; kind: NoticeKind; recipient: string; sendAt: Date };

export type NoticeTargets = {
  email: string | null;
  phone: string | null;
  /** Canales encendidos en la empresa y en la cita. */
  emailEnabled: boolean;
  whatsappEnabled: boolean;
};

const MINUTE = 60_000;

/** Canales por los que se puede avisar, con su destino. */
export function noticeRecipients(t: NoticeTargets): { channel: NoticeChannel; recipient: string }[] {
  const out: { channel: NoticeChannel; recipient: string }[] = [];
  if (t.whatsappEnabled && t.phone) out.push({ channel: "WHATSAPP", recipient: t.phone });
  if (t.emailEnabled && t.email) out.push({ channel: "EMAIL", recipient: t.email });
  return out;
}

/** Limpia la lista de recordatorios: enteros en rango, sin repetir, de mayor a menor. */
export function cleanReminderOffsets(offsets: readonly number[]): number[] {
  return [...new Set(offsets.filter((o) => Number.isInteger(o) && o >= REMINDER_OFFSET_MIN && o <= REMINDER_OFFSET_MAX))]
    .sort((a, b) => b - a)
    .slice(0, MAX_REMINDER_OFFSETS);
}

/**
 * Avisos de una cita que se acaba de agendar (`immediate: "CONFIRMATION"`) o de mover (`"RESCHEDULE"`): el aviso
 * inmediato (si la empresa los manda) y un recordatorio por cada margen que todavía no haya pasado. Una cita que ya
 * empezó no recibe nada.
 */
export function planAppointmentNotices(input: {
  startsAt: Date;
  now: Date;
  offsets: readonly number[];
  sendConfirmation: boolean;
  immediate: "CONFIRMATION" | "RESCHEDULE" | null;
  targets: NoticeTargets;
}): PlannedNotice[] {
  const { startsAt, now } = input;
  if (startsAt.getTime() <= now.getTime()) return [];
  const recipients = noticeRecipients(input.targets);
  if (recipients.length === 0) return [];

  const sendsNow = input.sendConfirmation && input.immediate !== null;
  const times: { kind: NoticeKind; sendAt: Date }[] = [];
  if (sendsNow) times.push({ kind: input.immediate!, sendAt: now });
  for (const offset of cleanReminderOffsets(input.offsets)) {
    const sendAt = new Date(startsAt.getTime() - offset * MINUTE);
    const ahead = sendAt.getTime() - now.getTime();
    if (ahead <= 0) continue;
    if (sendsNow && ahead < REMINDER_MIN_GAP_MINUTES * MINUTE) continue;
    // Dos márgenes que caen casi juntos (la cita está cerca) mandarían el mismo mensaje dos veces.
    if (times.some((t) => t.kind === "REMINDER" && Math.abs(t.sendAt.getTime() - sendAt.getTime()) < REMINDER_MIN_GAP_MINUTES * MINUTE)) continue;
    times.push({ kind: "REMINDER", sendAt });
  }
  return times.flatMap((t) => recipients.map((r) => ({ ...r, ...t })));
}

/** Aviso de cancelación: solo si la empresa avisa los cambios y la cita aún no había pasado. */
export function planCancellationNotices(input: {
  startsAt: Date;
  now: Date;
  sendConfirmation: boolean;
  targets: NoticeTargets;
  /** REQUEST_DECLINED cuando lo que se cancela es una solicitud del portal. */
  kind?: "CANCELLATION" | "REQUEST_DECLINED";
}): PlannedNotice[] {
  if (!input.sendConfirmation || input.startsAt.getTime() <= input.now.getTime()) return [];
  const kind = input.kind ?? "CANCELLATION";
  return noticeRecipients(input.targets).map((r) => ({ ...r, kind, sendAt: input.now }));
}

/** Dos intervalos [inicio, fin) se cruzan. */
export const overlaps = (a: { startsAt: Date; endsAt: Date }, b: { startsAt: Date; endsAt: Date }) =>
  a.startsAt.getTime() < b.endsAt.getTime() && b.startsAt.getTime() < a.endsAt.getTime();

/** "60 minutos antes", "2 horas antes", "1 día antes". */
export function describeOffset(minutes: number): string {
  if (minutes % 1440 === 0) return minutes === 1440 ? "1 día antes" : `${minutes / 1440} días antes`;
  if (minutes % 60 === 0) return minutes === 60 ? "1 hora antes" : `${minutes / 60} horas antes`;
  return `${minutes} minutos antes`;
}

// ───────────── Fechas ─────────────

const dayKey = (d: Date, timeZone: string) =>
  new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);

/** "3:00 p. m." */
export function formatTime(d: Date, timeZone = APP_TIME_ZONE): string {
  return new Intl.DateTimeFormat("es-DO", { timeZone, hour: "numeric", minute: "2-digit", hour12: true }).format(d);
}

/** "martes 12 de enero" */
export function formatLongDate(d: Date, timeZone = APP_TIME_ZONE): string {
  return new Intl.DateTimeFormat("es-DO", { timeZone, weekday: "long", day: "numeric", month: "long" }).format(d).replace(",", "");
}

/** "hoy a las 3:00 p. m.", "mañana a las…", "el martes 12 de enero a las…" según el día en que se lea. */
export function describeWhen(startsAt: Date, now: Date, timeZone = APP_TIME_ZONE): string {
  const time = formatTime(startsAt, timeZone);
  const day = dayKey(startsAt, timeZone);
  if (day === dayKey(now, timeZone)) return `hoy a las ${time}`;
  if (day === dayKey(new Date(now.getTime() + 86_400_000), timeZone)) return `mañana a las ${time}`;
  return `el ${formatLongDate(startsAt, timeZone)} a las ${time}`;
}

// ───────────── Qué dice cada aviso ─────────────

export type NoticeContent = {
  businessName: string;
  contactName: string;
  serviceName: string | null;
  staffName: string | null;
  startsAt: Date;
  /** Dirección de la sucursal, si la hay. */
  place: string | null;
  extraMessage: string | null;
  /** Enlace para confirmar o cancelar (si la instancia sabe su dirección pública). */
  link: string | null;
  /** Motivo, en los avisos de solicitud rechazada. */
  reason?: string | null;
  timeZone?: string;
};

/** Avisos que se le mandan al cliente cuando la cita se cae (sin recordatorio ni enlace para confirmar). */
const CLOSING_KINDS: readonly NoticeKind[] = ["CANCELLATION", "REQUEST_DECLINED"];

export type RenderedNotice = { subject: string; text: string; html: string };

const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? name;

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/**
 * Texto de un aviso. WhatsApp: texto plano con *negritas*, corto (se lee en el teléfono). Correo: asunto, texto y una
 * versión HTML sencilla con el mismo contenido.
 */
export function renderNotice(kind: NoticeKind, c: NoticeContent, now: Date): RenderedNotice {
  const tz = c.timeZone ?? APP_TIME_ZONE;
  const when = describeWhen(c.startsAt, now, tz);
  const what = c.serviceName ? `tu cita de ${c.serviceName}` : "tu cita";
  const hello = `Hola ${firstName(c.contactName)},`;

  const dateTime = `${formatLongDate(c.startsAt, tz)}, ${formatTime(c.startsAt, tz)}`;
  const request = c.serviceName ? `tu solicitud de cita de ${c.serviceName}` : "tu solicitud de cita";
  const opening = {
    CONFIRMATION: `${what} en ${c.businessName} quedó agendada para ${when}.`,
    REMINDER: `te recordamos ${what} en ${c.businessName} ${when}.`,
    RESCHEDULE: `${what} en ${c.businessName} cambió: ahora es ${when}.`,
    CANCELLATION: `${what} en ${c.businessName} de ${when} fue cancelada.`,
    REQUEST_RECEIVED: `recibimos ${request} en ${c.businessName} para ${when}. Te avisaremos en cuanto la confirmemos.`,
    REQUEST_DECLINED: `no pudimos aceptar ${request} en ${c.businessName} para ${when}.`,
    BOOKING_ALERT: `hay una cita nueva para ${when}.`,
  }[kind].replace(/\.\./g, "."); // "3:00 p. m.." → "3:00 p. m."
  const subject = {
    CONFIRMATION: `Cita agendada: ${dateTime}`,
    REMINDER: `Recordatorio de tu cita ${when}`,
    RESCHEDULE: `Tu cita cambió: ${dateTime}`,
    CANCELLATION: `Cita cancelada: ${formatLongDate(c.startsAt, tz)}`,
    REQUEST_RECEIVED: `Solicitud de cita recibida: ${dateTime}`,
    REQUEST_DECLINED: `No pudimos aceptar tu solicitud: ${dateTime}`,
    BOOKING_ALERT: `Cita nueva: ${dateTime}`,
  }[kind];

  const closingKind = CLOSING_KINDS.includes(kind);
  const details: string[] = [];
  if (!closingKind) {
    if (c.staffName) details.push(`Te atiende: ${c.staffName}`);
    if (c.place) details.push(`Lugar: ${c.place}`);
  }
  if (kind === "REQUEST_DECLINED" && c.reason?.trim()) details.push(`Motivo: ${c.reason.trim()}`);
  const linkLine =
    c.link && !closingKind
      ? kind === "REQUEST_RECEIVED"
        ? `Puedes verla o cancelarla aquí: ${c.link}`
        : `Confirma o cancela aquí: ${c.link}`
      : null;
  const closing =
    kind === "CANCELLATION"
      ? "Si quieres agendar de nuevo, contáctanos."
      : kind === "REQUEST_DECLINED"
        ? "Si quieres, elige otra hora o contáctanos."
        : null;

  // WhatsApp / texto plano.
  const capitalized = opening.charAt(0).toUpperCase() + opening.slice(1);
  const lines = [hello, kind === "REMINDER" ? opening : capitalized];
  if (details.length) lines.push("", ...details);
  if (c.extraMessage && !closingKind) lines.push("", c.extraMessage.trim());
  if (linkLine) lines.push("", linkLine);
  if (closing) lines.push("", closing);
  const text = lines.join("\n");

  // Correo.
  const p = (s: string) => `<p style="margin:0 0 12px">${escapeHtml(s)}</p>`;
  const html = [
    `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#14232c;max-width:520px">`,
    `<p style="margin:0 0 16px;font-size:13px;color:#5b6b75">${escapeHtml(c.businessName)}</p>`,
    p(hello),
    p(kind === "REMINDER" ? opening : capitalized),
    details.length
      ? `<table style="margin:0 0 12px;border-collapse:collapse">${details
          .map((d) => {
            const [k, ...v] = d.split(": ");
            return `<tr><td style="padding:2px 12px 2px 0;color:#5b6b75">${escapeHtml(k!)}</td><td style="padding:2px 0">${escapeHtml(v.join(": "))}</td></tr>`;
          })
          .join("")}</table>`
      : "",
    c.extraMessage && !closingKind ? p(c.extraMessage.trim()) : "",
    linkLine && c.link
      ? `<p style="margin:20px 0"><a href="${escapeHtml(c.link)}" style="background:#0b6e91;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;display:inline-block">${kind === "REQUEST_RECEIVED" ? "Ver mi solicitud" : "Confirmar o cancelar"}</a></p>`
      : "",
    closing ? p(closing) : "",
    `</div>`,
  ].join("");

  return { subject, text, html };
}

/** Versión para WhatsApp: resalta la fecha con *negritas*. */
export function whatsappText(kind: NoticeKind, c: NoticeContent, now: Date): string {
  const tz = c.timeZone ?? APP_TIME_ZONE;
  const when = describeWhen(c.startsAt, now, tz);
  return renderNotice(kind, c, now).text.replace(when, `*${when}*`);
}

// ───────────── Aviso a la empresa ─────────────

export type BookingAlertContent = {
  businessName: string;
  contactName: string;
  contactPhone: string | null;
  contactEmail: string | null;
  serviceName: string | null;
  staffName: string | null;
  startsAt: Date;
  notes: string | null;
  /** true: es una solicitud que hay que aprobar. */
  needsApproval: boolean;
  /** Enlace a la agenda del panel. */
  link: string | null;
  timeZone?: string;
};

/** Aviso a la empresa de una reserva hecha desde el portal (por correo o al WhatsApp de la empresa). */
export function renderBookingAlert(c: BookingAlertContent, now: Date): RenderedNotice {
  const tz = c.timeZone ?? APP_TIME_ZONE;
  const when = describeWhen(c.startsAt, now, tz);
  const headline = c.needsApproval ? `Solicitud de cita por aprobar para ${when}.` : `Cita nueva reservada en línea para ${when}.`;
  const details = [
    `Cliente: ${c.contactName}`,
    c.contactPhone ? `Teléfono: ${formatPhone(c.contactPhone)}` : null,
    c.contactEmail ? `Correo: ${c.contactEmail}` : null,
    c.serviceName ? `Servicio: ${c.serviceName}` : null,
    c.staffName ? `Con: ${c.staffName}` : null,
    c.notes?.trim() ? `Nota: ${c.notes.trim()}` : null,
  ].filter((d): d is string => d !== null);
  const action = c.link ? `${c.needsApproval ? "Apruébala o recházala" : "Mírala"} en la agenda: ${c.link}` : null;
  const text = [headline, "", ...details, ...(action ? ["", action] : [])].join("\n");
  const subject = `${c.needsApproval ? "Solicitud de cita" : "Cita nueva"}: ${c.contactName}, ${formatLongDate(c.startsAt, tz)} ${formatTime(c.startsAt, tz)}`;
  const html = [
    `<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#14232c;max-width:520px">`,
    `<p style="margin:0 0 16px;font-size:13px;color:#5b6b75">${escapeHtml(c.businessName)} · Reservas en línea</p>`,
    `<p style="margin:0 0 12px"><strong>${escapeHtml(headline)}</strong></p>`,
    `<table style="margin:0 0 12px;border-collapse:collapse">${details
      .map((d) => {
        const [k, ...v] = d.split(": ");
        return `<tr><td style="padding:2px 12px 2px 0;color:#5b6b75">${escapeHtml(k!)}</td><td style="padding:2px 0">${escapeHtml(v.join(": "))}</td></tr>`;
      })
      .join("")}</table>`,
    c.link
      ? `<p style="margin:20px 0"><a href="${escapeHtml(c.link)}" style="background:#0b6e91;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;display:inline-block">${c.needsApproval ? "Aprobar o rechazar" : "Ver en la agenda"}</a></p>`
      : "",
    `</div>`,
  ].join("");
  return { subject, text, html };
}
