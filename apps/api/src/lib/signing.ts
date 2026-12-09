import { HTTPException } from "hono/http-exception";
import { fromCents, parseEncf, type EcfType, type ModificationCode } from "@facturacion/core";
import {
  buildEcf,
  buildPurchaseEcf,
  buildRfce,
  certificateBase64,
  formatDateTime,
  readSignedEcf,
  securityCodeOf,
  sellerOf,
  signerCertificateOf,
  verifyEcfSignature,
  certificateProblem,
  EcfError,
  loadCertificate,
  signEcf,
  signRfce,
  type EcfCertificate,
  type EcfInput,
} from "@facturacion/ecf";
import type { Prisma } from "@facturacion/db";
import type { Env } from "../env";
import { asSalesType, FULL } from "./documents";
import { open, seal } from "./secrets";
import type { TenantTx } from "../types";

type DocumentFull = Prisma.DocumentGetPayload<{ include: typeof FULL }>;
type Profile = Prisma.CompanyProfileGetPayload<object>;

const unprocessable = (message: string) => new HTTPException(422, { message });

// ───────────── Certificado de la empresa ─────────────

/** Datos públicos del certificado (el archivo y la contraseña nunca salen de la API). */
export type CertificateInfo = { subject: string; notBefore: Date; notAfter: Date; uploadedAt: Date; problem: string | null };

/** Cache del certificado ya descifrado y leído, por fila y versión: evita repetir el PBKDF2 del .p12 en cada venta. */
const cache = new Map<string, EcfCertificate>();

/** Valida y guarda (cifrado) el .p12 de la empresa; reemplaza al anterior. */
export async function saveCertificate(
  tx: TenantTx,
  env: Env,
  params: { organizationId: string; userId: string; p12: Uint8Array; password: string },
): Promise<CertificateInfo> {
  const { organizationId, userId, p12, password } = params;
  let cert: EcfCertificate;
  try {
    cert = loadCertificate(p12, password);
  } catch (e) {
    if (e instanceof EcfError) throw unprocessable(e.message);
    throw e;
  }
  const problem = certificateProblem(cert);
  if (problem) throw unprocessable(problem);

  const secret = seal(env, organizationId, Buffer.from(JSON.stringify({ p12: Buffer.from(p12).toString("base64"), password })));
  const values = { secret: new Uint8Array(secret), subject: cert.subject, notBefore: cert.notBefore, notAfter: cert.notAfter, uploadedById: userId };
  const row = await tx.companyCertificate.upsert({
    where: { organizationId },
    create: { ...values, organizationId },
    update: values,
  });
  return infoOf(row, cert);
}

function infoOf(row: { subject: string; notBefore: Date; notAfter: Date; updatedAt: Date }, cert?: EcfCertificate): CertificateInfo {
  return {
    subject: row.subject,
    notBefore: row.notBefore,
    notAfter: row.notAfter,
    uploadedAt: row.updatedAt,
    problem: certificateProblem(cert ?? { ...row, privateKeyPem: "", certificatePem: "" }),
  };
}

/** El .p12 y su contraseña en claro, SOLO para entregarlos a una caja de la empresa (ver `GET /v1/sync/certificate`). */
export async function readCertificateFile(tx: TenantTx, env: Env, organizationId: string) {
  const row = await tx.companyCertificate.findFirstOrThrow();
  const { p12, password } = JSON.parse(open(env, organizationId, row.secret).toString("utf8")) as { p12: string; password: string };
  return { p12, password, subject: row.subject, notAfter: row.notAfter.toISOString() };
}

export async function certificateInfo(tx: TenantTx): Promise<CertificateInfo | null> {
  const row = await tx.companyCertificate.findFirst({
    select: { subject: true, notBefore: true, notAfter: true, updatedAt: true },
  });
  return row ? infoOf(row) : null;
}

/** El certificado listo para firmar, o null si la empresa no ha subido uno. */
export async function loadSigner(tx: TenantTx, env: Env, organizationId: string): Promise<EcfCertificate | null> {
  const row = await tx.companyCertificate.findFirst();
  if (!row) return null;
  const key = `${row.id}:${row.updatedAt.getTime()}`;
  const hit = cache.get(key);
  if (hit) return hit;
  let cert: EcfCertificate;
  try {
    const { p12, password } = JSON.parse(open(env, organizationId, row.secret).toString("utf8")) as { p12: string; password: string };
    cert = loadCertificate(Buffer.from(p12, "base64"), password);
  } catch {
    throw new HTTPException(500, { message: "No se pudo leer el certificado digital guardado; vuelve a subirlo" });
  }
  if (cache.size > 200) cache.clear();
  cache.set(key, cert);
  return cert;
}

// ───────────── Del comprobante al e-CF ─────────────

/** Vencimiento de la secuencia a la que pertenece el número (AAAA-MM-DD). */
export async function sequenceExpiry(tx: TenantTx, encf: string): Promise<string | null> {
  const parsed = parseEncf(encf);
  if (!parsed) return null;
  const seq = await tx.sequence.findFirst({
    where: { series: "E", ecfType: parsed.type, fromNumber: { lte: parsed.sequence }, toNumber: { gte: parsed.sequence } },
    select: { expiresAt: true },
  });
  return seq ? seq.expiresAt.toISOString().slice(0, 10) : null;
}

async function ecfInputFor(tx: TenantTx, doc: DocumentFull, profile: Profile): Promise<EcfInput> {
  const type: EcfType = asSalesType(doc.type);
  if (!doc.encf || !doc.issuedAt) throw new EcfError("El comprobante aún no tiene e-NCF");

  let reference: EcfInput["reference"] = null;
  if (doc.referencedDocumentId) {
    const original = await tx.document.findFirst({ where: { id: doc.referencedDocumentId } });
    if (original?.encf && original.issuedAt) {
      // El código es obligatorio en las notas (lo valida la API al guardar): no se inventa uno si falta.
      if (!doc.modificationCode) throw new EcfError("La nota no indica su código de modificación");
      reference = { encf: original.encf, issuedAt: original.issuedAt, code: doc.modificationCode as ModificationCode, reason: doc.notes };
    }
  } else if (doc.referencedEncf && doc.referencedIssuedAt) {
    // NCF que no está en el sistema: en papel (nota de crédito/débito) o el serie B que se reemplaza tras una
    // contingencia (código 4). La fecha es solo día: se lleva al mediodía para que no cambie al pasarla a hora RD.
    if (!doc.modificationCode) throw new EcfError("El comprobante no indica su código de modificación");
    const day = doc.referencedIssuedAt.toISOString().slice(0, 10);
    reference = { encf: doc.referencedEncf, issuedAt: new Date(`${day}T16:00:00Z`), code: doc.modificationCode as ModificationCode, reason: doc.notes };
  }

  return {
    type,
    encf: doc.encf,
    sequenceExpiry: type === "E31" || type === "E33" ? await sequenceExpiry(tx, doc.encf) : null,
    issuedAt: doc.issuedAt,
    seller: sellerOf(profile),
    buyer:
      doc.buyerDocType && doc.buyerDocNumber
        ? { docType: doc.buyerDocType, docNumber: doc.buyerDocNumber, name: doc.buyerName }
        : null,
    lines: doc.lines.map((l) => ({
      name: l.name,
      description: l.description,
      quantity: l.quantity,
      unit: l.unit,
      unitPrice: l.unitPrice,
      priceIncludesTax: l.priceIncludesTax,
      tax: l.tax,
      discount: l.discount,
    })),
    propinaLegal: doc.propinaLegal,
    payments: doc.payments.map((p) => ({ method: p.method, amount: p.amount })),
    paymentDueDate: doc.paymentDueDate ? doc.paymentDueDate.toISOString().slice(0, 10) : null,
    reference,
  };
}

/** Firma que trae una venta hecha en la caja sin conexión. */
export type LocalSignature = { xml: string; securityCode: string; signedAt: Date };

/**
 * Acepta el e-CF que la caja firmó localmente (la representación impresa ya lleva su código de seguridad, así que la
 * nube tiene que guardar ESE XML y no firmar otro). Se comprueba que sea íntegro, que sea de esta venta y que lo haya
 * firmado el certificado de la empresa. Devuelve la firma lista para guardar, o el motivo por el que no se acepta.
 */
export async function acceptLocalSignature(
  tx: TenantTx,
  env: Env,
  organizationId: string,
  doc: { type: string; encf: string; total: bigint },
  profile: Pick<Profile, "rnc">,
  local: LocalSignature,
): Promise<{ ok: true; signature: Signature } | { ok: false; reason: string }> {
  const cert = await loadSigner(tx, env, organizationId);
  if (!cert) return { ok: false, reason: "la empresa no tiene un certificado cargado en la nube" };
  const facts = readSignedEcf(local.xml);
  if (facts.root !== "ECF") return { ok: false, reason: "el XML no es un e-CF" };
  if (!verifyEcfSignature(local.xml)) return { ok: false, reason: "la firma no es válida" };
  if (signerCertificateOf(local.xml) !== certificateBase64(cert)) return { ok: false, reason: "lo firmó otro certificado" };
  if (facts.type !== doc.type.slice(1) || facts.encf !== doc.encf) return { ok: false, reason: "no corresponde al e-NCF de la venta" };
  if (facts.total !== fromCents(doc.total)) return { ok: false, reason: "el monto no coincide con el de la venta" };
  if (facts.rnc !== profile.rnc) return { ok: false, reason: "el RNC del emisor no coincide" };
  if (securityCodeOf(local.xml) !== local.securityCode) return { ok: false, reason: "el código de seguridad no corresponde a la firma" };
  if (facts.signedAt !== formatDateTime(local.signedAt)) return { ok: false, reason: "la fecha de firma no coincide" };
  return { ok: true, signature: { ecfXml: local.xml, securityCode: local.securityCode, signedAt: local.signedAt } };
}

export type Signature = { ecfXml: string; securityCode: string; signedAt: Date };

/**
 * Firma un comprobante que ya tiene e-NCF y fecha. Devuelve null cuando no se puede firmar por una
 * condición normal (la empresa no ha subido su certificado, o el comprobante es en dólares, que aún no se arma);
 * un dato que impide armar el e-CF (cantidad con 3 decimales, comprador sin RNC…) lanza 422.
 */
export async function signDocumentData(
  tx: TenantTx,
  env: Env,
  organizationId: string,
  doc: DocumentFull,
  profile: Profile,
): Promise<Signature | null> {
  if (doc.currency !== "DOP") return null;
  const cert = await loadSigner(tx, env, organizationId);
  if (!cert) return null;
  try {
    const built = buildEcf(await ecfInputFor(tx, doc, profile));
    if (built.amounts.total !== doc.total) {
      throw new EcfError("Los montos del e-CF no coinciden con los del comprobante");
    }
    const signed = signEcf(built.xml, cert);
    return { ecfXml: signed.xml, securityCode: signed.securityCode, signedAt: signed.signedAt };
  } catch (e) {
    if (e instanceof EcfError) throw unprocessable(`No se pudo firmar el e-CF: ${e.message}`);
    throw e;
  }
}

/**
 * XML firmado del resumen (RFCE) de una factura de consumo menor a RD$250,000. Lleva el código de seguridad de la firma
 * del e-CF completo, así que el comprobante tiene que estar firmado. Es determinista: reenviarlo da los mismos bytes.
 */
export async function buildSummaryXml(tx: TenantTx, doc: DocumentFull, profile: Profile, cert: EcfCertificate): Promise<string> {
  try {
    if (!doc.securityCode) throw new EcfError("El comprobante no está firmado");
    const built = buildRfce(await ecfInputFor(tx, doc, profile), doc.securityCode);
    if (built.amounts.total !== doc.total) throw new EcfError("Los montos del resumen no coinciden con los del comprobante");
    return signRfce(built.xml, cert);
  } catch (e) {
    if (e instanceof EcfError) throw unprocessable(`No se pudo armar el resumen: ${e.message}`);
    throw e;
  }
}

/** Firma un comprobante ya emitido que quedó sin firma (p. ej. la venta de una caja sin conexión). */
export async function signIssued(tx: TenantTx, env: Env, organizationId: string, id: string): Promise<DocumentFull> {
  const doc = await tx.document.findFirst({ where: { id }, include: FULL });
  if (!doc) throw new HTTPException(404, { message: "Comprobante no encontrado" });
  if (doc.status === "DRAFT") throw new HTTPException(409, { message: "El comprobante aún no está emitido" });
  if (doc.signedAt) throw new HTTPException(409, { message: "El comprobante ya está firmado" });
  if (doc.encf?.startsWith("B")) throw unprocessable("Es un NCF en papel (serie B): no lleva firma digital");
  const profile = await tx.companyProfile.findFirst();
  if (!profile) throw unprocessable("Registra los datos fiscales de la empresa");
  if (doc.currency !== "DOP") throw unprocessable("La firma de comprobantes en dólares aún no está disponible");
  if (!(await loadSigner(tx, env, organizationId))) {
    throw unprocessable("Sube el certificado digital de la empresa para poder firmar");
  }
  const sig = await signDocumentData(tx, env, organizationId, doc, profile);
  return tx.document.update({ where: { id }, data: sig!, include: FULL });
}


// ───────────── Compras que emite la empresa (E41 y E43) ─────────────

type PurchaseToSign = Prisma.PurchaseGetPayload<{ include: { lines: true } }>;

/**
 * Firma el E41 o E43 de una compra al registrarla (con su e-NCF ya asignado). null si la empresa no tiene certificado
 * (en pruebas se puede registrar sin firmar; en producción, quien llama lo impide).
 */
export async function signPurchaseData(tx: TenantTx, env: Env, organizationId: string, p: PurchaseToSign, profile: Profile, at: Date = new Date()): Promise<Signature | null> {
  if (p.kind !== "E41" && p.kind !== "E43") return null;
  // En dólares aún no se firma (falta el área OtraMoneda); igual que las ventas, queda sin firmar y en producción no se emite.
  if (p.currency !== "DOP") return null;
  const cert = await loadSigner(tx, env, organizationId);
  if (!cert) return null;
  try {
    if (!p.ncf) throw new EcfError("La compra aún no tiene e-NCF");
    const expiry = await sequenceExpiry(tx, p.ncf);
    if (!expiry) throw new EcfError("No se encontró la secuencia del e-NCF");
    const xml = buildPurchaseEcf({
      type: p.kind,
      encf: p.ncf,
      sequenceExpiry: expiry,
      issuedAt: new Date(`${p.invoiceDate.toISOString().slice(0, 10)}T16:00:00Z`),
      seller: sellerOf(profile),
      supplier: p.kind === "E41" ? { docType: p.supplierDocType, docNumber: p.supplierDocNumber, name: p.supplierName } : null,
      lines: p.lines.map((l) => ({
        name: l.name,
        unit: l.unit,
        quantity: l.quantity,
        unitCost: l.unitCost,
        priceIncludesTax: l.priceIncludesTax,
        tax: l.tax,
        gross: l.gross,
        discount: l.discount,
        base: l.base,
        taxAmount: l.taxAmount,
        total: l.total,
      })),
      totals: { base18: p.base18, tax18: p.tax18, base16: p.base16, tax16: p.tax16, base0: p.base0, baseExempt: p.baseExempt, totalTax: p.totalTax, total: p.total },
      itbisWithheld: p.itbisWithheld,
      isrWithheld: p.isrWithheld,
      paymentMethod: p.paymentMethod,
    });
    const signed = signEcf(xml, cert, at);
    return { ecfXml: signed.xml, securityCode: signed.securityCode, signedAt: signed.signedAt };
  } catch (e) {
    if (e instanceof EcfError) throw unprocessable(`No se pudo firmar el comprobante de la compra: ${e.message}`);
    throw e;
  }
}
