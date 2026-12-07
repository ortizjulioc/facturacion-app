import nodemailer from "nodemailer";
import type { Env } from "../env";

/**
 * Canales de aviso: correo (SMTP) y WhatsApp (servicio aparte, `services/whatsapp`). Los dos se inyectan en `Deps`
 * para que las pruebas no manden nada de verdad.
 *
 * Los fallos se lanzan como `NoticeError`: `permanent` indica que reintentar no sirve (número sin WhatsApp, dirección
 * inválida…) y la fila se marca como fallida; si no, el trabajador vuelve a intentar con espera.
 */
export class NoticeError extends Error {
  constructor(
    message: string,
    readonly permanent: boolean,
  ) {
    super(message);
    this.name = "NoticeError";
  }
}

export type EmailMessage = { to: string; fromName: string; subject: string; text: string; html: string };

export type Mailer = {
  configured: boolean;
  send(message: EmailMessage): Promise<void>;
};

export type WhatsAppState = "iniciando" | "esperando-qr" | "conectado" | "desvinculado";
export type WhatsAppStatus = { estado: WhatsAppState; numero: string | null; qr: string | null };

export type WhatsAppClient = {
  configured: boolean;
  /** null si el servicio no responde. */
  status(): Promise<WhatsAppStatus | null>;
  send(phone: string, text: string): Promise<void>;
};

export type Notifier = { email: Mailer; whatsapp: WhatsAppClient };

// ───────────── Correo ─────────────

export function createMailer(env: Env): Mailer {
  if (!env.SMTP_HOST) {
    return {
      configured: false,
      send: async () => {
        throw new NoticeError("El correo no está configurado en el servidor (SMTP)", true);
      },
    };
  }
  const transport = nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: env.SMTP_SECURE ? env.SMTP_SECURE === "true" : env.SMTP_PORT === 465,
    auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS ?? "" } : undefined,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  });
  const from = env.SMTP_FROM ?? env.SMTP_USER ?? "";
  return {
    configured: true,
    async send(m) {
      try {
        await transport.sendMail({
          from: { name: m.fromName, address: from },
          to: m.to,
          subject: m.subject,
          text: m.text,
          html: m.html,
        });
      } catch (err) {
        const e = err as { responseCode?: number; code?: string; message?: string };
        // 5xx de SMTP = el servidor rechazó el mensaje o el destinatario: reintentar no lo arregla. Una excepción: la
        // autenticación (535) suele ser la configuración, y tampoco se arregla sola.
        const permanent = typeof e.responseCode === "number" && e.responseCode >= 500;
        const detail =
          e.code === "EAUTH"
            ? "El servidor de correo rechazó el usuario o la contraseña (SMTP)"
            : e.code === "ECONNECTION" || e.code === "ETIMEDOUT" || e.code === "ESOCKET"
              ? "No se pudo conectar con el servidor de correo"
              : (e.message ?? "No se pudo enviar el correo");
        throw new NoticeError(detail, permanent || e.code === "EAUTH");
      }
    },
  };
}

// ───────────── WhatsApp ─────────────

/** El envío puede tardar (el servicio espacia los mensajes); consultar el estado, no. */
const SEND_TIMEOUT_MS = 60_000;
const STATUS_TIMEOUT_MS = 4_000;

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export function createWhatsAppClient(env: Env, doFetch: FetchLike = (i, init) => fetch(i, init)): WhatsAppClient {
  const url = env.WHATSAPP_API_URL?.replace(/\/$/, "");
  const secret = env.WHATSAPP_API_SECRET;
  if (!url || !secret) {
    return {
      configured: false,
      status: async () => null,
      send: async () => {
        throw new NoticeError("WhatsApp no está configurado en el servidor", true);
      },
    };
  }
  const call = async (path: string, init: RequestInit, timeoutMs: number) => {
    const res = await doFetch(`${url}${path}`, {
      ...init,
      headers: { ...init.headers, authorization: `Bearer ${secret}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    return { res, body };
  };
  return {
    configured: true,
    async status() {
      try {
        const { res, body } = await call("/estado", {}, STATUS_TIMEOUT_MS);
        if (!res.ok || !body) return null;
        return {
          estado: (body.estado as WhatsAppState) ?? "iniciando",
          numero: (body.numero as string | null) ?? null,
          qr: (body.qr as string | null) ?? null,
        };
      } catch {
        return null;
      }
    },
    async send(phone, text) {
      let out;
      try {
        out = await call(
          "/enviar",
          { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ telefono: phone, mensaje: text }) },
          SEND_TIMEOUT_MS,
        );
      } catch (err) {
        const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
        throw new NoticeError(timedOut ? "El servicio de WhatsApp tardó demasiado en responder" : "No se pudo contactar con el servicio de WhatsApp", false);
      }
      if (out.res.ok) return;
      const detail = typeof out.body?.error === "string" ? out.body.error : `El servicio de WhatsApp respondió ${out.res.status}`;
      // 400/422: el número no sirve o WhatsApp no deja iniciar la conversación; 503: no está conectado (temporal).
      throw new NoticeError(detail, out.res.status === 400 || out.res.status === 422 || out.res.status === 401);
    },
  };
}

export const createNotifier = (env: Env): Notifier => ({ email: createMailer(env), whatsapp: createWhatsAppClient(env) });
