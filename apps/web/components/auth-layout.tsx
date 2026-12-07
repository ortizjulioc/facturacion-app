import type { ReactNode } from "react";
import { BrandMark } from "@/components/brand";
import { ThemeSwitch } from "@/components/theme-switch";

/**
 * Pantallas de acceso (login, registro, invitación): a la izquierda el panel de tinta con un e-CF de muestra,
 * a la derecha el formulario sobre el papel.
 */
export function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <div className="grid min-h-screen flex-1 lg:grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)]">
      <aside className="relative hidden overflow-hidden bg-ink-950 text-ink-200 lg:flex lg:flex-col lg:justify-between lg:p-12">
        <div
          aria-hidden
          className="pointer-events-none absolute -top-40 -right-40 size-[34rem] rounded-full bg-[radial-gradient(closest-side,oklch(0.66_0.12_220/0.28),transparent)]"
        />
        <div className="relative flex items-center gap-3">
          <BrandMark className="size-10" />
          <span className="font-display text-lg font-semibold text-white">Facturación</span>
        </div>

        <div className="relative max-w-md">
          <h2 className="font-display text-4xl leading-[1.1] font-semibold tracking-tight text-white">
            Cada venta sale firmada y aceptada por la DGII.
          </h2>
          <p className="mt-4 max-w-sm leading-relaxed text-ink-400">
            Facturas electrónicas, caja, restaurante, inventario y compras en un mismo sistema.
          </p>
        </div>

        <SampleReceipt />
      </aside>

      <div className="relative flex flex-col">
        <div className="flex items-center justify-between p-5 lg:justify-end">
          <span className="flex items-center gap-2.5 lg:hidden">
            <BrandMark className="size-8" />
            <span className="font-display font-semibold">Facturación</span>
          </span>
          <ThemeSwitch />
        </div>
        <main className="mx-auto flex w-full max-w-sm flex-1 flex-col justify-center px-6 pb-16">{children}</main>
      </div>
    </div>
  );
}

/** Un comprobante de muestra, dibujado con HTML (no es un dato real). */
function SampleReceipt() {
  return (
    <figure
      aria-hidden
      className="relative ml-auto w-72 rotate-[-2.5deg] rounded-t-xl bg-[oklch(0.985_0.004_220)] px-5 pt-5 pb-6 font-sans text-[11px] text-ink-950 shadow-[0_30px_60px_-20px_oklch(0_0_0/0.6)]"
    >
      <div className="flex items-start justify-between">
        <div>
          <p className="font-display text-[13px] font-semibold">Colmado La Esquina</p>
          <p className="text-zinc-500">RNC 1-31-00000-0</p>
        </div>
        <p className="text-right text-zinc-500">
          e-CF 32
          <br />
          E320000004127
        </p>
      </div>
      <div className="my-3 border-t border-dashed border-zinc-300" />
      <dl className="space-y-1 tabular-nums">
        <div className="flex justify-between">
          <dt>2 × Café molido 1 lb</dt>
          <dd>RD$ 640.00</dd>
        </div>
        <div className="flex justify-between">
          <dt>1 × Arroz selecto 10 lb</dt>
          <dd>RD$ 455.00</dd>
        </div>
        <div className="flex justify-between text-zinc-500">
          <dt>ITBIS 18 %</dt>
          <dd>RD$ 197.10</dd>
        </div>
      </dl>
      <div className="my-3 border-t border-dashed border-zinc-300" />
      <div className="flex items-end justify-between">
        <p className="font-display text-sm font-semibold tabular-nums">Total RD$ 1,292.10</p>
        <span className="rotate-[-8deg] rounded-md border-2 border-emerald-600 px-1.5 py-0.5 text-[10px] font-bold tracking-wide text-emerald-700">
          Aceptado
        </span>
      </div>
      {/* Borde dentado del papel térmico. */}
      <span className="absolute inset-x-0 -bottom-2 h-2 bg-[radial-gradient(circle_at_6px_0,oklch(0.985_0.004_220)_5.5px,transparent_6px)] bg-[length:12px_8px]" />
    </figure>
  );
}
