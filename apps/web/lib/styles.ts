// Clases compartidas entre componentes de servidor y de cliente (sin "use client" para poder llamarlas en ambos).

export const cx = (...parts: (string | false | undefined)[]) => parts.filter(Boolean).join(" ");

export type ButtonVariant = "primary" | "secondary" | "danger" | "ghost";

/** Clases de botón, también para enlaces que se ven como botón. */
export function buttonStyles(variant: ButtonVariant = "primary", className?: string) {
  const styles = {
    primary: "bg-primary text-primary-foreground shadow-card hover:bg-primary-hover",
    secondary:
      "border border-zinc-300 bg-surface shadow-card hover:border-zinc-400 hover:bg-zinc-50 dark:border-zinc-700 dark:hover:border-zinc-600 dark:hover:bg-zinc-800",
    danger: "bg-red-600 text-white shadow-card hover:bg-red-700 dark:bg-red-500 dark:hover:bg-red-600",
    ghost: "text-zinc-700 hover:bg-zinc-200/60 hover:text-foreground dark:text-zinc-300 dark:hover:bg-zinc-800",
  }[variant];
  return cx(
    "inline-flex min-h-9 items-center justify-center gap-2 rounded-lg px-3.5 py-2 text-sm font-medium whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0",
    styles,
    className,
  );
}
