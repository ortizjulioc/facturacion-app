import { describe, expect, it } from "vitest";
import { parseRncLine } from "../scripts/import-rnc";

describe("padrón de RNC de la DGII", () => {
  it("lee el RNC o la cédula, la razón social, el nombre comercial y el estado", () => {
    expect(parseRncLine("101001577|EMPRESA DE PRUEBA  SRL|LA ESQUINA|SERVICIOS|||||01/01/2010|ACTIVO|NORMAL")).toEqual({
      rnc: "101001577",
      name: "EMPRESA DE PRUEBA SRL",
      tradeName: "LA ESQUINA",
      status: "ACTIVO",
    });
    expect(parseRncLine("001-1234567-8|JUAN PÉREZ|||||||05/05/2015|Suspendido|RST")).toMatchObject({ rnc: "00112345678", tradeName: null, status: "SUSPENDIDO" });
    expect(parseRncLine("NO-ES-RNC|x")).toBeNull();
    expect(parseRncLine("101001577|")).toBeNull();
  });
});
