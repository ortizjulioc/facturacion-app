-- Serie B (NCF en papel): la empresa elige con qué serie numera y cada secuencia indica la suya. Sin tablas nuevas.
-- CreateEnum
CREATE TYPE "NcfSeries" AS ENUM ('E', 'B');

-- DropIndex
DROP INDEX "sequence_organizationId_ecfType_fromNumber_key";

-- AlterTable
ALTER TABLE "company_profile" ADD COLUMN     "ncfSeries" "NcfSeries" NOT NULL DEFAULT 'E';

-- AlterTable
ALTER TABLE "sequence" ADD COLUMN     "series" "NcfSeries" NOT NULL DEFAULT 'E';

-- CreateIndex
CREATE UNIQUE INDEX "sequence_organizationId_series_ecfType_fromNumber_key" ON "sequence"("organizationId", "series", "ecfType", "fromNumber");

