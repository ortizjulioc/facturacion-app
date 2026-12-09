-- Serie B: las restricciones de formato aceptan también el NCF en papel equivalente (11 caracteres).
-- Ventas: B01 crédito fiscal, B02 consumo, B03 nota de débito, B04 nota de crédito (tipo E31…E34).
ALTER TABLE "document" DROP CONSTRAINT "document_encf_format_chk";
ALTER TABLE "document" ADD CONSTRAINT "document_encf_format_chk" CHECK (
  "encf" IS NULL OR "encf" ~ '^E(31|32|33|34)[0-9]{10}$' OR "encf" ~ '^B0[1-4][0-9]{8}$'
);
-- El tipo del número debe coincidir con el del documento: E32 ↔ E32…, B02 ↔ E32.
ALTER TABLE "document" DROP CONSTRAINT "document_encf_type_chk";
ALTER TABLE "document" ADD CONSTRAINT "document_encf_type_chk" CHECK (
  "encf" IS NULL
  OR (left("encf", 1) = 'E' AND substring("encf" from 2 for 2) = substring("type"::text from 2 for 2))
  OR (left("encf", 1) = 'B' AND substring("encf" from 2 for 2) = '0' || substring("type"::text from 3 for 1))
);
-- Compras que emite la empresa: E41 ↔ B11 (comprobante de compras) y E43 ↔ B13 (gastos menores).
ALTER TABLE "purchase" DROP CONSTRAINT "purchase_ncf_chk";
ALTER TABLE "purchase" ADD CONSTRAINT "purchase_ncf_chk" CHECK (
  "ncf" IS NULL
  OR ("kind" = 'SUPPLIER_INVOICE' AND "ncf" ~ '^(B[0-9]{10}|E[0-9]{12})$')
  OR ("kind" = 'E41' AND "ncf" ~ '^(E41[0-9]{10}|B11[0-9]{8})$')
  OR ("kind" = 'E43' AND "ncf" ~ '^(E43[0-9]{10}|B13[0-9]{8})$')
);
