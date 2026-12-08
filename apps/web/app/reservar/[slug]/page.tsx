import type { Metadata } from "next";
import { BookingPortal } from "./booking-portal";

export const metadata: Metadata = {
  title: "Reservar cita",
  referrer: "strict-origin-when-cross-origin",
};

// Horas libres en vivo, pedidas desde el navegador: no puede ser una navegación "instantánea".
export const instant = false;

export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return <BookingPortal slug={slug} />;
}
