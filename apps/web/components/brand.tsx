"use client";

import { useId } from "react";

/** Marca de la app: un recibo con su borde dentado sobre larimar. */
export function BrandMark({ className = "size-9" }: { className?: string }) {
  // Id propio por instancia: si dos marcas comparten id y una está oculta, el degradado desaparece.
  const gradient = `brand-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  return (
    <svg viewBox="0 0 36 36" className={className} aria-hidden>
      <defs>
        <linearGradient id={gradient} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="oklch(0.84 0.1 205)" />
          <stop offset="1" stopColor="oklch(0.62 0.13 228)" />
        </linearGradient>
      </defs>
      <rect width="36" height="36" rx="10" fill={`url(#${gradient})`} />
      <path
        d="M11 8.5h14a1 1 0 0 1 1 1V28l-2.5-1.6L21 28l-3-1.6L15 28l-2.5-1.6L10 28V9.5a1 1 0 0 1 1-1Z"
        fill="oklch(0.17 0.03 245)"
      />
      <path d="M14 14h8M14 18h8M14 22h4.5" stroke="oklch(0.84 0.1 205)" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}
