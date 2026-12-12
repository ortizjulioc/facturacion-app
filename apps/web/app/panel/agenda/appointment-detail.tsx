"use client";

import { useCallback, useState, type ReactNode } from "react";
import { CalendarClock, Check, Globe, Link2, Mail, MessageCircle, Pencil, UserRound, X } from "lucide-react";
import {
  APPOINTMENT_STATUS_LABEL,
  ACTIVE_APPOINTMENT_STATUSES,
  formatPhone,
  type AppointmentStatus,
} from "@facturacion/core";
import { Badge, Button, ErrorNote, Modal } from "@/components/ui";
import { useDialogs } from "@/components/dialogs";
import { usePanel } from "@/components/panel-context";
import { api, errorMessage, unwrap } from "@/lib/api";
import { CHANNEL_LABEL, NOTICE_KIND_LABEL, NOTICE_STATE, STATUS_TONE, longDay, timeLabel, dayOf } from "@/lib/agenda";
import { formatDateTime } from "@/lib/format";
import { useNowMinute } from "@/lib/use-now";
import { useQuery } from "@/lib/use-query";
import { loadAppointment, serviceColor, setAppointmentStatus, type AppointmentDetail } from "./data";
import { useRequestActions } from "./request-actions";

type Status = AppointmentStatus;

/** La persona cerró el diálogo de rechazo sin confirmar. */
class DeclineSkipped extends Error {}

export function AppointmentDetailModal({
  id,
  onClose,
  onChanged,
  onEdit,
}: {
  id: string;
  onClose: () => void;
  onChanged: () => void;
  onEdit: (a: AppointmentDetail) => void;
}) {
  const { confirm, prompt, toast } = useDialogs();
  const requestActions = useRequestActions();
  const panel = usePanel();
  /** Manejar la agenda (editar, cambiar estado, recordar) y aprobar solicitudes son permisos distintos. */
  const canBook = panel.can("citas.usar");
  const canApprove = panel.can("citas.aprobar");
  const fetcher = useCallback(() => loadAppointment(id), [id]);
  const detail = useQuery(fetcher);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const a = detail.data;

  async function run(action: () => Promise<unknown>, done: string) {
    setBusy(true);
    setError(null);
    try {
      await action();
      toast(done);
      detail.reload();
      onChanged();
    } catch (e) {
      if (!(e instanceof DeclineSkipped)) setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const setStatus = (status: Exclude<Status, "REQUESTED">, reason?: string | null, done = "Cita actualizada") =>
    run(() => setAppointmentStatus(id, status, { reason }), done);

  async function cancel() {
    const reason = await prompt({ title: "Cancelar la cita", label: "Motivo (opcional)", confirmLabel: "Cancelar cita" });
    if (reason === null) return;
    await setStatus("CANCELLED", reason.trim() || null, "Cita cancelada");
  }

  async function remind(channel: "EMAIL" | "WHATSAPP") {
    const ok = await confirm({
      title: `Enviar recordatorio por ${CHANNEL_LABEL[channel]}`,
      message: "Sale en el próximo minuto, además de los recordatorios programados.",
      confirmLabel: "Enviar",
    });
    if (!ok) return;
    await run(
      async () => unwrap(await api.v1.appointments[":id"].remind.$post({ param: { id }, json: { channels: [channel] } })),
      "Recordatorio en camino",
    );
  }

  async function copyLink() {
    try {
      const { data } = await unwrap(await api.v1.appointments[":id"].link.$get({ param: { id } }));
      await navigator.clipboard.writeText(`${window.location.origin}/cita/${data.token}`);
      toast("Enlace copiado: la persona puede confirmar o cancelar desde ahí");
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  async function approve() {
    setBusy(true);
    setError(null);
    try {
      if (await requestActions.approve(id)) {
        toast("Solicitud aprobada: se le avisó al cliente");
        detail.reload();
        onChanged();
      }
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const decline = () =>
    run(async () => {
      if (!(await requestActions.decline(id))) throw new DeclineSkipped();
    }, "Solicitud rechazada: se le avisó al cliente");

  const requested = a?.status === "REQUESTED";
  const active = a ? ACTIVE_APPOINTMENT_STATUSES.includes(a.status as Status) : false;
  const now = useNowMinute();
  const upcoming = a && now !== null ? new Date(a.startsAt).getTime() > now : false;

  return (
    <Modal open onClose={onClose} title={a ? a.contactName : "Cita"}>
      {!a ? (
        detail.error ? <ErrorNote message={detail.error} /> : <p className="text-sm text-zinc-500">Cargando…</p>
      ) : (
        <div className="space-y-5">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={STATUS_TONE[a.status]}>{APPOINTMENT_STATUS_LABEL[a.status as Status]}</Badge>
            {a.bookedOnline && (
              <span className="inline-flex items-center gap-1 text-xs text-zinc-500 dark:text-zinc-400">
                <Globe className="size-3.5" aria-hidden />
                Reservada en línea
              </span>
            )}
            {a.service && (
              <span className="inline-flex items-center gap-1.5 text-sm text-zinc-600 dark:text-zinc-300">
                <span className="size-2.5 rounded-full" style={{ backgroundColor: serviceColor(a) }} aria-hidden />
                {a.service.name}
              </span>
            )}
          </div>

          <dl className="grid gap-3 text-sm">
            <Row icon={<CalendarClock className="size-4" aria-hidden />} label="Cuándo">
              {longDay(dayOf(a.startsAt))}, de {timeLabel(a.startsAt)} a {timeLabel(a.endsAt)}
            </Row>
            <Row icon={<UserRound className="size-4" aria-hidden />} label="Atiende">
              {a.staff?.name ?? "Sin asignar"}
              {a.branch ? ` · ${a.branch.name}` : ""}
            </Row>
            {a.contactPhone && (
              <Row icon={<MessageCircle className="size-4" aria-hidden />} label="WhatsApp">
                <a
                  href={`https://wa.me/${a.contactPhone}`}
                  target="_blank"
                  rel="noreferrer"
                  className="text-primary underline-offset-2 hover:underline"
                >
                  {formatPhone(a.contactPhone)}
                </a>
              </Row>
            )}
            {a.contactEmail && (
              <Row icon={<Mail className="size-4" aria-hidden />} label="Correo">
                <a href={`mailto:${a.contactEmail}`} className="text-primary underline-offset-2 hover:underline">
                  {a.contactEmail}
                </a>
              </Row>
            )}
          </dl>

          {a.notes && <p className="rounded-lg bg-surface-muted px-3 py-2 text-sm whitespace-pre-line">{a.notes}</p>}
          {a.status === "CANCELLED" && a.cancelReason && (
            <p className="text-sm text-zinc-600 dark:text-zinc-400">Motivo de la cancelación: {a.cancelReason}</p>
          )}

          {requested && canApprove && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-300/70 bg-amber-50/60 p-3 dark:border-amber-900/70 dark:bg-amber-950/20">
              <p className="mr-auto text-sm">El cliente pidió esta hora desde el portal. ¿La aceptas?</p>
              <Button disabled={busy} onClick={approve}>
                <Check className="size-4" aria-hidden />
                Aprobar
              </Button>
              <Button variant="secondary" disabled={busy} onClick={decline}>
                <X className="size-4" aria-hidden />
                Rechazar
              </Button>
            </div>
          )}

          {canBook && (
          <div className="flex flex-wrap gap-2">
            {(active || requested) && (
              <Button variant="secondary" disabled={busy} onClick={() => onEdit(a)}>
                <Pencil className="size-4" aria-hidden />
                Editar o mover
              </Button>
            )}
            {a.status === "SCHEDULED" && (
              <Button variant="secondary" disabled={busy} onClick={() => setStatus("CONFIRMED", null, "Cita confirmada")}>
                Confirmada
              </Button>
            )}
            {active && (
              <Button variant="secondary" disabled={busy} onClick={() => setStatus("COMPLETED", null, "Cita marcada como atendida")}>
                Atendida
              </Button>
            )}
            {active && !upcoming && (
              <Button variant="secondary" disabled={busy} onClick={() => setStatus("NO_SHOW", null, "Marcada: no vino")}>
                No vino
              </Button>
            )}
            {active && (
              <Button variant="danger" disabled={busy} onClick={cancel}>
                Cancelar cita
              </Button>
            )}
            {!active && !requested && (
              <Button variant="secondary" disabled={busy} onClick={() => setStatus("SCHEDULED", null, "Cita reactivada")}>
                Reactivar
              </Button>
            )}
          </div>
          )}

          {canBook && active && upcoming && (
            <section className="space-y-2">
              <h3 className="text-sm font-semibold">Enviar recordatorio ahora</h3>
              <div className="flex flex-wrap gap-2">
                <Button variant="secondary" disabled={busy || !a.contactPhone} onClick={() => remind("WHATSAPP")}>
                  <MessageCircle className="size-4" aria-hidden />
                  WhatsApp
                </Button>
                <Button variant="secondary" disabled={busy || !a.contactEmail} onClick={() => remind("EMAIL")}>
                  <Mail className="size-4" aria-hidden />
                  Correo
                </Button>
                <Button variant="ghost" onClick={copyLink}>
                  <Link2 className="size-4" aria-hidden />
                  Copiar enlace para confirmar
                </Button>
              </div>
            </section>
          )}

          <ErrorNote message={error} />

          <section className="space-y-2">
            <h3 className="text-sm font-semibold">Avisos</h3>
            {a.notices.length === 0 ? (
              <p className="text-sm text-zinc-500 dark:text-zinc-400">
                Sin avisos: la cita no tiene teléfono ni correo, o los canales están apagados.
              </p>
            ) : (
              <ul className="divide-y divide-zinc-100 rounded-lg border border-zinc-200 text-sm dark:divide-zinc-800/70 dark:border-zinc-800">
                {a.notices.map((n) => {
                  const state = NOTICE_STATE[n.state] ?? { label: n.state, tone: "neutral" as const };
                  return (
                    <li key={n.id} className="flex items-start justify-between gap-3 px-3 py-2">
                      <div className="min-w-0">
                        <p className="font-medium">
                          {NOTICE_KIND_LABEL[n.kind] ?? n.kind} · {CHANNEL_LABEL[n.channel] ?? n.channel}
                        </p>
                        <p className="text-xs text-zinc-500 dark:text-zinc-400">
                          {n.state === "SENT" ? `Enviado ${formatDateTime(n.sentAt)}` : `Programado ${formatDateTime(n.sendAt)}`}
                          {n.lastError && n.state !== "SENT" ? ` · ${n.lastError}` : ""}
                        </p>
                      </div>
                      <Badge tone={state.tone}>{state.label}</Badge>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        </div>
      )}
    </Modal>
  );
}

function Row({ icon, label, children }: { icon: ReactNode; label: string; children: ReactNode }) {
  return (
    <div className="flex items-start gap-3">
      <dt className="mt-0.5 text-zinc-400" title={label}>
        {icon}
        <span className="sr-only">{label}</span>
      </dt>
      <dd>{children}</dd>
    </div>
  );
}
