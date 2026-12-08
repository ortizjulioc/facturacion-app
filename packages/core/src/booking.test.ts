import { describe, expect, it } from "vitest";
import { planCancellationNotices, renderBookingAlert, renderNotice } from "./appointments";
import {
  DEFAULT_WEEKLY_HOURS,
  availableSlots,
  cleanWeeklyHours,
  formatRange,
  isIsoDate,
  openBookingDays,
  pickStaff,
  rdDate,
  rdInstant,
  weekdayOf,
  type BookingRules,
} from "./booking";

// 2030-03-12 es martes. 12:00 UTC = 8:00 a. m. en Santo Domingo (UTC−4).
const now = new Date("2030-03-12T12:00:00Z");
const rules: BookingRules = { weeklyHours: DEFAULT_WEEKLY_HOURS, closedDates: [], slotMinutes: 30, minNoticeMinutes: 120, maxDays: 14 };
const times = (slots: { startsAt: Date }[]) => slots.map((s) => s.startsAt.toISOString().slice(11, 16));

describe("fechas dominicanas", () => {
  it("convierte día y hora local a UTC y al revés", () => {
    expect(rdInstant("2030-03-12", 540).toISOString()).toBe("2030-03-12T13:00:00.000Z");
    // 11:00 p. m. del 12 en RD ya es el 13 en UTC.
    expect(rdDate(new Date("2030-03-13T02:30:00Z"))).toBe("2030-03-12");
    expect(weekdayOf("2030-03-12")).toBe(2);
    expect(isIsoDate("2030-02-30")).toBe(false);
    expect(isIsoDate("2030-02-28")).toBe(true);
  });

  it("valida el horario semanal", () => {
    expect(cleanWeeklyHours(DEFAULT_WEEKLY_HOURS)).toEqual(DEFAULT_WEEKLY_HOURS);
    const lunch = [[], [[840, 1080], [540, 720]], [], [], [], [], []];
    expect(cleanWeeklyHours(lunch)?.[1]).toEqual([
      [540, 720],
      [840, 1080],
    ]);
    expect(cleanWeeklyHours([[], [], []])).toBeNull();
    expect(cleanWeeklyHours([[[600, 540]], [], [], [], [], [], []])).toBeNull();
    expect(cleanWeeklyHours([[[540, 720], [700, 800]], [], [], [], [], [], []])).toBeNull();
    expect(cleanWeeklyHours([[[540.5, 720]], [], [], [], [], [], []])).toBeNull();
    expect(formatRange([540, 1080])).toBe("9:00 a. m. – 6:00 p. m.");
  });
});

describe("openBookingDays", () => {
  it("salta los domingos y los días cerrados, y llega hasta el máximo", () => {
    const days = openBookingDays({ ...rules, closedDates: ["2030-03-14"] }, now);
    expect(days[0]).toBe("2030-03-12");
    expect(days).not.toContain("2030-03-14");
    expect(days).not.toContain("2030-03-17"); // domingo
    expect(days.at(-1)).toBe("2030-03-26");
  });

  it("hoy no aparece si ya cerró contando la anticipación", () => {
    const late = new Date("2030-03-12T21:30:00Z"); // 5:30 p. m.
    expect(openBookingDays(rules, late)[0]).toBe("2030-03-13");
  });
});

describe("availableSlots", () => {
  it("ofrece horas desde la anticipación mínima y el servicio cabe completo", () => {
    const slots = availableSlots({ date: "2030-03-12", durationMinutes: 60, rules, staffIds: null, busy: [], now });
    // Ahora son las 8:00; con 2 horas de anticipación la primera es 10:00 (14:00 UTC); la última, 5:00 p. m.
    expect(times(slots)[0]).toBe("14:00");
    expect(times(slots).at(-1)).toBe("21:00");
    expect(slots).toHaveLength(15);
  });

  it("agenda de un solo recurso: cualquier cita ocupa la hora", () => {
    const busy = [{ staffUserId: null, startsAt: new Date("2030-03-13T14:00:00Z"), endsAt: new Date("2030-03-13T15:00:00Z") }];
    const slots = availableSlots({ date: "2030-03-13", durationMinutes: 30, rules, staffIds: null, busy, now });
    expect(times(slots)).not.toContain("14:00");
    expect(times(slots)).not.toContain("14:30");
    expect(times(slots)).toContain("13:30");
    expect(times(slots)).toContain("15:00");
  });

  it("con personas: la hora sirve si alguna está libre y dice quiénes", () => {
    const busy = [
      { staffUserId: "ana", startsAt: new Date("2030-03-13T14:00:00Z"), endsAt: new Date("2030-03-13T15:00:00Z") },
      { staffUserId: "luis", startsAt: new Date("2030-03-13T14:30:00Z"), endsAt: new Date("2030-03-13T15:00:00Z") },
    ];
    const slots = availableSlots({ date: "2030-03-13", durationMinutes: 30, rules, staffIds: ["ana", "luis"], busy, now });
    const at = (t: string) => slots.find((s) => s.startsAt.toISOString().slice(11, 16) === t);
    expect(at("14:00")?.staffIds).toEqual(["luis"]);
    expect(at("14:30")).toBeUndefined();
    expect(at("15:00")?.staffIds).toEqual(["ana", "luis"]);
    expect(availableSlots({ date: "2030-03-13", durationMinutes: 30, rules, staffIds: [], busy: [], now })).toEqual([]);
  });

  it("respeta los tramos del día (hora de almuerzo) y los días cerrados", () => {
    const lunch: BookingRules = { ...rules, weeklyHours: [[], [], [], [[540, 720], [780, 900]], [], [], []] };
    const slots = availableSlots({ date: "2030-03-13", durationMinutes: 60, rules: lunch, staffIds: null, busy: [], now });
    expect(times(slots)).toEqual(["13:00", "13:30", "14:00", "14:30", "15:00", "17:00", "17:30", "18:00"]);
    expect(availableSlots({ date: "2030-03-17", durationMinutes: 30, rules, staffIds: null, busy: [], now })).toEqual([]);
    expect(availableSlots({ date: "2030-04-30", durationMinutes: 30, rules, staffIds: null, busy: [], now })).toEqual([]);
    expect(availableSlots({ date: "2030-03-11", durationMinutes: 30, rules, staffIds: null, busy: [], now })).toEqual([]);
  });

  it("pickStaff reparte: el que menos citas tiene ese día", () => {
    const busy = [
      { staffUserId: "ana", startsAt: new Date("2030-03-13T14:00:00Z"), endsAt: new Date("2030-03-13T15:00:00Z") },
      { staffUserId: "ana", startsAt: new Date("2030-03-13T16:00:00Z"), endsAt: new Date("2030-03-13T17:00:00Z") },
      { staffUserId: "luis", startsAt: new Date("2030-03-13T18:00:00Z"), endsAt: new Date("2030-03-13T19:00:00Z") },
    ];
    expect(pickStaff(["ana", "luis"], busy, "2030-03-13")).toBe("luis");
    expect(pickStaff(["ana", "luis"], busy, "2030-03-14")).toBe("ana");
    expect(pickStaff([], busy, "2030-03-13")).toBeNull();
  });
});

describe("avisos de solicitudes", () => {
  const content = {
    businessName: "Salón Bella",
    contactName: "Ana Pérez",
    serviceName: "Manicure",
    staffName: "Laura",
    startsAt: new Date("2030-03-14T18:00:00Z"),
    place: null,
    extraMessage: "Llega 10 minutos antes",
    link: "https://salon.example/cita/abc",
  };

  it("solicitud recibida: dice que falta la aprobación y deja ver o cancelar", () => {
    const r = renderNotice("REQUEST_RECEIVED", content, now);
    expect(r.subject).toContain("Solicitud de cita recibida");
    expect(r.text).toContain("Recibimos tu solicitud de cita de Manicure en Salón Bella");
    expect(r.text).toContain("Puedes verla o cancelarla aquí: https://salon.example/cita/abc");
    expect(r.html).toContain("Ver mi solicitud");
  });

  it("solicitud rechazada: con el motivo y sin enlace ni nota", () => {
    const r = renderNotice("REQUEST_DECLINED", { ...content, reason: "Ese día no hay manicurista" }, now);
    expect(r.text).toContain("No pudimos aceptar tu solicitud de cita de Manicure en Salón Bella para el jueves 14 de marzo a las 2:00 p. m.\n");
    expect(r.text).toContain("Motivo: Ese día no hay manicurista");
    expect(r.text).not.toContain("https://");
    expect(r.text).not.toContain("Llega 10 minutos antes");
  });

  it("el rechazo se programa como REQUEST_DECLINED", () => {
    const plan = planCancellationNotices({
      startsAt: content.startsAt,
      now,
      sendConfirmation: true,
      kind: "REQUEST_DECLINED",
      targets: { email: null, phone: "18095551234", emailEnabled: true, whatsappEnabled: true },
    });
    expect(plan).toEqual([{ channel: "WHATSAPP", recipient: "18095551234", kind: "REQUEST_DECLINED", sendAt: now }]);
  });

  it("aviso a la empresa con los datos del cliente", () => {
    const r = renderBookingAlert(
      {
        businessName: "Salón Bella",
        contactName: "Ana Pérez",
        contactPhone: "18095551234",
        contactEmail: null,
        serviceName: "Manicure",
        staffName: null,
        startsAt: content.startsAt,
        notes: "Uñas cortas",
        needsApproval: true,
        link: "https://salon.example/panel/agenda",
      },
      now,
    );
    expect(r.subject).toContain("Solicitud de cita: Ana Pérez");
    expect(r.text).toContain("Teléfono: +1 809 555 1234");
    expect(r.text).toContain("Nota: Uñas cortas");
    expect(r.text).toContain("Apruébala o recházala en la agenda");
  });
});
