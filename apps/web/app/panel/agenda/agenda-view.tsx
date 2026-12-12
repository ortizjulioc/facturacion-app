"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { ChevronLeft, ChevronRight, Plus, Settings2 } from "lucide-react";
import { APPOINTMENT_STATUS_LABEL, ACTIVE_APPOINTMENT_STATUSES, type AppointmentStatus } from "@facturacion/core";
import { Badge, Button, buttonStyles, Checkbox, EmptyState, ErrorNote, Input, PageHeader, Select } from "@/components/ui";
import { useDialogs } from "@/components/dialogs";
import { usePanel } from "@/components/panel-context";
import {
  STATUS_TONE,
  addDays,
  dayOf,
  hhmm,
  layoutLanes,
  longDay,
  minutesOf,
  rangeLabel,
  rdIso,
  shortDay,
  startOfDay,
  timeLabel,
  todayRd,
  weekStart,
} from "@/lib/agenda";
import { cx } from "@/lib/styles";
import { useNarrowScreen, useNowMinute } from "@/lib/use-now";
import { useInterval } from "@/lib/use-interval";
import { useDebounced, useQuery } from "@/lib/use-query";
import { AppointmentDetailModal } from "./appointment-detail";
import { AppointmentEditor, type EditorTarget } from "./appointment-editor";
import { loadAgendaBasics, loadAppointments, loadRequests, serviceColor, type Appointment } from "./data";
import { RequestsPanel } from "./requests-panel";

type View = "week" | "day" | "list";
const VIEWS: { key: View; label: string }[] = [
  { key: "week", label: "Semana" },
  { key: "day", label: "Día" },
  { key: "list", label: "Lista" },
];
/** Días que abarca la vista de lista. */
const LIST_DAYS = 30;
/** Alto de una hora en la cuadrícula. */
const HOUR_PX = 64;
const SLOT_MINUTES = 30;

/** Cada cuánto se refrescan la agenda y las solicitudes mientras la pestaña está a la vista. */
const REFRESH_MS = 15_000;

/** Avisa con un mensaje cuando llega una solicitud nueva del portal (no en la primera carga). */
function useNewRequestToast(items: { id: string; contactName: string }[] | undefined) {
  const { toast } = useDialogs();
  const seen = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!items) return;
    if (seen.current) {
      const fresh = items.filter((r) => !seen.current!.has(r.id));
      if (fresh.length === 1) toast(`Nueva solicitud de cita: ${fresh[0]!.contactName}`);
      else if (fresh.length > 1) toast(`${fresh.length} solicitudes de cita nuevas`);
    }
    seen.current = new Set(items.map((r) => r.id));
  }, [items, toast]);
}

const isActive = (s: string) => ACTIVE_APPOINTMENT_STATUSES.includes(s as AppointmentStatus);

function rangeOf(view: View, anchor: string) {
  if (view === "day") return { from: anchor, days: 1 };
  if (view === "week") return { from: weekStart(anchor), days: 7 };
  return { from: anchor, days: LIST_DAYS };
}

export function AgendaView({ initialOpenId = null }: { initialOpenId?: string | null }) {
  const panel = usePanel();
  const canAdmin = panel.can("citas.administrar");
  const canBook = panel.can("citas.usar");
  // Sin elegir, en pantallas angostas (donde la semana no cabe) arranca en el día.
  const narrow = useNarrowScreen();
  const [chosenView, setView] = useState<View | null>(null);
  const view: View = chosenView ?? (narrow ? "day" : "week");
  const [anchor, setAnchor] = useState(todayRd);
  const [staffUserId, setStaffUserId] = useState("");
  const [showCancelled, setShowCancelled] = useState(false);
  const [search, setSearch] = useState("");
  const q = useDebounced(search.trim());
  const [editing, setEditing] = useState<EditorTarget | null>(null);
  const [openId, setOpenId] = useState<string | null>(initialOpenId);

  const { from, days } = rangeOf(view, anchor);
  const dayList = useMemo(() => Array.from({ length: days }, (_, i) => addDays(from, i)), [from, days]);
  const to = addDays(from, days);

  const basics = useQuery(loadAgendaBasics);
  const fetchList = useCallback(
    () =>
      loadAppointments({
        from: startOfDay(from).toISOString(),
        to: startOfDay(to).toISOString(),
        staffUserId,
        q: view === "list" ? q : "",
      }),
    [from, to, staffUserId, q, view],
  );
  const list = useQuery(fetchList);
  const requests = useQuery(loadRequests);
  const appointments = useMemo(
    () => (list.data?.data ?? []).filter((a) => showCancelled || a.status !== "CANCELLED"),
    [list.data, showCancelled],
  );

  const step = view === "week" ? 7 : view === "day" ? 1 : LIST_DAYS;
  const label = days === 1 ? longDay(from) : rangeLabel(from, addDays(to, -1));
  const staff = basics.data?.staff ?? [];

  const { reload: reloadList } = list;
  const { reload: reloadRequests } = requests;
  const reload = useCallback(() => {
    reloadList();
    reloadRequests();
  }, [reloadList, reloadRequests]);

  // En vivo: las solicitudes del portal y los cambios de otros usuarios aparecen solos, sin recargar la página.
  useInterval(reload, REFRESH_MS);
  useEffect(() => {
    const onVisible = () => document.visibilityState === "visible" && reload();
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [reload]);
  useNewRequestToast(requests.data?.data);

  const newAt = (day: string, minutes: number) =>
    canBook &&
    setEditing({ kind: "new", startsAt: rdIso(day, hhmm(minutes)), staffUserId: staffUserId || null });

  return (
    <div className="space-y-6">
      <PageHeader
        title="Agenda"
        description="Citas del negocio, con recordatorios automáticos por correo y WhatsApp."
        actions={
          <>
            {canAdmin && (
              <Link href="/panel/agenda/ajustes" className={buttonStyles("secondary")}>
                <Settings2 className="size-4" aria-hidden />
                Servicios y recordatorios
              </Link>
            )}
            {canBook && (
            <Button
              onClick={() => {
                const now = new Date();
                const start = Math.min(Math.ceil((minutesOf(now) + 1) / SLOT_MINUTES) * SLOT_MINUTES, 23 * 60);
                const day = anchor < todayRd() ? todayRd() : anchor;
                newAt(day, day === todayRd() ? start : (basics.data?.settings.dayStartMinutes ?? 540));
              }}
            >
              <Plus className="size-4" aria-hidden />
              Nueva cita
            </Button>
            )}
          </>
        }
      />

      <div className="flex flex-wrap items-center gap-3">
        <div className="inline-flex rounded-lg border border-zinc-200 bg-surface p-0.5 shadow-card dark:border-zinc-800" role="group" aria-label="Vista">
          {VIEWS.map((v) => (
            <button
              key={v.key}
              onClick={() => setView(v.key)}
              aria-pressed={view === v.key}
              className={cx(
                "rounded-md px-3 py-1.5 text-sm font-medium transition-colors",
                view === v.key
                  ? "bg-primary text-primary-foreground"
                  : "text-zinc-600 hover:text-foreground dark:text-zinc-400",
              )}
            >
              {v.label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-1">
          <Button variant="secondary" aria-label="Anterior" className="px-2" onClick={() => setAnchor(addDays(anchor, -step))}>
            <ChevronLeft className="size-4" aria-hidden />
          </Button>
          <Button variant="secondary" onClick={() => setAnchor(todayRd())}>
            Hoy
          </Button>
          <Button variant="secondary" aria-label="Siguiente" className="px-2" onClick={() => setAnchor(addDays(anchor, step))}>
            <ChevronRight className="size-4" aria-hidden />
          </Button>
        </div>
        <h2 className="font-display text-lg font-semibold">{label}</h2>
        <div className="ml-auto flex flex-wrap items-center gap-3">
          {view === "list" && (
            <Input
              type="search"
              placeholder="Buscar nombre, teléfono o correo"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-64"
            />
          )}
          {staff.length > 1 && (
            <Select value={staffUserId} onChange={(e) => setStaffUserId(e.target.value)} aria-label="Quién atiende" className="w-48">
              <option value="">Todo el equipo</option>
              {staff.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </Select>
          )}
          <Checkbox label="Ver canceladas" checked={showCancelled} onChange={(e) => setShowCancelled(e.target.checked)} />
        </div>
      </div>

      <ErrorNote message={list.error ?? basics.error} />

      <RequestsPanel items={requests.data?.data ?? []} onChanged={reload} onOpen={setOpenId} />

      {view === "list" ? (
        <ListView days={dayList} items={appointments} loading={list.loading} onOpen={setOpenId} />
      ) : (
        <TimeGrid
          days={dayList}
          items={appointments}
          startMinutes={basics.data?.settings.dayStartMinutes ?? 480}
          endMinutes={basics.data?.settings.dayEndMinutes ?? 1200}
          onSlot={newAt}
          onOpen={setOpenId}
          onDay={(d) => {
            setAnchor(d);
            setView("day");
          }}
        />
      )}

      {basics.data && editing && (
        <AppointmentEditor
          target={editing}
          basics={basics.data}
          onClose={() => setEditing(null)}
          onSaved={(id) => {
            setEditing(null);
            reload();
            setOpenId(id);
          }}
        />
      )}
      {openId && (
        <AppointmentDetailModal
          id={openId}
          onClose={() => setOpenId(null)}
          onChanged={reload}
          onEdit={(a) => {
            setOpenId(null);
            setEditing({ kind: "edit", appointment: a });
          }}
        />
      )}
    </div>
  );
}

// ───────────── Cuadrícula de día y semana ─────────────

function TimeGrid({
  days,
  items,
  startMinutes,
  endMinutes,
  onSlot,
  onOpen,
  onDay,
}: {
  days: string[];
  items: Appointment[];
  startMinutes: number;
  endMinutes: number;
  onSlot: (day: string, minutes: number) => void;
  onOpen: (id: string) => void;
  onDay: (day: string) => void;
}) {
  const today = todayRd();
  const byDay = useMemo(() => {
    const map = new Map<string, Appointment[]>();
    for (const a of items) {
      const d = dayOf(a.startsAt);
      map.set(d, [...(map.get(d) ?? []), a]);
    }
    return map;
  }, [items]);

  // La cuadrícula cubre el horario de la empresa y se estira si hay citas fuera de él.
  let first = startMinutes;
  let last = endMinutes;
  for (const a of items) {
    first = Math.min(first, minutesOf(a.startsAt));
    const end = dayOf(a.endsAt) === dayOf(a.startsAt) ? minutesOf(a.endsAt) : 1440;
    last = Math.max(last, end);
  }
  first = Math.floor(first / 60) * 60;
  last = Math.min(1440, Math.ceil(last / 60) * 60);
  const hours = Array.from({ length: (last - first) / 60 }, (_, i) => first + i * 60);
  const px = HOUR_PX / 60;
  const height = (last - first) * px;

  const now = useNowMinute();
  const nowMinutes = now === null ? -1 : minutesOf(new Date(now));

  const cols = { gridTemplateColumns: `3.5rem repeat(${days.length}, minmax(0, 1fr))` };

  function slotClick(day: string, e: MouseEvent<HTMLDivElement>) {
    if (e.target !== e.currentTarget) return;
    const y = e.clientY - e.currentTarget.getBoundingClientRect().top;
    const minutes = first + Math.floor(y / px / SLOT_MINUTES) * SLOT_MINUTES;
    onSlot(day, Math.min(minutes, 1440 - SLOT_MINUTES));
  }

  return (
    <div className="overflow-x-auto rounded-xl border border-zinc-200 bg-surface shadow-card dark:border-zinc-800">
      <div className={cx(days.length > 1 && "min-w-[46rem]")}>
        <div className="sticky top-0 z-10 grid border-b border-zinc-200 bg-surface-muted dark:border-zinc-800" style={cols}>
          <div />
          {days.map((d) => (
            <button
              key={d}
              onClick={() => onDay(d)}
              disabled={days.length === 1}
              className={cx(
                "border-l border-zinc-200 px-2 py-2.5 text-center text-sm font-medium dark:border-zinc-800",
                days.length > 1 && "hover:bg-zinc-100 dark:hover:bg-zinc-800/60",
                d === today ? "text-primary" : "text-zinc-600 dark:text-zinc-400",
              )}
            >
              {days.length === 1 ? longDay(d) : shortDay(d)}
              {d === today && <span className="ml-1.5 inline-block size-1.5 rounded-full bg-primary align-middle" aria-label="hoy" />}
            </button>
          ))}
        </div>

        <div className="grid" style={cols}>
          <div className="relative" style={{ height }}>
            {hours.map((h) => (
              <span
                key={h}
                className="absolute right-2 -translate-y-1/2 text-[11px] text-zinc-500 tabular-nums first:translate-y-0.5 dark:text-zinc-400"
                style={{ top: (h - first) * px }}
              >
                {hhmm(h)}
              </span>
            ))}
          </div>
          {days.map((d) => {
            const dayItems = byDay.get(d) ?? [];
            const lanes = layoutLanes(dayItems);
            const past = d < today;
            return (
              <div
                key={d}
                onClick={(e) => slotClick(d, e)}
                title="Clic para agendar a esta hora"
                className={cx(
                  "relative cursor-copy border-l border-zinc-200 dark:border-zinc-800",
                  past && "bg-zinc-50/70 dark:bg-zinc-900/40",
                )}
                style={{
                  height,
                  backgroundImage: `repeating-linear-gradient(to bottom, var(--line) 0 1px, transparent 1px ${HOUR_PX / 2}px)`,
                  backgroundPosition: "0 -0.5px",
                }}
              >
                {d === today && nowMinutes >= first && nowMinutes <= last && (
                  <div
                    aria-hidden
                    className="pointer-events-none absolute inset-x-0 z-[5] h-0.5 bg-red-500 before:absolute before:-top-[3px] before:-left-1 before:size-2 before:rounded-full before:bg-red-500"
                    style={{ top: (nowMinutes - first) * px }}
                  />
                )}
                {dayItems.map((a) => {
                  const start = minutesOf(a.startsAt);
                  const end = dayOf(a.endsAt) === d ? minutesOf(a.endsAt) : 1440;
                  const place = lanes.get(a.id) ?? { lane: 0, lanes: 1 };
                  const color = serviceColor(a);
                  const tall = (end - start) * px >= 44;
                  return (
                    <button
                      key={a.id}
                      onClick={() => onOpen(a.id)}
                      className={cx(
                        "absolute overflow-hidden rounded-md border-l-[3px] px-1.5 py-1 text-left text-xs leading-tight shadow-card transition-[filter] hover:brightness-95 focus-visible:z-10 dark:hover:brightness-125",
                        !isActive(a.status) && a.status !== "REQUESTED" && "opacity-55",
                        a.status === "CANCELLED" && "line-through",
                        a.status === "REQUESTED" && "border border-dashed border-l-[3px] border-amber-500",
                      )}
                      style={{
                        top: (start - first) * px + 1,
                        height: Math.max((end - start) * px - 2, 20),
                        left: `calc(${(place.lane / place.lanes) * 100}% + 2px)`,
                        width: `calc(${100 / place.lanes}% - 4px)`,
                        borderLeftColor: color,
                        backgroundColor: `color-mix(in oklab, ${color} 16%, var(--surface))`,
                      }}
                    >
                      <span className="block truncate font-semibold">
                        {a.status === "REQUESTED" && <span className="text-amber-700 dark:text-amber-400">Por aprobar · </span>}
                        {a.contactName}
                      </span>
                      {tall && (
                        <span className="block truncate text-zinc-600 dark:text-zinc-300">
                          {timeLabel(a.startsAt)}
                          {a.service ? ` · ${a.service.name}` : ""}
                        </span>
                      )}
                      {tall && a.staff && days.length === 1 && (
                        <span className="block truncate text-zinc-500 dark:text-zinc-400">{a.staff.name}</span>
                      )}
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

// ───────────── Lista ─────────────

function ListView({
  days,
  items,
  loading,
  onOpen,
}: {
  days: string[];
  items: Appointment[];
  loading: boolean;
  onOpen: (id: string) => void;
}) {
  const groups = days
    .map((d) => ({ day: d, items: items.filter((a) => dayOf(a.startsAt) === d) }))
    .filter((g) => g.items.length > 0);
  if (!loading && groups.length === 0) {
    return (
      <div className="rounded-xl border border-zinc-200 bg-surface shadow-card dark:border-zinc-800">
        <EmptyState>No hay citas en estos {days.length} días.</EmptyState>
      </div>
    );
  }
  const today = todayRd();
  return (
    <div className="space-y-6">
      {groups.map((g) => (
        <section key={g.day}>
          <h3 className="mb-2 text-sm font-semibold text-zinc-600 dark:text-zinc-400">
            {g.day === today ? "Hoy · " : g.day === addDays(today, 1) ? "Mañana · " : ""}
            {longDay(g.day)}
          </h3>
          <ul className="divide-y divide-zinc-100 overflow-hidden rounded-xl border border-zinc-200 bg-surface shadow-card dark:divide-zinc-800/70 dark:border-zinc-800">
            {g.items.map((a) => (
              <li key={a.id}>
                <button
                  onClick={() => onOpen(a.id)}
                  className="flex w-full items-center gap-4 px-4 py-3 text-left text-sm transition-colors hover:bg-zinc-50 dark:hover:bg-zinc-800/40"
                >
                  <span className="w-28 shrink-0 font-medium whitespace-nowrap tabular-nums">
                    {timeLabel(a.startsAt)}
                    <span className="block text-xs font-normal text-zinc-500">hasta {timeLabel(a.endsAt)}</span>
                  </span>
                  <span className="h-9 w-1 shrink-0 rounded-full" style={{ backgroundColor: serviceColor(a) }} aria-hidden />
                  <span className="min-w-0 flex-1">
                    <span className={cx("block truncate font-medium", a.status === "CANCELLED" && "line-through")}>
                      {a.contactName}
                    </span>
                    <span className="block truncate text-xs text-zinc-500 dark:text-zinc-400">
                      {[a.service?.name, a.staff?.name].filter(Boolean).join(" · ") || "Sin servicio"}
                    </span>
                  </span>
                  <Badge tone={STATUS_TONE[a.status]}>{APPOINTMENT_STATUS_LABEL[a.status as AppointmentStatus]}</Badge>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
