"use client";

import { CircleAlert, X } from "lucide-react";
import { useEffect, useRef, type ComponentProps, type ReactNode } from "react";
import { buttonStyles, cx, type ButtonVariant } from "@/lib/styles";

export { buttonStyles, type ButtonVariant };

export function Button({
  variant = "primary",
  className,
  ...props
}: ComponentProps<"button"> & { variant?: ButtonVariant }) {
  return <button {...props} className={buttonStyles(variant, className)} />;
}

const inputStyles =
  "w-full min-h-9 rounded-lg border border-zinc-300 bg-surface px-3 py-2 text-sm shadow-card outline-none transition-colors placeholder:text-zinc-400 hover:border-zinc-400 focus:border-primary focus:ring-3 focus:ring-primary/20 disabled:opacity-60 dark:border-zinc-700 dark:hover:border-zinc-600 dark:placeholder:text-zinc-500";

export function Input({ className, ...props }: ComponentProps<"input">) {
  return <input {...props} className={cx(inputStyles, className)} />;
}

export function Select({ className, ...props }: ComponentProps<"select">) {
  return <select {...props} className={cx(inputStyles, "pr-8", className)} />;
}

export function Textarea({ className, ...props }: ComponentProps<"textarea">) {
  return <textarea {...props} className={cx(inputStyles, className)} />;
}

export function Field({
  label,
  hint,
  children,
  className,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <label className={cx("flex flex-col gap-1.5 text-sm font-medium text-zinc-800 dark:text-zinc-200", className)}>
      {label}
      {children}
      {hint && <span className="text-xs leading-relaxed font-normal text-zinc-500 dark:text-zinc-400">{hint}</span>}
    </label>
  );
}

export function Checkbox({ label, ...props }: ComponentProps<"input"> & { label: string }) {
  return (
    <label className="flex items-center gap-2.5 text-sm">
      <input type="checkbox" {...props} className="size-4 shrink-0 rounded border-zinc-300" />
      {label}
    </label>
  );
}

export function Badge({
  tone = "neutral",
  children,
}: {
  tone?: "neutral" | "success" | "warning" | "danger" | "info";
  children: ReactNode;
}) {
  const tones = {
    neutral: "bg-zinc-100 text-zinc-700 ring-zinc-200 dark:bg-zinc-800 dark:text-zinc-300 dark:ring-zinc-700",
    success: "bg-emerald-50 text-emerald-800 ring-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:ring-emerald-900",
    warning: "bg-amber-50 text-amber-800 ring-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:ring-amber-900",
    danger: "bg-red-50 text-red-700 ring-red-200 dark:bg-red-950/60 dark:text-red-300 dark:ring-red-900",
    info: "bg-primary-soft text-primary-soft-foreground ring-primary/25",
  }[tone];
  return (
    <span
      className={cx(
        "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap ring-1 ring-inset",
        tones,
      )}
    >
      {children}
    </span>
  );
}

/** Diálogo modal sobre <dialog> nativo: foco atrapado, Escape y fondo gestionados por el navegador. */
export function Modal({
  open,
  onClose,
  title,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      onClose={onClose}
      onClick={(e) => e.target === ref.current && onClose()}
      className="m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-lg overflow-y-auto rounded-2xl border border-line bg-surface p-0 text-foreground shadow-pop backdrop:bg-ink-950/55 backdrop:backdrop-blur-[2px]"
    >
      {open && (
        <div className="space-y-5 p-6">
          <div className="flex items-start justify-between gap-4">
            <h2 className="text-xl font-semibold tracking-tight">{title}</h2>
            <button
              onClick={onClose}
              aria-label="Cerrar"
              className="-m-1.5 rounded-lg p-1.5 text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-foreground dark:hover:bg-zinc-800"
            >
              <X className="size-5" aria-hidden />
            </button>
          </div>
          {children}
        </div>
      )}
    </dialog>
  );
}

export function ErrorNote({ message }: { message: string | null | undefined }) {
  if (!message) return null;
  return (
    <p
      role="alert"
      className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/50 dark:text-red-200"
    >
      <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
      <span>{message}</span>
    </p>
  );
}

export function EmptyState({ children }: { children: ReactNode }) {
  return <p className="px-4 py-12 text-center text-sm text-zinc-500 dark:text-zinc-400">{children}</p>;
}

export function PageHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description?: string;
  actions?: ReactNode;
}) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-x-6 gap-y-4">
      <div className="min-w-0">
        <h1 className="text-[1.75rem] leading-tight font-semibold tracking-tight md:text-[2rem]">{title}</h1>
        {description && (
          <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-zinc-600 dark:text-zinc-400">{description}</p>
        )}
      </div>
      {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
    </header>
  );
}

export function Pagination({
  page,
  pageSize,
  total,
  onPage,
}: {
  page: number;
  pageSize: number;
  total: number;
  onPage: (page: number) => void;
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  if (total <= pageSize) return null;
  return (
    <div className="flex items-center justify-between text-sm text-zinc-600 dark:text-zinc-400">
      <span>
        Página {page} de {pages} · {total} registros
      </span>
      <div className="flex gap-2">
        <Button variant="secondary" disabled={page <= 1} onClick={() => onPage(page - 1)}>
          Anterior
        </Button>
        <Button variant="secondary" disabled={page >= pages} onClick={() => onPage(page + 1)}>
          Siguiente
        </Button>
      </div>
    </div>
  );
}

export const tableStyles = {
  wrapper:
    "overflow-x-auto rounded-xl border border-zinc-200 bg-surface shadow-card dark:border-zinc-800 [&_tbody_tr:last-child>td]:border-b-0",
  table: "w-full text-left text-sm",
  th: "border-b border-zinc-200 bg-surface-muted px-4 py-2.5 text-xs font-semibold whitespace-nowrap text-zinc-600 dark:border-zinc-800 dark:text-zinc-400",
  td: "border-b border-zinc-100 px-4 py-3 dark:border-zinc-800/70",
};

/** Bloque de contenido sobre el fondo de papel. */
export function Card({ className, ...props }: ComponentProps<"section">) {
  return (
    <section
      {...props}
      className={cx("rounded-xl border border-zinc-200 bg-surface p-5 shadow-card dark:border-zinc-800", className)}
    />
  );
}
