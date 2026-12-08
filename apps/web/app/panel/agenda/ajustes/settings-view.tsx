"use client";

import Link from "next/link";
import { useState, type FormEvent, type ReactNode } from "react";
import { ArrowLeft, CircleCheck, Mail, MessageCircle, Plus, RefreshCw, Send } from "lucide-react";
import { MAX_REMINDER_OFFSETS, describeOffset } from "@facturacion/core";
import {
  Badge,
  Button,
  Card,
  Checkbox,
  EmptyState,
  ErrorNote,
  Field,
  Input,
  Modal,
  PageHeader,
  Select,
  Textarea,
  buttonStyles,
  tableStyles,
} from "@/components/ui";
import { useDialogs } from "@/components/dialogs";
import { usePanel } from "@/components/panel-context";
import { QrCode } from "@/components/qr-code";
import { api, errorMessage, unwrap } from "@/lib/api";
import { OFFSET_PRESETS, hhmm } from "@/lib/agenda";
import { money } from "@/lib/format";
import { cx } from "@/lib/styles";
import { useInterval } from "@/lib/use-interval";
import { useQuery } from "@/lib/use-query";
import type { Service, Settings } from "../data";
import { BookingCard } from "./booking-card";

const loadServices = async () => {
  const [services, staff] = await Promise.all([api.v1.agenda.services.$get().then(unwrap), api.v1.appointments.staff.$get().then(unwrap)]);
  return { services: services.data, staff: staff.data };
};
type Staff = Awaited<ReturnType<typeof loadServices>>["staff"];
const loadSettings = async () => (await unwrap(await api.v1.agenda.settings.$get())).data;
const loadChannels = async () => (await unwrap(await api.v1.agenda.channels.$get())).data;
type Channels = Awaited<ReturnType<typeof loadChannels>>;

export function AgendaSettingsView() {
  const panel = usePanel();
  if (!panel.can("citas.administrar")) {
    return (
      <Card>
        <EmptyState>Necesitas el permiso «Servicios, recordatorios y conexión de WhatsApp» para ver esta página.</EmptyState>
      </Card>
    );
  }
  return (
    <div className="space-y-8">
      <div>
        <Link href="/panel/agenda" className={buttonStyles("ghost", "-ml-3 mb-3")}>
          <ArrowLeft className="size-4" aria-hidden />
          Volver a la agenda
        </Link>
        <PageHeader
          title="Ajustes de la agenda"
          description="Reservas en línea, servicios, cuándo salen los recordatorios y por dónde."
        />
      </div>
      <BookingCard />
      <ServicesCard />
      <SettingsCard />
      <ChannelsCard />
    </div>
  );
}

// ───────────── Canales ─────────────

function ChannelsCard() {
  const channels = useQuery(loadChannels);
  const c = channels.data;
  const waiting = c?.whatsapp.state === "esperando-qr" || c?.whatsapp.state === "iniciando";
  // Mientras se espera el escaneo del QR, el estado se refresca solo.
  useInterval(() => waiting && channels.reload(), 4000);

  return (
    <Card className="space-y-5">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="font-display text-lg font-semibold">Canales de envío</h2>
          <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
            Los avisos salen solos desde el servidor; si un canal falla se reintenta varias veces.
          </p>
        </div>
        <Button variant="ghost" onClick={channels.reload} aria-label="Actualizar estado">
          <RefreshCw className={cx("size-4", channels.loading && "animate-spin")} aria-hidden />
        </Button>
      </div>
      <ErrorNote message={channels.error} />
      {c && (
        <div className="grid gap-4 md:grid-cols-2">
          <EmailChannel email={c.email} />
          <WhatsAppChannel whatsapp={c.whatsapp} />
        </div>
      )}
    </Card>
  );
}

function ChannelBox({ icon, title, status, children }: { icon: ReactNode; title: string; status: ReactNode; children: ReactNode }) {
  return (
    <div className="space-y-3 rounded-xl border border-zinc-200 p-4 dark:border-zinc-800">
      <div className="flex items-center justify-between gap-3">
        <span className="flex items-center gap-2 font-medium">
          {icon}
          {title}
        </span>
        {status}
      </div>
      {children}
    </div>
  );
}

function EmailChannel({ email }: { email: Channels["email"] }) {
  return (
    <ChannelBox
      icon={<Mail className="size-4 text-zinc-500" aria-hidden />}
      title="Correo"
      status={email.configured ? <Badge tone="success">Listo</Badge> : <Badge tone="warning">Sin configurar</Badge>}
    >
      {email.configured ? (
        <>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            Sale desde <strong className="text-foreground">{email.from}</strong>, con el nombre de tu negocio.
          </p>
          <TestSend channel="EMAIL" placeholder="correo@ejemplo.com" />
        </>
      ) : (
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          El servidor no tiene un correo de salida. Quien administra la instalación debe llenar las variables{" "}
          <code className="text-xs">SMTP_HOST</code>, <code className="text-xs">SMTP_USER</code>,{" "}
          <code className="text-xs">SMTP_PASS</code> y <code className="text-xs">SMTP_FROM</code>.
        </p>
      )}
    </ChannelBox>
  );
}

function WhatsAppChannel({ whatsapp: w }: { whatsapp: Channels["whatsapp"] }) {
  const status = !w.configured ? (
    <Badge tone="warning">Sin configurar</Badge>
  ) : !w.reachable ? (
    <Badge tone="danger">Sin conexión</Badge>
  ) : w.state === "conectado" ? (
    <Badge tone="success">Conectado</Badge>
  ) : w.state === "esperando-qr" ? (
    <Badge tone="info">Falta vincular</Badge>
  ) : w.state === "desvinculado" ? (
    <Badge tone="danger">Desvinculado</Badge>
  ) : (
    <Badge tone="neutral">Iniciando…</Badge>
  );

  return (
    <ChannelBox icon={<MessageCircle className="size-4 text-zinc-500" aria-hidden />} title="WhatsApp" status={status}>
      {!w.configured ? (
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          Falta el servicio de WhatsApp. Quien administra la instalación debe levantarlo y llenar{" "}
          <code className="text-xs">WHATSAPP_API_URL</code> y <code className="text-xs">WHATSAPP_API_SECRET</code>.
        </p>
      ) : !w.reachable ? (
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          El servicio de WhatsApp no responde. Revisa que esté encendido; los avisos se reintentan mientras tanto.
        </p>
      ) : w.state === "conectado" ? (
        <>
          <p className="flex items-center gap-2 text-sm text-zinc-600 dark:text-zinc-400">
            <CircleCheck className="size-4 text-emerald-600" aria-hidden />
            Envía desde el número <strong className="text-foreground">+{w.number}</strong>.
          </p>
          <TestSend channel="WHATSAPP" placeholder="809 555 1234" />
        </>
      ) : w.qr ? (
        <div className="flex flex-col items-center gap-3 text-center sm:flex-row sm:text-left">
          <div className="rounded-lg bg-white p-3">
            <QrCode text={w.qr} size={168} label="Código QR para vincular WhatsApp" />
          </div>
          <ol className="list-decimal space-y-1 pl-5 text-left text-sm text-zinc-600 dark:text-zinc-400">
            <li>Abre WhatsApp en el teléfono del negocio.</li>
            <li>Ve a Dispositivos vinculados → Vincular un dispositivo.</li>
            <li>Escanea este código. La página se actualiza sola.</li>
          </ol>
        </div>
      ) : (
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          {w.state === "desvinculado"
            ? "Se cerró la sesión desde el teléfono. En unos segundos aparecerá un código nuevo para volver a vincularlo."
            : "Preparando la conexión…"}
        </p>
      )}
    </ChannelBox>
  );
}

function TestSend({ channel, placeholder }: { channel: "EMAIL" | "WHATSAPP"; placeholder: string }) {
  const { toast } = useDialogs();
  const [to, setTo] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setSending(true);
    setError(null);
    try {
      await unwrap(await api.v1.agenda.test.$post({ json: { channel, to } }));
      toast("Mensaje de prueba enviado");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSending(false);
    }
  }
  return (
    <form onSubmit={submit} className="space-y-2">
      <div className="flex gap-2">
        <Input
          type={channel === "EMAIL" ? "email" : "tel"}
          required
          placeholder={placeholder}
          value={to}
          onChange={(e) => setTo(e.target.value)}
          aria-label="Enviar una prueba a"
        />
        <Button type="submit" variant="secondary" disabled={sending} className="shrink-0">
          <Send className="size-4" aria-hidden />
          {sending ? "Enviando…" : "Probar"}
        </Button>
      </div>
      <ErrorNote message={error} />
    </form>
  );
}

// ───────────── Recordatorios ─────────────

function SettingsCard() {
  const settings = useQuery(loadSettings);
  return (
    <Card className="space-y-5">
      <div>
        <h2 className="font-display text-lg font-semibold">Recordatorios</h2>
        <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">Se aplican a las citas que se agenden o muevan desde ahora.</p>
      </div>
      <ErrorNote message={settings.error} />
      {settings.data && <SettingsForm initial={settings.data} onSaved={settings.reload} />}
    </Card>
  );
}

function SettingsForm({ initial, onSaved }: { initial: Settings; onSaved: () => void }) {
  const { toast } = useDialogs();
  const [s, setS] = useState(initial);
  const [start, setStart] = useState(hhmm(initial.dayStartMinutes));
  const [end, setEnd] = useState(initial.dayEndMinutes === 1440 ? "23:59" : hhmm(initial.dayEndMinutes));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const toMinutes = (t: string) => {
    const [h, m] = t.split(":").map(Number);
    return (h ?? 0) * 60 + (m ?? 0);
  };

  function toggleOffset(minutes: number) {
    setS((cur) => {
      const has = cur.reminderOffsets.includes(minutes);
      if (!has && cur.reminderOffsets.length >= MAX_REMINDER_OFFSETS) return cur;
      const reminderOffsets = has ? cur.reminderOffsets.filter((o) => o !== minutes) : [...cur.reminderOffsets, minutes];
      return { ...cur, reminderOffsets: reminderOffsets.sort((a, b) => b - a) };
    });
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const endMinutes = end === "23:59" ? 1440 : toMinutes(end);
      await unwrap(
        await api.v1.agenda.settings.$put({
          json: {
            reminderOffsets: s.reminderOffsets,
            sendConfirmation: s.sendConfirmation,
            emailEnabled: s.emailEnabled,
            whatsappEnabled: s.whatsappEnabled,
            extraMessage: s.extraMessage?.trim() || null,
            dayStartMinutes: toMinutes(start),
            dayEndMinutes: endMinutes,
          },
        }),
      );
      toast("Ajustes guardados");
      onSaved();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  const presets = [...new Set([...OFFSET_PRESETS, ...s.reminderOffsets])].sort((a, b) => a - b);

  return (
    <form onSubmit={submit} className="space-y-5">
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">Enviar recordatorios</legend>
        <p className="text-xs text-zinc-500 dark:text-zinc-400">Elige hasta {MAX_REMINDER_OFFSETS}. Sin ninguno, solo sale el aviso de agendado.</p>
        <div className="flex flex-wrap gap-2 pt-1">
          {presets.map((m) => {
            const on = s.reminderOffsets.includes(m);
            return (
              <button
                type="button"
                key={m}
                aria-pressed={on}
                onClick={() => toggleOffset(m)}
                className={cx(
                  "rounded-full border px-3 py-1 text-sm transition-colors",
                  on
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-zinc-300 text-zinc-700 hover:border-zinc-400 dark:border-zinc-700 dark:text-zinc-300",
                )}
              >
                {describeOffset(m)}
              </button>
            );
          })}
        </div>
      </fieldset>

      <div className="grid gap-3 sm:grid-cols-3">
        <Checkbox
          label="Avisar al agendar, mover o cancelar"
          checked={s.sendConfirmation}
          onChange={(e) => setS({ ...s, sendConfirmation: e.target.checked })}
        />
        <Checkbox label="Enviar por WhatsApp" checked={s.whatsappEnabled} onChange={(e) => setS({ ...s, whatsappEnabled: e.target.checked })} />
        <Checkbox label="Enviar por correo" checked={s.emailEnabled} onChange={(e) => setS({ ...s, emailEnabled: e.target.checked })} />
      </div>

      <Field label="Nota al final de cada mensaje (opcional)" hint="Por ejemplo: «Llega 10 minutos antes. Si no puedes venir, avísanos».">
        <Textarea
          rows={2}
          maxLength={500}
          value={s.extraMessage ?? ""}
          onChange={(e) => setS({ ...s, extraMessage: e.target.value })}
        />
      </Field>

      <div className="grid max-w-md grid-cols-2 gap-4">
        <Field label="La agenda muestra desde">
          <Input type="time" step={1800} value={start} onChange={(e) => setStart(e.target.value)} required />
        </Field>
        <Field label="Hasta">
          <Input type="time" step={1800} value={end} onChange={(e) => setEnd(e.target.value)} required />
        </Field>
      </div>

      <ErrorNote message={error} />
      <Button type="submit" disabled={saving}>
        {saving ? "Guardando…" : "Guardar ajustes"}
      </Button>
    </form>
  );
}

// ───────────── Servicios ─────────────

const COLORS = ["#0e7490", "#2563eb", "#7c3aed", "#db2777", "#dc2626", "#ea580c", "#ca8a04", "#16a34a", "#475569"];

function ServicesCard() {
  const { toast } = useDialogs();
  const services = useQuery(loadServices);
  const [editing, setEditing] = useState<Service | "new" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function toggle(s: Service) {
    setError(null);
    try {
      await unwrap(await api.v1.agenda.services[":id"].$patch({ param: { id: s.id }, json: { active: !s.active } }));
      toast(s.active ? "Servicio desactivado" : "Servicio activado");
      services.reload();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  return (
    <section className="space-y-3">
      <div className="flex items-end justify-between gap-4">
        <div>
          <h2 className="font-display text-lg font-semibold">Servicios</h2>
          <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
            Lo que se agenda (corte, consulta, limpieza…): su duración llena la cita sola y su color la distingue.
          </p>
        </div>
        <Button onClick={() => setEditing("new")}>
          <Plus className="size-4" aria-hidden />
          Nuevo servicio
        </Button>
      </div>
      <ErrorNote message={error ?? services.error} />
      <div className={tableStyles.wrapper}>
        <table className={tableStyles.table}>
          <thead>
            <tr>
              <th className={tableStyles.th}>Servicio</th>
              <th className={tableStyles.th}>Duración</th>
              <th className={tableStyles.th}>Precio</th>
              <th className={tableStyles.th}>En línea</th>
              <th className={tableStyles.th}>Estado</th>
              <th className={tableStyles.th} />
            </tr>
          </thead>
          <tbody>
            {services.data?.services.length === 0 && (
              <tr>
                <td colSpan={6}>
                  <EmptyState>Aún no hay servicios. Puedes agendar sin ellos, pero ayudan a ordenar la agenda.</EmptyState>
                </td>
              </tr>
            )}
            {services.data?.services.map((s) => (
              <tr key={s.id} className={cx(!s.active && "text-zinc-500")}>
                <td className={tableStyles.td}>
                  <span className="flex items-center gap-2.5 font-medium">
                    <span className="size-3 shrink-0 rounded-full" style={{ backgroundColor: s.color }} aria-hidden />
                    {s.name}
                  </span>
                </td>
                <td className={tableStyles.td}>{s.durationMinutes} min</td>
                <td className={tableStyles.td}>{s.price ? money(s.price) : "—"}</td>
                <td className={tableStyles.td}>
                  {s.bookable ? (
                    <span className="text-sm">
                      Sí
                      {s.staffUserIds.length > 0 && (
                        <span className="block text-xs text-zinc-500 dark:text-zinc-400">
                          {s.staffUserIds
                            .map((id) => services.data?.staff.find((p) => p.id === id)?.name)
                            .filter(Boolean)
                            .join(", ")}
                        </span>
                      )}
                    </span>
                  ) : (
                    <span className="text-sm text-zinc-500">No</span>
                  )}
                </td>
                <td className={tableStyles.td}>
                  {s.active ? <Badge tone="success">Activo</Badge> : <Badge>Inactivo</Badge>}
                </td>
                <td className={cx(tableStyles.td, "text-right whitespace-nowrap")}>
                  <Button variant="ghost" onClick={() => setEditing(s)}>
                    Editar
                  </Button>
                  <Button variant="ghost" onClick={() => toggle(s)}>
                    {s.active ? "Desactivar" : "Activar"}
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {editing && (
        <ServiceModal
          service={editing === "new" ? null : editing}
          staff={services.data?.staff ?? []}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            services.reload();
          }}
        />
      )}
    </section>
  );
}

function ServiceModal({
  service,
  staff,
  onClose,
  onSaved,
}: {
  service: Service | null;
  staff: Staff;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { toast } = useDialogs();
  const [name, setName] = useState(service?.name ?? "");
  const [duration, setDuration] = useState(String(service?.durationMinutes ?? 30));
  const [price, setPrice] = useState(service?.price ?? "");
  const [color, setColor] = useState(service?.color ?? COLORS[0]!);
  const [description, setDescription] = useState(service?.description ?? "");
  const [bookable, setBookable] = useState(service?.bookable ?? true);
  const [staffUserIds, setStaffUserIds] = useState<string[]>(service?.staffUserIds ?? []);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    const json = {
      name,
      durationMinutes: Number(duration),
      price: price.trim() || null,
      color,
      description: description.trim() || null,
      bookable,
      staffUserIds,
    };
    try {
      if (service) await unwrap(await api.v1.agenda.services[":id"].$patch({ param: { id: service.id }, json }));
      else await unwrap(await api.v1.agenda.services.$post({ json }));
      toast(service ? "Servicio actualizado" : "Servicio creado");
      onSaved();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal open onClose={onClose} title={service ? "Editar servicio" : "Nuevo servicio"}>
      <form onSubmit={submit} className="space-y-4">
        <Field label="Nombre">
          <Input required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <div className="grid grid-cols-2 gap-4">
          <Field label="Duración">
            <Select value={duration} onChange={(e) => setDuration(e.target.value)}>
              {[10, 15, 20, 30, 45, 60, 75, 90, 120, 150, 180, 240, 300, 360, 480].map((d) => (
                <option key={d} value={d}>
                  {d < 60 ? `${d} min` : `${Math.floor(d / 60)} h${d % 60 ? ` ${d % 60} min` : ""}`}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Precio (opcional)" hint="Solo de referencia">
            <Input inputMode="decimal" placeholder="0.00" value={price} onChange={(e) => setPrice(e.target.value)} />
          </Field>
        </div>
        <Field label="Descripción para el portal (opcional)">
          <Textarea rows={2} maxLength={300} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Incluye lavado y secado" />
        </Field>
        <Checkbox label="Se puede reservar en línea" checked={bookable} onChange={(e) => setBookable(e.target.checked)} />
        {bookable && staff.length > 1 && (
          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">Quién lo atiende en el portal</legend>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">Sin marcar a nadie, lo atiende cualquiera de los que reciben reservas.</p>
            <div className="grid gap-2 sm:grid-cols-2">
              {staff.map((p) => (
                <Checkbox
                  key={p.id}
                  label={p.name}
                  checked={staffUserIds.includes(p.id)}
                  onChange={(e) =>
                    setStaffUserIds((cur) => (e.target.checked ? [...cur, p.id] : cur.filter((x) => x !== p.id)))
                  }
                />
              ))}
            </div>
          </fieldset>
        )}
        <fieldset>
          <legend className="mb-2 text-sm font-medium">Color</legend>
          <div className="flex flex-wrap gap-2">
            {COLORS.map((c) => (
              <button
                type="button"
                key={c}
                onClick={() => setColor(c)}
                aria-label={`Color ${c}`}
                aria-pressed={color === c}
                className={cx(
                  "size-8 rounded-full ring-offset-2 ring-offset-surface transition-shadow",
                  color === c && "ring-2 ring-foreground",
                )}
                style={{ backgroundColor: c }}
              />
            ))}
          </div>
        </fieldset>
        <ErrorNote message={error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancelar
          </Button>
          <Button type="submit" disabled={saving}>
            {saving ? "Guardando…" : "Guardar"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
