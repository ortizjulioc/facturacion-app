-- Roles de trabajo personalizados, módulos por instancia y súper admin.

-- AlterTable
ALTER TABLE "member" ADD COLUMN     "staffRoleId" UUID;

-- AlterTable
ALTER TABLE "organization" ADD COLUMN     "modules" TEXT[] DEFAULT ARRAY['restaurante', 'inventario', 'compras', 'caja', 'api', 'certificacion']::TEXT[];

-- AlterTable
ALTER TABLE "user" ADD COLUMN     "isSuperAdmin" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "staff_role" (
    "id" UUID NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "permissions" TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "staff_role_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "staff_role_organizationId_name_key" ON "staff_role"("organizationId", "name");

-- AddForeignKey
ALTER TABLE "member" ADD CONSTRAINT "member_staffRoleId_fkey" FOREIGN KEY ("staffRoleId") REFERENCES "staff_role"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "staff_role" ADD CONSTRAINT "staff_role_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- El rol de un miembro no se puede borrar mientras esté asignado; la comprobación se difiere al final de la
-- transacción para que borrar una empresa (que borra miembros y roles en cascada) no dependa del orden.
ALTER TABLE "member" ALTER CONSTRAINT "member_staffRoleId_fkey" DEFERRABLE INITIALLY DEFERRED;

-- ───────────── Row-Level Security ─────────────
ALTER TABLE "staff_role" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "staff_role" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "staff_role"
  USING ("organizationId" = current_setting('app.tenant_id', true))
  WITH CHECK ("organizationId" = current_setting('app.tenant_id', true));
