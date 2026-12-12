import { serve } from "@hono/node-server";
import { createPrisma } from "@facturacion/db";
import { createApp } from "./app";
import { createAuth } from "./auth";
import { loadEnv } from "./env";
import { createLogger } from "./logger";
import { processDue } from "./lib/fiscal";
import { processApprovals } from "./lib/receiver";
import { processDeliveries } from "./lib/delivery";
import { processApiEvents } from "./lib/api-events";
import { processAppointmentNotices } from "./lib/appointments";

const env = loadEnv();
const logger = createLogger(env);
const prisma = createPrisma({ connectionString: env.DATABASE_URL });
const auth = createAuth(prisma, env);
const app = createApp({ env, prisma, auth, logger });

const server = serve({ fetch: app.fetch, port: env.API_PORT, hostname: "0.0.0.0" }, (info) =>
  logger.info(`API escuchando en :${info.port}`),
);

// Trabajador: cada pocos segundos envía a la DGII lo pendiente y consulta los resultados (FISCAL_WORKER), y manda los
// avisos de la agenda por correo y WhatsApp (AGENDA_WORKER). Son independientes: una instancia solo con agenda apaga lo
// fiscal y sigue avisando. Una vuelta a la vez; si una parte falla, la otra corre igual.
let workerTimer: NodeJS.Timeout | undefined;
const fiscal = env.FISCAL_WORKER === "true";
const agenda = env.AGENDA_WORKER === "true";
if (fiscal || agenda) {
  const deps = { env, prisma, logger };
  let running = false;
  workerTimer = setInterval(() => {
    if (running) return;
    running = true;
    const fiscalRound = fiscal
      ? processDue(deps)
          .then(() => processApprovals(deps))
          .then(() => processDeliveries(deps))
          .then(() => processApiEvents(deps))
          .catch((err) => logger.error({ err }, "trabajador fiscal"))
      : Promise.resolve();
    fiscalRound
      .then(() => (agenda ? processAppointmentNotices(deps) : undefined))
      .catch((err) => logger.error({ err }, "trabajador de avisos de la agenda"))
      .finally(() => (running = false));
  }, 5_000);
}
logger.info({ fiscal, agenda }, "trabajadores");

// Apagado ordenado: Dokploy envía SIGTERM al redeployar.
const shutdown = async (signal: string) => {
  logger.info({ signal }, "apagando");
  clearInterval(workerTimer);
  server.close();
  await prisma.$disconnect();
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
