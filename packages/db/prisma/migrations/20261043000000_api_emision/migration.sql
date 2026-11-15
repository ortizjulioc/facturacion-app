-- API de emisión para sistemas de terceros: llaves de acceso, comprobantes emitidos por la API (van por la misma cola
-- de la DGII), aviso (webhook) por empresa y su cola de eventos.

-- CreateEnum
CREATE TYPE "ApiEventState" AS ENUM ('PENDING', 'DELIVERED', 'FAILED');
-- AlterTable
ALTER TABLE "fiscal_submission" ADD COLUMN     "apiDocumentId" UUID;
-- CreateTable
CREATE TABLE "api_key" (
    "id" UUID NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "hash" TEXT NOT NULL,
    "lastUsedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "createdById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "api_key_pkey" PRIMARY KEY ("id")
);
-- CreateTable
CREATE TABLE "api_document" (
    "id" UUID NOT NULL,
    "organizationId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "encf" TEXT NOT NULL,
    "status" "DocumentStatus" NOT NULL DEFAULT 'ISSUED',
    "buyerRnc" TEXT,
    "total" BIGINT NOT NULL,
    "fields" JSONB NOT NULL,
    "ecfXml" TEXT NOT NULL,
    "securityCode" TEXT NOT NULL,
    "signedAt" TIMESTAMP(3) NOT NULL,
    "idempotencyKey" TEXT,
    "apiKeyId" UUID,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "api_document_pkey" PRIMARY KEY ("id")
);
-- CreateTable
CREATE TABLE "api_webhook" (
    "id" UUID NOT NULL,
    "organizationId" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "secret" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "api_webhook_pkey" PRIMARY KEY ("id")
);
-- CreateTable
CREATE TABLE "api_event" (
    "id" UUID NOT NULL,
    "organizationId" TEXT NOT NULL,
    "apiDocumentId" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "state" "ApiEventState" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lockedUntil" TIMESTAMP(3),
    "lastError" TEXT,
    "deliveredAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "api_event_pkey" PRIMARY KEY ("id")
);
-- CreateIndex
CREATE UNIQUE INDEX "api_key_hash_key" ON "api_key"("hash");
-- CreateIndex
CREATE INDEX "api_key_organizationId_idx" ON "api_key"("organizationId");
-- CreateIndex
CREATE INDEX "api_document_organizationId_createdAt_idx" ON "api_document"("organizationId", "createdAt");
-- CreateIndex
CREATE UNIQUE INDEX "api_document_organizationId_encf_key" ON "api_document"("organizationId", "encf");
-- CreateIndex
CREATE UNIQUE INDEX "api_document_organizationId_idempotencyKey_key" ON "api_document"("organizationId", "idempotencyKey");
-- CreateIndex
CREATE UNIQUE INDEX "api_webhook_organizationId_key" ON "api_webhook"("organizationId");
-- CreateIndex
CREATE INDEX "api_event_state_nextAttemptAt_idx" ON "api_event"("state", "nextAttemptAt");
-- CreateIndex
CREATE INDEX "api_event_organizationId_createdAt_idx" ON "api_event"("organizationId", "createdAt");
-- CreateIndex
CREATE UNIQUE INDEX "fiscal_submission_apiDocumentId_key" ON "fiscal_submission"("apiDocumentId");
-- AddForeignKey
ALTER TABLE "fiscal_submission" ADD CONSTRAINT "fiscal_submission_apiDocumentId_fkey" FOREIGN KEY ("apiDocumentId") REFERENCES "api_document"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "api_key" ADD CONSTRAINT "api_key_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "api_document" ADD CONSTRAINT "api_document_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "api_document" ADD CONSTRAINT "api_document_apiKeyId_fkey" FOREIGN KEY ("apiKeyId") REFERENCES "api_key"("id") ON DELETE SET NULL ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "api_webhook" ADD CONSTRAINT "api_webhook_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "api_event" ADD CONSTRAINT "api_event_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- AddForeignKey
ALTER TABLE "api_event" ADD CONSTRAINT "api_event_apiDocumentId_fkey" FOREIGN KEY ("apiDocumentId") REFERENCES "api_document"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- La cola acepta ahora un comprobante del sistema, una compra o un comprobante de la API: exactamente uno.
ALTER TABLE "fiscal_submission" DROP CONSTRAINT "fiscal_submission_one_target";
ALTER TABLE "fiscal_submission" ADD CONSTRAINT "fiscal_submission_one_target"
  CHECK (num_nonnulls("documentId", "purchaseId", "apiDocumentId") = 1);

-- Lo emitido por la API no se modifica ni se borra; solo cambia su estado fiscal (lo actualiza la cola).
CREATE FUNCTION api_document_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Un comprobante emitido por la API no se puede borrar';
  END IF;
  IF (to_jsonb(NEW) - ARRAY['status', 'updatedAt']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['status', 'updatedAt']) THEN
    RAISE EXCEPTION 'Un comprobante emitido por la API no se puede modificar';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER api_document_guard BEFORE UPDATE OR DELETE ON "api_document"
  FOR EACH ROW EXECUTE FUNCTION api_document_guard();

-- ───────────── Row-Level Security ─────────────
-- api_key: además de su empresa, la puede LEER quien declara app.system = 'api-auth' (solo el middleware que
-- autentica una llave por su resumen, antes de saber de qué empresa es).
ALTER TABLE "api_key" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "api_key" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "api_key"
  USING ("organizationId" = current_setting('app.tenant_id', true))
  WITH CHECK ("organizationId" = current_setting('app.tenant_id', true));
CREATE POLICY api_auth_lookup ON "api_key" FOR SELECT
  USING (current_setting('app.system', true) = 'api-auth');

ALTER TABLE "api_document" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "api_document" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "api_document"
  USING ("organizationId" = current_setting('app.tenant_id', true))
  WITH CHECK ("organizationId" = current_setting('app.tenant_id', true));

ALTER TABLE "api_webhook" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "api_webhook" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "api_webhook"
  USING ("organizationId" = current_setting('app.tenant_id', true))
  WITH CHECK ("organizationId" = current_setting('app.tenant_id', true));

-- api_event: el trabajador (app.system = 'fiscal-worker') ve los de todas las empresas para entregarlos.
ALTER TABLE "api_event" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "api_event" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "api_event"
  USING ("organizationId" = current_setting('app.tenant_id', true) OR current_setting('app.system', true) = 'fiscal-worker')
  WITH CHECK ("organizationId" = current_setting('app.tenant_id', true) OR current_setting('app.system', true) = 'fiscal-worker');
