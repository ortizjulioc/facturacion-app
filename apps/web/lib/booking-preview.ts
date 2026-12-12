import { headers } from "next/headers";

/** Dirección interna de la API (en Dokploy, la red interna; en local, la pública). */
const INTERNAL_API = process.env.API_INTERNAL_URL ?? process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001";

export type BookingPreview = { businessName: string; message: string | null; services: string[] };

/** Lo que muestra la vista previa del enlace del portal (WhatsApp, redes). null si el portal no existe o está apagado. */
export async function bookingPreview(slug: string): Promise<BookingPreview | null> {
  try {
    const res = await fetch(`${INTERNAL_API}/public/reservas/${encodeURIComponent(slug)}`, { cache: "no-store" });
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: { businessName: string; message: string | null; services: { name: string }[] } };
    if (!body.data) return null;
    return { businessName: body.data.businessName, message: body.data.message, services: body.data.services.map((s) => s.name) };
  } catch {
    return null;
  }
}

/**
 * Origen público de la web, para las URL absolutas de la vista previa. Detrás de Cloudflare (SSL flexible) la petición
 * llega a Traefik por http, así que fuera de localhost se asume https: es como la ven las personas.
 */
export async function publicOrigin(): Promise<string> {
  const h = await headers();
  const host = h.get("x-forwarded-host")?.split(",")[0]?.trim() || h.get("host") || "localhost:3000";
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
  return `${local ? "http" : "https"}://${host}`;
}
