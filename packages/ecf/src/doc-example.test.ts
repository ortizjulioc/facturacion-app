import { expect, it } from "vitest";
import { buildEcfFromFields, loadCertificate, signEcf } from "./index";
import { testP12 } from "./helpers.test-util";
import { xsdErrors } from "./xsd.test-util";

it("el ejemplo mínimo de docs/API-ECF.md pasa el XSD", async () => {
  const campos = {
    Encabezado: {
      Version: "1.0",
      IdDoc: { TipoeCF: "32", eNCF: "E320000000001", TipoIngresos: "01", TipoPago: "1", TablaFormasPago: { FormaDePago: [{ FormaPago: "1", MontoPago: "236.00" }] } },
      Emisor: { RNCEmisor: "101001577", RazonSocialEmisor: "Mi Empresa SRL", DireccionEmisor: "Calle 1, Santo Domingo", FechaEmision: "15-11-2026" },
      Totales: { MontoGravadoTotal: "200.00", MontoGravadoI1: "200.00", ITBIS1: "18", TotalITBIS: "36.00", TotalITBIS1: "36.00", MontoTotal: "236.00" },
    },
    DetallesItems: { Item: [{ NumeroLinea: "1", IndicadorFacturacion: "1", NombreItem: "Producto", IndicadorBienoServicio: "1", CantidadItem: "2", UnidadMedida: "43", PrecioUnitarioItem: "100.00", MontoItem: "200.00" }] },
  };
  const { p12, password } = testP12();
  const signed = signEcf(buildEcfFromFields(campos), loadCertificate(p12, password));
  expect(await xsdErrors(signed.xml, "ECF-32")).toEqual([]);
});
