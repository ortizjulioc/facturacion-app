-- Un comprobante de la API no se borra a mano, pero sí junto con su empresa (borrado en cascada desde "organization",
-- que llega por un trigger de integridad: pg_trigger_depth() > 1), igual que los comprobantes del sistema.
CREATE OR REPLACE FUNCTION api_document_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pg_trigger_depth() <= 1 THEN
      RAISE EXCEPTION 'Un comprobante emitido por la API no se puede borrar';
    END IF;
    RETURN OLD;
  END IF;
  IF (to_jsonb(NEW) - ARRAY['status', 'updatedAt']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'updatedAt']) THEN
    RAISE EXCEPTION 'Un comprobante emitido por la API no se puede modificar';
  END IF;
  RETURN NEW;
END $$;
