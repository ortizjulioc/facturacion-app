"use client";

import Link from "next/link";
import { useCallback, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { CalendarCheck2, CalendarX2, Clock, MapPin, Phone, Send, Sparkles } from "lucide-react";
import { Button, ErrorNote, Field, Input, Textarea } from "@/components/ui";
import { ThemeSwitch } from "@/components/theme-switch";
import { dayOf, longDay, minutesOf, timeLabel } from "@/lib/agenda";
import { ApiError, errorMessage } from "@/lib/api";
import { money } from "@/lib/format";
import { publicFetch } from "@/lib/public-api";
import { cx } from "@/lib/styles";
import { useQuery } from "@/lib/use-query";

type Service = {
  id: string;
  name: string;
  description: string | null;
  durationMinutes: number;
  price: string | null;
  color: string;
  staffIds: string[];
};
type Info = {
  businessName: string;
  businessPhone: string | null;
  address: string | null;
  message: string | null;
  requiresApproval: boolean;
  days: string[];
  staff: { id: string; name: string }[];
  services: Service[];
};
type Slot = { startsAt: string; endsAt: string; staffIds: string[] };
type Booked = { token: string; status: "REQUESTED" | "SCHEDULED" };

/** "Cualquiera" en la elección de quién atiende. */
const ANY = "";

const duration = (m: number) => (m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`);

const dayParts = (day: string) => {
  const d = new Date(`${day}T16:00:00Z`);
  const f = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("es-DO", { timeZone: "America/Santo_Domingo", ...o }).format(d);
  return { weekday: f({ weekday: "short" }).replace(".", ""), num: f({ day: "numeric" }), month: f({ month: "short" }).replace(".", "") };
};

export function BookingPortal({ slug }: { slug: string }) {
  const fetchInfo = useCallback(() => publicFetch<Info>(`/reservas/${encodeURIComponent(slug)}`), [slug]);
  const info = useQuery(fetchInfo);
  const [booked, setBooked] = useState<(Booked & { summary: Summary }) | null>(null);

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <div className="flex justify-end p-4">
        <ThemeSwitch />
      </div>
      <main className="mx-auto w-full max-w-2xl flex-1 px-5 pb-20">
        {!info.data ? (
          info.error ? (
            <Unavailable message={info.error} />
          ) : (
            <p className="pt-24 text-center text-sm text-zinc-500">Cargando…</p>
          )
        ) : booked ? (
          <Done info={info.data} booked={booked} />
        ) : (
          <Flow slug={slug} info={info.data} onBooked={setBooked} />
        )}
      </main>
    </div>
  );
}

function Unavailable({ message }: { message: string }) {
  return (
    <div className="space-y-3 pt-24 text-center">
      <CalendarX2 className="mx-auto size-10 text-zinc-400" aria-hidden />
      <h1 className="font-display text-2xl font-semibold">Reservas no disponibles</h1>
      <p className="text-sm text-zinc-600 dark:text-zinc-400">{message}</p>
    </div>
  );
}

function Header({ info }: { info: Info }) {
  return (
    <header className="mb-8 overflow-hidden rounded-2xl bg-ink-950 px-6 py-6 text-white shadow-pop">
      <p className="flex items-center gap-1.5 text-sm text-ink-400">
        <Sparkles className="size-4" aria-hidden />
        Reserva tu cita
      </p>
      <h1 className="mt-1 font-display text-3xl leading-tight font-semibold">{info.businessName}</h1>
      {(info.address || info.businessPhone) && (
        <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-sm text-white/75">
          {info.address && (
            <span className="inline-flex items-center gap-1.5">
              <MapPin className="size-4" aria-hidden />
              {info.address}
            </span>
          )}
          {info.businessPhone && (
            <a href={`tel:${info.businessPhone.replace(/[^\d+]/g, "")}`} className="inline-flex items-center gap-1.5 hover:text-white">
              <Phone className="size-4" aria-hidden />
              {info.businessPhone}
            </a>
          )}
        </div>
      )}
      {info.message && <p className="mt-4 text-sm leading-relaxed whitespace-pre-line text-white/85">{info.message}</p>}
    </header>
  );
}

type Summary = { service: Service; staffName: string | null; slot: Slot };

function Flow({ slug, info, onBooked }: { slug: string; info: Info; onBooked: (b: Booked & { summary: Summary }) => void }) {
  const [serviceId, setServiceId] = useState<string | null>(info.services.length === 1 ? info.services[0]!.id : null);
  const [staffId, setStaffId] = useState<string>(ANY);
  const [day, setDay] = useState<string | null>(null);
  const [slot, setSlot] = useState<Slot | null>(null);
  const service = info.services.find((s) => s.id === serviceId) ?? null;
  const staffOptions = useMemo(
    () => (service ? info.staff.filter((p) => service.staffIds.includes(p.id)) : []),
    [service, info.staff],
  );
  // Con una sola persona para el servicio no hay nada que elegir.
  const chosenStaff = staffOptions.length === 1 ? staffOptions[0]!.id : staffId;

  const fetchSlots = useCallback(async () => {
    if (!serviceId || !day) return null;
    const q = new URLSearchParams({ date: day, serviceId, ...(chosenStaff ? { staffUserId: chosenStaff } : {}) });
    return publicFetch<Slot[]>(`/reservas/${encodeURIComponent(slug)}/horas?${q}`);
  }, [slug, serviceId, day, chosenStaff]);
  const slots = useQuery(fetchSlots);

  const pickService = (id: string) => {
    setServiceId(id);
    setStaffId(ANY);
    setSlot(null);
  };

  if (info.services.length === 0) {
    return (
      <>
        <Header info={info} />
        <Unavailable message="Por ahora no hay servicios para reservar en línea. Comunícate con el negocio." />
      </>
    );
  }

  return (
    <>
      <Header info={info} />
      <div className="space-y-8">
        <Step n={1} title="Elige el servicio">
          <div className="grid gap-3 sm:grid-cols-2">
            {info.services.map((s) => (
              <button
                key={s.id}
                type="button"
                onClick={() => pickService(s.id)}
                aria-pressed={serviceId === s.id}
                className={cx(
                  "flex gap-3 rounded-xl border bg-surface p-4 text-left shadow-card transition-colors",
                  serviceId === s.id
                    ? "border-primary ring-2 ring-primary/30"
                    : "border-zinc-200 hover:border-zinc-300 dark:border-zinc-800 dark:hover:border-zinc-700",
                )}
              >
                <span className="mt-1 size-3 shrink-0 rounded-full" style={{ backgroundColor: s.color }} aria-hidden />
                <span className="min-w-0 flex-1">
                  <span className="block font-semibold">{s.name}</span>
                  {s.description && <span className="mt-0.5 block text-sm text-zinc-600 dark:text-zinc-400">{s.description}</span>}
                  <span className="mt-2 flex items-center gap-3 text-sm text-zinc-500 dark:text-zinc-400">
                    <span className="inline-flex items-center gap-1">
                      <Clock className="size-3.5" aria-hidden />
                      {duration(s.durationMinutes)}
                    </span>
                    {s.price && <span className="font-medium text-foreground">{money(s.price)}</span>}
                  </span>
                </span>
              </button>
            ))}
          </div>
        </Step>

        {service && staffOptions.length > 1 && (
          <Step n={2} title="¿Con quién?">
            <div className="flex flex-wrap gap-2">
              {[{ id: ANY, name: "Cualquiera" }, ...staffOptions].map((p) => (
                <Chip
                  key={p.id || "any"}
                  on={staffId === p.id}
                  onClick={() => {
                    setStaffId(p.id);
                    setSlot(null);
                  }}
                >
                  {p.name}
                </Chip>
              ))}
            </div>
          </Step>
        )}

        {service && (
          <Step n={staffOptions.length > 1 ? 3 : 2} title="Elige el día">
            {info.days.length === 0 ? (
              <p className="text-sm text-zinc-600 dark:text-zinc-400">No hay días disponibles por ahora.</p>
            ) : (
              <div className="-mx-5 flex snap-x scroll-px-5 gap-2 overflow-x-auto px-5 pb-2 sm:mx-0 sm:scroll-px-0 sm:px-0">
                {info.days.map((d) => {
                  const p = dayParts(d);
                  const on = day === d;
                  return (
                    <button
                      key={d}
                      type="button"
                      onClick={() => {
                        setDay(d);
                        setSlot(null);
                      }}
                      aria-pressed={on}
                      aria-label={longDay(d)}
                      className={cx(
                        "flex w-16 shrink-0 snap-start flex-col items-center rounded-xl border py-2.5 transition-colors",
                        on
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-zinc-200 bg-surface hover:border-zinc-300 dark:border-zinc-800 dark:hover:border-zinc-700",
                      )}
                    >
                      <span className={cx("text-xs capitalize", on ? "opacity-90" : "text-zinc-500 dark:text-zinc-400")}>{p.weekday}</span>
                      <span className="text-xl font-semibold tabular-nums">{p.num}</span>
                      <span className={cx("text-xs capitalize", on ? "opacity-90" : "text-zinc-500 dark:text-zinc-400")}>{p.month}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </Step>
        )}

        {service && day && (
          <Step n={staffOptions.length > 1 ? 4 : 3} title={`Elige la hora · ${longDay(day)}`}>
            <ErrorNote message={slots.error} />
            {slots.loading && !slots.data ? (
              <p className="text-sm text-zinc-500">Buscando horas libres…</p>
            ) : slots.data && slots.data.length === 0 ? (
              <p className="text-sm text-zinc-600 dark:text-zinc-400">Ese día ya no quedan horas libres. Prueba con otro.</p>
            ) : (
              <SlotGrid slots={slots.data ?? []} selected={slot} onPick={setSlot} />
            )}
          </Step>
        )}

        {service && slot && (
          <ContactStep
            n={staffOptions.length > 1 ? 5 : 4}
            slug={slug}
            info={info}
            service={service}
            staffId={chosenStaff}
            slot={slot}
            onConflict={() => {
              setSlot(null);
              slots.reload();
            }}
            onBooked={onBooked}
          />
        )}
      </div>
    </>
  );
}

function SlotGrid({ slots, selected, onPick }: { slots: Slot[]; selected: Slot | null; onPick: (s: Slot) => void }) {
  const groups = [
    { label: "Mañana", items: slots.filter((s) => minutesOf(s.startsAt) < 720) },
    { label: "Tarde", items: slots.filter((s) => minutesOf(s.startsAt) >= 720 && minutesOf(s.startsAt) < 1080) },
    { label: "Noche", items: slots.filter((s) => minutesOf(s.startsAt) >= 1080) },
  ].filter((g) => g.items.length > 0);
  return (
    <div className="space-y-4">
      {groups.map((g) => (
        <div key={g.label}>
          <p className="mb-2 text-xs font-medium tracking-wide text-zinc-500 uppercase dark:text-zinc-400">{g.label}</p>
          <div className="grid grid-cols-3 gap-2 sm:grid-cols-5">
            {g.items.map((s) => {
              const on = selected?.startsAt === s.startsAt;
              return (
                <button
                  key={s.startsAt}
                  type="button"
                  onClick={() => onPick(s)}
                  aria-pressed={on}
                  className={cx(
                    "rounded-lg border py-2 text-sm font-medium tabular-nums transition-colors",
                    on
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-zinc-200 bg-surface hover:border-primary/60 dark:border-zinc-800",
                  )}
                >
                  {timeLabel(s.startsAt)}
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </div>
  );
}

function ContactStep({
  n,
  slug,
  info,
  service,
  staffId,
  slot,
  onConflict,
  onBooked,
}: {
  n: number;
  slug: string;
  info: Info;
  service: Service;
  staffId: string;
  slot: Slot;
  onConflict: () => void;
  onBooked: (b: Booked & { summary: Summary }) => void;
}) {
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [notes, setNotes] = useState("");
  const [website, setWebsite] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const staffName = info.staff.find((p) => p.id === staffId)?.name ?? null;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setSending(true);
    setError(null);
    try {
      const booked = await publicFetch<Booked>(`/reservas/${encodeURIComponent(slug)}`, {
        method: "POST",
        body: {
          serviceId: service.id,
          staffUserId: staffId || null,
          startsAt: slot.startsAt,
          name,
          phone,
          email: email.trim() || null,
          notes: notes.trim() || null,
          website,
        },
      });
      onBooked({ ...booked, summary: { service, staffName, slot } });
    } catch (err) {
      setError(errorMessage(err));
      if (err instanceof ApiError && err.status === 409 && /hora/.test(err.message)) onConflict();
    } finally {
      setSending(false);
    }
  }

  return (
    <Step n={n} title="Tus datos">
      <form onSubmit={submit} className="space-y-4 rounded-2xl border border-zinc-200 bg-surface p-5 shadow-card dark:border-zinc-800">
        <p className="rounded-lg bg-surface-muted px-3 py-2 text-sm">
          <strong>{service.name}</strong> · {longDay(dayOf(slot.startsAt))}, {timeLabel(slot.startsAt)}
          {staffName ? ` · con ${staffName}` : ""}
        </p>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Nombre y apellido">
            <Input required minLength={2} maxLength={120} autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="Teléfono (WhatsApp)" hint="Te llegan ahí la confirmación y los recordatorios.">
            <Input required inputMode="tel" autoComplete="tel" placeholder="809 555 1234" value={phone} onChange={(e) => setPhone(e.target.value)} />
          </Field>
        </div>
        <Field label="Correo (opcional)">
          <Input type="email" autoComplete="email" maxLength={200} value={email} onChange={(e) => setEmail(e.target.value)} />
        </Field>
        <Field label="¿Algo que debamos saber? (opcional)">
          <Textarea rows={2} maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </Field>
        {/* Campo trampa para robots: oculto para las personas. */}
        <div aria-hidden className="absolute -left-[9999px] h-0 overflow-hidden">
          <label>
            Sitio web
            <input tabIndex={-1} autoComplete="off" value={website} onChange={(e) => setWebsite(e.target.value)} />
          </label>
        </div>
        <ErrorNote message={error} />
        <Button type="submit" disabled={sending} className="w-full py-2.5 text-base">
          <Send className="size-4" aria-hidden />
          {sending ? "Enviando…" : info.requiresApproval ? "Enviar solicitud" : "Reservar cita"}
        </Button>
        {info.requiresApproval && (
          <p className="text-center text-xs text-zinc-500 dark:text-zinc-400">
            El negocio revisa tu solicitud y te confirma por WhatsApp{email.trim() ? " y correo" : ""}.
          </p>
        )}
      </form>
    </Step>
  );
}

function Done({ info, booked }: { info: Info; booked: Booked & { summary: Summary } }) {
  const { service, staffName, slot } = booked.summary;
  const requested = booked.status === "REQUESTED";
  return (
    <div className="pt-10">
      <div className="overflow-hidden rounded-2xl border border-zinc-200 bg-surface text-center shadow-pop dark:border-zinc-800">
        <div className="space-y-3 px-6 pt-8 pb-6">
          <CalendarCheck2 className="mx-auto size-12 text-primary" aria-hidden />
          <h1 className="font-display text-2xl font-semibold">{requested ? "¡Solicitud enviada!" : "¡Cita reservada!"}</h1>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            {requested
              ? `${info.businessName} revisará tu solicitud y te avisará cuando la confirme.`
              : `Te esperamos en ${info.businessName}. Te enviaremos recordatorios antes de la cita.`}
          </p>
        </div>
        <dl className="space-y-1 border-t border-zinc-200 bg-surface-muted px-6 py-4 text-sm dark:border-zinc-800">
          <div className="font-semibold">{service.name}</div>
          <div>
            {longDay(dayOf(slot.startsAt))}, de {timeLabel(slot.startsAt)} a {timeLabel(slot.endsAt)}
          </div>
          {staffName && <div className="text-zinc-600 dark:text-zinc-400">con {staffName}</div>}
        </dl>
        <div className="flex flex-col gap-2 p-5 sm:flex-row sm:justify-center">
          <Link href={`/cita/${booked.token}`} className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground">
            Ver o cancelar mi {requested ? "solicitud" : "cita"}
          </Link>
          <button type="button" onClick={() => window.location.reload()} className="rounded-lg px-4 py-2 text-sm font-medium text-primary hover:underline">
            Reservar otra
          </button>
        </div>
      </div>
      <p className="mt-4 text-center text-xs text-zinc-500 dark:text-zinc-400">Guarda el enlace «Ver o cancelar»: también te llega por mensaje.</p>
    </div>
  );
}

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <section className="space-y-3">
      <h2 className="flex items-center gap-2.5 font-display text-lg font-semibold">
        <span className="flex size-7 items-center justify-center rounded-full bg-primary/10 text-sm font-semibold text-primary">{n}</span>
        {title}
      </h2>
      {children}
    </section>
  );
}

function Chip({ on, onClick, children }: { on: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={on}
      className={cx(
        "rounded-full border px-4 py-1.5 text-sm transition-colors",
        on
          ? "border-primary bg-primary text-primary-foreground"
          : "border-zinc-300 bg-surface text-zinc-700 hover:border-zinc-400 dark:border-zinc-700 dark:text-zinc-300",
      )}
    >
      {children}
    </button>
  );
}
