import { describe, expect, it } from "vitest";
import { toCents, toMilli } from "@facturacion/core";
import { buildPurchaseEcf, loadCertificate, signEcf, verifyEcfSignature, type PurchaseEcfInput } from "./index";
import { SELLER, testP12 } from "./helpers.test-util";
import { xsdErrors } from "./xsd.test-util";

const { p12, password } = testP12({ serialNumber: SELLER.rnc });
const cert = loadCertificate(p12, password);
const AT = new Date("2026-03-10T16:00:00Z");

const c = toCents;
const base: PurchaseEcfInput = {
  type: "E41",
  encf: "E410000000001",
  sequenceExpiry: "2027-12-31",
  issuedAt: AT,
  seller: SELLER,
  supplier: { docType: "CEDULA", docNumber: "001-1234567-8", name: "Pedro Mecánico" },
  lines: [
    { name: "Reparación de motor", unit: "UND", quantity: toMilli("2"), unitCost: c("1000.00"), priceIncludesTax: false, tax: "ITBIS18", gross: c("2000.00"), discount: 0n, base: c("2000.00"), taxAmount: c("360.00"), total: c("2360.00") },
    { name: "Piezas usadas", quantity: toMilli("1"), unitCost: c("500.00"), priceIncludesTax: false, tax: "EXENTO", gross: c("500.00"), discount: 0n, base: c("500.00"), taxAmount: 0n, total: c("500.00") },
  ],
  totals: { base18: c("2000.00"), tax18: c("360.00"), base16: 0n, tax16: 0n, base0: 0n, baseExempt: c("500.00"), totalTax: c("360.00"), total: c("2860.00") },
  itbisWithheld: c("360.00"),
  isrWithheld: c("250.00"),
  paymentMethod: "CASH",
};
const value = (xml: string, tag: string) => new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml)?.[1];

describe("comprobantes que emite la empresa al comprar (E41 y E43)", () => {
  it("E41: el proveedor informal como comprador, retenciones por línea y totales, y pasa su XSD", async () => {
    const xml = buildPurchaseEcf(base);
    expect(xml).toContain("<Comprador><RNCComprador>00112345678</RNCComprador><RazonSocialComprador>Pedro Mecánico</RazonSocialComprador></Comprador>");
    expect(value(xml, "FechaVencimientoSecuencia")).toBe("31-12-2027");
    expect(xml).not.toContain("TipoIngresos");
    // Retenciones repartidas: ITBIS según el ITBIS de cada línea; ISR según la base. Con ISR, son servicios.
    expect(xml).toContain("<Retencion><IndicadorAgenteRetencionoPercepcion>1</IndicadorAgenteRetencionoPercepcion><MontoITBISRetenido>360.00</MontoITBISRetenido><MontoISRRetenido>200.00</MontoISRRetenido></Retencion>");
    expect(xml).toContain("<Retencion><IndicadorAgenteRetencionoPercepcion>1</IndicadorAgenteRetencionoPercepcion><MontoISRRetenido>50.00</MontoISRRetenido></Retencion>");
    expect(xml.match(/<IndicadorBienoServicio>2<\/IndicadorBienoServicio>/g)).toHaveLength(2);
    expect(value(xml, "TotalITBISRetenido")).toBe("360.00");
    expect(value(xml, "TotalISRRetencion")).toBe("250.00");
    expect(value(xml, "MontoTotal")).toBe("2860.00");
    const signed = signEcf(xml, cert, AT);
    expect(verifyEcfSignature(signed.xml)).toBe(true);
    expect(await xsdErrors(signed.xml, "ECF-41")).toEqual([]);
  });

  it("E41 sin retenciones y a crédito, con precios que incluyen ITBIS, también pasa el XSD", async () => {
    const xml = buildPurchaseEcf({
      ...base,
      paymentMethod: "CREDIT",
      itbisWithheld: 0n,
      isrWithheld: 0n,
      lines: [{ ...base.lines[0]!, unitCost: c("1180.00"), priceIncludesTax: true, gross: c("2360.00") }, base.lines[1]!],
    });
    expect(value(xml, "TipoPago")).toBe("2");
    expect(value(xml, "IndicadorMontoGravado")).toBe("1");
    expect(xml).not.toContain("MontoITBISRetenido");
    expect(await xsdErrors(signEcf(xml, cert, AT).xml, "ECF-41")).toEqual([]);
  });

  it("E43 (gasto menor): sin comprador ni ITBIS, todo exento, y pasa su XSD", async () => {
    const xml = buildPurchaseEcf({ ...base, type: "E43", encf: "E430000000001", supplier: null, itbisWithheld: 0n, isrWithheld: 0n });
    expect(xml).not.toContain("Comprador");
    expect(xml).not.toContain("ITBIS");
    expect(xml).not.toContain("Retencion");
    expect(xml.match(/<IndicadorFacturacion>4<\/IndicadorFacturacion>/g)).toHaveLength(2);
    expect(xml).toContain("<Totales><MontoExento>2860.00</MontoExento><MontoTotal>2860.00</MontoTotal></Totales>");
    expect(await xsdErrors(signEcf(xml, cert, AT).xml, "ECF-43")).toEqual([]);
  });

  it("el E41 exige la cédula o el RNC y el nombre del proveedor", () => {
    expect(() => buildPurchaseEcf({ ...base, supplier: null })).toThrow(/RNC o la cédula/);
    expect(() => buildPurchaseEcf({ ...base, supplier: { docType: "CEDULA", docNumber: "00112345678", name: " " } })).toThrow(/nombre/);
  });
});
