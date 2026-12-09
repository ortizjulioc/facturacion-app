import { HTTPException } from "hono/http-exception";
import { buyerErrors, CONTINGENCY_REPLACEMENT_CODE, formatDop, isModifier, remainingCredit, seriesOf, TEXT_CORRECTION_CODE, type NcfSeries } from "@facturacion/core";
import { auditRow } from "./audit";
import { asSalesType, FULL, isCreditSale, type DocumentFull } from "./documents";
import { allocateEncf } from "./encf";
import { enqueueIfAuto } from "./fiscal-queue";
import { acceptLocalSignature, signDocumentData, type LocalSignature, type Signature } from "./signing";
import { applyDocumentStock } from "./stock";
import type { Env } from "../env";
import type { TenantTx } from "../types";

const unprocessable = (message: string) => new HTTPException(422, { message });

/** Fecha (AAAA-MM-DD) de un instante en hora dominicana. */
const dominicanDate = (at: Date) => new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Santo_Domingo" }).format(at);

/**
 * Emite un borrador: valida las reglas fiscales, asigna el e-NCF, descuenta el inventario y lo congela.
 *
 * Todo ocurre dentro de la transacción de quien llama: si algo falla (sin secuencia, sin existencia,
 * pagos que no suman…), no se asigna número ni se mueve inventario. La usan la facturación normal
 * (`POST /v1/documents/:id/issue`) y el cobro de mesas del restaurante.
 */
export async function issueDocument(
  tx: TenantTx,
  params: {
    id: string;
    organizationId: string;
    userId: string;
    env: Env;
    /**
     * Venta hecha SIN conexión en una caja: el e-NCF y la fecha ya existen (salieron del bloque de la caja y
     * están impresos en el ticket), así que no se asigna número ni se rechaza por existencia: la venta ya ocurrió.
     */
    preset?: { encf: string; issuedAt: Date; shiftId?: string | null; local?: LocalSignature };
  },
): Promise<DocumentFull> {
  const { id, organizationId, userId, env, preset } = params;

  const draft = await tx.document.findFirst({ where: { id }, include: FULL });
  if (!draft) throw new HTTPException(404, { message: "Comprobante no encontrado" });
  if (draft.status !== "DRAFT") {
    throw new HTTPException(409, { message: "Este comprobante ya fue emitido" });
  }

  const profile = await tx.companyProfile.findFirst();
  if (!profile) {
    throw unprocessable("Registra los datos fiscales de la empresa antes de emitir comprobantes");
  }
  // Una nota con código 2 solo corrige texto: la DGII exige sus montos en cero. Todo lo demás debe tener monto.
  if (isModifier(asSalesType(draft.type)) && draft.modificationCode === TEXT_CORRECTION_CODE) {
    if (draft.total !== 0n) throw unprocessable("Una nota que solo corrige texto (código 2) va con todos los montos en cero");
  } else if (draft.total <= 0n) {
    throw unprocessable("El total del comprobante debe ser mayor que cero");
  }

  // El comprador se refresca desde la ficha del cliente: pudo cambiar desde que se creó el borrador.
  let buyer = {
    buyerName: draft.buyerName,
    buyerDocType: draft.buyerDocType,
    buyerDocNumber: draft.buyerDocNumber,
  };
  const type = asSalesType(draft.type);
  if (draft.customerId && !isModifier(type)) {
    const customer = await tx.customer.findFirst({ where: { id: draft.customerId } });
    if (customer) {
      buyer = {
        buyerName: customer.name,
        buyerDocType: customer.documentType,
        buyerDocNumber: customer.documentNumber,
      };
    }
  }

  if (!isModifier(type)) {
    const [problem] = buyerErrors(type, draft.total, {
      docType: buyer.buyerDocType,
      docNumber: buyer.buyerDocNumber,
      name: buyer.buyerName,
    });
    if (problem) throw unprocessable(problem);

    const paid = draft.payments.reduce((sum, p) => sum + p.amount, 0n);
    if (paid !== draft.total) {
      throw unprocessable(
        `Los pagos (${formatDop(paid)}) deben sumar el total del comprobante (${formatDop(draft.total)})`,
      );
    }

    // Venta a crédito (TipoPago 2): la DGII exige la fecha límite de pago, que no puede ser anterior a la emisión.
    // Las ventas de la caja sin conexión (preset) ya ocurrieron y no se rechazan por esto.
    if (!preset && isCreditSale(draft.payments)) {
      if (!draft.paymentDueDate) throw unprocessable("Indica la fecha límite de pago de la venta a crédito");
      if (draft.paymentDueDate.toISOString().slice(0, 10) < dominicanDate(new Date())) {
        throw unprocessable("La fecha límite de pago no puede ser anterior a la fecha de emisión");
      }
    }
  }

  if (draft.type === "E34" && draft.referencedDocumentId) {
    // Se bloquea el comprobante original para que dos notas simultáneas no excedan su monto.
    await tx.$queryRaw`SELECT 1 FROM "document" WHERE "id" = ${draft.referencedDocumentId}::uuid FOR UPDATE`;
    const original = await tx.document.findFirstOrThrow({
      where: { id: draft.referencedDocumentId },
    });
    const credited = await tx.document.aggregate({
      _sum: { total: true },
      where: { referencedDocumentId: original.id, type: "E34", status: { not: "DRAFT" } },
    });
    const already = credited._sum.total ?? 0n;
    const left = remainingCredit(original.total, already);
    if (draft.total > left) {
      throw unprocessable(
        `La nota de crédito (${formatDop(draft.total)}) excede lo que queda por acreditar (${formatDop(left)})`,
      );
    }
    if (draft.modificationCode === 1 && (already > 0n || draft.total !== original.total)) {
      throw unprocessable(
        "Para anular el comprobante la nota debe ser por el total y no puede haber otras notas de crédito",
      );
    }
  }

  // Si la caja tiene un turno abierto, el comprobante queda en ese turno. FOR SHARE: el cierre del turno
  // (FOR UPDATE) espera a las emisiones en curso, así que ningún comprobante se escapa del informe Z.
  // Las ventas subidas desde una caja sin conexión traen su turno (ya cerrado o no) y no usan el de hoy.
  let shiftId: string | null = preset?.shiftId ?? null;
  if (draft.terminalId && !preset) {
    const open = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "cash_shift"
      WHERE "terminalId" = ${draft.terminalId}::uuid AND "status" = 'OPEN' FOR SHARE`;
    shiftId = open[0]?.id ?? null;
    if (!shiftId && profile.requireShift) {
      throw unprocessable("Abre un turno en esta caja antes de emitir comprobantes");
    }
  }
  const encf = preset?.encf ?? (await allocateEncf(tx, draft.type, draft.terminalId, issueSeries(draft, type, profile.ncfSeries)));
  const issuedAt = preset?.issuedAt ?? new Date();
  // NCF en papel (serie B): no se firma ni se envía a la DGII; vale tal cual y se declara en el 607.
  const paper = seriesOf(encf) === "B";

  // Si la empresa tiene certificado digital, el e-CF se firma en el mismo instante en que se emite. Una venta
  // de caja sin conexión ya ocurrió (y está impresa): si no se puede firmar, queda emitida sin firma y se firma después.
  let signature: Signature | null = null;
  if (!paper) try {
    if (preset?.local) {
      // La caja ya firmó (y el ticket lleva ese código de seguridad): se guarda su XML. Si no es válido se anota y
      // se firma aquí, aunque el código impreso ya no coincida con el del comprobante.
      const accepted = await acceptLocalSignature(tx, env, organizationId, { type: draft.type, encf, total: draft.total }, profile, preset.local);
      if (accepted.ok) signature = accepted.signature;
      else {
        await tx.auditLog.create({
          data: auditRow({ organizationId, userId }, "document.local_signature_rejected", "document", id, { encf, reason: accepted.reason }),
        });
      }
    }
    signature ??= await signDocumentData(tx, env, organizationId, { ...draft, encf, issuedAt, ...buyer }, profile);
  } catch (e) {
    if (!preset) throw e;
    await tx.auditLog.create({
      data: auditRow({ organizationId, userId }, "document.sign_failed", "document", id, {
        encf,
        reason: e instanceof Error ? e.message : String(e),
      }),
    });
  }
  // En producción un e-NCF sin firma no es un e-CF válido: no se emite (la transacción se deshace y no se gasta el
  // número). En pruebas sí, para poder trabajar sin certificado. La venta de una caja sin conexión ya ocurrió: se
  // firma después.
  if (!paper && !signature && !preset && profile.environment === "PROD") {
    throw unprocessable(
      draft.currency !== "DOP"
        ? "Los comprobantes en dólares aún no se pueden firmar: en producción no se emiten"
        : "En producción no se emite sin el certificado digital: súbelo en Configuración fiscal",
    );
  }

  let issued = await tx.document.update({
    where: { id },
    data: { status: "ISSUED", encf, issuedAt, shiftId, ...buyer, ...signature },
    include: FULL,
  });
  // Con envío automático, el comprobante firmado entra a la cola de la DGII en la misma transacción.
  if (await enqueueIfAuto(tx, organizationId, issued, profile)) {
    issued = await tx.document.findFirstOrThrow({ where: { id }, include: FULL });
  }
  // Descuenta (o reingresa) las existencias en la misma transacción: si no hay stock, no se emite.
  await applyDocumentStock(tx, issued, userId, preset ? true : profile.allowNegativeStock);
  await tx.auditLog.create({
    data: auditRow({ organizationId, userId }, "document.issue", "document", id, {
      encf,
      type: issued.type,
      total: formatDop(issued.total),
    }),
  });
  return issued;
}

/**
 * Serie del número que tomará el comprobante: la que la empresa usa ahora, salvo dos casos que siempre son e-CF:
 * la nota que modifica un e-CF (una nota sobre un e-CF debe ser electrónica) y el e-CF que reemplaza un comprobante
 * de contingencia (código 4).
 */
export function issueSeries(
  draft: { modificationCode: number | null; referencedEncf: string | null },
  type: ReturnType<typeof asSalesType>,
  current: NcfSeries,
): NcfSeries {
  if (!isModifier(type) && draft.modificationCode === CONTINGENCY_REPLACEMENT_CODE) return "E";
  if (isModifier(type) && draft.referencedEncf && seriesOf(draft.referencedEncf) === "E") return "E";
  return current;
}
