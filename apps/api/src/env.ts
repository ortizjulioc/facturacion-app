import { z } from "zod";

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  API_PORT: z.coerce.number().int().default(3001),
  DATABASE_URL: z.string().min(1),
  BETTER_AUTH_SECRET: z.string().min(16),
  /** URL pública de esta API (Better Auth la usa para callbacks y cookies). */
  API_PUBLIC_URL: z.url().default("http://localhost:3001"),
  /** Origen(es) del back-office, separados por coma (CORS + trustedOrigins). */
  WEB_ORIGIN: z.string().default("http://localhost:3000"),
  /** Dominio padre para compartir cookie entre app.* y api.* (ej: ".tudominio.com"). Vacío en local. */
  COOKIE_DOMAIN: z.string().optional(),
  LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error"]).default("info"),
  /**
   * "true" permite que cualquiera se registre y cree su empresa (modo multiempresa). En una instancia por cliente va en
   * "false": las cuentas las crean el súper admin y el dueño, y la empresa se crea con `pnpm instance:init`.
   */
  PUBLIC_SIGNUP: z.enum(["true", "false"]).default("false"),
  /**
   * Llave con la que se cifran los certificados digitales (.p12): 32 bytes en base64 o 64 caracteres hex.
   * En desarrollo y pruebas, si falta, se deriva de BETTER_AUTH_SECRET; en producción es obligatoria.
   */
  CERT_ENCRYPTION_KEY: z.string().optional(),
  /** Trabajador que envía los e-CF a la DGII y consulta sus resultados (se apaga con "false", p. ej. en una réplica). */
  FISCAL_WORKER: z.enum(["true", "false"]).default("true"),
  /**
   * Trabajador que envía los avisos de la agenda (confirmaciones, recordatorios y alertas por correo y WhatsApp). Va
   * aparte del fiscal: una instancia solo con agenda apaga FISCAL_WORKER pero sigue mandando avisos. "false" en réplicas.
   */
  AGENDA_WORKER: z.enum(["true", "false"]).default("true"),
  /**
   * "true" si la API está detrás de un proxy de confianza (Traefik/Dokploy): la dirección del cliente se toma de
   * X-Forwarded-For. Con "false" ese encabezado se ignora (cualquiera podría falsearlo para saltarse el límite de uso).
   */
  TRUST_PROXY: z.enum(["true", "false"]).default("false"),
  /** Límite de uso de los servicios públicos /fe: pedidos por minuto, por dirección y por empresa destinataria. */
  FE_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(60),
  /** Peticiones por minuto que admite cada llave de la API de emisión. */
  ECF_API_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(120),
  FE_RATE_LIMIT_PER_RNC_PER_MINUTE: z.coerce.number().int().min(1).default(300),
  /** Pedidos por minuto y dirección a la autenticación (semillas y tokens). */
  FE_AUTH_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(20),
  /**
   * Carpeta con las versiones de la caja (lo que deja `pnpm --filter @facturacion/pos dist`: el instalador, su .blockmap y
   * latest.yml). La API las publica en /updates/caja para la auto-actualización; sin ella no hay versiones que ofrecer.
   */
  POS_RELEASES_DIR: z.string().min(1).optional(),
  /**
   * Correo para los avisos de la agenda (SMTP). Sin SMTP_HOST no se envían correos (los avisos quedan como «no
   * enviado: falta configurar el correo»). Con Gmail: smtp.gmail.com, 587 y una «contraseña de aplicación».
   */
  SMTP_HOST: z.string().min(1).optional(),
  SMTP_PORT: z.coerce.number().int().default(587),
  /** "true" para TLS directo (puerto 465); con 587 se usa STARTTLS. */
  SMTP_SECURE: z.enum(["true", "false"]).optional(),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  /** Remitente, p. ej. "citas@tuempresa.com" (si falta, SMTP_USER). El nombre que se ve es el de la empresa. */
  SMTP_FROM: z.string().optional(),
  /**
   * Servicio de WhatsApp (`services/whatsapp`): dirección interna y el secreto compartido. Sin los dos no se envía por
   * WhatsApp.
   */
  WHATSAPP_API_URL: z.url().optional(),
  WHATSAPP_API_SECRET: z.string().min(16).optional(),
  /** Dirección pública del panel, para el enlace «confirmar o cancelar» de los avisos (si falta, el primer WEB_ORIGIN). */
  WEB_PUBLIC_URL: z.url().optional(),
}).superRefine((v, ctx) => {
  if (v.NODE_ENV === "production" && !v.CERT_ENCRYPTION_KEY) {
    ctx.addIssue({ code: "custom", path: ["CERT_ENCRYPTION_KEY"], message: "Es obligatoria en producción" });
  }
  if (v.CERT_ENCRYPTION_KEY && !/^([0-9a-fA-F]{64}|[A-Za-z0-9+/]{43}=)$/.test(v.CERT_ENCRYPTION_KEY)) {
    ctx.addIssue({ code: "custom", path: ["CERT_ENCRYPTION_KEY"], message: "Debe ser de 32 bytes, en base64 o hex" });
  }
});

export type Env = z.infer<typeof schema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`);
    throw new Error(`Variables de entorno inválidas:\n${detail.join("\n")}`);
  }
  return parsed.data;
}

/** Origen con el que la app de caja (Electron) se identifica: un esquema propio que ninguna página web puede usar. */
export const POS_ORIGIN = "app://facturacion-pos";

export const webOrigins = (env: Env) => [
  ...env.WEB_ORIGIN.split(",")
    .map((o) => o.trim())
    .filter(Boolean),
  POS_ORIGIN,
];

/** Dirección pública del panel (sin barra final). */
export const webPublicUrl = (env: Env) => (env.WEB_PUBLIC_URL ?? webOrigins(env)[0] ?? "").replace(/\/$/, "");
