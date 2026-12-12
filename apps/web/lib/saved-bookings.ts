/**
 * Reservas hechas desde este navegador en el portal de un negocio. Solo se guarda lo necesario para volver a encontrarlas
 * (el token del enlace «ver o cancelar» y un resumen); el estado real se consulta a la API cada vez.
 */
export type SavedBooking = {
  token: string;
  serviceName: string;
  staffName: string | null;
  startsAt: string;
  endsAt: string;
  savedAt: string;
};

const MAX = 10;
const key = (slug: string) => `reservas:${slug}`;

function readAll(slug: string): SavedBooking[] {
  try {
    const raw = window.localStorage.getItem(key(slug));
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(list) ? (list as SavedBooking[]).filter((b) => typeof b?.token === "string" && typeof b?.endsAt === "string") : [];
  } catch {
    return []; // almacenamiento bloqueado (modo privado) o dato dañado: como si no hubiera nada
  }
}

function writeAll(slug: string, list: SavedBooking[]) {
  try {
    if (list.length === 0) window.localStorage.removeItem(key(slug));
    else window.localStorage.setItem(key(slug), JSON.stringify(list));
  } catch {
    // sin almacenamiento disponible no se guarda: la reserva igual quedó hecha y el enlace llega por mensaje
  }
}

/** Las que todavía no han terminado, de la más próxima a la más lejana. Las pasadas se borran. */
export function savedBookings(slug: string, now = Date.now()): SavedBooking[] {
  if (typeof window === "undefined") return [];
  const all = readAll(slug);
  const upcoming = all.filter((b) => new Date(b.endsAt).getTime() > now).sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  if (upcoming.length !== all.length) writeAll(slug, upcoming);
  return upcoming;
}

export function saveBooking(slug: string, booking: SavedBooking) {
  const list = [booking, ...readAll(slug).filter((b) => b.token !== booking.token)].slice(0, MAX);
  writeAll(slug, list);
}

export function forgetBookings(slug: string, tokens: string[]) {
  if (tokens.length === 0) return;
  writeAll(slug, readAll(slug).filter((b) => !tokens.includes(b.token)));
}
