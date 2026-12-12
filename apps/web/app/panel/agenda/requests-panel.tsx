"use client";

import { useState } from "react";
import { Check, Globe, X } from "lucide-react";
import { formatPhone } from "@facturacion/core";
import { Button, ErrorNote } from "@/components/ui";
import { useDialogs } from "@/components/dialogs";
import { usePanel } from "@/components/panel-context";
import { dayOf, longDay, timeLabel } from "@/lib/agenda";
import { errorMessage } from "@/lib/api";
import type { Appointment } from "./data";
import { serviceColor } from "./data";
import { useRequestActions } from "./request-actions";

/** Solicitudes del portal que esperan aprobación, arriba de la agenda. No se pinta si no hay ninguna. */
export function RequestsPanel({
  items,
  onChanged,
  onOpen,
}: {
  items: Appointment[];
  onChanged: () => void;
  onOpen: (id: string) => void;
}) {
  const { toast } = useDialogs();
  const canApprove = usePanel().can("citas.aprobar");
  const { approve, decline } = useRequestActions();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (items.length === 0) return null;

  async function act(id: string, action: (id: string) => Promise<boolean>, done: string) {
    setBusyId(id);
    setError(null);
    try {
      if (await action(id)) {
        toast(done);
        onChanged();
      }
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="overflow-hidden rounded-xl border border-amber-300/70 bg-amber-50/60 shadow-card dark:border-amber-900/70 dark:bg-amber-950/20">
      <header className="flex items-center gap-2 px-4 pt-3 pb-2">
        <Globe className="size-4 text-amber-700 dark:text-amber-400" aria-hidden />
        <h2 className="text-sm font-semibold">
          {items.length === 1 ? "1 solicitud por aprobar" : `${items.length} solicitudes por aprobar`}
        </h2>
        <span className="text-xs text-zinc-600 dark:text-zinc-400">desde el portal de reservas</span>
      </header>
      <ErrorNote message={error} />
      <ul className="divide-y divide-amber-200/70 dark:divide-amber-900/50">
        {items.map((a) => (
          <li key={a.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2.5 text-sm">
            <button onClick={() => onOpen(a.id)} className="flex min-w-0 flex-1 items-center gap-3 text-left">
              <span className="h-8 w-1 shrink-0 rounded-full" style={{ backgroundColor: serviceColor(a) }} aria-hidden />
              <span className="min-w-0">
                <span className="block truncate font-medium hover:underline">{a.contactName}</span>
                <span className="block truncate text-xs text-zinc-600 dark:text-zinc-400">
                  {[
                    `${longDay(dayOf(a.startsAt))}, ${timeLabel(a.startsAt)}`,
                    a.service?.name,
                    a.staff?.name,
                    a.contactPhone ? formatPhone(a.contactPhone) : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </span>
            </button>
            {canApprove ? (
            <div className="flex gap-2">
              <Button disabled={busyId !== null} onClick={() => act(a.id, approve, "Solicitud aprobada: se le avisó al cliente")}>
                <Check className="size-4" aria-hidden />
                Aprobar
              </Button>
              <Button
                variant="secondary"
                disabled={busyId !== null}
                onClick={() => act(a.id, decline, "Solicitud rechazada: se le avisó al cliente")}
              >
                <X className="size-4" aria-hidden />
                Rechazar
              </Button>
            </div>
            ) : (
              <span className="text-xs text-zinc-600 dark:text-zinc-400">Espera que alguien con permiso la apruebe</span>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
