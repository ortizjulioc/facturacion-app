import { redirect } from "next/navigation";
import { safeNext } from "@/lib/next-url";
import { PUBLIC_SIGNUP } from "@/lib/signup";
import { RegistroForm } from "./registro-form";

// Ver el comentario de /login: sin <Suspense> para que el formulario hidrate de inmediato.
export const instant = false;

export default async function Page({ searchParams }: PageProps<"/registro">) {
  // Sin registro público (instancia por cliente) las cuentas las crea el administrador.
  if (!PUBLIC_SIGNUP) redirect("/login");
  const sp = await searchParams;
  return <RegistroForm next={safeNext(sp.next)} />;
}
