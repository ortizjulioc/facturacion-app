import { API_URL, ApiError } from "./api";

/**
 * Pedidos a las rutas públicas de la API (`/public/...`): sin cookies, porque quien las usa no tiene sesión (el portal
 * de reservas, el enlace de una cita). Devuelve `data` o lanza `ApiError` con el mensaje de la API.
 */
export async function publicFetch<T>(path: string, init: { method?: "GET" | "POST"; body?: unknown } = {}): Promise<T> {
  const res = await fetch(`${API_URL}/public${path}`, {
    method: init.method ?? "GET",
    credentials: "omit",
    cache: "no-store",
    ...(init.body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(init.body) } : {}),
  });
  const body = (await res.json().catch(() => null)) as { data?: T; error?: string } | null;
  if (!res.ok || body?.data === undefined) throw new ApiError(body?.error ?? "No pudimos conectar. Intenta de nuevo.", res.status);
  return body.data;
}
