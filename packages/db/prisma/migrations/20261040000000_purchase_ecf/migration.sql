-- E41 (comprobante de compras) y E43 (gastos menores) que emite la empresa al registrar una compra: se firman y se
-- envían a la DGII por la misma cola que los comprobantes de venta.

-- La compra guarda su e-CF firmado. Se escribe en el mismo UPDATE que la registra (DRAFT → POSTED), así que el
-- congelado de las compras registradas (purchase_guard) lo protege igual que al resto.
ALTER TABLE "purchase" ADD COLUMN "ecfXml" TEXT,
ADD COLUMN "securityCode" TEXT,
ADD COLUMN "signedAt" TIMESTAMP(3);

-- La cola de envío acepta un comprobante de venta o una compra: exactamente uno de los dos.
ALTER TABLE "fiscal_submission" ADD COLUMN "purchaseId" UUID,
ALTER COLUMN "documentId" DROP NOT NULL;
CREATE UNIQUE INDEX "fiscal_submission_purchaseId_key" ON "fiscal_submission"("purchaseId");
ALTER TABLE "fiscal_submission" ADD CONSTRAINT "fiscal_submission_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "purchase"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "fiscal_submission" ADD CONSTRAINT "fiscal_submission_one_target"
  CHECK (num_nonnulls("documentId", "purchaseId") = 1);
