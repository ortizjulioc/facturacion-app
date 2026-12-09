import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { CONSUMER_ID_THRESHOLD, fromCents, parseEncf, toCents, type EcfType } from "@facturacion/core";
import { Prisma } from "@facturacion/db";
import { buildEcfFromFields, EcfError, signEcf, stampUrl, type FieldObject } from "@facturacion/ecf";
import { allocateEncf } from "../lib/encf";
import { loadSigner, sequenceExpiry } from "../lib/signing";
import { zv } from "../lib/validator";
import { requireApiKey } from "../middleware/api-key";
import type { AppEnv, TenantTx } from "../types";

/**
 * API de emisión para sistemas de terceros (ERP, tiendas en línea…): reciben los campos del e-CF con los nombres de la
 * DGII, y la plataforma arma el XML en el orden de su XSD, lo firma con el certificado de la empresa dueña de la llave,
 * lo guarda, lo envía por la cola de la DGII y avisa por webhook cuando hay respuesta. Documentación: docs/API-ECF.md.
 */

/** Tipos cuyo e-NCF puede asignar la plataforma (con las secuencias registradas de la empresa). */
const ALLOCATABLE = new Set(["31", "32", "33", "34", "41", "43"]);
/** Tipos que llevan FechaVencimientoSecuencia (se completa sola si el e-NCF lo asigna la plataforma). */
const WITH_EXPIRY = new Set(["31", "33", "41", "43", "44", "45", "46", "47"]);

const STATUS_LABEL: Record<string, string> = {
  ISSUED: "emitido",
  SENT: "enviado",
  ACCEPTED: "aceptado",
  ACCEPTED_CONDITIONAL: "aceptado_condicional",
  REJECTED: "rechazado",
};

const emitBody = z.object({
  /** Campos del e-CF con los nombres de la DGII, anidados como el XML (con o sin el elemento raíz ECF). */
  campos: z.record(z.string(), z.unknown()),
  /** false: solo se firma y se guarda; se envía después con POST /documentos/:encf/enviar. */
  enviar: z.boolean().default(true),
});

class InvalidFields extends Error {
  constructor(readonly issues: string[]) {
    super(issues[0]);
  }
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown) => (v === undefined || v === null ? "" : String(v).trim());
/** «dd-MM-AAAA» → instante al mediodía de RD (para el QR; no cambia de día al pasar a hora local). */
const dayOf = (ddmmyyyy: string) => {
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(ddmmyyyy);
  return m ? new Date(`${m[3]}-${m[2]}-${m[1]}T16:00:00Z`) : new Date();
};

type ApiDoc = Prisma.ApiDocumentGetPayload<{ include: { fiscalSubmission: true } }>;

/** Respuesta pública de un comprobante (nombres en español, montos como texto decimal). */
function apiDocumentDto(d: ApiDoc, env: "TEST" | "CERT" | "PROD", sellerRnc: string) {
  const fields = obj(obj(d.fields).ECF ?? d.fields);
  const fecha = str(obj(obj(fields.Encabezado).Emisor).FechaEmision);
  const sub = d.fiscalSubmission;
  return {
    id: d.id,
    tipo: d.type,
    encf: d.encf,
    estado: STATUS_LABEL[d.status] ?? d.status.toLowerCase(),
    total: fromCents(d.total),
    rncComprador: d.buyerRnc,
    codigoSeguridad: d.securityCode,
    fechaFirma: d.signedAt,
    urlQR: stampUrl({
      env,
      type: `E${d.type}` as EcfType,
      sellerRnc,
      buyerRnc: d.buyerRnc,
      encf: d.encf,
      issuedAt: dayOf(fecha),
      total: d.total,
      signedAt: d.signedAt,
      securityCode: d.securityCode,
    }),
    dgii: sub
      ? {
          envio: sub.kind === "RFCE" ? "resumen" : "completo",
          estadoCola: sub.state.toLowerCase(),
          trackId: sub.trackId,
          estado: sub.dgiiStatus,
          codigo: sub.dgiiCode,
          mensajes: ((sub.messages ?? []) as { code: string; text: string }[]).map((m) => ({ codigo: m.code, texto: m.text })),
          secuenciaUtilizada: sub.sequenceUsed,
          error: sub.lastError,
        }
      : null,
    creado: d.createdAt,
  };
}

async function findDoc(tx: TenantTx, encf: string) {
  const doc = await tx.apiDocument.findFirst({ where: { encf: encf.toUpperCase() }, include: { fiscalSubmission: true } });
  if (!doc) throw new HTTPException(404, { message: "No hay un comprobante con ese e-NCF" });
  return doc;
}

export const ecfApi = new Hono<AppEnv>()
  .use(requireApiKey)
  .onError((err, c) => {
    if (err instanceof InvalidFields) return c.json({ error: err.message, issues: err.issues.map((message) => ({ path: [], message })) }, 422);
    throw err;
  })
  // Emite un e-CF. Cabecera opcional Idempotency-Key: repetir el mismo pedido devuelve el mismo comprobante.
  .post("/documentos", zv("json", emitBody), async (c) => {
    const { campos, enviar } = c.req.valid("json");
    const { env } = c.get("deps");
    const organizationId = c.get("organizationId");
    const idempotencyKey = c.req.header("idempotency-key")?.trim().slice(0, 100) || null;

    const result = await c.get("run")(async (tx) => {
      if (idempotencyKey) {
        const prior = await tx.apiDocument.findFirst({ where: { idempotencyKey }, include: { fiscalSubmission: true } });
        if (prior) return { doc: prior, repeated: true };
      }
      const profile = await tx.companyProfile.findFirst();
      if (!profile) throw new HTTPException(422, { message: "La empresa no tiene datos fiscales registrados" });
      const cert = await loadSigner(tx, env, organizationId);
      if (!cert) throw new HTTPException(422, { message: "La empresa no tiene certificado digital cargado" });

      // Copia profunda de los campos: se completan el e-NCF y el vencimiento si los asigna la plataforma.
      const fields = structuredClone(campos) as FieldObject;
      const ecf = obj(fields.ECF ?? fields);
      const encabezado = obj(ecf.Encabezado);
      const idDoc = obj(encabezado.IdDoc);
      const emisor = obj(encabezado.Emisor);
      const type = str(idDoc.TipoeCF);
      if (!type) throw new InvalidFields(["Falta «ECF.Encabezado.IdDoc.TipoeCF»"]);

      // Solo se emite a nombre de la empresa dueña de la llave.
      const rnc = str(emisor.RNCEmisor).replace(/\D/g, "");
      if (rnc && rnc !== profile.rnc) throw new HTTPException(422, { message: `El RNCEmisor (${rnc}) no es el de la empresa de esta llave (${profile.rnc})` });
      if (!rnc && Object.keys(emisor).length) emisor.RNCEmisor = profile.rnc;

      let encf = str(idDoc.eNCF).toUpperCase();
      if (!encf) {
        if (!ALLOCATABLE.has(type)) throw new InvalidFields([`El e-NCF del tipo ${type} lo debe enviar el sistema (no hay secuencias de ese tipo en la plataforma)`]);
        encf = await allocateEncf(tx, `E${type}` as Parameters<typeof allocateEncf>[1], null, "E");
        idDoc.eNCF = encf;
        if (WITH_EXPIRY.has(type) && !str(idDoc.FechaVencimientoSecuencia)) {
          const expiry = await sequenceExpiry(tx, encf);
          if (expiry) idDoc.FechaVencimientoSecuencia = expiry.split("-").reverse().join("-");
        }
      } else {
        if (!encf.startsWith(`E${type}`)) throw new InvalidFields([`El e-NCF ${encf} no corresponde al tipo ${type}`]);
        // Un e-NCF no se usa dos veces: ni por la API ni por el sistema (facturas y compras).
        const used =
          (await tx.apiDocument.count({ where: { encf } })) +
          (await tx.document.count({ where: { encf } })) +
          (parseEncf(encf) ? await tx.purchase.count({ where: { ncf: encf } }) : 0);
        if (used) throw new HTTPException(409, { message: `El e-NCF ${encf} ya fue usado` });
      }

      let xml: string;
      try {
        xml = buildEcfFromFields(fields);
      } catch (e) {
        if (e instanceof EcfError) throw new InvalidFields(e.message.split("\n"));
        throw e;
      }
      const signed = signEcf(xml, cert);
      const total = toCents(str(obj(encabezado.Totales).MontoTotal) || "0");
      const buyer = str(obj(encabezado.Comprador).RNCComprador).replace(/\D/g, "") || null;
      try {
        const doc = await tx.apiDocument.create({
          data: {
            organizationId,
            type,
            encf,
            buyerRnc: buyer,
            total,
            fields: fields as Prisma.InputJsonValue,
            ecfXml: signed.xml,
            securityCode: signed.securityCode,
            signedAt: signed.signedAt,
            idempotencyKey,
            apiKeyId: c.get("apiKeyId") ?? null,
          },
        });
        if (enviar) {
          await tx.fiscalSubmission.create({
            data: { organizationId, apiDocumentId: doc.id, kind: type === "32" && total < CONSUMER_ID_THRESHOLD ? "RFCE" : "ECF" },
          });
        }
        return { doc: await tx.apiDocument.findFirstOrThrow({ where: { id: doc.id }, include: { fiscalSubmission: true } }), repeated: false };
      } catch (e) {
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw new HTTPException(409, { message: `El e-NCF ${encf} ya fue usado` });
        throw e;
      }
    });
    const profile = await c.get("db").companyProfile.findFirstOrThrow({ select: { rnc: true, environment: true } });
    return c.json({ data: apiDocumentDto(result.doc, profile.environment, profile.rnc) }, result.repeated ? 200 : 201);
  })
  // Lista lo emitido por la API (más reciente primero). Filtros: estado, tipo, desde/hasta (AAAA-MM-DD), pagina.
  .get(
    "/documentos",
    zv(
      "query",
      z.object({
        estado: z.enum(["emitido", "enviado", "aceptado", "aceptado_condicional", "rechazado"]).optional(),
        tipo: z.string().regex(/^\d{2}$/).optional(),
        desde: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        hasta: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        pagina: z.coerce.number().int().min(1).default(1),
      }),
    ),
    async (c) => {
      const q = c.req.valid("query");
      const status = q.estado ? Object.entries(STATUS_LABEL).find(([, v]) => v === q.estado)?.[0] : undefined;
      const where: Prisma.ApiDocumentWhereInput = {
        ...(status ? { status: status as Prisma.ApiDocumentWhereInput["status"] } : {}),
        ...(q.tipo ? { type: q.tipo } : {}),
        ...(q.desde || q.hasta
          ? { createdAt: { ...(q.desde ? { gte: new Date(`${q.desde}T04:00:00Z`) } : {}), ...(q.hasta ? { lt: new Date(Date.parse(`${q.hasta}T04:00:00Z`) + 86_400_000) } : {}) } }
          : {}),
      };
      const db = c.get("db");
      const [rows, total, profile] = await Promise.all([
        db.apiDocument.findMany({ where, orderBy: { createdAt: "desc" }, skip: (q.pagina - 1) * 50, take: 50, include: { fiscalSubmission: true } }),
        db.apiDocument.count({ where }),
        db.companyProfile.findFirstOrThrow({ select: { rnc: true, environment: true } }),
      ]);
      return c.json({ data: rows.map((d) => apiDocumentDto(d, profile.environment, profile.rnc)), total, pagina: q.pagina });
    },
  )
  // Estado de un comprobante (incluye la respuesta de la DGII).
  .get("/documentos/:encf", async (c) => {
    const db = c.get("db");
    const [doc, profile] = await Promise.all([c.get("run")((tx) => findDoc(tx, c.req.param("encf"))), db.companyProfile.findFirstOrThrow({ select: { rnc: true, environment: true } })]);
    return c.json({ data: apiDocumentDto(doc, profile.environment, profile.rnc) });
  })
  // El XML firmado, tal como se envió a la DGII.
  .get("/documentos/:encf/xml", async (c) => {
    const doc = await c.get("run")((tx) => findDoc(tx, c.req.param("encf")));
    return c.body(doc.ecfXml, 200, { "content-type": "application/xml; charset=utf-8", "content-disposition": `attachment; filename="${doc.encf}.xml"` });
  })
  // Envía a la DGII un comprobante guardado con enviar=false, o reintenta uno que falló (no reenvía lo ya respondido).
  .post("/documentos/:encf/enviar", async (c) => {
    const organizationId = c.get("organizationId");
    const doc = await c.get("run")(async (tx) => {
      const d = await findDoc(tx, c.req.param("encf"));
      if (!d.fiscalSubmission) {
        await tx.fiscalSubmission.create({
          data: { organizationId, apiDocumentId: d.id, kind: d.type === "32" && d.total < CONSUMER_ID_THRESHOLD ? "RFCE" : "ECF" },
        });
      } else if (d.fiscalSubmission.state === "FAILED") {
        await tx.fiscalSubmission.update({
          where: { id: d.fiscalSubmission.id },
          data: { state: d.fiscalSubmission.trackId ? "SENT" : "PENDING", attempts: 0, lastError: null, lockedUntil: null, nextAttemptAt: new Date(), finishedAt: null },
        });
      } else {
        throw new HTTPException(409, { message: "Este comprobante ya está en la cola o ya tiene respuesta de la DGII" });
      }
      return findDoc(tx, d.encf);
    });
    const profile = await c.get("db").companyProfile.findFirstOrThrow({ select: { rnc: true, environment: true } });
    return c.json({ data: apiDocumentDto(doc, profile.environment, profile.rnc) });
  });
