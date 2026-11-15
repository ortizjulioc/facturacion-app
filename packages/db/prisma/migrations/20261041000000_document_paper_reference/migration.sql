-- Referencia a un comprobante que no está en el sistema: un NCF de papel (B/A/P) que modifica una nota de crédito o
-- débito, o el comprobante de contingencia serie B que un E31/E32 reemplaza (código de modificación 4). El número va en
-- "referencedEncf" (como siempre) y su fecha aquí. Se fija en el borrador; al emitir queda congelada (document_guard).
ALTER TABLE "document" ADD COLUMN "referencedIssuedAt" DATE;
