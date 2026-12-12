import { Hono } from "hono";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { secureHeaders } from "hono/secure-headers";
import { Prisma } from "@facturacion/db";
import { branches } from "./routes/branches";
import { calculate } from "./routes/calculate";
import { categories } from "./routes/categories";
import { company } from "./routes/company";
import { customers } from "./routes/customers";
import { documents } from "./routes/documents";
import { createFe } from "./routes/fe";
import { fiscal } from "./routes/fiscal";
import { received } from "./routes/received";
import { inventory } from "./routes/inventory";
import { products } from "./routes/products";
import { purchases } from "./routes/purchases";
import { dgiiReports } from "./routes/reports-dgii";
import { reports } from "./routes/reports";
import { restaurant } from "./routes/restaurant";
import { restaurantMenu } from "./routes/restaurant-menu";
import { pins } from "./routes/pins";
import { shifts } from "./routes/shifts";
import { sync } from "./routes/sync";
import { purchaseReports } from "./routes/reports-purchases";
import { sequences } from "./routes/sequences";
import { certification } from "./routes/certification";
import { rnc } from "./routes/rnc";
import { ecfApi } from "./routes/ecf-api";
import { apiAdmin } from "./routes/api-admin";
import { suppliers } from "./routes/suppliers";
import { terminals } from "./routes/terminals";
import { createUpdates } from "./routes/updates";
import { users } from "./routes/users";
import { roles } from "./routes/roles";
import { instance } from "./routes/instance";
import { loadAccess, requireModule, requirePermission, requireTenant } from "./middleware/tenant";
import { webOrigins } from "./env";
import type { AppEnv, Deps } from "./types";
import { agenda, appointments } from "./routes/appointments";
import { createPublicAppointments } from "./routes/public-appointments";
import { createPublicBooking } from "./routes/public-booking";

export function createApp(deps: Deps) {
  const { env, auth, prisma, logger } = deps;

  // Los servicios del receptor (/fe/...) no distinguen mayúsculas de minúsculas, como pide el estándar de la DGII.
  const app = new Hono<AppEnv>({
    getPath: (req) => {
      const path = new URL(req.url).pathname;
      return /^\/fe\//i.test(path) ? path.toLowerCase() : path;
    },
  })
    .use("*", async (c, next) => {
      c.set("deps", deps);
      const started = performance.now();
      await next();
      logger.info(
        {
          method: c.req.method,
          path: c.req.path,
          status: c.res.status,
          ms: Math.round(performance.now() - started),
        },
        "request",
      );
    })
    .use("*", secureHeaders())
    .use(
      "*",
      cors({
        origin: webOrigins(env),
        credentials: true,
        allowHeaders: ["Content-Type", "Authorization"],
        allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      }),
    )
    // Liveness: no toca la BD. Dokploy/Traefik lo usan como health check.
    .get("/health", (c) => c.json({ status: "ok" }))
    // Readiness: confirma conexión a Postgres.
    .get("/ready", async (c) => {
      await prisma.$queryRaw`SELECT 1`;
      return c.json({ status: "ready" });
    })
    .route("/fe", createFe())
    // Enlace de los avisos de la agenda: la persona confirma o cancela su cita sin cuenta (ver routes/public-appointments.ts).
    .route("/public/citas", createPublicAppointments())
    .route("/public/reservas", createPublicBooking())
    // Versiones de la caja (instalador y latest.yml): públicas, las consulta la auto-actualización.
    .route("/updates/caja", createUpdates(env.POS_RELEASES_DIR))
    .on(["GET", "POST"], "/api/auth/*", (c) => auth.handler(c.req.raw))
    .get("/v1/me", async (c) => {
      const session = await auth.api.getSession({ headers: c.req.raw.headers });
      if (!session) throw new HTTPException(401, { message: "No autenticado" });
      const activeOrganizationId = session.session.activeOrganizationId ?? null;
      // Qué puede hacer en la empresa activa: el panel esconde lo demás (la API lo exige igual).
      const access = activeOrganizationId ? await loadAccess(prisma, activeOrganizationId, session.user.id) : null;
      return c.json({
        user: session.user,
        activeOrganizationId,
        access: access && {
          role: access.role,
          staffRole: access.staffRole && { id: access.staffRole.id, name: access.staffRole.name },
          isSuperAdmin: access.isSuperAdmin,
          modules: access.modules,
          permissions: access.permissions,
        },
      });
    })
    // API de emisión para sistemas de terceros: se autentica con llave, no con sesión (ver routes/ecf-api.ts).
    .route("/ecf-api/v1", ecfApi)
    .use("/v1/*", async (c, next) => {
      // /v1/me es la única ruta que no exige empresa activa.
      if (c.req.path === "/v1/me") return next();
      return requireTenant(c, next);
    })
    // Módulos apagados en la instancia: sus rutas no existen para nadie (ni para el súper admin).
    .use("/v1/restaurant/*", requireModule("restaurante"), requirePermission("restaurante.usar", "restaurante.administrar"))
    .use("/v1/inventory/*", requireModule("inventario"))
    .use("/v1/purchases/*", requireModule("compras"))
    .use("/v1/suppliers/*", requireModule("compras"))
    .use("/v1/received/*", requireModule("compras"))
    .use("/v1/reports/purchases", requireModule("compras"))
    .use("/v1/reports/purchases.csv", requireModule("compras"))
    .use("/v1/sync/*", requireModule("caja"))
    .use("/v1/shifts/*", requireModule("caja"))
    .use("/v1/pins/*", requireModule("caja"))
    .use("/v1/api/*", requireModule("api"))
    .use("/v1/certification/*", requireModule("certificacion"))
    .use("/v1/appointments/*", requireModule("citas"))
    .use("/v1/agenda/*", requireModule("citas"))
    // Permiso para «ver» cada módulo: los permisos que escriben ya lo traen consigo (ver PERMISSION_INFO.requires).
    .use("/v1/documents/*", requirePermission("facturas.ver"))
    .use("/v1/products/*", requirePermission("productos.ver"))
    .use("/v1/categories/*", requirePermission("productos.ver"))
    .use("/v1/customers/*", requirePermission("clientes.ver"))
    .use("/v1/inventory/*", requirePermission("inventario.ver"))
    .use("/v1/shifts/*", requirePermission("caja.usar"))
    .use("/v1/sync/*", requirePermission("caja.usar"))
    .route("/v1/users", users)
    .route("/v1/roles", roles)
    .route("/v1/instance", instance)
    .route("/v1/branches", branches)
    .route("/v1/terminals", terminals)
    .route("/v1/categories", categories)
    .route("/v1/products", products)
    .route("/v1/customers", customers)
    .route("/v1/company", company)
    .route("/v1/sequences", sequences)
    .route("/v1/documents", documents)
    .route("/v1/fiscal", fiscal)
    .route("/v1/certification", certification)
    .route("/v1/rnc", rnc)
    .route("/v1/api", apiAdmin)
    .route("/v1/received", received)
    .route("/v1/reports", reports)
    .route("/v1/reports", purchaseReports)
    .route("/v1/reports", dgiiReports)
    .route("/v1/inventory", inventory)
    .route("/v1/suppliers", suppliers)
    .route("/v1/purchases", purchases)
    .route("/v1/restaurant", restaurant)
    .route("/v1/restaurant", restaurantMenu)
    .route("/v1/shifts", shifts)
    .route("/v1/pins", pins)
    .route("/v1/sync", sync)
    .route("/v1/appointments", appointments)
    .route("/v1/agenda", agenda)
    .route("/v1", calculate);

  app.onError((err, c) => {
    if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
    if (err instanceof Prisma.PrismaClientKnownRequestError) {
      // P2002 = violación de unicidad, P2025 = registro inexistente (o de otra empresa: RLS lo oculta).
      if (err.code === "P2002") {
        return c.json(
          {
            error:
              "Ya existe un registro con esos datos (código, SKU o documento repetido)",
          },
          409,
        );
      }
      if (err.code === "P2025") return c.json({ error: "No encontrado" }, 404);
    }
    logger.error({ err }, "error no controlado");
    return c.json({ error: "Error interno" }, 500);
  });
  app.notFound((c) => c.json({ error: "No encontrado" }, 404));

  return app;
}

export type AppType = ReturnType<typeof createApp>;
