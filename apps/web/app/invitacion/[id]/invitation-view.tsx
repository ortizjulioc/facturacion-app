"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button, ErrorNote, buttonStyles } from "@/components/ui";
import { PUBLIC_SIGNUP } from "@/lib/signup";
import { authClient } from "@/lib/api";
import { AuthLayout } from "@/components/auth-layout";

export function InvitationView({ id }: { id: string }) {
  const router = useRouter();
  const { data: session, isPending } = authClient.useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const next = `/invitacion/${id}`;

  async function accept() {
    setBusy(true);
    setError(null);
    const res = await authClient.organization.acceptInvitation({ invitationId: id });
    if (res.error) {
      setError(
        res.error.message ??
          "No se pudo aceptar la invitación. Verifica que uses el correo al que fue enviada.",
      );
      setBusy(false);
      return;
    }
    await authClient.organization.setActive({
      organizationId: res.data.invitation.organizationId,
    });
    router.push("/panel");
  }

  async function reject() {
    setBusy(true);
    await authClient.organization.rejectInvitation({ invitationId: id });
    router.push("/panel");
  }

  return (
    <AuthLayout>
      <div className="flex flex-col gap-6">
      <h1 className="text-3xl font-semibold tracking-tight">Invitación a una empresa</h1>
      {isPending ? (
        <p className="text-sm text-zinc-500">Cargando…</p>
      ) : session ? (
        <>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            Has sido invitado a unirte a una empresa. Estás conectado como{" "}
            <strong className="text-foreground">{session.user.email}</strong>; la
            invitación debe haberse enviado a este mismo correo.
          </p>
          <ErrorNote message={error} />
          <div className="flex gap-3">
            <Button disabled={busy} onClick={accept}>
              Aceptar invitación
            </Button>
            <Button variant="secondary" disabled={busy} onClick={reject}>
              Rechazar
            </Button>
          </div>
        </>
      ) : (
        <>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            Para aceptar la invitación inicia sesión, o crea una cuenta con el correo al
            que fue enviada.
          </p>
          <div className="flex gap-3">
            <Link
              href={`/login?next=${encodeURIComponent(next)}`}
              className={buttonStyles("primary")}
            >
              Iniciar sesión
            </Link>
            {PUBLIC_SIGNUP && (
              <Link
                href={`/registro?next=${encodeURIComponent(next)}`}
                className={buttonStyles("secondary")}
              >
                Crear cuenta
              </Link>
            )}
          </div>
        </>
      )}
      </div>
    </AuthLayout>
  );
}
