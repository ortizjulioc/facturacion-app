"use client";

import { useDialogs } from "@/components/dialogs";
import { ApiError } from "@/lib/api";
import { setAppointmentStatus } from "./data";

/**
 * Aprobar y rechazar solicitudes del portal, con sus preguntas: el motivo del rechazo (le llega al cliente) y, si la
 * hora ya choca con otra cita, si se aprueba de todos modos.
 */
export function useRequestActions() {
  const { confirm, prompt } = useDialogs();

  /** true si quedó aprobada; false si la persona desistió. Lanza los demás errores. */
  async function approve(id: string): Promise<boolean> {
    try {
      await setAppointmentStatus(id, "SCHEDULED");
      return true;
    } catch (e) {
      if (!(e instanceof ApiError) || e.status !== 409) throw e;
      const ok = await confirm({
        title: "La hora choca con otra cita",
        message: `${e.message}. ¿Aprobarla de todos modos?`,
        confirmLabel: "Aprobar igual",
      });
      if (!ok) return false;
      await setAppointmentStatus(id, "SCHEDULED", { allowOverlap: true });
      return true;
    }
  }

  async function decline(id: string): Promise<boolean> {
    const reason = await prompt({
      title: "Rechazar la solicitud",
      label: "Motivo (opcional; se le envía al cliente)",
      confirmLabel: "Rechazar",
    });
    if (reason === null) return false;
    await setAppointmentStatus(id, "CANCELLED", { reason: reason.trim() || null });
    return true;
  }

  return { approve, decline };
}
