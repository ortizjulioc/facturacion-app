-- Permisos por módulo con excepciones por usuario y el rol «Administrador de agenda».

-- AlterTable
ALTER TABLE "member" ADD COLUMN     "grantedPermissions" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "revokedPermissions" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- Los roles que ya existían conservan lo que podían hacer antes de que existieran los permisos de «ver»: cualquier
-- usuario veía facturas, productos, clientes y existencias; quien facturaba también usaba la caja y sus turnos; y quien
-- usaba la agenda aprobaba las solicitudes de reserva. Además, cada empresa recibe el rol «Administrador de agenda».
-- staff_role tiene FORCE ROW LEVEL SECURITY: se recorre empresa por empresa fijando app.tenant_id.
DO $$
DECLARE
  org RECORD;
BEGIN
  FOR org IN SELECT "id" FROM "organization" LOOP
    PERFORM set_config('app.tenant_id', org."id", true);

    UPDATE "staff_role"
       SET "permissions" = ARRAY(
             SELECT DISTINCT p FROM unnest("permissions" || ARRAY['facturas.ver', 'productos.ver', 'clientes.ver', 'inventario.ver']) AS p
           ),
           "updatedAt" = CURRENT_TIMESTAMP;

    UPDATE "staff_role"
       SET "permissions" = array_append("permissions", 'caja.usar')
     WHERE 'facturas.emitir' = ANY ("permissions") AND NOT ('caja.usar' = ANY ("permissions"));

    UPDATE "staff_role"
       SET "permissions" = array_append("permissions", 'citas.aprobar')
     WHERE 'citas.usar' = ANY ("permissions") AND NOT ('citas.aprobar' = ANY ("permissions"));

    INSERT INTO "staff_role" ("id", "organizationId", "name", "permissions", "updatedAt")
    VALUES (gen_random_uuid(), org."id", 'Administrador de agenda',
            ARRAY['citas.ver', 'citas.usar', 'citas.aprobar', 'citas.administrar'], CURRENT_TIMESTAMP)
    ON CONFLICT ("organizationId", "name") DO NOTHING;
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END $$;
