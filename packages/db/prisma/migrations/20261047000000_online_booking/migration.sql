-- Reservas en línea: portal público, solicitudes por aprobar y horario semanal. Solo columnas y valores nuevos en
-- tablas que ya tienen RLS (appointment, appointment_service, appointment_settings).

-- AlterEnum
ALTER TYPE "AppointmentStatus" ADD VALUE 'REQUESTED';

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "NoticeKind" ADD VALUE 'REQUEST_RECEIVED';
ALTER TYPE "NoticeKind" ADD VALUE 'REQUEST_DECLINED';
ALTER TYPE "NoticeKind" ADD VALUE 'BOOKING_ALERT';

-- AlterTable
ALTER TABLE "appointment" ADD COLUMN     "bookedOnline" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "appointment_service" ADD COLUMN     "bookable" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "description" TEXT,
ADD COLUMN     "staffUserIds" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- AlterTable
ALTER TABLE "appointment_settings" ADD COLUMN     "alertEmail" TEXT,
ADD COLUMN     "alertPhone" TEXT,
ADD COLUMN     "bookingEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "bookingMaxDays" INTEGER NOT NULL DEFAULT 30,
ADD COLUMN     "bookingMessage" TEXT,
ADD COLUMN     "bookingMinNoticeMinutes" INTEGER NOT NULL DEFAULT 120,
ADD COLUMN     "bookingRequiresApproval" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "bookingSlotMinutes" INTEGER NOT NULL DEFAULT 30,
ADD COLUMN     "bookingStaffIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "closedDates" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "weeklyHours" JSONB NOT NULL DEFAULT '[[],[[540,1080]],[[540,1080]],[[540,1080]],[[540,1080]],[[540,1080]],[[540,1080]]]';

