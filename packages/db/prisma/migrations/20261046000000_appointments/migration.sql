-- Agenda: servicios, citas, avisos por correo y WhatsApp (cola del trabajador) y ajustes por empresa.

-- CreateEnum
CREATE TYPE "AppointmentStatus" AS ENUM ('SCHEDULED', 'CONFIRMED', 'COMPLETED', 'CANCELLED', 'NO_SHOW');

-- CreateEnum
CREATE TYPE "NoticeChannel" AS ENUM ('EMAIL', 'WHATSAPP');

-- CreateEnum
CREATE TYPE "NoticeKind" AS ENUM ('CONFIRMATION', 'REMINDER', 'RESCHEDULE', 'CANCELLATION');

-- CreateEnum
CREATE TYPE "NoticeState" AS ENUM ('PENDING', 'SENT', 'FAILED', 'CANCELLED', 'SKIPPED');

-- AlterTable
ALTER TABLE "organization" ALTER COLUMN "modules" SET DEFAULT ARRAY['restaurante', 'inventario', 'compras', 'caja', 'api', 'certificacion', 'citas']::TEXT[];

-- CreateTable
CREATE TABLE "appointment_service" (
    "id" UUID NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "durationMinutes" INTEGER NOT NULL DEFAULT 30,
    "price" BIGINT,
    "color" TEXT NOT NULL DEFAULT '#0e7490',
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "appointment_service_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "appointment" (
    "id" UUID NOT NULL,
    "organizationId" TEXT NOT NULL,
    "branchId" UUID,
    "customerId" UUID,
    "serviceId" UUID,
    "staffUserId" TEXT,
    "contactName" TEXT NOT NULL,
    "contactPhone" TEXT,
    "contactEmail" TEXT,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "status" "AppointmentStatus" NOT NULL DEFAULT 'SCHEDULED',
    "notes" TEXT,
    "cancelReason" TEXT,
    "remindByEmail" BOOLEAN NOT NULL DEFAULT true,
    "remindByWhatsapp" BOOLEAN NOT NULL DEFAULT true,
    "publicToken" TEXT NOT NULL,
    "confirmedAt" TIMESTAMP(3),
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "appointment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "appointment_notice" (
    "id" UUID NOT NULL,
    "organizationId" TEXT NOT NULL,
    "appointmentId" UUID NOT NULL,
    "channel" "NoticeChannel" NOT NULL,
    "kind" "NoticeKind" NOT NULL,
    "recipient" TEXT NOT NULL,
    "sendAt" TIMESTAMP(3) NOT NULL,
    "state" "NoticeState" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lockedUntil" TIMESTAMP(3),
    "lastError" TEXT,
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "appointment_notice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "appointment_settings" (
    "organizationId" TEXT NOT NULL,
    "reminderOffsets" INTEGER[] DEFAULT ARRAY[1440, 120]::INTEGER[],
    "sendConfirmation" BOOLEAN NOT NULL DEFAULT true,
    "emailEnabled" BOOLEAN NOT NULL DEFAULT true,
    "whatsappEnabled" BOOLEAN NOT NULL DEFAULT true,
    "extraMessage" TEXT,
    "dayStartMinutes" INTEGER NOT NULL DEFAULT 480,
    "dayEndMinutes" INTEGER NOT NULL DEFAULT 1200,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "appointment_settings_pkey" PRIMARY KEY ("organizationId")
);

-- CreateIndex
CREATE UNIQUE INDEX "appointment_service_organizationId_name_key" ON "appointment_service"("organizationId", "name");

-- CreateIndex
CREATE UNIQUE INDEX "appointment_publicToken_key" ON "appointment"("publicToken");

-- CreateIndex
CREATE INDEX "appointment_organizationId_startsAt_idx" ON "appointment"("organizationId", "startsAt");

-- CreateIndex
CREATE INDEX "appointment_organizationId_staffUserId_startsAt_idx" ON "appointment"("organizationId", "staffUserId", "startsAt");

-- CreateIndex
CREATE INDEX "appointment_notice_state_nextAttemptAt_idx" ON "appointment_notice"("state", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "appointment_notice_appointmentId_idx" ON "appointment_notice"("appointmentId");

-- AddForeignKey
ALTER TABLE "appointment_service" ADD CONSTRAINT "appointment_service_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "appointment" ADD CONSTRAINT "appointment_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "appointment" ADD CONSTRAINT "appointment_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "branch"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "appointment" ADD CONSTRAINT "appointment_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customer"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "appointment" ADD CONSTRAINT "appointment_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "appointment_service"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "appointment" ADD CONSTRAINT "appointment_staffUserId_fkey" FOREIGN KEY ("staffUserId") REFERENCES "user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "appointment_notice" ADD CONSTRAINT "appointment_notice_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "appointment_notice" ADD CONSTRAINT "appointment_notice_appointmentId_fkey" FOREIGN KEY ("appointmentId") REFERENCES "appointment"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "appointment_settings" ADD CONSTRAINT "appointment_settings_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Las instancias existentes también reciben el módulo nuevo (el súper admin lo apaga si no lo usan).
UPDATE "organization" SET "modules" = array_append("modules", 'citas') WHERE NOT ('citas' = ANY("modules"));

-- ───────────── Reglas ─────────────
ALTER TABLE "appointment" ADD CONSTRAINT "appointment_times_check" CHECK ("endsAt" > "startsAt");
ALTER TABLE "appointment_service" ADD CONSTRAINT "appointment_service_duration_check" CHECK ("durationMinutes" BETWEEN 5 AND 1440);
ALTER TABLE "appointment_service" ADD CONSTRAINT "appointment_service_price_check" CHECK ("price" IS NULL OR "price" >= 0);
ALTER TABLE "appointment_settings" ADD CONSTRAINT "appointment_settings_day_check"
  CHECK ("dayStartMinutes" >= 0 AND "dayEndMinutes" <= 1440 AND "dayStartMinutes" < "dayEndMinutes");

-- ───────────── Row-Level Security ─────────────
ALTER TABLE "appointment_service" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "appointment_service" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "appointment_service"
  USING ("organizationId" = current_setting('app.tenant_id', true))
  WITH CHECK ("organizationId" = current_setting('app.tenant_id', true));

-- appointment: además de su empresa, la puede LEER quien declara app.system = 'appointment-link' (solo la búsqueda
-- por el token del enlace público, que después trabaja dentro de la empresa de la cita).
ALTER TABLE "appointment" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "appointment" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "appointment"
  USING ("organizationId" = current_setting('app.tenant_id', true))
  WITH CHECK ("organizationId" = current_setting('app.tenant_id', true));
CREATE POLICY appointment_link_lookup ON "appointment" FOR SELECT
  USING (current_setting('app.system', true) = 'appointment-link');

-- appointment_notice: el trabajador (app.system = 'fiscal-worker') ve los de todas las empresas para enviarlos.
ALTER TABLE "appointment_notice" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "appointment_notice" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "appointment_notice"
  USING ("organizationId" = current_setting('app.tenant_id', true) OR current_setting('app.system', true) = 'fiscal-worker')
  WITH CHECK ("organizationId" = current_setting('app.tenant_id', true) OR current_setting('app.system', true) = 'fiscal-worker');

ALTER TABLE "appointment_settings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "appointment_settings" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "appointment_settings"
  USING ("organizationId" = current_setting('app.tenant_id', true))
  WITH CHECK ("organizationId" = current_setting('app.tenant_id', true));
