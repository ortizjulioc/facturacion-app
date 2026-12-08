"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { CalendarX2 } from "lucide-react";
import { errorMessage } from "@/lib/api";
import { publicFetch } from "@/lib/public-api";

export function DefaultPortal() {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    publicFetch<{ slug: string }>("/reservas").then(
      (d) => router.replace(`/reservar/${d.slug}`),
      (e: unknown) => setError(errorMessage(e)),
    );
  }, [router]);

  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-3 bg-background px-6 text-center">
      {error ? (
        <>
          <CalendarX2 className="size-10 text-zinc-400" aria-hidden />
          <h1 className="font-display text-2xl font-semibold">Reservas no disponibles</h1>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">{error}</p>
        </>
      ) : (
        <p className="text-sm text-zinc-500">Buscando el portal de reservas…</p>
      )}
    </main>
  );
}
