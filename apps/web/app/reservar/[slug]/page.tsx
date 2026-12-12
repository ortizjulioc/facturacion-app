import type { Metadata } from "next";
import { bookingPreview, publicOrigin } from "@/lib/booking-preview";
import { BookingPortal } from "./booking-portal";

/** Título, descripción e imagen de la vista previa cuando se comparte el enlace (WhatsApp, Facebook, Instagram…). */
export async function generateMetadata({ params }: PageProps<"/reservar/[slug]">): Promise<Metadata> {
  const { slug } = await params;
  const [info, origin] = await Promise.all([bookingPreview(slug), publicOrigin()]);
  const base = { metadataBase: new URL(origin), referrer: "strict-origin-when-cross-origin" as const };
  if (!info) return { ...base, title: "Reservar cita" };

  const title = `Reserva tu cita · ${info.businessName}`;
  const services = info.services.slice(0, 3).join(", ");
  const description =
    info.message?.replace(/\s+/g, " ").trim().slice(0, 160) ||
    `${services ? `${services}${info.services.length > 3 ? " y más" : ""}. ` : ""}Elige el día y la hora que te convengan, sin llamar ni esperar.`;
  return {
    ...base,
    title,
    description,
    openGraph: { type: "website", title, description, siteName: info.businessName, locale: "es_DO", url: `/reservar/${slug}` },
    twitter: { card: "summary_large_image", title, description },
  };
}

// Horas libres en vivo, pedidas desde el navegador: no puede ser una navegación "instantánea".
export const instant = false;

export default async function Page({ params }: PageProps<"/reservar/[slug]">) {
  const { slug } = await params;
  return <BookingPortal slug={slug} />;
}
