-- Padrón público de contribuyentes de la DGII (DGII_RNC). Es información pública y común a todas las empresas: no lleva
-- organizationId ni RLS (no es una tabla de negocio). La aplicación solo lo lee; lo carga el script import:rnc.

-- CreateTable
CREATE TABLE "rnc_registry" (
    "rnc" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "tradeName" TEXT,
    "status" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "rnc_registry_pkey" PRIMARY KEY ("rnc")
);
