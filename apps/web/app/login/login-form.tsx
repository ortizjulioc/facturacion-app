"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Button, ErrorNote, Field, Input } from "@/components/ui";
import { PUBLIC_SIGNUP } from "@/lib/signup";
import { authClient } from "@/lib/api";
import { AuthLayout } from "@/components/auth-layout";

export function LoginForm({ next }: { next?: string }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    const form = new FormData(e.currentTarget);

    const res = await authClient.signIn.email({
      email: String(form.get("email")),
      password: String(form.get("password")),
    });
    if (res.error) {
      setError(res.error.message ?? "Credenciales inválidas");
      setLoading(false);
      return;
    }

    // Si va a aceptar una invitación, la empresa activa se elige al aceptarla.
    if (!next) {
      const session = await authClient.getSession();
      if (!session.data?.session.activeOrganizationId) {
        const orgs = await authClient.organization.list();
        const first = orgs.data?.[0];
        if (first) await authClient.organization.setActive({ organizationId: first.id });
      }
    }
    router.push(next ?? "/panel");
  }

  const registerHref = next ? `/registro?next=${encodeURIComponent(next)}` : "/registro";

  return (
    <AuthLayout>
      <div className="flex flex-col gap-6">
      <div>
          <h1 className="text-3xl font-semibold tracking-tight">Iniciar sesión</h1>
          <p className="mt-2 text-sm text-zinc-600 dark:text-zinc-400">Entra con tu correo y tu contraseña.</p>
        </div>
      <form method="post" onSubmit={onSubmit} className="flex flex-col gap-4">
        <Field label="Correo">
          <Input required name="email" type="email" autoComplete="email" />
        </Field>
        <Field label="Contraseña">
          <Input
            required
            name="password"
            type="password"
            autoComplete="current-password"
          />
        </Field>
        <ErrorNote message={error} />
        <Button disabled={loading} className="mt-1 min-h-10">{loading ? "Entrando…" : "Entrar"}</Button>
      </form>
      {PUBLIC_SIGNUP ? (
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          ¿No tienes cuenta?{" "}
          <Link href={registerHref} className="font-medium text-primary underline-offset-4 hover:underline">
            {next ? "Crea una cuenta" : "Crea tu empresa"}
          </Link>
        </p>
      ) : (
        <p className="text-sm text-zinc-600 dark:text-zinc-400">
          ¿No tienes cuenta? Pídesela al administrador de tu empresa.
        </p>
      )}
      </div>
    </AuthLayout>
  );
}
