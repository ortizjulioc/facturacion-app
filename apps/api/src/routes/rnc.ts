import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { normalizeTaxId } from "@facturacion/core";
import type { AppEnv } from "../types";

/**
 * Consulta del padrón público de contribuyentes de la DGII (tabla `rnc_registry`, cargada con `import:rnc`): valida un
 * RNC o cédula y devuelve su nombre, para completar fichas de clientes y proveedores. Cualquier miembro puede consultar.
 */
export const rnc = new Hono<AppEnv>().get("/:rnc", async (c) => {
  const doc = normalizeTaxId(c.req.param("rnc"));
  if (!doc.ok) throw new HTTPException(422, { message: doc.error });
  const row = await c.get("db").rncRegistry.findUnique({ where: { rnc: doc.value } });
  if (!row) throw new HTTPException(404, { message: "No aparece en el padrón de contribuyentes de la DGII" });
  return c.json({ data: { rnc: row.rnc, name: row.name, tradeName: row.tradeName, status: row.status, active: row.status === null || row.status === "ACTIVO" } });
});
