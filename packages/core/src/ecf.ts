import type { Cents } from "./money";
import type { DocumentType } from "./document";

/** Tipos de comprobante electrónico que el sistema emite hoy (el resto llega en fases posteriores). */
export const ECF_TYPES = ["E31", "E32", "E33", "E34"] as const;
export type EcfType = (typeof ECF_TYPES)[number];

export const ECF_LABELS: Record<EcfType, string> = {
  E31: "Factura de crédito fiscal",
  E32: "Factura de consumo",
  E33: "Nota de débito",
  E34: "Nota de crédito",
};

/**
 * Comprobantes que emite la empresa por COMPRAS (no son ventas): E41 comprobante de compras
 * (a proveedores informales) y E43 gastos menores. Comparten la numeración e-NCF con los de venta.
 */
export const PURCHASE_ECF_TYPES = ["E41", "E43"] as const;
export type PurchaseEcfType = (typeof PURCHASE_ECF_TYPES)[number];

/** Todos los tipos que tienen secuencia de e-NCF. */
export const ALL_ECF_TYPES = [...ECF_TYPES, ...PURCHASE_ECF_TYPES] as const;
export type AnyEcfType = (typeof ALL_ECF_TYPES)[number];

export const ALL_ECF_LABELS: Record<AnyEcfType, string> = {
  ...ECF_LABELS,
  E41: "Comprobante de compras",
  E43: "Gastos menores",
};

/** Las notas de débito y crédito modifican un comprobante ya emitido. */
export const isModifier = (type: EcfType) => type === "E33" || type === "E34";

/** Código de modificación del e-CF (campo CodigoModificacion de las notas). */
export const MODIFICATION_CODES = {
  1: "Anula el comprobante modificado",
  2: "Corrige el texto del comprobante modificado",
  3: "Corrige los montos del comprobante modificado",
  4: "Reemplaza un comprobante emitido en contingencia",
  5: "Referencia a una factura de consumo electrónica",
} as const;
export type ModificationCode = keyof typeof MODIFICATION_CODES;
/**
 * Códigos que admite una nota de débito o crédito (E33/E34): 1 a 3. El 4 es para el e-CF que reemplaza un comprobante
 * de contingencia y el 5 para un E31 que referencia un E32; no aplican a notas (Formato e-CF, notas 80 y 81).
 */
export const NOTE_MODIFICATION_CODES = [1, 2, 3] as const satisfies readonly ModificationCode[];
/** Código 2: la nota solo corrige texto y va con montos en cero. */
export const TEXT_CORRECTION_CODE = 2;
/** Código 4: el e-CF (31 o 32) reemplaza un comprobante en papel serie B emitido en contingencia. */
export const CONTINGENCY_REPLACEMENT_CODE = 4;

/**
 * NCF en papel (no electrónico): serie B (B + tipo de 2 dígitos + 8 de secuencia, p. ej. B0100000001) o el formato
 * anterior A/P de 19 caracteres. Se normaliza a mayúsculas y sin espacios/guiones; null si no tiene ese formato.
 */
export function normalizePaperNcf(raw: string): string | null {
  const v = raw.replace(/[\s-]/g, "").toUpperCase();
  return /^B\d{10}$/.test(v) || /^[AP]\d{18}$/.test(v) ? v : null;
}

/** NCF serie B de crédito fiscal (B01) o consumo (B02): los únicos que un E31/E32 reemplaza tras una contingencia. */
export const contingencyTypeOf = (ncf: string): "E31" | "E32" | null => (ncf.startsWith("B01") ? "E31" : ncf.startsWith("B02") ? "E32" : null);
export const isModificationCode = (v: unknown): v is ModificationCode =>
  typeof v === "number" && v in MODIFICATION_CODES;

/**
 * A partir de RD$250,000.00 una factura de consumo debe identificar al comprador
 * (Norma General 10-2018 de la DGII). En centavos.
 */
export const CONSUMER_ID_THRESHOLD: Cents = 25_000_000n;

const MAX_SEQUENCE = 9_999_999_999n;

/**
 * e-NCF = "E" + tipo (2 dígitos) + secuencia (10 dígitos): E310000000001 (13 caracteres).
 */
export function formatEncf(type: AnyEcfType, sequence: bigint): string {
  if (sequence < 1n || sequence > MAX_SEQUENCE) {
    throw new Error("La secuencia del e-NCF debe estar entre 1 y 9,999,999,999");
  }
  return `E${type.slice(1)}${sequence.toString().padStart(10, "0")}`;
}

export function parseEncf(encf: string): { type: AnyEcfType; sequence: bigint } | null {
  const m = /^E(31|32|33|34|41|43)(\d{10})$/.exec(encf);
  if (!m) return null;
  const sequence = BigInt(m[2]!);
  if (sequence < 1n) return null;
  return { type: `E${m[1]}` as AnyEcfType, sequence };
}

/** Serie de numeración: E = comprobante electrónico (e-CF) y B = NCF tradicional en papel. */
export const NCF_SERIES = ["E", "B"] as const;
export type NcfSeries = (typeof NCF_SERIES)[number];

/** Código del NCF serie B equivalente a cada tipo electrónico (B01 crédito fiscal, B02 consumo, B03/B04 notas, B11 compras, B13 gastos menores). */
export const B_SERIES_CODE: Record<AnyEcfType, string> = { E31: "01", E32: "02", E33: "03", E34: "04", E41: "11", E43: "13" };

/** Mayor secuencia de un NCF serie B (8 dígitos). */
export const MAX_B_SEQUENCE = 99_999_999n;

/** NCF serie B = "B" + tipo (2 dígitos) + secuencia (8 dígitos): B0200000001 (11 caracteres). */
export function formatBNcf(type: AnyEcfType, sequence: bigint): string {
  if (sequence < 1n || sequence > MAX_B_SEQUENCE) {
    throw new Error("La secuencia del NCF serie B debe estar entre 1 y 99,999,999");
  }
  return `B${B_SERIES_CODE[type]}${sequence.toString().padStart(8, "0")}`;
}

/** Número de comprobante de la serie indicada: e-NCF (E…) o NCF en papel (B…). */
export const formatNcf = (series: NcfSeries, type: AnyEcfType, sequence: bigint) =>
  series === "B" ? formatBNcf(type, sequence) : formatEncf(type, sequence);

const B_TYPE_BY_CODE = Object.fromEntries(Object.entries(B_SERIES_CODE).map(([t, code]) => [code, t])) as Record<string, AnyEcfType>;

/** Lee un e-NCF o un NCF serie B de los tipos que el sistema emite; null si no tiene ese formato. */
export function parseNcf(ncf: string): { series: NcfSeries; type: AnyEcfType; sequence: bigint } | null {
  const e = parseEncf(ncf);
  if (e) return { series: "E", ...e };
  const m = /^B(\d{2})(\d{8})$/.exec(ncf);
  const type = m ? B_TYPE_BY_CODE[m[1]!] : undefined;
  if (!m || !type) return null;
  const sequence = BigInt(m[2]!);
  return sequence < 1n ? null : { series: "B", type, sequence };
}

/** Serie de un número ya asignado (los NCF en papel empiezan por B). */
export const seriesOf = (ncf: string | null | undefined): NcfSeries => (ncf?.startsWith("B") ? "B" : "E");

/** Código corto del tipo según la serie: E32 ↔ B02. */
export const typeCode = (type: AnyEcfType, series: NcfSeries) => (series === "B" ? `B${B_SERIES_CODE[type]}` : type);

export type BuyerInput = {
  docType: DocumentType | null;
  docNumber: string | null;
  /** Razón social o nombre: obligatorio cuando el comprador debe identificarse. */
  name?: string | null;
};

/** El documento sirve como RNCComprador del e-CF: RNC (persona jurídica) o cédula (persona física, 11 dígitos). */
export const isTaxpayerDocument = (docType: DocumentType | null) => docType === "RNC" || docType === "CEDULA";

/**
 * Reglas sobre el comprador al emitir. Devuelve una lista de mensajes (vacía = válido).
 *  - E31 (crédito fiscal): comprador con RNC o cédula (RNCComprador admite 9 u 11 dígitos) y su razón social.
 *  - E32 (consumo) de RD$250,000 o más: comprador identificado y con nombre.
 *  - Notas (E33/E34): el comprador se hereda del comprobante modificado, no se valida aquí.
 * `name` se valida solo si quien llama lo pasa (`undefined` = no aplica a ese flujo).
 */
export function buyerErrors(type: EcfType, total: Cents, buyer: BuyerInput): string[] {
  const identified = Boolean(buyer.docType && buyer.docNumber);
  const missingName = buyer.name !== undefined && !buyer.name?.trim();
  if (type === "E31") {
    if (!(isTaxpayerDocument(buyer.docType) && buyer.docNumber)) {
      return ["La factura de crédito fiscal requiere un cliente con RNC o cédula"];
    }
    if (missingName) return ["La factura de crédito fiscal requiere el nombre o razón social del cliente"];
  }
  if (type === "E32" && total >= CONSUMER_ID_THRESHOLD) {
    if (!identified) return ["Las facturas de consumo desde RD$250,000.00 requieren identificar al comprador"];
    if (missingName) return ["Las facturas de consumo desde RD$250,000.00 requieren el nombre del comprador"];
  }
  return [];
}

/** Monto que aún se puede acreditar sobre un comprobante, dadas las notas de crédito ya emitidas. */
export function remainingCredit(originalTotal: Cents, alreadyCredited: Cents): Cents {
  const left = originalTotal - alreadyCredited;
  return left > 0n ? left : 0n;
}
