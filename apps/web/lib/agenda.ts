import { APP_TIME_ZONE, formatTime } from "@facturacion/core";

/**
 * Fechas de la agenda en hora de Santo Domingo, sin importar la zona del navegador: la República Dominicana está en
 * UTC−4 todo el año (sin horario de verano), así que basta un desplazamiento fijo.
 */
export const RD_OFFSET = "-04:00";
const OFFSET_MS = -4 * 3_600_000;
const DAY_MS = 86_400_000;

/** "2026-12-06" en hora de RD. */
export const dayOf = (d: Date | string) => new Date(new Date(d).getTime() + OFFSET_MS).toISOString().slice(0, 10);

/** Minutos desde la medianoche de RD. */
export const minutesOf = (d: Date | string) => {
  const local = new Date(new Date(d).getTime() + OFFSET_MS);
  return local.getUTCHours() * 60 + local.getUTCMinutes();
};

/** "10:30" (para los campos de hora). */
export const hhmm = (minutes: number) =>
  `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/** Fecha y hora de RD → ISO con su desplazamiento ("2026-12-06T10:30:00-04:00"). */
export const rdIso = (day: string, time: string) => `${day}T${time}:00${RD_OFFSET}`;

/** Medianoche de RD de ese día, como instante. */
export const startOfDay = (day: string) => new Date(rdIso(day, "00:00"));

export const addDays = (day: string, n: number) => dayOf(new Date(startOfDay(day).getTime() + n * DAY_MS + 12 * 3_600_000));

/** Lunes de la semana del día dado. */
export function weekStart(day: string) {
  const weekday = new Date(`${day}T12:00:00Z`).getUTCDay(); // 0 = domingo
  return addDays(day, weekday === 0 ? -6 : 1 - weekday);
}

export const todayRd = () => dayOf(new Date());

const fmt = (opts: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("es-DO", { timeZone: APP_TIME_ZONE, ...opts });

const upperFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
/** "Lun 7" */
export const shortDay = (day: string) =>
  upperFirst(fmt({ weekday: "short", day: "numeric" }).format(new Date(`${day}T16:00:00Z`)).replace(".", ""));
/** "Lunes, 7 de diciembre" */
export const longDay = (day: string) =>
  upperFirst(fmt({ weekday: "long", day: "numeric", month: "long" }).format(new Date(`${day}T16:00:00Z`)));
/** "7 – 13 de diciembre de 2026" */
export function rangeLabel(from: string, to: string) {
  const a = new Date(`${from}T16:00:00Z`);
  const b = new Date(`${to}T16:00:00Z`);
  const sameMonth = from.slice(0, 7) === to.slice(0, 7);
  return sameMonth
    ? `${fmt({ day: "numeric" }).format(a)} – ${fmt({ day: "numeric", month: "long", year: "numeric" }).format(b)}`
    : `${fmt({ day: "numeric", month: "short" }).format(a)} – ${fmt({ day: "numeric", month: "short", year: "numeric" }).format(b)}`;
}

export const timeLabel = (d: Date | string) => formatTime(new Date(d));

/** Para colocar citas que se cruzan una al lado de la otra: carril de cada una y cuántos carriles tiene su grupo. */
export function layoutLanes<T extends { id: string; startsAt: string; endsAt: string }>(items: T[]) {
  const sorted = [...items].sort((a, b) => a.startsAt.localeCompare(b.startsAt) || b.endsAt.localeCompare(a.endsAt));
  const out = new Map<string, { lane: number; lanes: number }>();
  let group: { id: string; lane: number }[] = [];
  let groupEnd = "";
  let laneEnds: string[] = [];
  const close = () => {
    const lanes = laneEnds.length;
    for (const g of group) out.set(g.id, { lane: g.lane, lanes });
    group = [];
    laneEnds = [];
  };
  for (const item of sorted) {
    if (group.length && item.startsAt >= groupEnd) close();
    let lane = laneEnds.findIndex((end) => end <= item.startsAt);
    if (lane === -1) {
      lane = laneEnds.length;
      laneEnds.push(item.endsAt);
    } else laneEnds[lane] = item.endsAt;
    group.push({ id: item.id, lane });
    if (item.endsAt > groupEnd || group.length === 1) groupEnd = item.endsAt > groupEnd ? item.endsAt : groupEnd;
  }
  close();
  return out;
}

export const STATUS_TONE: Record<string, "neutral" | "success" | "warning" | "danger" | "info"> = {
  REQUESTED: "warning",
  SCHEDULED: "info",
  CONFIRMED: "success",
  COMPLETED: "neutral",
  CANCELLED: "danger",
  NO_SHOW: "warning",
};

export const NOTICE_KIND_LABEL: Record<string, string> = {
  CONFIRMATION: "Agendada",
  REMINDER: "Recordatorio",
  RESCHEDULE: "Cambio de hora",
  CANCELLATION: "Cancelación",
  REQUEST_RECEIVED: "Solicitud recibida",
  REQUEST_DECLINED: "Solicitud rechazada",
  BOOKING_ALERT: "Aviso a la empresa",
};

export const NOTICE_STATE: Record<string, { label: string; tone: "neutral" | "success" | "warning" | "danger" | "info" }> = {
  PENDING: { label: "Programado", tone: "info" },
  SENT: { label: "Enviado", tone: "success" },
  FAILED: { label: "Falló", tone: "danger" },
  CANCELLED: { label: "Anulado", tone: "neutral" },
  SKIPPED: { label: "No enviado", tone: "warning" },
};

export const CHANNEL_LABEL: Record<string, string> = { EMAIL: "Correo", WHATSAPP: "WhatsApp" };

/** Opciones de recordatorio que ofrece el panel (minutos antes de la cita). */
export const OFFSET_PRESETS = [15, 30, 60, 120, 180, 360, 720, 1440, 2880, 4320, 10080];
