import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { prismaAdapter } from "better-auth/adapters/prisma";
import { organization } from "better-auth/plugins";
import type { DbClient } from "@facturacion/db";
import { webOrigins, type Env } from "./env";

export function createAuth(prisma: DbClient, env: Env) {
  const publicSignup = env.PUBLIC_SIGNUP === "true";
  /** Al súper admin no lo toca nadie desde los endpoints de Better Auth (para eso está /v1/users). */
  const protectSuperAdmin = (user: Record<string, unknown>) => {
    if (user.isSuperAdmin === true) {
      throw new APIError("FORBIDDEN", { message: "Ese usuario no se puede cambiar ni quitar" });
    }
  };

  return betterAuth({
    appName: "Facturación",
    baseURL: env.API_PUBLIC_URL,
    secret: env.BETTER_AUTH_SECRET,
    trustedOrigins: webOrigins(env),
    database: prismaAdapter(prisma, { provider: "postgresql" }),
    // Sin registro público, las cuentas las crean el súper admin o el dueño (routes/users.ts).
    emailAndPassword: { enabled: true, minPasswordLength: 10, disableSignUp: !publicSignup },
    user: {
      // Solo se lee: ni el registro ni "actualizar usuario" pueden fijarlo.
      additionalFields: { isSuperAdmin: { type: "boolean", defaultValue: false, input: false } },
    },
    advanced: {
      useSecureCookies: env.NODE_ENV === "production",
      ...(env.COOKIE_DOMAIN
        ? { crossSubDomainCookies: { enabled: true, domain: env.COOKIE_DOMAIN } }
        : {}),
    },
    plugins: [
      organization({
        allowUserToCreateOrganization: (user) => publicSignup || user.isSuperAdmin === true,
        organizationHooks: {
          beforeRemoveMember: async ({ user }) => protectSuperAdmin(user),
          beforeUpdateMemberRole: async ({ user }) => protectSuperAdmin(user),
        },
      }),
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;
