import { AgendaView } from "./agenda-view";

// Vista de cliente autenticada por cookie: no puede ser una navegación "instantánea".
export const instant = false;

// /panel/agenda?cita=<id> abre esa cita (es el enlace del aviso de reservas que recibe la empresa).
export default async function Page({ searchParams }: PageProps<"/panel/agenda">) {
  const sp = await searchParams;
  const cita = Array.isArray(sp.cita) ? sp.cita[0] : sp.cita;
  const openId = cita && /^[0-9a-f-]{36}$/i.test(cita) ? cita : null;
  return <AgendaView key={openId ?? ""} initialOpenId={openId} />;
}
