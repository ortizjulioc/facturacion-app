"use client";

import Link from "next/link";
import { useCallback, type ReactNode } from "react";
import { CalendarDays, Info, Monitor, Package, Plus, Store, TriangleAlert, Users } from "lucide-react";
import { BarChart } from "@/components/bar-chart";
import { ErrorNote, PageHeader, buttonStyles } from "@/components/ui";
import { usePanel } from "@/components/panel-context";
import { api, unwrap } from "@/lib/api";
import { money, monthStartLocal, todayLocal } from "@/lib/format";
import { useQuery } from "@/lib/use-query";

export function ResumenView() {
  const { organizationName, can, hasModule } = usePanel();
  const seesSales = can("reportes.ver");
  const seesFiscal = can("facturas.dgii");
  const withStock = hasModule("inventario") && can("inventario.ver");
  // Cada dato se pide solo si la persona puede ver ese módulo (la API lo exige igual).
  const seesProducts = can("productos.ver");
  const seesCustomers = can("clientes.ver");
  const seesInvoices = can("facturas.ver");
  const seesBranches = can("sucursales.administrar");
  const seesAgenda = hasModule("citas") && can("citas.ver");

  const load = useCallback(async () => {
    const today = todayLocal();
    const [products, customers, branches, terminals, drafts, lowStock, sales, fiscal] =
      await Promise.all([
        seesProducts ? unwrap(await api.v1.products.$get({ query: { pageSize: "1", active: "true" } })) : null,
        seesCustomers ? unwrap(await api.v1.customers.$get({ query: { pageSize: "1", active: "true" } })) : null,
        seesBranches ? unwrap(await api.v1.branches.$get()) : null,
        seesBranches ? unwrap(await api.v1.terminals.$get({ query: {} })) : null,
        seesInvoices ? unwrap(await api.v1.documents.$get({ query: { status: "DRAFT", pageSize: "1" } })) : { total: 0 },
        withStock
          ? unwrap(await api.v1.inventory.stock.$get({ query: { low: "true", pageSize: "1" } }))
          : { total: 0 },
        // Las ventas solo las ve quien puede ver reportes.
        seesSales
          ? unwrap(
              await api.v1.reports.sales.$get({
                query: { from: monthStartLocal(), to: today, groupBy: "day" },
              }),
            )
          : null,
        // Lo que necesita atención en los envíos a la DGII (también solo para administradores).
        seesFiscal ? unwrap(await api.v1.fiscal.queue.$get()) : null,
      ]);
    const todayRow = sales?.data.series.find((r) => r.period === today);
    return {
      products: products?.total,
      customers: customers?.total,
      branches: branches?.data.length ?? null,
      terminals: terminals?.data.length,
      drafts: drafts.total,
      lowStock: lowStock.total,
      sales: sales?.data ?? null,
      fiscal: fiscal?.data ?? null,
      todayTotal: todayRow?.total ?? "0.00",
      todayCount: todayRow?.count ?? 0,
    };
  }, [seesSales, seesFiscal, withStock, seesProducts, seesCustomers, seesInvoices, seesBranches]);
  const { data, error } = useQuery(load);

  const cards = [
    seesProducts && { label: "Productos activos", value: data?.products, href: "/panel/productos", icon: Package },
    seesCustomers && { label: "Clientes", value: data?.customers, href: "/panel/clientes", icon: Users },
    seesBranches && { label: "Sucursales", value: data?.branches ?? undefined, href: "/panel/sucursales", icon: Store },
    seesBranches && { label: "Cajas", value: data?.terminals, href: "/panel/sucursales", icon: Monitor },
  ].filter((c) => c !== false);
  const today = todayLocal();
  const todayLabel = new Date(`${today}T12:00:00`).toLocaleDateString("es-DO", {
    weekday: "long",
    day: "numeric",
    month: "long",
  });

  return (
    <>
      <PageHeader
        title={organizationName || "Resumen"}
        description={`${todayLabel.charAt(0).toUpperCase()}${todayLabel.slice(1)}`}
        actions={
          can("facturas.emitir") ? (
            <Link href="/panel/facturas/nueva" className={buttonStyles("primary")}>
              <Plus aria-hidden />
              Nueva factura
            </Link>
          ) : (
            seesAgenda && (
              <Link href="/panel/agenda" className={buttonStyles("primary")}>
                <CalendarDays aria-hidden />
                Abrir la agenda
              </Link>
            )
          )
        }
      />
      <ErrorNote message={error} />

      {data?.sales && (
        <section aria-label="Ventas" className="grid gap-4 lg:grid-cols-3">
          <Link
            href="/panel/reportes"
            className="group relative overflow-hidden rounded-2xl bg-ink-950 p-6 text-ink-200 shadow-card ring-1 ring-ink-800 transition-shadow hover:shadow-pop lg:col-span-2"
          >
            <div
              aria-hidden
              className="pointer-events-none absolute -top-24 -right-24 size-72 rounded-full bg-[radial-gradient(closest-side,oklch(0.66_0.12_220/0.25),transparent)]"
            />
            <div className="relative flex flex-wrap items-end justify-between gap-x-8 gap-y-2">
              <div>
                <p className="text-sm text-ink-400">Ventas de hoy</p>
                <p className="mt-1 font-display text-4xl font-semibold tracking-tight text-white tabular-nums md:text-5xl">
                  {money(data.todayTotal)}
                </p>
              </div>
              <p className="pb-1.5 text-sm text-ink-400">
                {data.todayCount === 1 ? "1 comprobante" : `${data.todayCount} comprobantes`}
              </p>
            </div>
            <div className="relative mt-6">
              <BarChart
                tone="ink"
                height={96}
                highlight={today.slice(8)}
                data={data.sales.series.map((r) => ({
                  label: r.period.slice(8),
                  value: Number(r.total),
                  title: `${r.period} · ${money(r.total)}`,
                }))}
              />
              <p className="mt-1 text-xs text-ink-400">Ventas del mes por día</p>
            </div>
          </Link>

          <div className="grid gap-4 sm:grid-cols-3 lg:grid-cols-1">
            <Stat href="/panel/reportes" label="Ventas del mes" value={money(data.sales.totals.net)} />
            <Stat label="ITBIS del mes" value={money(data.sales.totals.tax)} />
            <Stat
              href="/panel/facturas?estado=borrador"
              label="Borradores sin emitir"
              value={String(data.drafts)}
              accent={data.drafts > 0}
            />
          </div>
        </section>
      )}

      {data && data.branches === 0 && (
        <Notice tone="info" href="/panel/sucursales" action="Crear sucursal">
          Empieza creando tu primera sucursal y caja.
        </Notice>
      )}

      {data && data.lowStock > 0 && (
        <Notice tone="amber" href="/panel/inventario?stock=bajo" action="Ver inventario">
          {data.lowStock}{" "}
          {data.lowStock === 1 ? "producto con stock bajo o agotado." : "productos con stock bajo o agotado."}
        </Notice>
      )}

      {data?.fiscal && <FiscalAlerts queue={data.fiscal} />}

      {cards.length > 0 && (
      <section aria-label="Tu catálogo">
        <ul className={`grid grid-cols-2 overflow-hidden rounded-2xl border border-zinc-200 bg-surface shadow-card dark:border-zinc-800 ${cards.length >= 4 ? "md:grid-cols-4" : cards.length === 3 ? "md:grid-cols-3" : ""}`}>
          {cards.map((c, i) => {
            const Icon = c.icon;
            return (
              <li
                key={c.label}
                className={`border-zinc-200 dark:border-zinc-800 ${i % 2 === 1 ? "border-l" : ""} ${i >= 2 ? "border-t md:border-t-0" : ""} ${i === 2 ? "md:border-l" : ""}`}
              >
                <Link
                  href={c.href}
                  className="flex h-full items-center gap-4 p-5 transition-colors hover:bg-zinc-50 dark:hover:bg-zinc-800/50"
                >
                  <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-primary-soft text-primary-soft-foreground">
                    <Icon className="size-5" aria-hidden />
                  </span>
                  <span className="min-w-0">
                    <span className="block font-display text-2xl leading-tight font-semibold tabular-nums">
                      {c.value ?? "–"}
                    </span>
                    <span className="block truncate text-sm text-zinc-600 dark:text-zinc-400">{c.label}</span>
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      </section>
      )}
    </>
  );
}

function Stat({ label, value, href, accent }: { label: string; value: string; href?: string; accent?: boolean }) {
  const body = (
    <>
      <p className="text-sm text-zinc-600 dark:text-zinc-400">{label}</p>
      <p
        className={`mt-1 font-display text-2xl font-semibold tracking-tight tabular-nums ${accent ? "text-amber-700 dark:text-amber-400" : ""}`}
      >
        {value}
      </p>
    </>
  );
  const box = "block rounded-2xl border border-zinc-200 bg-surface p-5 shadow-card dark:border-zinc-800";
  return href ? (
    <Link href={href} className={`${box} transition-colors hover:border-zinc-300 dark:hover:border-zinc-700`}>
      {body}
    </Link>
  ) : (
    <div className={box}>{body}</div>
  );
}

function Notice({
  tone,
  href,
  action,
  children,
}: {
  tone: "info" | "amber";
  href: string;
  action: string;
  children: ReactNode;
}) {
  const styles =
    tone === "amber"
      ? "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200"
      : "border-primary/25 bg-primary-soft text-primary-soft-foreground";
  const Icon = tone === "amber" ? TriangleAlert : Info;
  return (
    <div className={`flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border px-4 py-3 text-sm ${styles}`}>
      <Icon className="size-4 shrink-0" aria-hidden />
      <p className="flex-1">{children}</p>
      <Link href={href} className="font-medium underline-offset-4 hover:underline">
        {action}
      </Link>
    </div>
  );
}

type FiscalQueue = {
  failed: { documentId: string | null; purchaseId: string | null; encf: string | null; error: string | null }[];
  rejected: { documentId: string | null; purchaseId: string | null; encf: string | null; messages: string[] }[];
  overdue: { documentId: string | null; purchaseId: string | null; encf: string | null; error: string | null }[];
};

/** Enlace a la factura o, si es un E41/E43, a la compra. */
const hrefOf = (r: { documentId: string | null; purchaseId: string | null }) =>
  r.documentId ? `/panel/facturas/${r.documentId}` : r.purchaseId ? `/panel/compras/${r.purchaseId}` : "/panel/api";

/** Envíos a la DGII que necesitan atención: rechazados (sustituirlos), fallidos (revisar y reintentar) y atrasados. */
function FiscalAlerts({ queue }: { queue: FiscalQueue }) {
  const groups = [
    {
      title: "Rechazados por la DGII: sustitúyelos por otro comprobante",
      tone: "red",
      rows: queue.rejected.map((r) => ({ href: hrefOf(r), encf: r.encf, why: r.messages.join(" · ") })),
    },
    {
      title: "No se pudieron enviar: revisa el motivo y reintenta",
      tone: "red",
      rows: queue.failed.map((r) => ({ href: hrefOf(r), encf: r.encf, why: r.error ?? "" })),
    },
    {
      title: "Atrasados: la DGII exige enviarlos en 72 horas",
      tone: "amber",
      rows: queue.overdue.map((r) => ({ href: hrefOf(r), encf: r.encf, why: r.error ?? "Esperando a la DGII" })),
    },
  ].filter((g) => g.rows.length > 0);
  if (groups.length === 0) return null;
  return (
    <section className="space-y-3">
      <h2 className="text-lg font-semibold">Envíos a la DGII</h2>
      {groups.map((g) => (
        <div
          key={g.title}
          className={`rounded-xl border px-4 py-3 text-sm ${
            g.tone === "red"
              ? "border-red-200 bg-red-50 text-red-900 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-200"
              : "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200"
          }`}
        >
          <p className="flex items-center gap-2 font-medium">
            <TriangleAlert className="size-4 shrink-0" aria-hidden />
            {g.title} ({g.rows.length})
          </p>
          <ul className="mt-2 space-y-1 pl-6">
            {g.rows.slice(0, 5).map((r) => (
              <li key={r.href}>
                <Link href={r.href} className="font-medium tabular-nums underline underline-offset-2">
                  {r.encf ?? "Sin e-NCF"}
                </Link>
                {r.why && <span className="ml-2">{r.why}</span>}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}
