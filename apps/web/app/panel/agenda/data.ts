import { api, unwrap } from "@/lib/api";

/** Lecturas de la agenda compartidas por sus pantallas (los tipos salen de las rutas de la API). */

export async function loadAppointments(p: { from: string; to: string; staffUserId?: string; q?: string }) {
  return unwrap(
    await api.v1.appointments.$get({
      query: {
        from: p.from,
        to: p.to,
        ...(p.staffUserId ? { staffUserId: p.staffUserId } : {}),
        ...(p.q ? { q: p.q } : {}),
      },
    }),
  );
}
export type Appointment = Awaited<ReturnType<typeof loadAppointments>>["data"][number];

export async function loadAppointment(id: string) {
  return (await unwrap(await api.v1.appointments[":id"].$get({ param: { id } }))).data;
}
export type AppointmentDetail = Awaited<ReturnType<typeof loadAppointment>>;

export async function loadAgendaBasics() {
  const [settings, services, staff] = await Promise.all([
    api.v1.agenda.settings.$get().then(unwrap),
    api.v1.agenda.services.$get().then(unwrap),
    api.v1.appointments.staff.$get().then(unwrap),
  ]);
  return { settings: settings.data, services: services.data, staff: staff.data };
}
export type AgendaBasics = Awaited<ReturnType<typeof loadAgendaBasics>>;
export type Service = AgendaBasics["services"][number];
export type Settings = AgendaBasics["settings"];

/** Color de un bloque de cita: el del servicio o el primario. */
export const serviceColor = (a: { service: { color: string } | null }) => a.service?.color ?? "#0e7490";

export async function loadRequests() {
  return unwrap(await api.v1.appointments.requests.$get());
}

/** Cambia el estado de una cita (aprobar una solicitud es pasarla a agendada; rechazarla, a cancelada). */
export async function setAppointmentStatus(
  id: string,
  status: "SCHEDULED" | "CONFIRMED" | "COMPLETED" | "CANCELLED" | "NO_SHOW",
  opts: { reason?: string | null; allowOverlap?: boolean } = {},
) {
  return unwrap(
    await api.v1.appointments[":id"].status.$post({
      param: { id },
      json: { status, reason: opts.reason ?? null, ...(opts.allowOverlap ? { allowOverlap: true } : {}) },
    }),
  );
}
