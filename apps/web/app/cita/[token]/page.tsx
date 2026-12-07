import type { Metadata } from "next";
import { AppointmentLinkView } from "./appointment-link-view";

export const metadata: Metadata = {
  title: "Tu cita",
  // Página personal de cada enlace: no se indexa ni manda la URL a otros sitios.
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

// Se carga en el navegador con el token del enlace: no puede ser una navegación "instantánea".
export const instant = false;

export default async function Page({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  return <AppointmentLinkView token={token} />;
}
