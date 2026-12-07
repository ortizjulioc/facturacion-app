import { describe, expect, it } from "vitest";
import {
  cleanReminderOffsets,
  describeOffset,
  describeWhen,
  formatPhone,
  normalizePhone,
  overlaps,
  planAppointmentNotices,
  planCancellationNotices,
  renderNotice,
  whatsappText,
} from "./appointments";

// 2030-03-12 es martes. 14:00 UTC = 10:00 a. m. en Santo Domingo (UTC−4).
const at = (iso: string) => new Date(iso);
const both = { email: "ana@example.com", phone: "18095551234", emailEnabled: true, whatsappEnabled: true };

describe("teléfonos", () => {
  it("diez dígitos son un número dominicano y se le pone el 1", () => {
    expect(normalizePhone("(809) 555-1234")).toBe("18095551234");
    expect(normalizePhone("+1 829 555 0000")).toBe("18295550000");
    expect(normalizePhone("34 600 123 456")).toBe("34600123456");
    expect(normalizePhone("123")).toBeNull();
    expect(formatPhone("18095551234")).toBe("+1 809 555 1234");
  });
});

describe("planAppointmentNotices", () => {
  const startsAt = at("2030-03-12T14:00:00Z");

  it("aviso al agendar y un recordatorio por cada margen, por los dos canales", () => {
    const plan = planAppointmentNotices({
      startsAt,
      now: at("2030-03-10T12:00:00Z"),
      offsets: [120, 1440],
      sendConfirmation: true,
      immediate: "CONFIRMATION",
      targets: both,
    });
    expect(plan.map((n) => `${n.kind}/${n.channel}/${n.sendAt.toISOString()}`)).toEqual([
      "CONFIRMATION/WHATSAPP/2030-03-10T12:00:00.000Z",
      "CONFIRMATION/EMAIL/2030-03-10T12:00:00.000Z",
      "REMINDER/WHATSAPP/2030-03-11T14:00:00.000Z",
      "REMINDER/EMAIL/2030-03-11T14:00:00.000Z",
      "REMINDER/WHATSAPP/2030-03-12T12:00:00.000Z",
      "REMINDER/EMAIL/2030-03-12T12:00:00.000Z",
    ]);
    expect(plan[0]!.recipient).toBe("18095551234");
    expect(plan[1]!.recipient).toBe("ana@example.com");
  });

  it("omite los recordatorios que ya pasaron y los que caen muy cerca del aviso de agendado", () => {
    // Se agenda a las 8:30 (hora RD) una cita de las 10:00: el de 1 día ya pasó y el de 2 horas también.
    const plan = planAppointmentNotices({
      startsAt,
      now: at("2030-03-12T12:30:00Z"),
      offsets: [1440, 120, 60],
      sendConfirmation: true,
      immediate: "CONFIRMATION",
      targets: { ...both, email: null },
    });
    // El de 60 minutos saldría a la media hora del aviso de agendado: se omite.
    expect(plan.map((n) => n.kind)).toEqual(["CONFIRMATION"]);
  });

  it("sin aviso al agendar, los recordatorios cercanos sí salen", () => {
    const plan = planAppointmentNotices({
      startsAt,
      now: at("2030-03-12T12:30:00Z"),
      offsets: [60],
      sendConfirmation: false,
      immediate: "CONFIRMATION",
      targets: { ...both, email: null },
    });
    expect(plan.map((n) => [n.kind, n.sendAt.toISOString()])).toEqual([["REMINDER", "2030-03-12T13:00:00.000Z"]]);
  });

  it("nada para una cita pasada, sin destinatarios o con los canales apagados", () => {
    const base = { offsets: [60], sendConfirmation: true, immediate: "CONFIRMATION" as const };
    expect(planAppointmentNotices({ ...base, startsAt, now: startsAt, targets: both })).toEqual([]);
    expect(
      planAppointmentNotices({ ...base, startsAt, now: at("2030-03-01T00:00:00Z"), targets: { ...both, email: null, phone: null } }),
    ).toEqual([]);
    expect(
      planAppointmentNotices({
        ...base,
        startsAt,
        now: at("2030-03-01T00:00:00Z"),
        targets: { ...both, emailEnabled: false, whatsappEnabled: false },
      }),
    ).toEqual([]);
  });

  it("al reprogramar el aviso inmediato es de cambio", () => {
    const plan = planAppointmentNotices({
      startsAt,
      now: at("2030-03-01T00:00:00Z"),
      offsets: [],
      sendConfirmation: true,
      immediate: "RESCHEDULE",
      targets: { ...both, phone: null },
    });
    expect(plan).toEqual([{ channel: "EMAIL", recipient: "ana@example.com", kind: "RESCHEDULE", sendAt: at("2030-03-01T00:00:00Z") }]);
  });

  it("cancelación solo si se avisan los cambios y la cita no había pasado", () => {
    const now = at("2030-03-11T00:00:00Z");
    expect(planCancellationNotices({ startsAt, now, sendConfirmation: true, targets: both }).map((n) => n.kind)).toEqual([
      "CANCELLATION",
      "CANCELLATION",
    ]);
    expect(planCancellationNotices({ startsAt, now, sendConfirmation: false, targets: both })).toEqual([]);
    expect(planCancellationNotices({ startsAt, now: at("2030-03-13T00:00:00Z"), sendConfirmation: true, targets: both })).toEqual([]);
  });

  it("limpia los márgenes", () => {
    expect(cleanReminderOffsets([120, 1440, 120, 2, 99999, 1.5, 60, 30, 15])).toEqual([1440, 120, 60, 30]);
    expect(describeOffset(1440)).toBe("1 día antes");
    expect(describeOffset(2880)).toBe("2 días antes");
    expect(describeOffset(120)).toBe("2 horas antes");
    expect(describeOffset(45)).toBe("45 minutos antes");
  });

  it("detecta cruces de horario", () => {
    const a = { startsAt: at("2030-03-12T14:00:00Z"), endsAt: at("2030-03-12T14:30:00Z") };
    expect(overlaps(a, { startsAt: at("2030-03-12T14:29:00Z"), endsAt: at("2030-03-12T15:00:00Z") })).toBe(true);
    expect(overlaps(a, { startsAt: at("2030-03-12T14:30:00Z"), endsAt: at("2030-03-12T15:00:00Z") })).toBe(false);
  });
});

describe("texto de los avisos", () => {
  const content = {
    businessName: "Barbería Central",
    contactName: "Ana María Pérez",
    serviceName: "Corte",
    staffName: "Luis",
    startsAt: at("2030-03-12T19:30:00Z"), // 3:30 p. m. en Santo Domingo
    place: "Calle El Conde 10",
    extraMessage: "Llega 10 minutos antes.",
    link: "https://app.example.com/cita/abc",
  };

  it("dice el día relativo en la hora de Santo Domingo", () => {
    const startsAt = content.startsAt;
    expect(describeWhen(startsAt, at("2030-03-12T12:00:00Z"))).toMatch(/^hoy a las 3:30/);
    expect(describeWhen(startsAt, at("2030-03-11T12:00:00Z"))).toMatch(/^mañana a las 3:30/);
    expect(describeWhen(startsAt, at("2030-03-01T12:00:00Z"))).toMatch(/^el martes 12 de marzo a las 3:30/);
    // A las 11 p. m. del lunes en RD ya es martes en UTC, pero la cita sigue siendo "mañana".
    expect(describeWhen(startsAt, at("2030-03-12T03:00:00Z"))).toMatch(/^mañana/);
  });

  it("recordatorio con detalles, mensaje extra y enlace", () => {
    const r = renderNotice("REMINDER", content, at("2030-03-11T19:30:00Z"));
    expect(r.subject).toMatch(/^Recordatorio de tu cita mañana a las 3:30/);
    expect(r.text).toContain("Hola Ana,");
    expect(r.text).toContain("te recordamos tu cita de Corte en Barbería Central mañana a las 3:30");
    expect(r.text).toContain("Te atiende: Luis");
    expect(r.text).toContain("Lugar: Calle El Conde 10");
    expect(r.text).toContain("Llega 10 minutos antes.");
    expect(r.text).toContain("Confirma o cancela aquí: https://app.example.com/cita/abc");
    expect(r.html).toContain('href="https://app.example.com/cita/abc"');
  });

  it("la cancelación no lleva enlace ni detalles, y el HTML escapa lo que escribe la empresa", () => {
    const r = renderNotice("CANCELLATION", { ...content, businessName: "<b>Spa</b>" }, at("2030-03-01T00:00:00Z"));
    expect(r.text).toContain("fue cancelada");
    expect(r.text).not.toContain("Confirma");
    expect(r.text).not.toContain("Te atiende");
    expect(r.html).toContain("&lt;b&gt;Spa&lt;/b&gt;");
    expect(r.html).not.toContain("<b>Spa</b>");
  });

  it("en WhatsApp la fecha va en negritas", () => {
    expect(whatsappText("CONFIRMATION", content, at("2030-03-01T00:00:00Z"))).toContain("*el martes 12 de marzo a las 3:30");
  });
});
