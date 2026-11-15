/**
 * e-CF que la empresa emite al registrar una compra: E41 (comprobante de compras a un proveedor informal, que lo
 * identifica con su cédula y lleva las retenciones) y E43 (gastos menores, sin proveedor y todo exento). Se arman con el
 * armado genérico guiado por el XSD (`generic.ts`), así el orden y la obligatoriedad salen del XSD oficial.
 */
import { normalizeDocument, type Cents, type DocumentType, type Milli, type TaxCode } from "@facturacion/core";
import { clean, formatAmount, formatDate, formatDateOnly, formatQuantity, formatUnitPrice } from "./format";
import { buildEcfFromFields, type FieldObject } from "./generic";
import { EcfError, type EcfPaymentMethod, type EcfSeller } from "./types";
import { BILLING_INDICATOR, PAYMENT_CODES, unitCode } from "./xml";

export type PurchaseEcfLine = {
  name: string;
  unit?: string | null;
  quantity: Milli;
  /** Costo unitario tal como se registró (con o sin ITBIS según `priceIncludesTax`). */
  unitCost: Cents;
  priceIncludesTax: boolean;
  tax: TaxCode;
  gross: Cents;
  discount: Cents;
  /** Base sin ITBIS, ITBIS y total de la línea (ya calculados por el motor). */
  base: Cents;
  taxAmount: Cents;
  total: Cents;
};

export type PurchaseEcfInput = {
  type: "E41" | "E43";
  encf: string;
  /** Vencimiento de la secuencia, «AAAA-MM-DD» (obligatorio en los dos tipos). */
  sequenceExpiry: string;
  /** Fecha del comprobante. */
  issuedAt: Date;
  seller: EcfSeller;
  /** Proveedor informal (solo E41): va en el área Comprador. */
  supplier?: { docType: DocumentType | null; docNumber: string | null; name: string | null } | null;
  lines: PurchaseEcfLine[];
  totals: { base18: Cents; tax18: Cents; base16: Cents; tax16: Cents; base0: Cents; baseExempt: Cents; totalTax: Cents; total: Cents };
  /** Retenciones que hace la empresa al proveedor (E41). */
  itbisWithheld: Cents;
  isrWithheld: Cents;
  paymentMethod: EcfPaymentMethod;
};

const amount = (v: Cents) => formatAmount(v);
const has = (v: Cents) => v !== 0n;

/** Reparte un monto entre las líneas en proporción a `weight`; el redondeo va a la última con peso. */
function spread(total: Cents, weights: Cents[]): Cents[] {
  const sum = weights.reduce((a, b) => a + b, 0n);
  if (total === 0n || sum === 0n) return weights.map(() => 0n);
  const out = weights.map((w) => (total * w) / sum);
  const last = weights.map((w, i) => (w > 0n ? i : -1)).filter((i) => i >= 0).at(-1)!;
  out[last]! += total - out.reduce((a, b) => a + b, 0n);
  return out;
}

/** Arma el XML (sin firmar) de un E41 o E43. Lanza `EcfError` si falta algo que exige el XSD. */
export function buildPurchaseEcf(input: PurchaseEcfInput): string {
  if (input.lines.length === 0) throw new EcfError("El comprobante no tiene líneas");
  const rnc = normalizeDocument(input.seller.rnc.length === 11 ? "CEDULA" : "RNC", input.seller.rnc);
  if (!rnc.ok) throw new EcfError(`RNC del emisor: ${rnc.error}`);
  const e41 = input.type === "E41";
  const t = input.totals;
  const phones = (input.seller.phones ?? []).slice(0, 3);
  const gross = input.lines.some((l) => l.priceIncludesTax);
  const taxable = t.base18 + t.base16 + t.base0;

  let comprador: FieldObject | undefined;
  if (e41) {
    const s = input.supplier;
    if (!s?.docType || !s.docNumber || s.docType === "PASAPORTE") throw new EcfError("El comprobante de compras exige el RNC o la cédula del proveedor");
    const doc = normalizeDocument(s.docType, s.docNumber);
    if (!doc.ok) throw new EcfError(`Proveedor: ${doc.error}`);
    if (!s.name?.trim()) throw new EcfError("El comprobante de compras exige el nombre del proveedor");
    comprador = { RNCComprador: doc.value, RazonSocialComprador: clean(s.name, 150) };
  }

  // E41: las retenciones van por línea (área Retención obligatoria). ITBIS en proporción al ITBIS de cada línea; ISR en
  // proporción a su base. Con ISR retenido las líneas se declaran servicios (la retención de renta es sobre servicios).
  const itbisRet = spread(input.itbisWithheld, input.lines.map((l) => l.taxAmount));
  const isrRet = spread(input.isrWithheld, input.lines.map((l) => l.base));
  const service = e41 && input.isrWithheld > 0n;

  const items = input.lines.map((l, i) => ({
    NumeroLinea: i + 1,
    // E43 (gastos menores): todo se declara exento (Formato e-CF, nota 50).
    IndicadorFacturacion: e41 ? BILLING_INDICATOR[l.tax] : BILLING_INDICATOR.EXENTO,
    Retencion: e41
      ? {
          IndicadorAgenteRetencionoPercepcion: 1,
          MontoITBISRetenido: has(itbisRet[i]!) ? amount(itbisRet[i]!) : null,
          MontoISRRetenido: has(isrRet[i]!) ? amount(isrRet[i]!) : null,
        }
      : null,
    NombreItem: clean(l.name, 80),
    IndicadorBienoServicio: service ? 2 : 1,
    CantidadItem: formatQuantity(l.quantity),
    UnidadMedida: unitCode(l.unit),
    PrecioUnitarioItem: formatUnitPrice(l.unitCost),
    DescuentoMonto: has(l.discount) ? amount(l.discount) : null,
    TablaSubDescuento: has(l.discount) ? { SubDescuento: { TipoSubDescuento: "$", MontoSubDescuento: amount(l.discount) } } : null,
    // E41: precio × cantidad − descuento (con o sin ITBIS según IndicadorMontoGravado). E43: el total de la línea.
    MontoItem: amount(e41 ? l.gross - l.discount : l.total),
  }));

  const totales: FieldObject = e41
    ? {
        MontoGravadoTotal: has(taxable) || t.totalTax > 0n ? amount(taxable) : null,
        MontoGravadoI1: has(t.base18) ? amount(t.base18) : null,
        MontoGravadoI2: has(t.base16) ? amount(t.base16) : null,
        MontoGravadoI3: has(t.base0) ? amount(t.base0) : null,
        MontoExento: has(t.baseExempt) ? amount(t.baseExempt) : null,
        ITBIS1: has(t.base18) ? "18" : null,
        ITBIS2: has(t.base16) ? "16" : null,
        ITBIS3: has(t.base0) ? "0" : null,
        TotalITBIS: has(taxable) ? amount(t.totalTax) : null,
        TotalITBIS1: has(t.base18) ? amount(t.tax18) : null,
        TotalITBIS2: has(t.base16) ? amount(t.tax16) : null,
        TotalITBIS3: has(t.base0) ? "0.00" : null,
        MontoTotal: amount(t.total),
        TotalITBISRetenido: has(input.itbisWithheld) ? amount(input.itbisWithheld) : null,
        TotalISRRetencion: has(input.isrWithheld) ? amount(input.isrWithheld) : null,
      }
    : { MontoExento: amount(t.total), MontoTotal: amount(t.total) };

  const fields: FieldObject = {
    ECF: {
      Encabezado: {
        Version: "1.0",
        IdDoc: {
          TipoeCF: input.type.slice(1),
          eNCF: input.encf,
          FechaVencimientoSecuencia: formatDateOnly(input.sequenceExpiry),
          IndicadorMontoGravado: e41 && has(taxable) ? (gross ? 1 : 0) : null,
          TipoPago: e41 ? (input.paymentMethod === "CREDIT" ? 2 : 1) : null,
          TablaFormasPago: e41 ? { FormaDePago: { FormaPago: PAYMENT_CODES[input.paymentMethod], MontoPago: amount(t.total) } } : null,
        },
        Emisor: {
          RNCEmisor: rnc.value,
          RazonSocialEmisor: clean(input.seller.legalName, 150),
          NombreComercial: input.seller.tradeName ? clean(input.seller.tradeName, 150) : null,
          DireccionEmisor: clean(input.seller.address, 100),
          Municipio: input.seller.municipalityCode ?? null,
          Provincia: input.seller.provinceCode ?? null,
          TablaTelefonoEmisor: phones.length ? { TelefonoEmisor: phones } : null,
          FechaEmision: formatDate(input.issuedAt),
        },
        Comprador: comprador ?? null,
        Totales: totales,
      },
      DetallesItems: { Item: items },
    },
  };
  return buildEcfFromFields(fields);
}
