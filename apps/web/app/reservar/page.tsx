import type { Metadata } from "next";
import { DefaultPortal } from "./default-portal";

export const metadata: Metadata = { title: "Reservar cita" };

// Busca en el navegador el portal de la instancia: no puede ser una navegación "instantánea".
export const instant = false;

/** `/reservar` a secas: en una instancia de un solo negocio lleva a su portal. */
export default function Page() {
  return <DefaultPortal />;
}
