"use client";

import { useCallback, useState, type ReactNode } from "react";
import Link from "next/link";
import { CalendarCheck2, CalendarClock, CalendarPlus, CalendarX2, MapPin, Phone, UserRound } from "lucide-react";
import { APPOINTMENT_STATUS_LABEL, type AppointmentStatus } from "@facturacion/core";
import { Badge, Button, ErrorNote, buttonStyles } from "@/components/ui";
import { ThemeSwitch } from "@/components/theme-switch";
import { STATUS_TONE, dayOf, longDay, timeLabel } from "@/lib/agenda";
import { API_URL, ApiError, errorMessage } from "@/lib/api";
import { useQuery } from "@/lib/use-query";

type View = {
  businessName: string;
  businessPhone: string | null;
  contactName: string;
  serviceName: string | null;
  staffName: string | null;
  place: string | null;
  startsAt: string;
  endsAt: string;
  status: AppointmentStatus;
  canChange: boolean;
  bookingSlug: string | null;
};

/** Sin sesión: la única llave es el token del enlace, así que se usa `fetch` sin cookies. */
async function call(token: string, action?: "confirm" | "cancel"): Promise<View> {
  const res = await fetch(`${API_URL}/public/citas/${encodeURIComponent(token)}${action ? `/${action}` : ""}`, {
    method: action ? "POST" : "GET",
    credentials: "omit",
    cache: "no-store",
  });
  const body = (await res.json().catch(() => null)) as { data?: View; error?: string } | null;
  if (!res.ok || !body?.data) throw new ApiError(body?.error ?? "No pudimos cargar la cita", res.status);
  return body.data;
}

export function AppointmentLinkView({ token }: { token: string }) {
  const fetcher = useCallback(() => call(token), [token]);
  const loaded = useQuery(fetcher);
  const [override, setOverride] = useState<View | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [askCancel, setAskCancel] = useState(false);
  const v = override ?? loaded.data;

  async function act(action: "confirm" | "cancel") {
    setBusy(true);
    setError(null);
    try {
      setOverride(await call(token, action));
      setAskCancel(false);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <div className="flex justify-end p-4">
        <ThemeSwitch />
      </div>
      <main className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center px-5 pb-16">
        {!v ? (
          loaded.error ? (
            <div className="space-y-3 text-center">
              <CalendarX2 className="mx-auto size-10 text-zinc-400" aria-hidden />
              <h1 className="font-display text-2xl font-semibold">Enlace no disponible</h1>
              <p className="text-sm text-zinc-600 dark:text-zinc-400">{loaded.error}</p>
            </div>
          ) : (
            <p className="text-center text-sm text-zinc-500">Cargando tu cita…</p>
          )
        ) : (
          <article className="overflow-hidden rounded-2xl border border-zinc-200 bg-surface shadow-pop dark:border-zinc-800">
            <header className="bg-ink-950 px-6 py-5 text-white">
              <p className="text-sm text-ink-400">{v.status === "REQUESTED" ? "Tu solicitud de cita en" : "Tu cita en"}</p>
              <h1 className="font-display text-2xl leading-tight font-semibold">{v.businessName || "el negocio"}</h1>
            </header>
            <div className="space-y-5 p-6">
              <div className="flex items-center justify-between gap-3">
                <p className="text-sm text-zinc-600 dark:text-zinc-400">
                  Hola, <strong className="text-foreground">{v.contactName}</strong>
                </p>
                <Badge tone={STATUS_TONE[v.status]}>{APPOINTMENT_STATUS_LABEL[v.status]}</Badge>
              </div>

              <ul className="space-y-3 text-sm">
                <Item icon={<CalendarClock className="size-4" aria-hidden />}>
                  <span className="font-semibold">{longDay(dayOf(v.startsAt))}</span>
                  <span className="block text-zinc-600 dark:text-zinc-400">
                    de {timeLabel(v.startsAt)} a {timeLabel(v.endsAt)}
                  </span>
                </Item>
                {(v.serviceName || v.staffName) && (
                  <Item icon={<UserRound className="size-4" aria-hidden />}>
                    {[v.serviceName, v.staffName && `con ${v.staffName}`].filter(Boolean).join(" ")}
                  </Item>
                )}
                {v.place && <Item icon={<MapPin className="size-4" aria-hidden />}>{v.place}</Item>}
                {v.businessPhone && (
                  <Item icon={<Phone className="size-4" aria-hidden />}>
                    <a href={`tel:${v.businessPhone.replace(/[^\d+]/g, "")}`} className="text-primary hover:underline">
                      {v.businessPhone}
                    </a>
                  </Item>
                )}
              </ul>

              {v.status === "REQUESTED" && v.canChange && (
                <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
                  Tu solicitud espera la aprobación del negocio. Te avisaremos por mensaje cuando la confirme.
                </p>
              )}

              <ErrorNote message={error} />

              {v.canChange ? (
                askCancel ? (
                  <div className="space-y-3 rounded-xl border border-red-200 bg-red-50 p-4 dark:border-red-900 dark:bg-red-950/40">
                    <p className="text-sm font-medium">
                      {v.status === "REQUESTED" ? "¿Seguro que quieres retirar la solicitud?" : "¿Seguro que quieres cancelar la cita?"}
                    </p>
                    <div className="flex gap-2">
                      <Button variant="danger" disabled={busy} onClick={() => act("cancel")}>
                        Sí, cancelar
                      </Button>
                      <Button variant="secondary" disabled={busy} onClick={() => setAskCancel(false)}>
                        No
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-col gap-2 sm:flex-row">
                    {v.status === "SCHEDULED" && (
                      <Button className="flex-1" disabled={busy} onClick={() => act("confirm")}>
                        <CalendarCheck2 className="size-4" aria-hidden />
                        Confirmar asistencia
                      </Button>
                    )}
                    <Button variant="secondary" className="flex-1" disabled={busy} onClick={() => setAskCancel(true)}>
                      {v.status === "REQUESTED" ? "Retirar solicitud" : "No podré ir"}
                    </Button>
                  </div>
                )
              ) : (
                <p className="rounded-lg bg-surface-muted px-3 py-2 text-sm text-zinc-600 dark:text-zinc-400">
                  {v.status === "CANCELLED"
                    ? "Esta cita está cancelada. Si quieres otra fecha, reserva de nuevo o comunícate con el negocio."
                    : v.status === "CONFIRMED" || v.status === "SCHEDULED"
                      ? "La cita ya empezó o pasó."
                      : "Esta cita ya se cerró."}
                </p>
              )}
              {v.canChange && v.status === "CONFIRMED" && !askCancel && (
                <p className="text-center text-sm text-emerald-700 dark:text-emerald-400">¡Gracias! Tu asistencia está confirmada.</p>
              )}
            </div>
            {v.bookingSlug && (
              <footer className="border-t border-zinc-200 p-4 dark:border-zinc-800">
                <Link href={`/reservar/${v.bookingSlug}`} className={buttonStyles(v.canChange ? "secondary" : "primary", "w-full")}>
                  <CalendarPlus className="size-4" aria-hidden />
                  Reservar otra cita
                </Link>
              </footer>
            )}
          </article>
        )}
      </main>
    </div>
  );
}

function Item({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <li className="flex items-start gap-3">
      <span className="mt-0.5 text-zinc-400">{icon}</span>
      <span>{children}</span>
    </li>
  );
}
