"use client";

import Link from "next/link";
import { useCallback, useMemo, useState, type FormEvent } from "react";
import {
  ArrowLeft,
  CalendarCheck2,
  CalendarX2,
  ChevronLeft,
  ChevronRight,
  Clock,
  MapPin,
  Phone,
  Plus,
  UserRound,
} from "lucide-react";
import { APPOINTMENT_STATUS_LABEL, type AppointmentStatus } from "@facturacion/core";
import { Badge, Button, ErrorNote, Field, Input, Textarea } from "@/components/ui";
import { ThemeSwitch } from "@/components/theme-switch";
import { STATUS_TONE, dayOf, longDay, minutesOf, timeLabel, todayRd } from "@/lib/agenda";
import { ApiError, errorMessage } from "@/lib/api";
import { money } from "@/lib/format";
import { publicFetch } from "@/lib/public-api";
import { forgetBookings, saveBooking, savedBookings, type SavedBooking } from "@/lib/saved-bookings";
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
/** `notified`: dejó teléfono o correo, así que le llegan los avisos (y el enlace) por mensaje. */
type Summary = { service: Service; staffName: string | null; slot: Slot; notified: boolean };

/** "Cualquiera" en la elección de quién atiende. */
const ANY = "";

type StepKey = "service" | "staff" | "when" | "contact";
const STEP_TITLE: Record<StepKey, string> = {
  service: "¿Qué servicio quieres?",
  staff: "¿Con quién?",
  when: "Elige día y hora",
  contact: "Tus datos",
};

const duration = (m: number) => (m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`);

const rdFormat = (opts: Intl.DateTimeFormatOptions, iso: string) =>
  new Intl.DateTimeFormat("es-DO", { timeZone: "America/Santo_Domingo", ...opts }).format(new Date(iso));
const upperFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function BookingPortal({ slug }: { slug: string }) {
  const fetchInfo = useCallback(() => publicFetch<Info>(`/reservas/${encodeURIComponent(slug)}`), [slug]);
  const info = useQuery(fetchInfo);
  const [booked, setBooked] = useState<(Booked & { summary: Summary }) | null>(null);
  // Se guarda en este navegador para que, al volver a la página, la persona encuentre su cita o solicitud.
  const onBooked = (b: Booked & { summary: Summary }) => {
    const { service, staffName, slot } = b.summary;
    saveBooking(slug, {
      token: b.token,
      serviceName: service.name,
      staffName,
      startsAt: slot.startsAt,
      endsAt: slot.endsAt,
      savedAt: new Date().toISOString(),
    });
    setBooked(b);
  };

  return (
    <div className="flex min-h-screen flex-col bg-background">
      <div className="flex justify-end p-4">
        <ThemeSwitch />
      </div>
      <main className="mx-auto w-full max-w-lg flex-1 px-4 pb-16 sm:px-5">
        {!info.data ? (
          info.error ? (
            <Unavailable message={info.error} />
          ) : (
            <p className="pt-24 text-center text-sm text-zinc-500">Cargando…</p>
          )
        ) : booked ? (
          <Done info={info.data} booked={booked} />
        ) : (
          <Flow slug={slug} info={info.data} onBooked={onBooked} />
        )}
      </main>
    </div>
  );
}

function Unavailable({ message }: { message: string }) {
  return (
    <div className="space-y-3 pt-20 text-center">
      <CalendarX2 className="mx-auto size-10 text-zinc-400" aria-hidden />
      <h1 className="font-display text-2xl font-semibold">Reservas no disponibles</h1>
      <p className="text-sm text-zinc-600 dark:text-zinc-400">{message}</p>
    </div>
  );
}

function Header({ info, compact }: { info: Info; compact: boolean }) {
  return (
    <header className="mb-6 text-center">
      <h1 className={cx("font-display leading-tight font-semibold", compact ? "text-xl" : "text-3xl")}>{info.businessName}</h1>
      {!compact && (info.address || info.businessPhone) && (
        <div className="mt-2 flex flex-wrap justify-center gap-x-4 gap-y-1 text-sm text-zinc-500 dark:text-zinc-400">
          {info.address && (
            <span className="inline-flex items-center gap-1.5">
              <MapPin className="size-4" aria-hidden />
              {info.address}
            </span>
          )}
          {info.businessPhone && (
            <a href={`tel:${info.businessPhone.replace(/[^\d+]/g, "")}`} className="inline-flex items-center gap-1.5 hover:text-foreground">
              <Phone className="size-4" aria-hidden />
              {info.businessPhone}
            </a>
          )}
        </div>
      )}
      {!compact && info.message && (
        <p className="mx-auto mt-4 max-w-md rounded-xl bg-surface-muted px-4 py-3 text-sm leading-relaxed whitespace-pre-line text-zinc-700 dark:text-zinc-300">
          {info.message}
        </p>
      )}
    </header>
  );
}

function Flow({ slug, info, onBooked }: { slug: string; info: Info; onBooked: (b: Booked & { summary: Summary }) => void }) {
  const single = info.services.length === 1 ? info.services[0]! : null;
  const [serviceId, setServiceId] = useState<string | null>(single?.id ?? null);
  const [staffId, setStaffId] = useState<string>(ANY);
  const [day, setDay] = useState<string | null>(single ? (info.days[0] ?? null) : null);
  const [slot, setSlot] = useState<Slot | null>(null);

  const service = info.services.find((s) => s.id === serviceId) ?? null;
  const staffFor = useCallback((s: Service | null) => (s ? info.staff.filter((p) => s.staffIds.includes(p.id)) : []), [info.staff]);
  const staffOptions = useMemo(() => staffFor(service), [staffFor, service]);
  // Con una sola persona para el servicio no hay nada que elegir.
  const chosenStaff = staffOptions.length === 1 ? staffOptions[0]!.id : staffId;
  const staffName = info.staff.find((p) => p.id === chosenStaff)?.name ?? null;

  const steps: StepKey[] = [
    ...(single ? [] : (["service"] as const)),
    ...(staffOptions.length > 1 ? (["staff"] as const) : []),
    "when",
    "contact",
  ];
  const [step, setStep] = useState<StepKey>(single ? (staffFor(single).length > 1 ? "staff" : "when") : "service");
  const index = Math.max(0, steps.indexOf(step));

  const go = (next: StepKey) => {
    setStep(next);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };
  const back = () => index > 0 && go(steps[index - 1]!);

  const fetchSlots = useCallback(async () => {
    if (!serviceId || !day) return null;
    const q = new URLSearchParams({ date: day, serviceId, ...(chosenStaff ? { staffUserId: chosenStaff } : {}) });
    return publicFetch<Slot[]>(`/reservas/${encodeURIComponent(slug)}/horas?${q}`);
  }, [slug, serviceId, day, chosenStaff]);
  const slots = useQuery(fetchSlots);

  if (info.services.length === 0) {
    return (
      <>
        <Header info={info} compact={false} />
        <Unavailable message="Por ahora no hay servicios para reservar en línea. Comunícate con el negocio." />
      </>
    );
  }

  const pickService = (s: Service) => {
    setServiceId(s.id);
    setStaffId(ANY);
    setSlot(null);
    if (!day) setDay(info.days[0] ?? null);
    go(staffFor(s).length > 1 ? "staff" : "when");
  };

  return (
    <>
      <Header info={info} compact={index > 0} />
      {index === 0 && <MyBookings slug={slug} />}

      <div className="mb-5">
        <div className="mb-3 flex items-center justify-between gap-3">
          {index > 0 ? (
            <button
              type="button"
              onClick={back}
              className="-ml-2 inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-sm font-medium text-zinc-600 hover:bg-surface-muted hover:text-foreground dark:text-zinc-400"
            >
              <ArrowLeft className="size-4" aria-hidden />
              Atrás
            </button>
          ) : (
            <span />
          )}
          <span className="text-xs font-medium text-zinc-500 dark:text-zinc-400">
            Paso {index + 1} de {steps.length}
          </span>
        </div>
        <div className="flex gap-1.5" aria-hidden>
          {steps.map((k, i) => (
            <span key={k} className={cx("h-1 flex-1 rounded-full transition-colors", i <= index ? "bg-primary" : "bg-zinc-200 dark:bg-zinc-800")} />
          ))}
        </div>
        <h2 className="mt-5 font-display text-2xl font-semibold">{STEP_TITLE[step]}</h2>
      </div>

      {step === "service" && (
        <div className="space-y-3">
          {info.services.map((s) => (
            <button
              key={s.id}
              type="button"
              onClick={() => pickService(s)}
              className={cx(
                "flex w-full items-center gap-4 rounded-2xl border bg-surface p-4 text-left shadow-card transition-colors",
                serviceId === s.id ? "border-primary ring-2 ring-primary/25" : "border-zinc-200 hover:border-primary/50 dark:border-zinc-800",
              )}
            >
              <span className="size-10 shrink-0 rounded-xl" style={{ backgroundColor: `${s.color}26` }} aria-hidden>
                <span className="m-3.5 block size-3 rounded-full" style={{ backgroundColor: s.color }} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-base font-semibold">{s.name}</span>
                {s.description && <span className="mt-0.5 block text-sm text-zinc-600 dark:text-zinc-400">{s.description}</span>}
                <span className="mt-1 flex items-center gap-3 text-sm text-zinc-500 dark:text-zinc-400">
                  <span className="inline-flex items-center gap-1">
                    <Clock className="size-3.5" aria-hidden />
                    {duration(s.durationMinutes)}
                  </span>
                  {s.price && <span className="font-medium text-foreground">{money(s.price)}</span>}
                </span>
              </span>
              <ChevronRight className="size-5 shrink-0 text-zinc-400" aria-hidden />
            </button>
          ))}
        </div>
      )}

      {step === "staff" && service && (
        <div className="space-y-3">
          {[{ id: ANY, name: "Cualquiera disponible" }, ...staffOptions].map((p) => (
            <button
              key={p.id || "any"}
              type="button"
              onClick={() => {
                setStaffId(p.id);
                setSlot(null);
                go("when");
              }}
              className={cx(
                "flex w-full items-center gap-3 rounded-2xl border bg-surface p-4 text-left shadow-card transition-colors",
                staffId === p.id ? "border-primary ring-2 ring-primary/25" : "border-zinc-200 hover:border-primary/50 dark:border-zinc-800",
              )}
            >
              <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
                <UserRound className="size-5" aria-hidden />
              </span>
              <span className="flex-1 font-semibold">{p.name}</span>
              <ChevronRight className="size-5 text-zinc-400" aria-hidden />
            </button>
          ))}
        </div>
      )}

      {step === "when" && service && (
        <div className="space-y-5">
          <Choice label={service.name} detail={`${duration(service.durationMinutes)}${staffName ? ` · con ${staffName}` : ""}`} />
          {info.days.length === 0 ? (
            <p className="rounded-2xl border border-zinc-200 bg-surface p-5 text-sm text-zinc-600 dark:border-zinc-800 dark:text-zinc-400">
              No hay días disponibles por ahora. Comunícate con el negocio.
            </p>
          ) : (
            <>
              <MonthCalendar
                days={info.days}
                selected={day}
                onPick={(d) => {
                  setDay(d);
                  setSlot(null);
                }}
              />
              {day && (
                <section className="space-y-3">
                  <h3 className="font-semibold">{longDay(day)}</h3>
                  <ErrorNote message={slots.error} />
                  {slots.loading && !slots.data ? (
                    <p className="text-sm text-zinc-500">Buscando horas libres…</p>
                  ) : slots.data && slots.data.length === 0 ? (
                    <NoSlots
                      next={info.days[info.days.indexOf(day) + 1] ?? null}
                      onNext={(d) => {
                        setDay(d);
                        setSlot(null);
                      }}
                    />
                  ) : (
                    <SlotGrid
                      slots={slots.data ?? []}
                      selected={slot}
                      onPick={(s) => {
                        setSlot(s);
                        go("contact");
                      }}
                    />
                  )}
                </section>
              )}
            </>
          )}
        </div>
      )}

      {step === "contact" && service && slot && (
        <ContactStep
          slug={slug}
          info={info}
          service={service}
          staffId={chosenStaff}
          staffName={staffName}
          slot={slot}
          onChange={() => go("when")}
          onConflict={() => {
            setSlot(null);
            slots.reload();
            go("when");
          }}
          onBooked={onBooked}
        />
      )}
    </>
  );
}

type LinkView = { serviceName: string | null; staffName: string | null; startsAt: string; endsAt: string; status: AppointmentStatus };

/** Ya no vale la pena mostrarlas: canceladas, atendidas o ausencias. */
const FINISHED: AppointmentStatus[] = ["CANCELLED", "COMPLETED", "NO_SHOW"];

/** Las citas y solicitudes hechas desde este navegador, con su estado actual (se consulta a la API). */
function MyBookings({ slug }: { slug: string }) {
  const [saved] = useState(() => savedBookings(slug));
  const fetcher = useCallback(async () => {
    if (saved.length === 0) return [];
    const results = await Promise.allSettled(saved.map((b) => publicFetch<LinkView>(`/citas/${encodeURIComponent(b.token)}`)));
    const rows: { booking: SavedBooking; live: LinkView | null }[] = [];
    const gone: string[] = [];
    results.forEach((r, i) => {
      const booking = saved[i]!;
      if (r.status === "fulfilled") {
        if (FINISHED.includes(r.value.status)) gone.push(booking.token);
        else rows.push({ booking, live: r.value });
      } else if (r.reason instanceof ApiError && r.reason.status === 404) {
        gone.push(booking.token);
      } else {
        rows.push({ booking, live: null }); // sin conexión: se muestra con lo guardado
      }
    });
    forgetBookings(slug, gone);
    return rows;
  }, [slug, saved]);
  const list = useQuery(fetcher);
  const rows = list.data ?? [];
  if (rows.length === 0) return null;

  return (
    <section className="mb-8 space-y-2">
      <h2 className="text-sm font-semibold text-zinc-600 dark:text-zinc-400">{rows.length === 1 ? "Tu cita" : "Tus citas"}</h2>
      {rows.map(({ booking, live }) => {
        const startsAt = live?.startsAt ?? booking.startsAt;
        const staff = live?.staffName ?? booking.staffName;
        return (
          <Link
            key={booking.token}
            href={`/cita/${booking.token}`}
            className="flex items-center gap-3 rounded-2xl border border-primary/30 bg-primary/5 p-4 transition-colors hover:border-primary/60"
          >
            <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
              <CalendarCheck2 className="size-5" aria-hidden />
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex flex-wrap items-center gap-2">
                <span className="font-semibold">{live?.serviceName ?? booking.serviceName}</span>
                {live && <Badge tone={STATUS_TONE[live.status] ?? "neutral"}>{APPOINTMENT_STATUS_LABEL[live.status]}</Badge>}
              </span>
              <span className="mt-0.5 block text-sm text-zinc-600 dark:text-zinc-400">
                {longDay(dayOf(startsAt))}, {timeLabel(startsAt)}
                {staff ? ` · con ${staff}` : ""}
              </span>
            </span>
            <span className="shrink-0 text-sm font-medium text-primary">Ver</span>
          </Link>
        );
      })}
    </section>
  );
}

/** Lo ya elegido, en una línea discreta. */
function Choice({ label, detail, onChange }: { label: string; detail: string; onChange?: () => void }) {
  return (
    <div className="flex items-center gap-3 rounded-xl bg-surface-muted px-4 py-3 text-sm">
      <div className="min-w-0 flex-1">
        <p className="font-semibold">{label}</p>
        <p className="text-zinc-600 dark:text-zinc-400">{detail}</p>
      </div>
      {onChange && (
        <button type="button" onClick={onChange} className="shrink-0 font-medium text-primary hover:underline">
          Cambiar
        </button>
      )}
    </div>
  );
}

const WEEKDAYS = ["L", "M", "M", "J", "V", "S", "D"];

/** Mes con los días reservables resaltados; el resto se ve pero no se puede tocar. */
function MonthCalendar({ days, selected, onPick }: { days: string[]; selected: string | null; onPick: (d: string) => void }) {
  const open = useMemo(() => new Set(days), [days]);
  const months = useMemo(() => [...new Set(days.map((d) => d.slice(0, 7)))], [days]);
  const [month, setMonth] = useState(() => (selected ?? days[0]!).slice(0, 7));
  const at = Math.max(0, months.indexOf(month));
  const today = todayRd();

  const [y, m] = month.split("-").map(Number) as [number, number];
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const firstWeekday = (new Date(Date.UTC(y, m - 1, 1)).getUTCDay() + 6) % 7; // lunes = 0
  const cells: (string | null)[] = [
    ...Array.from({ length: firstWeekday }, () => null),
    ...Array.from({ length: daysInMonth }, (_, i) => `${month}-${String(i + 1).padStart(2, "0")}`),
  ];
  const title = upperFirst(rdFormat({ month: "long", year: "numeric" }, `${month}-15T16:00:00Z`));

  return (
    <div className="rounded-2xl border border-zinc-200 bg-surface p-4 shadow-card dark:border-zinc-800">
      <div className="mb-3 flex items-center justify-between">
        <button
          type="button"
          onClick={() => setMonth(months[at - 1]!)}
          disabled={at === 0}
          aria-label="Mes anterior"
          className="rounded-lg p-2 text-zinc-600 hover:bg-surface-muted disabled:opacity-30 disabled:hover:bg-transparent dark:text-zinc-400"
        >
          <ChevronLeft className="size-5" aria-hidden />
        </button>
        <p className="font-semibold">{title}</p>
        <button
          type="button"
          onClick={() => setMonth(months[at + 1]!)}
          disabled={at >= months.length - 1}
          aria-label="Mes siguiente"
          className="rounded-lg p-2 text-zinc-600 hover:bg-surface-muted disabled:opacity-30 disabled:hover:bg-transparent dark:text-zinc-400"
        >
          <ChevronRight className="size-5" aria-hidden />
        </button>
      </div>
      <div className="grid grid-cols-7 gap-y-1.5 text-center">
        {WEEKDAYS.map((w, i) => (
          <span key={i} className="pb-1 text-xs font-medium text-zinc-400">
            {w}
          </span>
        ))}
        {cells.map((d, i) => {
          if (!d) return <span key={`e${i}`} />;
          const num = Number(d.slice(8));
          if (!open.has(d)) {
            return (
              <span key={d} className="mx-auto flex size-10 items-center justify-center text-sm text-zinc-300 dark:text-zinc-700">
                {num}
              </span>
            );
          }
          const on = selected === d;
          return (
            <button
              key={d}
              type="button"
              onClick={() => onPick(d)}
              aria-pressed={on}
              aria-label={longDay(d)}
              className={cx(
                "relative mx-auto flex size-10 items-center justify-center rounded-full text-sm font-semibold tabular-nums transition-colors",
                on ? "bg-primary text-primary-foreground" : "bg-primary/10 text-primary hover:bg-primary/20",
              )}
            >
              {num}
              {d === today && !on && <span className="absolute bottom-1 size-1 rounded-full bg-primary" aria-hidden />}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function NoSlots({ next, onNext }: { next: string | null; onNext: (d: string) => void }) {
  return (
    <div className="rounded-2xl border border-dashed border-zinc-300 p-5 text-center text-sm dark:border-zinc-700">
      <p className="text-zinc-600 dark:text-zinc-400">Ese día ya no quedan horas libres.</p>
      {next && (
        <button type="button" onClick={() => onNext(next)} className="mt-2 font-medium text-primary hover:underline">
          Ver el {longDay(next).toLowerCase()}
        </button>
      )}
    </div>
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
          <div className="grid grid-cols-3 gap-2 sm:grid-cols-4">
            {g.items.map((s) => {
              const on = selected?.startsAt === s.startsAt;
              return (
                <button
                  key={s.startsAt}
                  type="button"
                  onClick={() => onPick(s)}
                  aria-pressed={on}
                  className={cx(
                    "rounded-xl border py-3 text-sm font-semibold tabular-nums transition-colors",
                    on
                      ? "border-primary bg-primary text-primary-foreground"
                      : "border-zinc-200 bg-surface hover:border-primary hover:text-primary dark:border-zinc-800",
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
  slug,
  info,
  service,
  staffId,
  staffName,
  slot,
  onChange,
  onConflict,
  onBooked,
}: {
  slug: string;
  info: Info;
  service: Service;
  staffId: string;
  staffName: string | null;
  slot: Slot;
  onChange: () => void;
  onConflict: () => void;
  onBooked: (b: Booked & { summary: Summary }) => void;
}) {
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  const [notes, setNotes] = useState("");
  const [more, setMore] = useState(false);
  const [website, setWebsite] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
          phone: phone.trim() || null,
          email: email.trim() || null,
          notes: notes.trim() || null,
          website,
        },
      });
      onBooked({ ...booked, summary: { service, staffName, slot, notified: Boolean(phone.trim() || email.trim()) } });
    } catch (err) {
      setError(errorMessage(err));
      if (err instanceof ApiError && err.status === 409 && /hora/.test(err.message)) onConflict();
    } finally {
      setSending(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-5">
      <Choice
        label={service.name}
        detail={`${longDay(dayOf(slot.startsAt))}, ${timeLabel(slot.startsAt)}${staffName ? ` · con ${staffName}` : ""}`}
        onChange={onChange}
      />
      <div className="space-y-4">
        <Field label="Nombre y apellido">
          <Input required minLength={2} maxLength={120} autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} className="py-2.5 text-base" />
        </Field>
        <Field label="Teléfono (WhatsApp, opcional)" hint="Si lo pones, ahí te llegan la confirmación y los recordatorios.">
          <Input
            type="tel"
            inputMode="tel"
            autoComplete="tel"
            placeholder="809 555 1234"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            className="py-2.5 text-base"
          />
        </Field>
        {more ? (
          <>
            <Field label="Correo (opcional)">
              <Input type="email" autoComplete="email" maxLength={200} value={email} onChange={(e) => setEmail(e.target.value)} className="py-2.5 text-base" />
            </Field>
            <Field label="¿Algo que debamos saber? (opcional)">
              <Textarea rows={2} maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value)} className="text-base" />
            </Field>
          </>
        ) : (
          <button type="button" onClick={() => setMore(true)} className="inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline">
            <Plus className="size-4" aria-hidden />
            Agregar correo o una nota
          </button>
        )}
      </div>
      {/* Campo trampa para robots: oculto para las personas. */}
      <div aria-hidden className="absolute -left-[9999px] h-0 overflow-hidden">
        <label>
          Sitio web
          <input tabIndex={-1} autoComplete="off" value={website} onChange={(e) => setWebsite(e.target.value)} />
        </label>
      </div>
      <ErrorNote message={error} />
      <div className="space-y-2">
        <Button type="submit" disabled={sending} className="w-full py-3 text-base">
          {sending ? "Enviando…" : info.requiresApproval ? "Enviar solicitud" : "Confirmar cita"}
        </Button>
        {info.requiresApproval && (
          <p className="text-center text-xs text-zinc-500 dark:text-zinc-400">
            {info.businessName} revisa tu solicitud
            {phone.trim() || email.trim() ? ` y te confirma por ${[phone.trim() && "WhatsApp", email.trim() && "correo"].filter(Boolean).join(" y ")}` : "; vuelve a esta página para ver si la aprobó"}.
          </p>
        )}
      </div>
    </form>
  );
}

function Done({ info, booked }: { info: Info; booked: Booked & { summary: Summary } }) {
  const { service, staffName, slot, notified } = booked.summary;
  const requested = booked.status === "REQUESTED";
  return (
    <div className="pt-6 text-center">
      <span className="mx-auto flex size-16 items-center justify-center rounded-full bg-primary/10">
        <CalendarCheck2 className="size-8 text-primary" aria-hidden />
      </span>
      <h1 className="mt-4 font-display text-2xl font-semibold">{requested ? "¡Solicitud enviada!" : "¡Listo, tu cita está reservada!"}</h1>
      <p className="mx-auto mt-2 max-w-sm text-sm text-zinc-600 dark:text-zinc-400">
        {requested
          ? notified
            ? `${info.businessName} revisará tu solicitud y te avisará cuando la confirme.`
            : `${info.businessName} revisará tu solicitud. Vuelve a esta página para ver si la confirmó.`
          : `Te esperamos en ${info.businessName}.${notified ? " Te enviaremos un recordatorio antes de la cita." : ""}`}
      </p>
      <div className="mt-6 rounded-2xl border border-zinc-200 bg-surface p-5 text-left shadow-card dark:border-zinc-800">
        <p className="font-semibold">{service.name}</p>
        <p className="mt-1 text-sm">
          {longDay(dayOf(slot.startsAt))}, de {timeLabel(slot.startsAt)} a {timeLabel(slot.endsAt)}
        </p>
        {staffName && <p className="mt-0.5 text-sm text-zinc-600 dark:text-zinc-400">con {staffName}</p>}
        {info.address && (
          <p className="mt-3 inline-flex items-center gap-1.5 text-sm text-zinc-600 dark:text-zinc-400">
            <MapPin className="size-4" aria-hidden />
            {info.address}
          </p>
        )}
      </div>
      <div className="mt-5 flex flex-col gap-2">
        <Link
          href={`/cita/${booked.token}`}
          className="rounded-xl bg-primary px-4 py-3 text-sm font-semibold text-primary-foreground hover:opacity-90"
        >
          Ver o cancelar mi {requested ? "solicitud" : "cita"}
        </Link>
        <button type="button" onClick={() => window.location.reload()} className="rounded-xl px-4 py-2.5 text-sm font-medium text-primary hover:underline">
          Reservar otra
        </button>
      </div>
      <p className="mt-3 text-xs text-zinc-500 dark:text-zinc-400">
        {notified ? "También te enviamos el enlace por mensaje." : "Quedó guardada en este navegador: al volver a esta página la verás arriba."}
      </p>
    </div>
  );
}

