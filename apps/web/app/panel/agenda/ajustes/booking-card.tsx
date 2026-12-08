"use client";

import { useState, type FormEvent } from "react";
import { Copy, ExternalLink, Plus, Trash2 } from "lucide-react";
import { BOOKING_SLOT_OPTIONS, WEEKDAY_LABEL, type HourRange } from "@facturacion/core";
import { Button, Card, Checkbox, ErrorNote, Field, Input, Select, Textarea, buttonStyles } from "@/components/ui";
import { useDialogs } from "@/components/dialogs";
import { api, errorMessage, unwrap } from "@/lib/api";
import { hhmm, longDay, todayRd } from "@/lib/agenda";
import { cx } from "@/lib/styles";
import { useOrigin } from "@/lib/use-now";
import { useQuery } from "@/lib/use-query";
import type { Settings } from "../data";

const loadBooking = async () => {
  const [settings, link, staff] = await Promise.all([
    api.v1.agenda.settings.$get().then(unwrap),
    api.v1.agenda.booking.link.$get().then(unwrap),
    api.v1.appointments.staff.$get().then(unwrap),
  ]);
  return { settings: settings.data, slug: link.data.slug, staff: staff.data };
};
type Loaded = Awaited<ReturnType<typeof loadBooking>>;

/** Lunes primero, como se lee un horario. */
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];
const NOTICE_OPTIONS = [
  { value: 0, label: "Sin mínimo" },
  { value: 30, label: "30 minutos" },
  { value: 60, label: "1 hora" },
  { value: 120, label: "2 horas" },
  { value: 240, label: "4 horas" },
  { value: 720, label: "12 horas" },
  { value: 1440, label: "1 día" },
  { value: 2880, label: "2 días" },
];
const MAX_DAYS_OPTIONS = [7, 14, 21, 30, 45, 60, 90, 180];

const toMinutes = (t: string) => {
  const [h, m] = t.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
};
const timeValue = (m: number) => (m >= 1440 ? "23:59" : hhmm(m));
const fromTimeValue = (t: string) => (t === "23:59" ? 1440 : toMinutes(t));

/** Portal de reservas: encendido, enlace, modo, horario, quiénes atienden y a dónde avisar. */
export function BookingCard() {
  const loaded = useQuery(loadBooking);
  return (
    <Card className="space-y-5">
      <div>
        <h2 className="font-display text-lg font-semibold">Reservas en línea</h2>
        <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
          Una página donde tus clientes eligen servicio, día y hora sin llamar. Puedes aprobar cada solicitud o dejar que se agende sola.
        </p>
      </div>
      <ErrorNote message={loaded.error} />
      {loaded.data && <BookingForm initial={loaded.data} onSaved={loaded.reload} />}
    </Card>
  );
}

function BookingForm({ initial, onSaved }: { initial: Loaded; onSaved: () => void }) {
  const { toast } = useDialogs();
  const origin = useOrigin();
  const [s, setS] = useState<Settings>(initial.settings);
  const [newClosed, setNewClosed] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const link = initial.slug ? `${origin}/reservar/${initial.slug}` : null;

  const setDay = (day: number, ranges: HourRange[]) =>
    setS((cur) => ({ ...cur, weeklyHours: cur.weeklyHours.map((r, i) => (i === day ? ranges : r)) }));

  function toggleStaff(id: string) {
    setS((cur) => ({
      ...cur,
      bookingStaffIds: cur.bookingStaffIds.includes(id) ? cur.bookingStaffIds.filter((x) => x !== id) : [...cur.bookingStaffIds, id],
    }));
  }

  function addClosed() {
    if (!newClosed || s.closedDates.includes(newClosed)) return;
    setS({ ...s, closedDates: [...s.closedDates, newClosed].sort() });
    setNewClosed("");
  }

  async function copy() {
    if (!link) return;
    await navigator.clipboard.writeText(link);
    toast("Enlace copiado: compártelo en tu WhatsApp, Instagram o Google");
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await unwrap(
        await api.v1.agenda.booking.$put({
          json: {
            bookingEnabled: s.bookingEnabled,
            bookingRequiresApproval: s.bookingRequiresApproval,
            bookingSlotMinutes: s.bookingSlotMinutes,
            bookingMinNoticeMinutes: s.bookingMinNoticeMinutes,
            bookingMaxDays: s.bookingMaxDays,
            bookingMessage: s.bookingMessage?.trim() || null,
            bookingStaffIds: s.bookingStaffIds,
            weeklyHours: s.weeklyHours,
            closedDates: s.closedDates.filter((d) => d >= todayRd()),
            alertEmail: s.alertEmail?.trim() || null,
            alertPhone: s.alertPhone?.trim() || null,
          },
        }),
      );
      toast("Reservas en línea guardadas");
      onSaved();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-6">
      <Checkbox
        label="Recibir reservas desde el portal"
        checked={s.bookingEnabled}
        onChange={(e) => setS({ ...s, bookingEnabled: e.target.checked })}
      />

      {link && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-zinc-200 bg-surface-muted px-3 py-2 dark:border-zinc-800">
          <code className="min-w-0 flex-1 truncate text-sm">{link}</code>
          <Button type="button" variant="ghost" onClick={copy}>
            <Copy className="size-4" aria-hidden />
            Copiar
          </Button>
          <a href={link} target="_blank" rel="noreferrer" className={buttonStyles("ghost")}>
            <ExternalLink className="size-4" aria-hidden />
            Abrir
          </a>
          {!initial.settings.bookingEnabled && (
            <p className="w-full text-xs text-zinc-500 dark:text-zinc-400">El enlace funciona cuando guardes con las reservas encendidas.</p>
          )}
        </div>
      )}

      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">Cuando un cliente reserva</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {[
            { value: true, title: "Queda como solicitud", text: "Alguien del equipo la aprueba o la rechaza; al cliente le llega el aviso." },
            { value: false, title: "Se agenda al momento", text: "La hora queda tomada y salen la confirmación y los recordatorios." },
          ].map((o) => (
            <label
              key={String(o.value)}
              className={cx(
                "flex cursor-pointer gap-3 rounded-lg border p-3 text-sm transition-colors",
                s.bookingRequiresApproval === o.value
                  ? "border-primary bg-primary/5"
                  : "border-zinc-200 hover:border-zinc-300 dark:border-zinc-800 dark:hover:border-zinc-700",
              )}
            >
              <input
                type="radio"
                name="approval"
                className="mt-0.5"
                checked={s.bookingRequiresApproval === o.value}
                onChange={() => setS({ ...s, bookingRequiresApproval: o.value })}
              />
              <span>
                <span className="block font-medium">{o.title}</span>
                <span className="block text-zinc-600 dark:text-zinc-400">{o.text}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">Horario de atención</legend>
        <p className="text-xs text-zinc-500 dark:text-zinc-400">Solo se ofrecen horas dentro de estos tramos. Agrega un segundo tramo para la hora de almuerzo.</p>
        <ul className="divide-y divide-zinc-100 rounded-lg border border-zinc-200 dark:divide-zinc-800/70 dark:border-zinc-800">
          {WEEK_ORDER.map((day) => {
            const ranges = s.weeklyHours[day] ?? [];
            const open = ranges.length > 0;
            return (
              <li key={day} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2">
                <span className="w-32">
                  <Checkbox
                    label={WEEKDAY_LABEL[day]!}
                    checked={open}
                    onChange={(e) => setDay(day, e.target.checked ? [[540, 1080]] : [])}
                  />
                </span>
                {open ? (
                  <div className="flex flex-wrap items-center gap-3">
                    {ranges.map(([start, end], i) => (
                      <span key={i} className="flex items-center gap-1.5">
                        <Input
                          type="time"
                          step={900}
                          aria-label={`${WEEKDAY_LABEL[day]}: abre`}
                          className="w-32"
                          value={timeValue(start)}
                          onChange={(e) => setDay(day, ranges.map((r, j) => (j === i ? [toMinutes(e.target.value), r[1]] : r)))}
                        />
                        <span className="text-zinc-500">a</span>
                        <Input
                          type="time"
                          step={900}
                          aria-label={`${WEEKDAY_LABEL[day]}: cierra`}
                          className="w-32"
                          value={timeValue(end)}
                          onChange={(e) => setDay(day, ranges.map((r, j) => (j === i ? [r[0], fromTimeValue(e.target.value)] : r)))}
                        />
                        {ranges.length > 1 && (
                          <Button
                            type="button"
                            variant="ghost"
                            className="px-2"
                            aria-label="Quitar tramo"
                            onClick={() => setDay(day, ranges.filter((_, j) => j !== i))}
                          >
                            <Trash2 className="size-4" aria-hidden />
                          </Button>
                        )}
                      </span>
                    ))}
                    {ranges.length < 3 && (
                      <Button
                        type="button"
                        variant="ghost"
                        onClick={() => {
                          const last = ranges.at(-1)![1];
                          setDay(day, [...ranges, [Math.min(last + 60, 1380), Math.min(last + 240, 1440)]]);
                        }}
                      >
                        <Plus className="size-4" aria-hidden />
                        Tramo
                      </Button>
                    )}
                  </div>
                ) : (
                  <span className="text-sm text-zinc-500">Cerrado</span>
                )}
              </li>
            );
          })}
        </ul>
      </fieldset>

      <div className="grid gap-4 sm:grid-cols-3">
        <Field label="Ofrecer horas cada">
          <Select value={s.bookingSlotMinutes} onChange={(e) => setS({ ...s, bookingSlotMinutes: Number(e.target.value) })}>
            {BOOKING_SLOT_OPTIONS.map((m) => (
              <option key={m} value={m}>
                {m} minutos
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Anticipación mínima">
          <Select value={s.bookingMinNoticeMinutes} onChange={(e) => setS({ ...s, bookingMinNoticeMinutes: Number(e.target.value) })}>
            {[...new Set([...NOTICE_OPTIONS.map((o) => o.value), s.bookingMinNoticeMinutes])].map((v) => (
              <option key={v} value={v}>
                {NOTICE_OPTIONS.find((o) => o.value === v)?.label ?? `${v} minutos`}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Se puede reservar hasta">
          <Select value={s.bookingMaxDays} onChange={(e) => setS({ ...s, bookingMaxDays: Number(e.target.value) })}>
            {[...new Set([...MAX_DAYS_OPTIONS, s.bookingMaxDays])].sort((a, b) => a - b).map((d) => (
              <option key={d} value={d}>
                {d} días adelante
              </option>
            ))}
          </Select>
        </Field>
      </div>

      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">Días cerrados</legend>
        <p className="text-xs text-zinc-500 dark:text-zinc-400">Feriados, vacaciones o días en que no se atiende.</p>
        <div className="flex flex-wrap items-center gap-2">
          <Input type="date" className="w-44" min={todayRd()} value={newClosed} onChange={(e) => setNewClosed(e.target.value)} aria-label="Día cerrado" />
          <Button type="button" variant="secondary" onClick={addClosed} disabled={!newClosed}>
            Agregar
          </Button>
        </div>
        {s.closedDates.length > 0 && (
          <ul className="flex flex-wrap gap-2 pt-1">
            {s.closedDates.map((d) => (
              <li key={d} className="inline-flex items-center gap-1 rounded-full border border-zinc-300 py-0.5 pr-1 pl-3 text-sm dark:border-zinc-700">
                {longDay(d)}
                <button
                  type="button"
                  aria-label={`Quitar ${d}`}
                  className="rounded-full p-1 text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                  onClick={() => setS({ ...s, closedDates: s.closedDates.filter((x) => x !== d) })}
                >
                  <Trash2 className="size-3.5" aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        )}
      </fieldset>

      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">Quiénes reciben reservas</legend>
        <p className="text-xs text-zinc-500 dark:text-zinc-400">
          El cliente puede elegir con quién o dejar «cualquiera» (se reparte al que tenga menos citas ese día). Sin nadie marcado, la
          agenda funciona como de una sola persona: no se reservan dos citas a la misma hora.
        </p>
        <div className="grid gap-2 pt-1 sm:grid-cols-3">
          {initial.staff.map((p) => (
            <Checkbox key={p.id} label={p.name} checked={s.bookingStaffIds.includes(p.id)} onChange={() => toggleStaff(p.id)} />
          ))}
        </div>
      </fieldset>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Avisarme por correo" hint="Llega un aviso por cada reserva o solicitud nueva.">
          <Input type="email" placeholder="dueno@negocio.com" value={s.alertEmail ?? ""} onChange={(e) => setS({ ...s, alertEmail: e.target.value })} />
        </Field>
        <Field label="Avisarme por WhatsApp" hint="Sale del WhatsApp vinculado abajo, en Canales de envío.">
          <Input inputMode="tel" placeholder="809 555 1234" value={s.alertPhone ?? ""} onChange={(e) => setS({ ...s, alertPhone: e.target.value })} />
        </Field>
      </div>

      <Field label="Mensaje de bienvenida del portal (opcional)" hint="Por ejemplo: «Reserva tu cita. Si llegas más de 15 minutos tarde, podríamos reprogramarte».">
        <Textarea rows={2} maxLength={600} value={s.bookingMessage ?? ""} onChange={(e) => setS({ ...s, bookingMessage: e.target.value })} />
      </Field>

      <ErrorNote message={error} />
      <Button type="submit" disabled={saving}>
        {saving ? "Guardando…" : "Guardar reservas en línea"}
      </Button>
    </form>
  );
}
