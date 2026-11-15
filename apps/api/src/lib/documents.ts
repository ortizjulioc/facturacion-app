import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import {
  calculateDocument,
  DOCUMENT_TYPES,
  ECF_TYPES,
  fromCents,
  fromMilli,
  isModifier,
  normalizePaperNcf,
  contingencyTypeOf,
  CONTINGENCY_REPLACEMENT_CODE,
  normalizeDocument,
  TAX_CODES,
  toCents,
  toMilli,
  type DocumentTotals,
  type EcfType,
  type LineInput,
} from "@facturacion/core";
import { Prisma } from "@facturacion/db";
import { isoDate, money, optionalText, quantity } from "./schemas";
import { fiscalBlock } from "./fiscal-queue";
import { stampOf, type StampProfile } from "./stamp";
import type { TenantTx } from "../types";

// ───────────── Entrada ─────────────

export const lineInput = z.object({
  productId: z.uuid().nullish(),
  // Obligatorios solo cuando la línea no viene de un producto.
  name: z.string().trim().min(1).max(200).optional(),
  description: optionalText(1000),
  unitPrice: money.optional(),
  tax: z.enum(TAX_CODES).optional(),
  priceIncludesTax: z.boolean().optional(),
  quantity,
  discount: z
    .discriminatedUnion("type", [
      z.object({ type: z.literal("percent"), bps: z.number().int().min(0).max(10_000) }),
      z.object({ type: z.literal("amount"), amount: money }),
    ])
    .optional(),
});

export const paymentInput = z.object({
  method: z.enum(["CASH", "TRANSFER", "CHECK", "CARD", "CREDIT", "OTHER"]),
  amount: money,
  reference: optionalText(100),
});

/** Toda la venta es a crédito (TipoPago 2 en el e-CF): entonces la DGII exige la fecha límite de pago. */
export const isCreditSale = (payments: readonly { method: string }[]) =>
  payments.length > 0 && payments.every((p) => p.method === "CREDIT");

export const documentInput = z
  .object({
    type: z.enum(ECF_TYPES),
    branchId: z.uuid(),
    terminalId: z.uuid().nullish(),
    customerId: z.uuid().nullish(),
    /** Comprador sin ficha de cliente (p. ej. consumidor identificado por cédula). */
    buyer: z
      .object({
        name: z.string().trim().max(200).nullish(),
        docType: z.enum(DOCUMENT_TYPES).nullish(),
        docNumber: z.string().trim().max(30).nullish(),
      })
      .nullish(),
    currency: z.enum(["DOP", "USD"]).default("DOP"),
    exchangeRate: z
      .string()
      .regex(/^\d{1,6}(\.\d{1,4})?$/, "Tasa de cambio inválida")
      .default("1"),
    propinaLegal: z.boolean().default(false),
    notes: optionalText(1000),
    referencedDocumentId: z.uuid().nullish(),
    modificationCode: z.number().int().min(1).max(4).nullish(),
    /** NCF que no está en el sistema: en papel (B/A/P) que modifica una nota, o la serie B que un E31/E32 reemplaza (código 4). */
    referencedNcf: z.string().trim().max(25).nullish(),
    /** Fecha (AAAA-MM-DD) de ese NCF. */
    referencedDate: isoDate.nullish(),
    lines: z.array(lineInput).min(1, "Agrega al menos una línea").max(500),
    payments: z.array(paymentInput).max(20).default([]),
    /** Fecha límite de pago (AAAA-MM-DD). Solo se guarda si toda la venta es a crédito; ahí es obligatoria al emitir. */
    paymentDueDate: isoDate.nullish(),
  })
  .superRefine((v, ctx) => {
    if (v.currency === "DOP" && Number(v.exchangeRate) !== 1) {
      ctx.addIssue({
        code: "custom",
        path: ["exchangeRate"],
        message: "En pesos la tasa de cambio es 1",
      });
    }
    if (v.currency === "USD" && Number(v.exchangeRate) <= 1) {
      ctx.addIssue({
        code: "custom",
        path: ["exchangeRate"],
        message: "Indica la tasa de cambio del dólar",
      });
    }
    const issue = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
    const paper = v.referencedNcf ? normalizePaperNcf(v.referencedNcf) : null;
    if (v.referencedNcf && !paper) issue("referencedNcf", "El NCF debe ser de papel: serie B (p. ej. B0100000001) o el formato anterior A/P");
    if (v.referencedNcf && !v.referencedDate) issue("referencedDate", "Indica la fecha del comprobante referenciado");
    if (isModifier(v.type)) {
      if (!v.referencedDocumentId && !v.referencedNcf) issue("referencedDocumentId", "Indica el comprobante que modifica");
      if (v.referencedDocumentId && v.referencedNcf) issue("referencedNcf", "Indica un comprobante del sistema o un NCF de papel, no los dos");
      if (!v.modificationCode) issue("modificationCode", "Indica el código de modificación");
      else if (v.modificationCode > 3) issue("modificationCode", "Una nota de débito o crédito usa los códigos 1 a 3");
    } else if (v.referencedNcf) {
      // E31/E32 que reemplaza un comprobante en papel emitido durante una contingencia (Instructivo de Contingencia).
      if (v.modificationCode !== CONTINGENCY_REPLACEMENT_CODE) issue("modificationCode", "El reemplazo de un comprobante de contingencia usa el código 4");
      if (v.referencedDocumentId) issue("referencedDocumentId", "Un reemplazo de contingencia no referencia comprobantes del sistema");
      if (paper && contingencyTypeOf(paper) !== v.type) issue("referencedNcf", "Un E31 reemplaza un B01 y un E32 un B02");
    } else if (v.referencedDocumentId || v.modificationCode) {
      ctx.addIssue({
        code: "custom",
        path: ["referencedDocumentId"],
        message: "Solo las notas de crédito o débito referencian otro comprobante",
      });
    }
  });

export type DocumentInput = z.infer<typeof documentInput>;

// ───────────── Construcción del borrador ─────────────

const unprocessable = (message: string) => new HTTPException(422, { message });

/**
 * Un `Document` es siempre de VENTA (E31–E34; lo garantiza una restricción en la base de datos).
 * El enum de Prisma incluye también E41/E43 porque comparte la numeración con las compras,
 * así que aquí se acota el tipo y, por seguridad, se verifica en ejecución.
 */
export function asSalesType(type: string): EcfType {
  if (!(ECF_TYPES as readonly string[]).includes(type)) {
    throw new HTTPException(500, {
      message: `Tipo de comprobante de venta inválido: ${type}`,
    });
  }
  return type as EcfType;
}

/** Todo lo necesario para insertar un documento; los totales salen siempre de `core`. */
export async function buildDraft(
  tx: TenantTx,
  input: DocumentInput,
  opts: { allowInactiveProducts?: boolean } = {},
) {
  // Sucursal y caja deben existir (RLS oculta las de otras empresas) y estar activas.
  const branch = await tx.branch.findFirst({
    where: { id: input.branchId, active: true },
  });
  if (!branch) throw unprocessable("La sucursal no existe o está inactiva");
  if (input.terminalId) {
    const terminal = await tx.terminal.findFirst({
      where: { id: input.terminalId, branchId: input.branchId, active: true },
    });
    if (!terminal)
      throw unprocessable(
        "La caja no existe, está inactiva o no pertenece a la sucursal",
      );
  }

  const referenced = input.referencedDocumentId
    ? await tx.document.findFirst({ where: { id: input.referencedDocumentId } })
    : null;
  if (input.referencedDocumentId) {
    if (!referenced) throw unprocessable("El comprobante a modificar no existe");
    if (referenced.status === "DRAFT")
      throw unprocessable("El comprobante a modificar aún no está emitido");
    if (referenced.type !== "E31" && referenced.type !== "E32") {
      throw unprocessable(
        "Solo se pueden modificar facturas de crédito fiscal o de consumo",
      );
    }
  }

  const buyer = await resolveBuyer(tx, input, referenced);

  // Líneas: se copian los datos del producto al momento de la venta.
  const productIds = [
    ...new Set(input.lines.flatMap((l) => (l.productId ? [l.productId] : []))),
  ];
  const products = productIds.length
    ? await tx.product.findMany({ where: { id: { in: productIds } } })
    : [];
  const byId = new Map(products.map((p) => [p.id, p]));

  const resolved = input.lines.map((l, i) => {
    const where = `Línea ${i + 1}`;
    const product = l.productId ? byId.get(l.productId) : undefined;
    if (l.productId && !product) throw unprocessable(`${where}: el producto no existe`);
    // Cobrar una comanda ya servida debe poder hacerse aunque el producto se desactive después.
    if (product && !product.active && !opts.allowInactiveProducts)
      throw unprocessable(`${where}: "${product.name}" está inactivo`);

    const name = l.name ?? product?.name;
    const tax = l.tax ?? product?.tax;
    const unitPrice = l.unitPrice !== undefined ? toCents(l.unitPrice) : product?.price;
    if (!name || !tax || unitPrice === undefined) {
      throw unprocessable(
        `${where}: indica nombre, precio e impuesto, o elige un producto`,
      );
    }
    const qty = toMilli(l.quantity);
    if (qty <= 0n) throw unprocessable(`${where}: la cantidad debe ser mayor que cero`);
    if (product && !product.allowsDecimals && qty % 1000n !== 0n) {
      throw unprocessable(`${where}: "${product.name}" no se vende en fracciones`);
    }

    const discount: LineInput["discount"] = !l.discount
      ? undefined
      : l.discount.type === "percent"
        ? { type: "percent", bps: l.discount.bps }
        : { type: "amount", cents: toCents(l.discount.amount) };

    return {
      core: {
        unitPrice,
        quantity: qty,
        tax,
        priceIncludesTax: l.priceIncludesTax ?? product?.priceIncludesTax ?? false,
        ...(discount ? { discount } : {}),
      } satisfies LineInput,
      productId: product?.id ?? null,
      name,
      description: l.description ?? product?.description ?? null,
      unit: product?.unit ?? "UND",
    };
  });

  let totals: DocumentTotals;
  try {
    totals = calculateDocument({
      lines: resolved.map((r) => r.core),
      propinaLegal: input.propinaLegal,
    });
  } catch (e) {
    throw unprocessable(
      e instanceof Error ? e.message : "No se pudieron calcular los totales",
    );
  }

  const lines = resolved.map((r, i) => {
    const t = totals.lines[i]!;
    return {
      lineNumber: i + 1,
      productId: r.productId,
      name: r.name,
      description: r.description,
      unit: r.unit,
      quantity: r.core.quantity,
      unitPrice: r.core.unitPrice,
      priceIncludesTax: r.core.priceIncludesTax,
      tax: r.core.tax,
      discountType: r.core.discount
        ? r.core.discount.type === "percent"
          ? "PERCENT"
          : "AMOUNT"
        : null,
      discountValue: r.core.discount
        ? r.core.discount.type === "percent"
          ? BigInt(r.core.discount.bps)
          : r.core.discount.cents
        : null,
      gross: t.gross,
      discount: t.discount,
      base: t.base,
      taxAmount: t.taxAmount,
      total: t.total,
    };
  });

  const payments = input.payments.map((p) => ({
    method: p.method,
    amount: toCents(p.amount),
    reference: p.reference ?? null,
  }));
  if (payments.some((p) => p.amount <= 0n))
    throw unprocessable("Los pagos deben ser mayores que cero");

  const document = {
    type: input.type,
    branchId: input.branchId,
    terminalId: input.terminalId ?? null,
    ...buyer,
    // Una nota hereda la moneda del comprobante que modifica.
    currency: referenced?.currency ?? input.currency,
    exchangeRate: referenced ? referenced.exchangeRate : input.exchangeRate,
    propinaLegal: input.propinaLegal,
    notes: input.notes ?? null,
    paymentDueDate: isCreditSale(payments) && input.paymentDueDate ? new Date(`${input.paymentDueDate}T00:00:00Z`) : null,
    referencedDocumentId: referenced?.id ?? null,
    referencedEncf: referenced?.encf ?? (input.referencedNcf ? normalizePaperNcf(input.referencedNcf) : null),
    referencedIssuedAt: !referenced && input.referencedDate ? new Date(`${input.referencedDate}T00:00:00Z`) : null,
    modificationCode: input.modificationCode ?? null,
    totalDiscount: totals.totalDiscount,
    subtotal: totals.subtotal,
    base18: totals.byTax.ITBIS18.base,
    tax18: totals.byTax.ITBIS18.taxAmount,
    base16: totals.byTax.ITBIS16.base,
    tax16: totals.byTax.ITBIS16.taxAmount,
    base0: totals.byTax.ITBIS0.base,
    baseExempt: totals.byTax.EXENTO.base,
    totalTax: totals.totalTax,
    propinaAmount: totals.propinaLegal,
    total: totals.total,
  };

  return { document, lines, payments };
}

async function resolveBuyer(
  tx: TenantTx,
  input: DocumentInput,
  referenced: Prisma.DocumentGetPayload<object> | null,
) {
  const none = {
    customerId: null,
    buyerName: null,
    buyerDocType: null,
    buyerDocNumber: null,
  };

  // Las notas heredan el comprador del comprobante que modifican.
  if (referenced) {
    return {
      customerId: referenced.customerId,
      buyerName: referenced.buyerName,
      buyerDocType: referenced.buyerDocType,
      buyerDocNumber: referenced.buyerDocNumber,
    };
  }

  if (input.customerId) {
    const customer = await tx.customer.findFirst({
      where: { id: input.customerId, active: true },
    });
    if (!customer) throw unprocessable("El cliente no existe o está inactivo");
    return {
      customerId: customer.id,
      buyerName: customer.name,
      buyerDocType: customer.documentType,
      buyerDocNumber: customer.documentNumber,
    };
  }

  const b = input.buyer;
  if (!b) return none;
  if (Boolean(b.docType) !== Boolean(b.docNumber)) {
    throw unprocessable("Indica el tipo y el número de documento del comprador");
  }
  let docNumber: string | null = null;
  if (b.docType && b.docNumber) {
    const normalized = normalizeDocument(b.docType, b.docNumber);
    if (!normalized.ok) throw unprocessable(normalized.error);
    docNumber = normalized.value;
  }
  return {
    customerId: null,
    buyerName: b.name || null,
    buyerDocType: b.docType ?? null,
    buyerDocNumber: docNumber,
  };
}

// ───────────── Salida ─────────────

export type DocumentFull = Prisma.DocumentGetPayload<{
  include: { lines: true; payments: true; fiscalSubmission: true; issuedApproval: true; ecfDelivery: { omit: { ackXml: true } } };
}>;

export const FULL = {
  lines: { orderBy: { lineNumber: "asc" } },
  payments: { orderBy: { createdAt: "asc" } },
  fiscalSubmission: true,
  issuedApproval: true,
  ecfDelivery: { omit: { ackXml: true } },
} satisfies Prisma.DocumentInclude;

const m = (v: bigint) => fromCents(v);

export const documentSummaryDto = (d: Prisma.DocumentGetPayload<object>) => ({
  id: d.id,
  type: d.type as EcfType,
  status: d.status,
  encf: d.encf,
  buyerName: d.buyerName,
  buyerDocType: d.buyerDocType,
  buyerDocNumber: d.buyerDocNumber,
  currency: d.currency,
  total: m(d.total),
  referencedEncf: d.referencedEncf,
  /** Fecha del NCF referenciado cuando no está en el sistema (papel o contingencia). */
  referencedIssuedAt: d.referencedIssuedAt ? d.referencedIssuedAt.toISOString().slice(0, 10) : null,
  issuedAt: d.issuedAt,
  createdAt: d.createdAt,
});

/** `profile` (RNC y ambiente de la empresa) solo hace falta para armar la dirección del QR de un comprobante firmado. */
export const documentDto = (d: DocumentFull, profile: StampProfile | null = null) => ({
  ...documentSummaryDto(d),
  /** Firma del e-CF y datos del timbre (QR) de la representación impresa; null si aún no está firmado. */
  /** Envío a la DGII: estado de la cola y respuesta de la DGII. */
  fiscal: d.fiscalSubmission
    ? {
        kind: d.fiscalSubmission.kind,
        state: d.fiscalSubmission.state,
        trackId: d.fiscalSubmission.trackId,
        attempts: d.fiscalSubmission.attempts,
        nextAttemptAt: d.fiscalSubmission.nextAttemptAt,
        lastError: d.fiscalSubmission.lastError,
        dgiiStatus: d.fiscalSubmission.dgiiStatus,
        dgiiCode: d.fiscalSubmission.dgiiCode,
        messages: (d.fiscalSubmission.messages ?? []) as { code: string; text: string }[],
        sequenceUsed: d.fiscalSubmission.sequenceUsed,
        sentAt: d.fiscalSubmission.sentAt,
        finishedAt: d.fiscalSubmission.finishedAt,
      }
    : null,
  /** Respuesta comercial del cliente (aprobó o rechazó este comprobante), si la mandó. */
  /** Entrega del e-CF al comprador contribuyente electrónico (null si no aplica o aún no toca). */
  delivery: d.ecfDelivery
    ? {
        state: d.ecfDelivery.state,
        attempts: d.ecfDelivery.attempts,
        error: d.ecfDelivery.lastError,
        received: d.ecfDelivery.ackStatus === null ? null : d.ecfDelivery.ackStatus === 0,
        reason: d.ecfDelivery.ackReason,
        deliveredAt: d.ecfDelivery.deliveredAt,
      }
    : null,
  approval: d.issuedApproval
    ? { approved: d.issuedApproval.approved, reason: d.issuedApproval.reason, at: d.issuedApproval.approvedAtText, receivedAt: d.issuedApproval.receivedAt }
    : null,
  /** Por qué no se puede enviar a la DGII (null = se puede, o ya se envió). */
  fiscalBlock: d.fiscalSubmission ? null : fiscalBlock(d),
  ecf: (() => {
    const stamp = profile ? stampOf(d, profile) : null;
    return d.securityCode && d.signedAt
      ? { securityCode: d.securityCode, signedAt: d.signedAt, qrUrl: stamp?.qrUrl ?? null }
      : null;
  })(),
  branchId: d.branchId,
  terminalId: d.terminalId,
  shiftId: d.shiftId,
  returnsStock: d.returnsStock,
  customerId: d.customerId,
  exchangeRate: d.exchangeRate.toString(),
  propinaLegal: d.propinaLegal,
  notes: d.notes,
  /** Fecha límite de pago (AAAA-MM-DD) de una venta a crédito. */
  paymentDueDate: d.paymentDueDate ? d.paymentDueDate.toISOString().slice(0, 10) : null,
  referencedDocumentId: d.referencedDocumentId,
  modificationCode: d.modificationCode,
  /** Emitido en una caja sin conexión (contingencia): la representación impresa lleva la leyenda de 72 horas. */
  offline: d.clientId !== null,
  totals: {
    discount: m(d.totalDiscount),
    subtotal: m(d.subtotal),
    base18: m(d.base18),
    tax18: m(d.tax18),
    base16: m(d.base16),
    tax16: m(d.tax16),
    base0: m(d.base0),
    baseExempt: m(d.baseExempt),
    tax: m(d.totalTax),
    propina: m(d.propinaAmount),
    total: m(d.total),
  },
  // Retenciones que el comprador nos hizo al pagar (607), siempre en pesos.
  retentions: {
    itbisWithheld: m(d.itbisWithheldByThirds),
    isrWithheld: m(d.isrWithheldByThirds),
    date: d.withholdingDate ? d.withholdingDate.toISOString().slice(0, 10) : null,
  },
  lines: d.lines.map((l) => ({
    lineNumber: l.lineNumber,
    productId: l.productId,
    name: l.name,
    description: l.description,
    unit: l.unit,
    quantity: fromMilli(l.quantity),
    unitPrice: m(l.unitPrice),
    priceIncludesTax: l.priceIncludesTax,
    tax: l.tax,
    discount: m(l.discount),
    /** Descuento tal como se ingresó, para poder reabrir y editar un borrador. */
    discountInput:
      l.discountType === "PERCENT" && l.discountValue !== null
        ? ({ type: "percent", bps: Number(l.discountValue) } as const)
        : l.discountType === "AMOUNT" && l.discountValue !== null
          ? ({ type: "amount", amount: m(l.discountValue) } as const)
          : null,
    gross: m(l.gross),
    base: m(l.base),
    taxAmount: m(l.taxAmount),
    total: m(l.total),
  })),
  payments: d.payments.map((p) => ({
    id: p.id,
    method: p.method,
    amount: m(p.amount),
    reference: p.reference,
  })),
});

// ───────────── Sustitución de un comprobante rechazado ─────────────

/**
 * Borrador que sustituye un e-CF que la DGII rechazó: los mismos datos (comprador, líneas, pagos, nota modificada…)
 * para emitirlo con un e-NCF nuevo. Las líneas van sin producto a propósito: el inventario ya se movió al emitir el
 * rechazado (la venta ocurrió una sola vez), así que el sustituto no vuelve a descontar existencias.
 */
export function replacementInput(doc: DocumentFull): DocumentInput {
  const m = (v: bigint) => fromCents(v);
  return {
    type: doc.type as DocumentInput["type"],
    branchId: doc.branchId,
    terminalId: null,
    customerId: doc.customerId,
    buyer: doc.customerId ? null : { name: doc.buyerName, docType: doc.buyerDocType, docNumber: doc.buyerDocNumber },
    currency: doc.currency as DocumentInput["currency"],
    exchangeRate: doc.exchangeRate.toString(),
    propinaLegal: doc.propinaLegal,
    notes: `Sustituye el e-CF ${doc.encf} rechazado por la DGII${doc.notes ? ` · ${doc.notes}` : ""}`.slice(0, 1000),
    referencedDocumentId: doc.referencedDocumentId,
    referencedNcf: doc.referencedDocumentId ? null : doc.referencedEncf,
    referencedDate: doc.referencedIssuedAt ? doc.referencedIssuedAt.toISOString().slice(0, 10) : null,
    modificationCode: doc.modificationCode,
    paymentDueDate: doc.paymentDueDate ? doc.paymentDueDate.toISOString().slice(0, 10) : null,
    lines: doc.lines.map((l) => ({
      productId: null,
      name: l.name,
      description: l.description,
      unitPrice: m(l.unitPrice),
      tax: l.tax,
      priceIncludesTax: l.priceIncludesTax,
      quantity: fromMilli(l.quantity),
      ...(l.discountType === "PERCENT" && l.discountValue !== null
        ? { discount: { type: "percent" as const, bps: Number(l.discountValue) } }
        : l.discountType === "AMOUNT" && l.discountValue !== null
          ? { discount: { type: "amount" as const, amount: m(l.discountValue) } }
          : {}),
    })),
    payments: doc.payments.map((p) => ({ method: p.method, amount: m(p.amount), reference: p.reference })),
  };
}
