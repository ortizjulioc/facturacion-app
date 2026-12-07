import Link from "next/link";
import { Suspense } from "react";
import { AuthLayout } from "@/components/auth-layout";
import { buttonStyles } from "@/lib/styles";
import { PUBLIC_SIGNUP } from "@/lib/signup";

const INTERNAL_API = process.env.API_INTERNAL_URL ?? process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001";

async function ApiStatus() {
  let ok = false;
  try {
    const res = await fetch(`${INTERNAL_API}/health`, { cache: "no-store" });
    ok = res.ok;
  } catch {
    ok = false;
  }
  return (
    <p className="flex items-center gap-2 text-sm text-zinc-600 dark:text-zinc-400">
      <span className={`size-2 rounded-full ${ok ? "bg-emerald-500" : "bg-red-500"}`} />
      Servidor {ok ? "en línea" : "sin conexión"}
    </p>
  );
}

export default function Home() {
  return (
    <AuthLayout>
      <div className="flex flex-col gap-8">
        <div>
          <h1 className="text-4xl font-semibold tracking-tight">Facturación</h1>
          <p className="mt-3 leading-relaxed text-zinc-600 dark:text-zinc-400">
            Facturación electrónica (e-CF) y punto de venta para tu negocio.
          </p>
        </div>
        <div className="flex flex-wrap gap-3">
          <Link href="/login" className={buttonStyles("primary", "min-h-10 px-5")}>
            Iniciar sesión
          </Link>
          {PUBLIC_SIGNUP && (
            <Link href="/registro" className={buttonStyles("secondary", "min-h-10 px-5")}>
              Crear empresa
            </Link>
          )}
        </div>
        <Suspense fallback={<p className="text-sm text-zinc-500">Comprobando el servidor…</p>}>
          <ApiStatus />
        </Suspense>
      </div>
    </AuthLayout>
  );
}
