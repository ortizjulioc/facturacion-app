import { safeNext } from "@/lib/next-url";
import { PUBLIC_SIGNUP } from "@/lib/signup";
import { LoginForm } from "./login-form";

// El formulario depende de ?next=… (se conoce solo en la petición). Se renderiza sin <Suspense>
// para que hidrate de inmediato: un formulario de acceso no puede quedar "dormido".
export const instant = false;

export default async function Page({ searchParams }: PageProps<"/login">) {
  const sp = await searchParams;
  // El registro público se decide en el servidor y se pasa al formulario: así el HTML y el navegador nunca difieren.
  return <LoginForm next={safeNext(sp.next)} publicSignup={PUBLIC_SIGNUP} />;
}
