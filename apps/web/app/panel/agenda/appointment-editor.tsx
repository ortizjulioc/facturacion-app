"use client";

import { useCallback, useState, type FormEvent } from "react";
import { UserRound, X } from "lucide-react";
import { formatPhone } from "@facturacion/core";
import { Button, Checkbox, ErrorNote, Field, Input, Modal, Select, Textarea } from "@/components/ui";
import { useDialogs } from "@/components/dialogs";
import { ApiError, api, errorMessage, unwrap } from "@/lib/api";
import { dayOf, hhmm, minutesOf, rdIso } from "@/lib/agenda";
import { useDebounced, useQuery } from "@/lib/use-query";
import type { AgendaBasics, Appointment } from "./data";

export type EditorTarget =
  | { kind: "new"; startsAt: string; staffUserId: string | null }
  | { kind: "edit"; appointment: Appointment & { contactPhone: string | null; contactEmail: string | null } };

const DURATIONS = [15, 20, 30, 45, 60, 75, 90, 120, 150, 180, 240];

type Form = {
  customerId: string | null;
  customerName: string | null;
  contactName: string;
  contactPhone: string;
  contactEmail: string;
  serviceId: string;
  staffUserId: string;
  day: string;
  time: string;
  duration: number;
  notes: string;
  remindByWhatsapp: boolean;
  remindByEmail: boolean;
};

function initialForm(target: EditorTarget, basics: AgendaBasics): Form {
  if (target.kind === "edit") {
    const a = target.appointment;
    return {
      customerId: a.customer?.id ?? null,
      customerName: a.customer?.name ?? null,
      contactName: a.contactName,
      contactPhone: a.contactPhone ? formatPhone(a.contactPhone) : "",
      contactEmail: a.contactEmail ?? "",
      serviceId: a.service?.id ?? "",
      staffUserId: a.staff?.id ?? "",
      day: dayOf(a.startsAt),
      time: hhmm(minutesOf(a.startsAt)),
      duration: Math.round((new Date(a.endsAt).getTime() - new Date(a.startsAt).getTime()) / 60_000),
      notes: a.notes ?? "",
      remindByWhatsapp: a.remindByWhatsapp,
      remindByEmail: a.remindByEmail,
    };
  }
  const onlyService = basics.services.filter((s) => s.active);
  const service = onlyService.length === 1 ? onlyService[0] : undefined;
  return {
    customerId: null,
    customerName: null,
    contactName: "",
    contactPhone: "",
    contactEmail: "",
    serviceId: service?.id ?? "",
    staffUserId: target.staffUserId ?? (basics.staff.length === 1 ? basics.staff[0]!.id : ""),
    day: dayOf(target.startsAt),
    time: hhmm(minutesOf(target.startsAt)),
    duration: service?.durationMinutes ?? 30,
    notes: "",
    remindByWhatsapp: basics.settings.whatsappEnabled,
    remindByEmail: basics.settings.emailEnabled,
  };
}

export function AppointmentEditor({
  target,
  basics,
  onClose,
  onSaved,
}: {
  target: EditorTarget;
  basics: AgendaBasics;
  onClose: () => void;
  onSaved: (id: string) => void;
}) {
  const { confirm, toast } = useDialogs();
  const [form, setForm] = useState<Form>(() => initialForm(target, basics));
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const set = <K extends keyof Form>(key: K, value: Form[K]) => setForm((f) => ({ ...f, [key]: value }));
  const editing = target.kind === "edit";

  const services = basics.services.filter((s) => s.active || s.id === form.serviceId);
  const durations = DURATIONS.includes(form.duration) ? DURATIONS : [...DURATIONS, form.duration].sort((a, b) => a - b);

  function pickService(id: string) {
    const s = basics.services.find((x) => x.id === id);
    setForm((f) => ({ ...f, serviceId: id, duration: s ? s.durationMinutes : f.duration }));
  }

  async function save(allowOverlap: boolean): Promise<void> {
    const json = {
      startsAt: rdIso(form.day, form.time),
      durationMinutes: form.duration,
      serviceId: form.serviceId || null,
      staffUserId: form.staffUserId || null,
      customerId: form.customerId,
      contactName: form.contactName.trim() || null,
      contactPhone: form.contactPhone.trim() || null,
      contactEmail: form.contactEmail.trim() || null,
      notes: form.notes.trim() || null,
      remindByWhatsapp: form.remindByWhatsapp,
      remindByEmail: form.remindByEmail,
      ...(allowOverlap ? { allowOverlap: true } : {}),
    };
    try {
      const saved =
        target.kind === "edit"
          ? await unwrap(await api.v1.appointments[":id"].$patch({ param: { id: target.appointment.id }, json }))
          : await unwrap(await api.v1.appointments.$post({ json }));
      toast(editing ? "Cita actualizada" : "Cita agendada");
      onSaved(saved.data.id);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && !allowOverlap && form.staffUserId) {
        const ok = await confirm({
          title: "Se cruza con otra cita",
          message: `${e.message}. ¿Agendar de todas formas?`,
          confirmLabel: "Agendar igual",
        });
        if (ok) return save(true);
        return;
      }
      setError(errorMessage(e));
    }
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSaving(true);
    try {
      await save(false);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal open onClose={onClose} title={editing ? "Editar cita" : "Nueva cita"}>
      <form onSubmit={submit} className="space-y-4">
        <CustomerPicker
          selected={form.customerId ? { id: form.customerId, name: form.customerName ?? form.contactName } : null}
          onPick={(c) =>
            setForm((f) => ({
              ...f,
              customerId: c.id,
              customerName: c.name,
              contactName: c.name,
              contactPhone: c.phone ?? f.contactPhone,
              contactEmail: c.email ?? f.contactEmail,
            }))
          }
          onClear={() => setForm((f) => ({ ...f, customerId: null, customerName: null }))}
        />

        <Field label="Nombre de la persona">
          <Input required value={form.contactName} onChange={(e) => set("contactName", e.target.value)} maxLength={200} />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="WhatsApp / teléfono" hint="10 dígitos (809…) o con código de país">
            <Input
              type="tel"
              inputMode="tel"
              value={form.contactPhone}
              onChange={(e) => set("contactPhone", e.target.value)}
              placeholder="809 555 1234"
            />
          </Field>
          <Field label="Correo">
            <Input type="email" value={form.contactEmail} onChange={(e) => set("contactEmail", e.target.value)} />
          </Field>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Servicio">
            <Select value={form.serviceId} onChange={(e) => pickService(e.target.value)}>
              <option value="">Sin servicio</option>
              {services.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Atiende">
            <Select value={form.staffUserId} onChange={(e) => set("staffUserId", e.target.value)}>
              <option value="">Sin asignar</option>
              {basics.staff.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
          <Field label="Fecha" className="col-span-2 sm:col-span-1">
            <Input type="date" required value={form.day} onChange={(e) => set("day", e.target.value)} />
          </Field>
          <Field label="Hora">
            <Input type="time" required step={300} value={form.time} onChange={(e) => set("time", e.target.value)} />
          </Field>
          <Field label="Duración">
            <Select value={form.duration} onChange={(e) => set("duration", Number(e.target.value))}>
              {durations.map((d) => (
                <option key={d} value={d}>
                  {d < 60 ? `${d} min` : `${Math.floor(d / 60)} h${d % 60 ? ` ${d % 60} min` : ""}`}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        <Field label="Notas">
          <Textarea rows={2} value={form.notes} onChange={(e) => set("notes", e.target.value)} maxLength={1000} />
        </Field>

        <fieldset className="space-y-2 rounded-lg border border-zinc-200 p-3 dark:border-zinc-800">
          <legend className="px-1 text-sm font-medium">Avisos a la persona</legend>
          <Checkbox
            label={basics.settings.whatsappEnabled ? "Por WhatsApp" : "Por WhatsApp (apagado en los ajustes)"}
            checked={form.remindByWhatsapp}
            disabled={!basics.settings.whatsappEnabled}
            onChange={(e) => set("remindByWhatsapp", e.target.checked)}
          />
          <Checkbox
            label={basics.settings.emailEnabled ? "Por correo" : "Por correo (apagado en los ajustes)"}
            checked={form.remindByEmail}
            disabled={!basics.settings.emailEnabled}
            onChange={(e) => set("remindByEmail", e.target.checked)}
          />
        </fieldset>

        <ErrorNote message={error} />
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancelar
          </Button>
          <Button type="submit" disabled={saving}>
            {saving ? "Guardando…" : editing ? "Guardar cambios" : "Agendar"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

type CustomerHit = { id: string; name: string; phone: string | null; email: string | null };

/** Buscador de clientes registrados: al elegir uno se copian su nombre, teléfono y correo. */
function CustomerPicker({
  selected,
  onPick,
  onClear,
}: {
  selected: { id: string; name: string } | null;
  onPick: (c: CustomerHit) => void;
  onClear: () => void;
}) {
  const [search, setSearch] = useState("");
  const q = useDebounced(search.trim());
  const fetchHits = useCallback(async (): Promise<CustomerHit[]> => {
    if (q.length < 2) return [];
    const r = await unwrap(await api.v1.customers.$get({ query: { q, pageSize: "6", page: "1", active: "true" } }));
    return r.data.map((c) => ({ id: c.id, name: c.name, phone: c.phone ?? null, email: c.email ?? null }));
  }, [q]);
  const hits = useQuery(fetchHits);

  if (selected) {
    return (
      <div className="flex items-center gap-3 rounded-lg border border-primary/30 bg-primary-soft px-3 py-2 text-sm text-primary-soft-foreground">
        <UserRound className="size-4 shrink-0" aria-hidden />
        <span className="min-w-0 flex-1 truncate">
          Cliente registrado: <strong>{selected.name}</strong>
        </span>
        <button type="button" onClick={onClear} aria-label="Quitar cliente" className="rounded p-0.5 hover:bg-primary/10">
          <X className="size-4" aria-hidden />
        </button>
      </div>
    );
  }
  return (
    <div className="relative">
      <Field label="Cliente registrado (opcional)">
        <Input type="search" placeholder="Buscar por nombre, RNC o cédula" value={search} onChange={(e) => setSearch(e.target.value)} />
      </Field>
      {(hits.data?.length ?? 0) > 0 && (
        <ul className="absolute inset-x-0 top-full z-20 mt-1 overflow-hidden rounded-lg border border-zinc-200 bg-surface shadow-pop dark:border-zinc-700">
          {hits.data!.map((c) => (
            <li key={c.id}>
              <button
                type="button"
                onClick={() => {
                  onPick(c);
                  setSearch("");
                }}
                className="flex w-full flex-col px-3 py-2 text-left text-sm hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                <span className="font-medium">{c.name}</span>
                <span className="text-xs text-zinc-500">{[c.phone, c.email].filter(Boolean).join(" · ") || "Sin teléfono ni correo"}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
