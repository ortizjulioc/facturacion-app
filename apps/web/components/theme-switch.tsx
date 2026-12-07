"use client";

import { Moon, Sun } from "lucide-react";
import { useTheme } from "@/lib/theme";

/**
 * Interruptor de modo oscuro. `tone="ink"` para fondos de tinta (sidebar, barra móvil);
 * `tone="page"` sobre el fondo de la página.
 */
export function ThemeSwitch({
  tone = "page",
  showLabel = false,
  compact = false,
  className,
}: {
  tone?: "ink" | "page";
  showLabel?: boolean;
  /** Solo el icono (sidebar plegado). */
  compact?: boolean;
  className?: string;
}) {
  const { theme, toggle } = useTheme();
  const dark = theme === "dark";
  if (compact) {
    return (
      <button
        type="button"
        role="switch"
        aria-checked={dark}
        aria-label="Modo oscuro"
        title={dark ? "Cambiar a modo claro" : "Cambiar a modo oscuro"}
        onClick={toggle}
        className={className}
      >
        {dark ? <Moon aria-hidden className="size-[18px] text-larimar-400" /> : <Sun aria-hidden className="size-[18px]" />}
      </button>
    );
  }
  const track =
    tone === "ink"
      ? "bg-ink-800 ring-ink-700 group-hover:ring-ink-400/60"
      : "bg-zinc-200 ring-zinc-300 group-hover:ring-zinc-400 dark:bg-zinc-800 dark:ring-zinc-700";
  return (
    <button
      type="button"
      role="switch"
      aria-checked={dark}
      aria-label="Modo oscuro"
      title={dark ? "Cambiar a modo claro" : "Cambiar a modo oscuro"}
      onClick={toggle}
      className="group flex items-center gap-3 rounded-lg text-sm"
    >
      <span className={`relative inline-flex h-7 w-[3.25rem] shrink-0 items-center rounded-full ring-1 transition-colors ${track}`}>
        <Sun
          aria-hidden
          className={`absolute left-1.5 size-3.5 transition-opacity ${dark ? "opacity-50" : "opacity-0"} ${tone === "ink" ? "text-ink-400" : "text-zinc-500"}`}
        />
        <Moon
          aria-hidden
          className={`absolute right-1.5 size-3.5 transition-opacity ${dark ? "opacity-0" : "opacity-50"} ${tone === "ink" ? "text-ink-400" : "text-zinc-500"}`}
        />
        <span
          className={`relative z-10 flex size-5 items-center justify-center rounded-full shadow-card transition-transform duration-200 ease-out motion-reduce:transition-none ${
            dark ? "translate-x-[1.6rem] bg-larimar-400 text-ink-950" : "translate-x-1 bg-white text-amber-500"
          }`}
        >
          {dark ? <Moon aria-hidden className="size-3" /> : <Sun aria-hidden className="size-3" />}
        </span>
      </span>
      {showLabel && <span>{dark ? "Modo oscuro" : "Modo claro"}</span>}
    </button>
  );
}
