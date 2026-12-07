import type { Permission } from "@facturacion/core";
import type { DbClient, Prisma, withTenant } from "@facturacion/db";
import type { Auth } from "./auth";
import type { Env } from "./env";
import type { FetchLike } from "@facturacion/ecf";
import type { Logger } from "./logger";
import type { Notifier } from "./lib/notify";

export type Deps = {
  env: Env;
  prisma: DbClient;
  auth: Auth;
  logger: Logger;
  /** `fetch` con el que se habla con la DGII (las pruebas inyectan una DGII simulada). */
  fiscalFetch?: FetchLike;
  /** Correo y WhatsApp de los avisos de la agenda (las pruebas inyectan unos falsos). */
  notifier?: Notifier;
};

export type TenantTx = Prisma.TransactionClient;

export type AppEnv = {
  Variables: {
    deps: Deps;
    user: Auth["$Infer"]["Session"]["user"];
    organizationId: string;
    role: string;
    /** Súper admin de la instancia (acceso total y control de módulos). */
    isSuperAdmin: boolean;
    /** Permisos efectivos (ya sin los de módulos apagados). */
    permissions: Set<Permission>;
    /** Módulos encendidos en la empresa. */
    modules: string[];
    /** Llave con la que entró una petición de la API de emisión (solo en /ecf-api). */
    apiKeyId?: string;
    /** Cliente atado al tenant: cada operación suelta es su propia transacción. */
    db: ReturnType<typeof withTenant>;
    /** Varias operaciones atómicas bajo el mismo tenant (p. ej. crear + bitácora). */
    run: <T>(fn: (tx: TenantTx) => Promise<T>) => Promise<T>;
  };
};
