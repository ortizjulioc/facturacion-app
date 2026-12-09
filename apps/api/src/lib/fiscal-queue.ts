import { CONSUMER_ID_THRESHOLD } from "@facturacion/core";
import type { TenantTx } from "../types";

/** Qué se envía: las facturas de consumo menores a RD$250,000 van como resumen (RFCE); todo lo demás, completo. */
export const fiscalKind = (doc: { type: string; total: bigint }): "ECF" | "RFCE" =>
  doc.type === "E32" && doc.total < CONSUMER_ID_THRESHOLD ? "RFCE" : "ECF";

/** ¿Por qué este comprobante no se puede enviar (todavía)? null = se puede. */
export function fiscalBlock(doc: { type: string; total: bigint; currency: string; ecfXml: string | null; status: string; encf?: string | null }): string | null {
  if (doc.status === "DRAFT") return "El comprobante aún no está emitido";
  if (doc.encf?.startsWith("B")) return "Es un NCF en papel (serie B): no se envía a la DGII; se declara en el 607";
  if (!doc.ecfXml) return "El comprobante no está firmado: sube el certificado digital y fírmalo primero";
  if (doc.currency !== "DOP") return "Los comprobantes en dólares aún no se envían a la DGII";
  return null;
}

/** Pone el comprobante en la cola de envío (no hace nada si ya está). Devuelve true si lo agregó. */
export async function enqueueSubmission(tx: TenantTx, organizationId: string, documentId: string): Promise<boolean> {
  const existing = await tx.fiscalSubmission.findFirst({ where: { documentId }, select: { id: true } });
  if (existing) return false;
  const doc = await tx.document.findFirstOrThrow({ where: { id: documentId }, select: { type: true, total: true } });
  await tx.fiscalSubmission.create({ data: { organizationId, documentId, kind: fiscalKind(doc) } });
  return true;
}

/** Si la empresa envía sola a la DGII y el comprobante se puede enviar, lo encola. */
export async function enqueueIfAuto(
  tx: TenantTx,
  organizationId: string,
  doc: { id: string; type: string; total: bigint; currency: string; ecfXml: string | null; status: string; encf?: string | null },
  profile: { sendToDgii: boolean },
): Promise<boolean> {
  return profile.sendToDgii && !fiscalBlock(doc) ? enqueueSubmission(tx, organizationId, doc.id) : false;
}

/**
 * Vuelve a poner en la cola un envío que falló (después de corregir la causa, p. ej. subir otro certificado).
 * Si ya tenía TrackId solo se retoma la consulta del resultado; si no, se vuelve a enviar.
 */
export async function retrySubmission(tx: TenantTx, documentId: string): Promise<boolean> {
  const base = { attempts: 0, lastError: null, lockedUntil: null, nextAttemptAt: new Date(), finishedAt: null };
  const resumed = await tx.fiscalSubmission.updateMany({ where: { documentId, state: "FAILED", trackId: { not: null } }, data: { ...base, state: "SENT" } });
  const resent = await tx.fiscalSubmission.updateMany({ where: { documentId, state: "FAILED", trackId: null }, data: { ...base, state: "PENDING" } });
  return resumed.count + resent.count > 0;
}
