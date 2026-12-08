/**
 * Reservas en línea: qué días y horas puede elegir un cliente en el portal y quién lo atiende. Lógica pura: la usa la
 * API para ofrecer horas y para volver a comprobarlas al guardar (dos personas pueden pedir la misma hora a la vez).
 *
 * Las fechas del portal son días de la República Dominicana ("AAAA-MM-DD") y las horas, minutos desde medianoche en
 * esa zona (UTC−4 fijo, sin horario de verano).
 */

/** Diferencia de la hora dominicana con UTC, en minutos. */
export const RD_UTC_OFFSET_MINUTES = -240;

const MINUTE = 60_000;
const DAY = 86_400_000;

/** Un tramo abierto del día: [inicio, fin) en minutos desde medianoche. */
export type HourRange = [number, number];
/** Horario de cada día de la semana: índice 0 = domingo … 6 = sábado. */
export type WeeklyHours = HourRange[][];

/** Lunes a sábado de 9:00 a 6:00 p. m.; domingo cerrado. */
export const DEFAULT_WEEKLY_HOURS: WeeklyHours = [[], [[540, 1080]], [[540, 1080]], [[540, 1080]], [[540, 1080]], [[540, 1080]], [[540, 1080]]];

export const WEEKDAY_LABEL = ["Domingo", "Lunes", "Martes", "Miércoles", "Jueves", "Viernes", "Sábado"] as const;

/** Intervalos de horas de inicio permitidos en el portal. */
export const BOOKING_SLOT_OPTIONS = [10, 15, 20, 30, 45, 60] as const;
export const BOOKING_MAX_DAYS_LIMIT = 180;
export const MAX_RANGES_PER_DAY = 4;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** "2026-12-07" es una fecha real. */
export function isIsoDate(s: string): boolean {
  if (!DATE_RE.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

/**
 * Valida y ordena un horario semanal (lo que llega de la base o del panel). Devuelve null si no tiene forma de horario:
 * 7 días, cada tramo dentro del día, con fin después del inicio y sin cruzarse con otro.
 */
export function cleanWeeklyHours(raw: unknown): WeeklyHours | null {
  if (!Array.isArray(raw) || raw.length !== 7) return null;
  const out: WeeklyHours = [];
  for (const day of raw) {
    if (!Array.isArray(day) || day.length > MAX_RANGES_PER_DAY) return null;
    const ranges: HourRange[] = [];
    for (const r of day) {
      if (!Array.isArray(r) || r.length !== 2) return null;
      const [a, b] = r as unknown[];
      if (!Number.isInteger(a) || !Number.isInteger(b)) return null;
      const start = a as number;
      const end = b as number;
      if (start < 0 || end > 1440 || end <= start) return null;
      ranges.push([start, end]);
    }
    ranges.sort((x, y) => x[0] - y[0]);
    for (let i = 1; i < ranges.length; i++) if (ranges[i]![0] < ranges[i - 1]![1]) return null;
    out.push(ranges);
  }
  return out;
}

/** El día dominicano ("AAAA-MM-DD") de un instante. */
export function rdDate(d: Date): string {
  return new Date(d.getTime() + RD_UTC_OFFSET_MINUTES * MINUTE).toISOString().slice(0, 10);
}

/** El instante de un día dominicano a cierta hora (minutos desde medianoche). */
export function rdInstant(date: string, minutes: number): Date {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d) + (minutes - RD_UTC_OFFSET_MINUTES) * MINUTE);
}

export function addDaysToDate(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d) + days * DAY).toISOString().slice(0, 10);
}

/** 0 = domingo. */
export function weekdayOf(date: string): number {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

export type BookingRules = {
  weeklyHours: WeeklyHours;
  closedDates: readonly string[];
  /** Cada cuántos minutos se ofrece una hora de inicio, contando desde que abre cada tramo. */
  slotMinutes: number;
  minNoticeMinutes: number;
  maxDays: number;
};

/** Días (desde hoy) en que el negocio abre y todavía se puede reservar. No mira lo ocupado. */
export function openBookingDays(rules: BookingRules, now: Date): string[] {
  const today = rdDate(now);
  const earliest = now.getTime() + rules.minNoticeMinutes * MINUTE;
  const days: string[] = [];
  for (let i = 0; i <= rules.maxDays; i++) {
    const date = addDaysToDate(today, i);
    if (rules.closedDates.includes(date)) continue;
    const ranges = rules.weeklyHours[weekdayOf(date)] ?? [];
    // Un día cuyo último tramo cierra antes de la anticipación mínima ya no sirve.
    if (ranges.some(([, end]) => rdInstant(date, end).getTime() > earliest)) days.push(date);
  }
  return days;
}

/** Algo que ocupa a alguien: una cita o una solicitud por aprobar. */
export type BusyInterval = { staffUserId: string | null; startsAt: Date; endsAt: Date };

export type BookingSlot = {
  startsAt: Date;
  endsAt: Date;
  /** Quiénes están libres a esa hora (vacío en una agenda sin personas). */
  staffIds: string[];
};

const clash = (b: BusyInterval, start: number, end: number) => b.startsAt.getTime() < end && start < b.endsAt.getTime();

/**
 * Horas que se pueden reservar un día para un servicio de `durationMinutes`.
 *
 * - `staffIds` son quienes pueden atenderlo; una hora sirve si al menos uno está libre. Con `null` la agenda es de un
 *   solo recurso: cualquier cita que se cruce la ocupa.
 * - El servicio tiene que caber completo dentro del tramo abierto.
 */
export function availableSlots(input: {
  date: string;
  durationMinutes: number;
  rules: BookingRules;
  staffIds: readonly string[] | null;
  busy: readonly BusyInterval[];
  now: Date;
}): BookingSlot[] {
  const { date, durationMinutes, rules, staffIds, busy, now } = input;
  if (!isIsoDate(date) || durationMinutes <= 0 || rules.slotMinutes <= 0) return [];
  if (staffIds !== null && staffIds.length === 0) return [];
  if (!openBookingDays(rules, now).includes(date)) return [];

  const earliest = now.getTime() + rules.minNoticeMinutes * MINUTE;
  const slots: BookingSlot[] = [];
  for (const [open, close] of rules.weeklyHours[weekdayOf(date)] ?? []) {
    for (let m = open; m + durationMinutes <= close; m += rules.slotMinutes) {
      const start = rdInstant(date, m).getTime();
      if (start < earliest) continue;
      const end = start + durationMinutes * MINUTE;
      if (staffIds === null) {
        if (busy.some((b) => clash(b, start, end))) continue;
        slots.push({ startsAt: new Date(start), endsAt: new Date(end), staffIds: [] });
        continue;
      }
      const free = staffIds.filter((id) => !busy.some((b) => b.staffUserId === id && clash(b, start, end)));
      if (free.length) slots.push({ startsAt: new Date(start), endsAt: new Date(end), staffIds: free });
    }
  }
  return slots;
}

/**
 * Para "cualquiera": entre quienes están libres, el que menos citas tiene ese día (reparte el trabajo); a igualdad, el
 * primero de la lista.
 */
export function pickStaff(free: readonly string[], busy: readonly BusyInterval[], date: string): string | null {
  let best: string | null = null;
  let bestLoad = Infinity;
  for (const id of free) {
    const load = busy.filter((b) => b.staffUserId === id && rdDate(b.startsAt) === date).length;
    if (load < bestLoad) {
      best = id;
      bestLoad = load;
    }
  }
  return best;
}

/** "9:00 a. m. – 6:00 p. m." para mostrar un tramo. */
export function formatRange([start, end]: HourRange): string {
  const fmt = (m: number) => {
    const h = Math.floor(m / 60) % 24;
    const min = m % 60;
    const suffix = h < 12 ? "a. m." : "p. m.";
    return `${h % 12 === 0 ? 12 : h % 12}:${String(min).padStart(2, "0")} ${suffix}`;
  };
  return `${fmt(start)} – ${end === 1440 ? "12:00 a. m." : fmt(end)}`;
}
