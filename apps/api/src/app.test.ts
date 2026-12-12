import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createPrisma, withTenant } from "@facturacion/db";
import { toCents, verifyPin } from "@facturacion/core";
import { buildAcecf, buildArecf, buildEcf, fieldsFromXml, type FieldObject, loadCertificate, securityCodeOf, signEcf, signReply, signXml, verifyEcfSignature, type EcfCertificate } from "@facturacion/ecf";
import { SELLER as SELLER_ECF, sample as sampleEcf, testP12 } from "@facturacion/ecf/testing";
import setE47Json from "../../../packages/ecf/src/fixtures/set-prueba-e47.json";

const setE47 = setE47Json as FieldObject & { Encabezado: FieldObject };
import { PosEngine, type FetchLike } from "@facturacion/pos-engine";
import { createApp } from "./app";
import { createAuth } from "./auth";
import { loadEnv } from "./env";
import { createLogger } from "./logger";
import { initInstance, readInstanceInput } from "./lib/instance-init";
import { MAX_SEND_ATTEMPTS, processDue } from "./lib/fiscal";
import { processApprovals } from "./lib/receiver";
import { processDeliveries } from "./lib/delivery";
import { processApiEvents, signEvent } from "./lib/api-events";
import { processAppointmentNotices } from "./lib/appointments";
import { NoticeError, type Notifier } from "./lib/notify";
import { exchangeSeed, issueSeed, SeedStore, verifyToken } from "./lib/receiver-auth";
import { open } from "./lib/secrets";

const hasDb = Boolean(process.env.DATABASE_URL && process.env.BETTER_AUTH_SECRET);

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Flujo completo contra Postgres real: registro → empresa → catálogo → aislamiento → roles. */
describe.skipIf(!hasDb)("API de punta a punta", () => {
  // Los servicios públicos /fe llevan límite de uso: aquí es holgado para no estorbar a las demás pruebas (el límite se prueba aparte).
  const env = loadEnv({
    ...process.env,
    NODE_ENV: "test",
    LOG_LEVEL: "error",
    // Las pruebas crean empresas con el registro público (el modo instancia se prueba aparte).
    PUBLIC_SIGNUP: "true",
    FE_RATE_LIMIT_PER_MINUTE: "100000",
    FE_RATE_LIMIT_PER_RNC_PER_MINUTE: "100000",
    FE_AUTH_RATE_LIMIT_PER_MINUTE: "100000",
  });
  const prisma = createPrisma({ connectionString: env.DATABASE_URL, max: 3 });

  /** Una DGII de mentira: autentica, recibe e-CF (guarda lo recibido) y responde consultas según lo que cada prueba prepare. */
  /** Certificado del comprador electrónico de mentira (firma sus acuses de recibo). */
  const buyerCert = loadCertificate(...(Object.values(testP12()) as [Uint8Array, string]));
  const dgii = {
    received: [] as { name: string; xml: string; auth: string | null }[],
    /** Resúmenes de factura de consumo (RFCE) recibidos, y las consultas que se hicieron por ellos. */
    summaries: [] as { name: string; xml: string }[],
    summaryQueries: [] as { rnc: string | null; encf: string | null; code: string | null }[],
    summaryFails: [] as (() => Response)[],
    /** Directorio de la DGII (RNC → servicios) y las aprobaciones comerciales entregadas al emisor y a la DGII. */
    directory: new Map<string, Json>(),
    peerApprovals: [] as { url: string; name: string; xml: string }[],
    dgiiApprovals: [] as { name: string; xml: string }[],
    peerFails: [] as (() => Response)[],
    /** e-CF que recibió el comprador electrónico (comprador.example) y cómo contesta su acuse (null = recibido). */
    buyerReceived: [] as { url: string; name: string; xml: string }[],
    buyerReason: null as null | 1 | 2 | 3 | 4,
    buyerFails: [] as (() => Response)[],
    /** Avisos (webhooks) que recibió el sistema del cliente (erp.example). */
    webhooks: [] as { body: string; signature: string | null; event: string | null }[],
    dgiiApprovalFails: [] as (() => Response)[],
    /** Anulaciones de rangos de e-NCF recibidas, y cómo contestar la próxima (por omisión: anulado). */
    annulments: [] as { name: string; xml: string }[],
    annulFails: [] as (() => Response)[],
    onAnnul: null as null | (() => Promise<void>),
    summaryHandlers: new Map<string, Json | (() => Json)>(),
    /** Respuestas que se dan, una por envío, en vez de aceptar el e-CF. */
    receptionFails: [] as (() => Response)[],
    handlers: new Map<string, Json | (() => Json)>(),
    encfOf: new Map<string, string>(),
    n: 0,
    tokens: 0,
    reset() {
      this.received = [];
      this.summaries = [];
      this.summaryQueries = [];
      this.summaryFails = [];
      this.directory = new Map();
      this.peerApprovals = [];
      this.dgiiApprovals = [];
      this.peerFails = [];
      this.buyerReceived = [];
      this.buyerReason = null;
      this.buyerFails = [];
      this.webhooks = [];
      this.dgiiApprovalFails = [];
      this.annulments = [];
      this.annulFails = [];
      this.onAnnul = null;
      this.summaryHandlers = new Map();
      this.receptionFails = [];
      this.handlers = new Map();
      this.encfOf = new Map();
    },
    /** Lo que responde la consulta de resultado de ese e-NCF (por omisión: aceptado). */
    resultOf(encf: string, answer: Json | (() => Json)) {
      this.handlers.set(encf, answer);
    },
    /** Lo que responde el resumen de ese e-NCF (por omisión: aceptado). */
    summaryOf(encf: string, answer: Json | (() => Json)) {
      this.summaryHandlers.set(encf, answer);
    },
    fetch: async (input: string, init?: RequestInit): Promise<Response> => {
      const url = new URL(input);
      const method = init?.method ?? "GET";
      const auth = new Headers(init?.headers).get("authorization");
      // El sistema de un cliente de la API de emisión: recibe los avisos (webhooks).
      if (url.host === "erp.example") {
        const h = new Headers(init?.headers);
        dgii.webhooks.push({ body: String(init?.body), signature: h.get("x-firma"), event: h.get("x-evento") });
        return new Response("", { status: 204 });
      }
      // El servicio de recepción de un comprador que también es contribuyente electrónico: responde su acuse firmado.
      if (url.host === "comprador.example") {
        const fail = dgii.buyerFails.shift();
        if (fail) return fail();
        const file = (init!.body as FormData).get("xml") as File;
        const xml = await file.text();
        dgii.buyerReceived.push({ url: url.host + url.pathname, name: file.name, xml });
        const encf = /<eNCF>([^<]+)<\/eNCF>/.exec(xml)?.[1] ?? "";
        const at = new Date();
        const ack = buildArecf({ sellerRnc: "101001577", buyerRnc: "131246796", encf, reason: dgii.buyerReason, at });
        return new Response(signReply(ack, buyerCert, "ARECF", at), { headers: { "content-type": "application/xml" } });
      }
      // El servicio de aprobación comercial de otro contribuyente (el emisor de un e-CF que recibimos).
      if (url.host === "prov.example") {
        const fail = dgii.peerFails.shift();
        if (fail) return fail();
        const file = (init!.body as FormData).get("xml") as File;
        dgii.peerApprovals.push({ url: url.host + url.pathname, name: file.name, xml: await file.text() });
        return new Response("", { status: 200 });
      }
      if (method === "POST" && url.pathname.endsWith("/anulacionrangos/api/operaciones/anularrango")) {
        await dgii.onAnnul?.();
        const fail = dgii.annulFails.shift();
        if (fail) return fail();
        const file = (init!.body as FormData).get("xml") as File;
        dgii.annulments.push({ name: file.name, xml: await file.text() });
        return Response.json({ rnc: "x", codigo: "1", nombre: "Anulación", mensajes: ["Las secuencias fueron anuladas correctamente."] });
      }
      if (url.pathname.endsWith("/consultadirectorio/api/consultas/obtenerdirectorioporrnc")) {
        const row = dgii.directory.get(url.searchParams.get("RNC")!);
        return Response.json(row ? [row] : []);
      }
      if (method === "POST" && url.pathname.endsWith("/aprobacioncomercial/api/aprobacioncomercial")) {
        const fail = dgii.dgiiApprovalFails.shift();
        if (fail) return fail();
        const file = (init!.body as FormData).get("xml") as File;
        dgii.dgiiApprovals.push({ name: file.name, xml: await file.text() });
        return Response.json({ mensaje: ["Aprobación comercial recibida"], estado: "Aprobación comercial aprobada", codigo: "1" });
      }
      if (url.pathname.endsWith("/autenticacion/api/autenticacion/semilla")) {
        return new Response('<?xml version="1.0"?><SemillaModel><valor>semilla-de-prueba</valor><fecha>2026-10-22T08:00:00-04:00</fecha></SemillaModel>');
      }
      if (url.pathname.endsWith("/autenticacion/api/autenticacion/validarsemilla")) {
        const xml = await ((init!.body as FormData).get("xml") as File).text();
        if (!verifyEcfSignature(xml)) return Response.json({ mensaje: "Firma de la semilla inválida" }, { status: 400 });
        return Response.json({ token: `tok-${++dgii.tokens}`, expira: new Date(Date.now() + 3_600_000).toISOString() });
      }
      if (method === "POST" && url.pathname.endsWith("/recepcion/api/facturaselectronicas")) {
        const fail = dgii.receptionFails.shift();
        if (fail) return fail();
        const file = (init!.body as FormData).get("xml") as File;
        const xml = await file.text();
        dgii.received.push({ name: file.name, xml, auth });
        const trackId = `trk-${++dgii.n}`;
        dgii.encfOf.set(trackId, /<eNCF>([^<]+)<\/eNCF>/.exec(xml)?.[1] ?? "");
        return Response.json({ trackId, error: null, mensaje: null });
      }
      if (method === "POST" && url.pathname.endsWith("/recepcionfc/api/recepcion/ecf")) {
        const fail = dgii.summaryFails.shift();
        if (fail) return fail();
        const file = (init!.body as FormData).get("xml") as File;
        const xml = await file.text();
        dgii.summaries.push({ name: file.name, xml });
        const encf = /<eNCF>([^<]+)<\/eNCF>/.exec(xml)?.[1] ?? "";
        const custom = dgii.summaryHandlers.get(encf);
        const answer = typeof custom === "function" ? custom() : custom;
        return Response.json({ codigo: 1, estado: "Aceptado", mensajes: [], encf, secuenciaUtilizada: true, ...answer });
      }
      if (url.pathname.endsWith("/consultarfce/api/Consultas/Consulta")) {
        const q = url.searchParams;
        dgii.summaryQueries.push({ rnc: q.get("RNC_Emisor"), encf: q.get("ENCF"), code: q.get("Cod_Seguridad_eCF") });
        const custom = dgii.summaryHandlers.get(q.get("ENCF")!);
        // Como la DGII real: lo que nunca recibió no aparece (salvo que la prueba fije la respuesta).
        if (!custom && !dgii.summaries.some((x) => x.xml.includes(`<eNCF>${q.get("ENCF")}</eNCF>`))) {
          return Response.json({ codigo: "0", estado: "No encontrado", mensajes: [] });
        }
        const answer = typeof custom === "function" ? custom() : custom;
        return Response.json({ rnc: q.get("RNC_Emisor"), encf: q.get("ENCF"), codigo: "1", estado: "Aceptado", secuenciaUtilizada: true, mensajes: [], ...answer });
      }
      if (url.pathname.endsWith("/consultatrackids/api/trackids/consulta")) {
        const encf = url.searchParams.get("encf");
        return Response.json([...dgii.encfOf].filter(([, e]) => e === encf).map(([trackId]) => ({ trackId, estado: "Aceptado", fechaRecepcion: "22/10/2026 08:00:00" })));
      }
      if (url.pathname.endsWith("/consultaresultado/api/consultas/estado")) {
        const trackId = url.searchParams.get("trackid")!;
        const encf = dgii.encfOf.get(trackId);
        if (!encf) return Response.json({ trackId, codigo: 0, estado: "No encontrado", mensajes: [] });
        const custom = dgii.handlers.get(encf);
        const answer = typeof custom === "function" ? custom() : custom;
        return Response.json({ trackId, codigo: 1, estado: "Aceptado", rnc: "101001577", eNCF: encf, secuenciaUtilizada: true, fechaRecepcion: "22/10/2026 08:00:00", mensajes: [], ...answer });
      }
      return Response.json({ error: "ruta desconocida" }, { status: 404 });
    },
  };

  /** Correo y WhatsApp de mentira: anotan lo que se «envía» y fallan cuando una prueba lo prepara. */
  const outbox: { channel: "EMAIL" | "WHATSAPP"; to: string; text: string; subject?: string }[] = [];
  const noticeFails: { EMAIL: NoticeError[]; WHATSAPP: NoticeError[] } = { EMAIL: [], WHATSAPP: [] };
  const notifier: Notifier = {
    email: {
      configured: true,
      send: async (m) => {
        const fail = noticeFails.EMAIL.shift();
        if (fail) throw fail;
        outbox.push({ channel: "EMAIL", to: m.to, text: m.text, subject: m.subject });
      },
    },
    whatsapp: {
      configured: true,
      status: async () => ({ estado: "conectado", numero: "18090000000", qr: null }),
      send: async (phone, text) => {
        const fail = noticeFails.WHATSAPP.shift();
        if (fail) throw fail;
        outbox.push({ channel: "WHATSAPP", to: phone, text });
      },
    },
  };

  const app = createApp({
    env,
    prisma,
    auth: createAuth(prisma, env),
    logger: createLogger(env),
    fiscalFetch: dgii.fetch,
    notifier,
  });
  const origin = env.WEB_ORIGIN.split(",")[0]!;
  const tag = randomUUID().slice(0, 8);
  const createdOrgs: string[] = [];
  const createdUsers: string[] = [];

  afterAll(async () => {
    await prisma.organization.deleteMany({ where: { id: { in: createdOrgs } } });
    await prisma.user.deleteMany({ where: { id: { in: createdUsers } } });
    await prisma.$disconnect();
  });

  const call = (path: string, init: RequestInit & { cookie?: string } = {}) => {
    const { cookie, ...rest } = init;
    const headers = new Headers(rest.headers);
    headers.set("origin", origin);
    if (rest.body) headers.set("content-type", "application/json");
    if (cookie) headers.set("cookie", cookie);
    return app.request(path, { ...rest, headers });
  };
  const send = (method: string, path: string, body: unknown, cookie?: string) =>
    call(path, { method, body: JSON.stringify(body), cookie });
  const post = (path: string, body: unknown, cookie?: string) =>
    send("POST", path, body, cookie);
  const patch = (path: string, body: unknown, cookie?: string) =>
    send("PATCH", path, body, cookie);
  const get = (path: string, cookie?: string) => call(path, { cookie });
  const json = async (res: Response) => (await res.json()) as Json;

  const cookiesOf = (res: Response) =>
    res.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");

  async function signUp(label: string) {
    const res = await post("/api/auth/sign-up/email", {
      name: `Usuario ${label}`,
      email: `${label}-${tag}@example.com`,
      password: "una-clave-bien-larga-123",
    });
    expect(res.status).toBe(200);
    const cookie = cookiesOf(res);
    const { user } = await json(res);
    createdUsers.push(user.id);
    return { cookie, userId: user.id as string };
  }

  async function createCompany(label: string, cookie: string) {
    const org = await post(
      "/api/auth/organization/create",
      { name: `Empresa ${label}`, slug: `${label}-${tag}` },
      cookie,
    );
    expect(org.status).toBe(200);
    const orgId = (await json(org)).id as string;
    createdOrgs.push(orgId);
    return { orgId, cookie: await setActive(orgId, cookie) };
  }

  async function setActive(orgId: string, cookie: string) {
    const res = await post(
      "/api/auth/organization/set-active",
      { organizationId: orgId },
      cookie,
    );
    expect(res.status).toBe(200);
    const refreshed = cookiesOf(res);
    return refreshed || cookie;
  }

  /** Usuario con su empresa (rol owner) y cookie lista. */
  async function owner(label: string) {
    const u = await signUp(label);
    const c = await createCompany(label, u.cookie);
    return { ...u, ...c };
  }

  describe("infraestructura", () => {
    it("expone health y readiness", async () => {
      expect((await get("/health")).status).toBe(200);
      expect((await get("/ready")).status).toBe(200);
    });

    it("rechaza peticiones sin sesión", async () => {
      expect((await get("/v1/branches")).status).toBe(401);
      expect((await get("/v1/products")).status).toBe(401);
      expect((await get("/v1/me")).status).toBe(401);
    });

    it("responde 404 en JSON a rutas inexistentes", async () => {
      const { cookie } = await owner("nf");
      const res = await get("/v1/no-existe", cookie);
      expect(res.status).toBe(404);
      expect((await json(res)).error).toBeDefined();
    });
  });

  describe("sucursales y cajas", () => {
    it("crea, edita y aísla sucursales entre empresas", async () => {
      const a = await owner("sa");
      const b = await owner("sb");

      const created = await post(
        "/v1/branches",
        { name: "Tienda Centro", code: "CEN-1" },
        a.cookie,
      );
      expect(created.status).toBe(201);
      const branch = (await json(created)).data;

      expect(
        (await json(await get("/v1/branches", a.cookie))).data.map((x: Json) => x.code),
      ).toEqual(["CEN-1"]);
      expect((await json(await get("/v1/branches", b.cookie))).data).toEqual([]);

      // El mismo código sirve en otra empresa, pero no se repite dentro de la misma.
      expect(
        (await post("/v1/branches", { name: "Otra", code: "CEN-1" }, b.cookie)).status,
      ).toBe(201);
      expect(
        (await post("/v1/branches", { name: "Dup", code: "CEN-1" }, a.cookie)).status,
      ).toBe(409);

      const edited = await patch(
        `/v1/branches/${branch.id}`,
        { name: "Centro Plaza" },
        a.cookie,
      );
      expect((await json(edited)).data).toMatchObject({
        name: "Centro Plaza",
        code: "CEN-1",
      });

      // Otra empresa no puede editarla: para ella no existe.
      expect(
        (await patch(`/v1/branches/${branch.id}`, { name: "x1" }, b.cookie)).status,
      ).toBe(404);
    });

    it("valida la entrada con mensajes claros", async () => {
      const { cookie } = await owner("val");
      const res = await post("/v1/branches", { name: "x", code: "con espacios" }, cookie);
      expect(res.status).toBe(400);
      const body = await json(res);
      expect(typeof body.error).toBe("string");
      expect(body.issues.length).toBeGreaterThan(0);
    });

    it("las cajas solo se crean en sucursales propias", async () => {
      const a = await owner("ta");
      const b = await owner("tb");
      const branchA = (
        await json(await post("/v1/branches", { name: "Matriz", code: "M1" }, a.cookie))
      ).data;

      const ok = await post(
        "/v1/terminals",
        { branchId: branchA.id, name: "Caja 1", code: "C1" },
        a.cookie,
      );
      expect(ok.status).toBe(201);
      expect(
        (
          await post(
            "/v1/terminals",
            { branchId: branchA.id, name: "Caja 1", code: "C1" },
            a.cookie,
          )
        ).status,
      ).toBe(409);

      // La sucursal de A no existe para B (RLS).
      const cross = await post(
        "/v1/terminals",
        { branchId: branchA.id, name: "Caja X", code: "CX" },
        b.cookie,
      );
      expect(cross.status).toBe(422);
      expect((await json(await get("/v1/terminals", b.cookie))).data).toEqual([]);
    });
  });

  describe("productos y categorías", () => {
    it("crea productos con valores por defecto y devuelve el precio como texto", async () => {
      const { cookie } = await owner("p1");
      const res = await post(
        "/v1/products",
        { name: "Agua 500ml", price: "35.50", barcode: "7461234" },
        cookie,
      );
      expect(res.status).toBe(201);
      expect((await json(res)).data).toMatchObject({
        name: "Agua 500ml",
        price: "35.50",
        tax: "ITBIS18",
        priceIncludesTax: true,
        unit: "UND",
        allowsDecimals: false,
        active: true,
        sku: null,
      });
    });

    it("PATCH parcial no pisa los demás campos", async () => {
      const { cookie } = await owner("p2");
      const created = (
        await json(
          await post(
            "/v1/products",
            { name: "Arroz", price: "60", tax: "EXENTO", unit: "LB" },
            cookie,
          ),
        )
      ).data;
      const updated = (
        await json(await patch(`/v1/products/${created.id}`, { price: "65.25" }, cookie))
      ).data;
      expect(updated).toMatchObject({
        price: "65.25",
        tax: "EXENTO",
        unit: "LB",
        name: "Arroz",
      });
    });

    it("rechaza precios inválidos y códigos duplicados", async () => {
      const { cookie } = await owner("p3");
      expect(
        (await post("/v1/products", { name: "Malo", price: "12.345" }, cookie)).status,
      ).toBe(400);
      expect(
        (await post("/v1/products", { name: "Malo", price: "-5" }, cookie)).status,
      ).toBe(400);

      await post(
        "/v1/products",
        { name: "A", price: "1", sku: "SKU-1", barcode: "111111" },
        cookie,
      );
      expect(
        (await post("/v1/products", { name: "B", price: "1", sku: "SKU-1" }, cookie))
          .status,
      ).toBe(409);
      expect(
        (await post("/v1/products", { name: "C", price: "1", barcode: "111111" }, cookie))
          .status,
      ).toBe(409);
    });

    it("busca por texto, por categoría y por código de barras", async () => {
      const { cookie } = await owner("p4");
      const cat = (await json(await post("/v1/categories", { name: "Bebidas" }, cookie)))
        .data;
      await post(
        "/v1/products",
        { name: "Coca Cola 2L", price: "120", categoryId: cat.id, barcode: "0001" },
        cookie,
      );
      await post("/v1/products", { name: "Pan", price: "10", barcode: "0002" }, cookie);

      const byText = await json(await get("/v1/products?q=coca", cookie));
      expect(byText.total).toBe(1);
      expect(byText.data[0].name).toBe("Coca Cola 2L");

      const byCat = await json(await get(`/v1/products?categoryId=${cat.id}`, cookie));
      expect(byCat.data.map((p: Json) => p.name)).toEqual(["Coca Cola 2L"]);

      const scan = await get("/v1/products/by-barcode/0002", cookie);
      expect((await json(scan)).data.name).toBe("Pan");
      expect((await get("/v1/products/by-barcode/9999", cookie)).status).toBe(404);
    });

    it("pagina resultados", async () => {
      const { cookie } = await owner("p5");
      for (const n of ["a", "b", "c"])
        await post("/v1/products", { name: `Prod ${n}`, price: "1" }, cookie);
      const page2 = await json(await get("/v1/products?pageSize=2&page=2", cookie));
      expect(page2).toMatchObject({ total: 3, page: 2, pageSize: 2 });
      expect(page2.data).toHaveLength(1);
    });

    it("desactivar no borra: el producto deja de salir en la caja", async () => {
      const { cookie } = await owner("p6");
      const p = (
        await json(
          await post(
            "/v1/products",
            { name: "Viejo", price: "5", barcode: "0099" },
            cookie,
          ),
        )
      ).data;
      expect(
        (await call(`/v1/products/${p.id}`, { method: "DELETE", cookie })).status,
      ).toBe(204);
      expect((await get("/v1/products/by-barcode/0099", cookie)).status).toBe(404);
      expect((await json(await get(`/v1/products/${p.id}`, cookie))).data.active).toBe(
        false,
      );
      expect((await json(await get("/v1/products?active=true", cookie))).total).toBe(0);
    });

    it("aísla productos y categorías entre empresas", async () => {
      const a = await owner("p7a");
      const b = await owner("p7b");
      const cat = (
        await json(await post("/v1/categories", { name: "Privada" }, a.cookie))
      ).data;
      const prod = (
        await json(await post("/v1/products", { name: "Secreto", price: "9" }, a.cookie))
      ).data;

      expect((await get(`/v1/products/${prod.id}`, b.cookie)).status).toBe(404);
      expect(
        (await patch(`/v1/products/${prod.id}`, { price: "1" }, b.cookie)).status,
      ).toBe(404);
      expect(
        (await call(`/v1/products/${prod.id}`, { method: "DELETE", cookie: b.cookie }))
          .status,
      ).toBe(404);
      expect((await json(await get("/v1/products", b.cookie))).total).toBe(0);

      // No se puede asignar una categoría ajena.
      const steal = await post(
        "/v1/products",
        { name: "Robo", price: "1", categoryId: cat.id },
        b.cookie,
      );
      expect(steal.status).toBe(422);
    });

    it("borrar una categoría deja los productos sin categoría", async () => {
      const { cookie } = await owner("p8");
      const cat = (await json(await post("/v1/categories", { name: "Temporal" }, cookie)))
        .data;
      const p = (
        await json(
          await post(
            "/v1/products",
            { name: "X", price: "1", categoryId: cat.id },
            cookie,
          ),
        )
      ).data;
      expect(
        (await call(`/v1/categories/${cat.id}`, { method: "DELETE", cookie })).status,
      ).toBe(204);
      expect(
        (await json(await get(`/v1/products/${p.id}`, cookie))).data.categoryId,
      ).toBeNull();
    });
  });

  describe("clientes", () => {
    it("consulta el padrón de RNC de la DGII para completar el nombre", async () => {
      const b = await owner("rnc1");
      await prisma.rncRegistry.upsert({ where: { rnc: "131246796" }, create: { rnc: "131246796", name: "COMERCIO, SRL", status: "ACTIVO" }, update: {} });
      await prisma.rncRegistry.upsert({ where: { rnc: "00112345678" }, create: { rnc: "00112345678", name: "JUAN PEREZ", status: "SUSPENDIDO" }, update: {} });
      expect((await json(await get("/v1/rnc/1-31-24679-6", b.cookie))).data).toMatchObject({ rnc: "131246796", name: "COMERCIO, SRL", active: true });
      expect((await json(await get("/v1/rnc/001-1234567-8", b.cookie))).data).toMatchObject({ active: false, status: "SUSPENDIDO" });
      expect((await get("/v1/rnc/999999999", b.cookie)).status).toBe(404);
      expect((await get("/v1/rnc/123", b.cookie)).status).toBe(422);
    });

    it("normaliza el RNC y la cédula", async () => {
      const { cookie } = await owner("c1");
      const rnc = await post(
        "/v1/customers",
        { name: "Acme SRL", documentType: "RNC", documentNumber: "1-01-00157-7" },
        cookie,
      );
      expect(rnc.status).toBe(201);
      expect((await json(rnc)).data).toMatchObject({
        documentType: "RNC",
        documentNumber: "101001577",
      });

      const ced = await post(
        "/v1/customers",
        { name: "Juan", documentType: "CEDULA", documentNumber: "001-1234567-8" },
        cookie,
      );
      expect((await json(ced)).data.documentNumber).toBe("00112345678");
    });

    it("exige tipo y número juntos, y formato válido", async () => {
      const { cookie } = await owner("c2");
      expect(
        (await post("/v1/customers", { name: "A", documentType: "RNC" }, cookie)).status,
      ).toBe(422);
      expect(
        (await post("/v1/customers", { name: "A", documentNumber: "123" }, cookie))
          .status,
      ).toBe(422);
      expect(
        (
          await post(
            "/v1/customers",
            { name: "A", documentType: "RNC", documentNumber: "123" },
            cookie,
          )
        ).status,
      ).toBe(422);
      expect((await post("/v1/customers", { name: "Sin doc" }, cookie)).status).toBe(201);
      expect(
        (await post("/v1/customers", { name: "Mal correo", email: "nope" }, cookie))
          .status,
      ).toBe(400);
    });

    it("no repite documentos dentro de la empresa, pero sí entre empresas", async () => {
      const a = await owner("c3a");
      const b = await owner("c3b");
      const body = { name: "Cliente", documentType: "RNC", documentNumber: "131246796" };
      expect((await post("/v1/customers", body, a.cookie)).status).toBe(201);
      expect((await post("/v1/customers", body, a.cookie)).status).toBe(409);
      expect((await post("/v1/customers", body, b.cookie)).status).toBe(201);
    });

    it("busca por nombre o documento y edita sin tocar el documento", async () => {
      const { cookie } = await owner("c4");
      const c = (
        await json(
          await post(
            "/v1/customers",
            {
              name: "Ferretería Lopez",
              documentType: "RNC",
              documentNumber: "101234567",
            },
            cookie,
          ),
        )
      ).data;
      expect((await json(await get("/v1/customers?q=lopez", cookie))).total).toBe(1);
      expect((await json(await get("/v1/customers?q=1-01-23456", cookie))).total).toBe(1);

      const upd = await patch(`/v1/customers/${c.id}`, { phone: "809-555-0100" }, cookie);
      expect((await json(upd)).data).toMatchObject({
        phone: "809-555-0100",
        documentNumber: "101234567",
      });
    });

    it("aísla clientes entre empresas", async () => {
      const a = await owner("c5a");
      const b = await owner("c5b");
      const c = (await json(await post("/v1/customers", { name: "Privado" }, a.cookie)))
        .data;
      expect((await get(`/v1/customers/${c.id}`, b.cookie)).status).toBe(404);
      expect((await json(await get("/v1/customers", b.cookie))).total).toBe(0);
    });
  });

  describe("roles", () => {
    it("un miembro puede consultar y crear clientes, pero no modificar el catálogo", async () => {
      const boss = await owner("r1");
      const worker = await signUp("r1w");
      await prisma.member.create({
        data: {
          id: randomUUID(),
          organizationId: boss.orgId,
          userId: worker.userId,
          role: "member",
        },
      });
      const cookie = await setActive(boss.orgId, worker.cookie);

      await post("/v1/products", { name: "Visible", price: "5" }, boss.cookie);
      expect((await json(await get("/v1/products", cookie))).total).toBe(1);

      expect(
        (await post("/v1/products", { name: "Nuevo", price: "5" }, cookie)).status,
      ).toBe(403);
      expect(
        (await post("/v1/branches", { name: "Otra", code: "O1" }, cookie)).status,
      ).toBe(403);
      expect(
        (await post("/v1/customers", { name: "Cliente de caja" }, cookie)).status,
      ).toBe(201);
    });
  });

  describe("cálculo de totales", () => {
    it("lista los códigos de impuesto", async () => {
      const { cookie } = await owner("k1");
      const body = await json(await get("/v1/tax-codes", cookie));
      expect(body.data.map((t: Json) => t.code)).toEqual([
        "ITBIS18",
        "ITBIS16",
        "ITBIS0",
        "EXENTO",
      ]);
      expect(body.data[0].rateBps).toBe(1800);
    });

    it("calcula igual que el motor fiscal", async () => {
      const { cookie } = await owner("k2");
      const res = await post(
        "/v1/calculate",
        {
          propinaLegal: true,
          lines: [
            { unitPrice: "100.00", quantity: "1", tax: "ITBIS18" },
            { unitPrice: "50.00", quantity: "1", tax: "EXENTO" },
            { unitPrice: "99.99", quantity: "3", tax: "ITBIS18" },
          ],
        },
        cookie,
      );
      expect(res.status).toBe(200);
      const { data } = await json(res);
      expect(data).toMatchObject({
        subtotal: "449.97",
        totalTax: "71.99",
        propinaLegal: "45.00",
        total: "566.96",
      });
      expect(data.byTax.ITBIS18).toEqual({ base: "399.97", taxAmount: "71.99" });
    });

    it("rechaza líneas inválidas", async () => {
      const { cookie } = await owner("k3");
      const bad = await post(
        "/v1/calculate",
        { lines: [{ unitPrice: "1", quantity: "1.5555", tax: "ITBIS18" }] },
        cookie,
      );
      expect(bad.status).toBe(400);
      expect((await post("/v1/calculate", { lines: [] }, cookie)).status).toBe(400);
    });
  });

  // ───────────── Facturación ─────────────

  const profileBody = {
    rnc: "1-01-00157-7",
    legalName: "Empresa de Prueba SRL",
    address: "Calle Principal 1, Santo Domingo",
    environment: "TEST",
  };
  const seqBody = (
    ecfType: string,
    fromNumber: number,
    toNumber: number,
    extra: object = {},
  ) => ({
    ecfType,
    fromNumber,
    toNumber,
    expiresAt: "2099-12-31",
    ...extra,
  });

  /** Empresa con sucursal, un producto de RD$118.00 (ITBIS incluido) y, opcionalmente, datos fiscales y secuencias. */
  async function billing(
    label: string,
    opts: { profile?: boolean; seqs?: [string, number, number][] } = {},
  ) {
    const o = await owner(label);
    const branch = (
      await json(await post("/v1/branches", { name: "Principal", code: "P1" }, o.cookie))
    ).data;
    const product = (
      await json(
        await post(
          "/v1/products",
          { name: "Producto 118", price: "118.00", tax: "ITBIS18" },
          o.cookie,
        ),
      )
    ).data;
    if (opts.profile !== false) {
      expect((await send("PUT", "/v1/company", profileBody, o.cookie)).status).toBe(200);
    }
    for (const [type, from, to] of opts.seqs ?? []) {
      expect(
        (await post("/v1/sequences", seqBody(type, from, to), o.cookie)).status,
      ).toBe(201);
    }
    return { ...o, branch, product };
  }
  type Billing = Awaited<ReturnType<typeof billing>>;

  const draftBody = (b: Billing, over: Json = {}) => ({
    type: "E32",
    branchId: b.branch.id,
    lines: [{ productId: b.product.id, quantity: "2" }],
    payments: [{ method: "CASH", amount: "236.00" }],
    ...over,
  });
  const createDraft = async (b: Billing, over: Json = {}) => {
    const res = await post("/v1/documents", draftBody(b, over), b.cookie);
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
    return (await json(res)).data as Json;
  };
  const issue = (b: Billing, id: string) =>
    post(`/v1/documents/${id}/issue`, {}, b.cookie);
  const error = async (res: Response) => (await json(res)).error as string;

  describe("datos fiscales y secuencias", () => {
    it("guarda el RNC normalizado y valida el formato", async () => {
      const b = await billing("f1", { profile: false });
      expect((await json(await get("/v1/company", b.cookie))).data).toBeNull();

      const bad = await send(
        "PUT",
        "/v1/company",
        { ...profileBody, rnc: "123" },
        b.cookie,
      );
      expect(bad.status).toBe(422);

      const ok = await send("PUT", "/v1/company", profileBody, b.cookie);
      expect((await json(ok)).data).toMatchObject({
        rnc: "101001577",
        environment: "TEST",
      });
      // Es idempotente: una segunda llamada actualiza, no duplica.
      const again = await send(
        "PUT",
        "/v1/company",
        { ...profileBody, tradeName: "Mi Colmado" },
        b.cookie,
      );
      expect((await json(again)).data.tradeName).toBe("Mi Colmado");
    });

    it("las secuencias no se solapan y el rango debe ser coherente", async () => {
      const b = await billing("f2");
      const created = await post("/v1/sequences", seqBody("E32", 1, 100), b.cookie);
      expect(created.status).toBe(201);
      expect((await json(created)).data).toMatchObject({
        fromNumber: 1,
        toNumber: 100,
        nextNumber: 1,
        remaining: 100,
      });

      expect(
        (await post("/v1/sequences", seqBody("E32", 50, 150), b.cookie)).status,
      ).toBe(409);
      expect(
        (await post("/v1/sequences", seqBody("E31", 50, 150), b.cookie)).status,
      ).toBe(201); // otro tipo: sin conflicto
      expect(
        (await post("/v1/sequences", seqBody("E32", 200, 100), b.cookie)).status,
      ).toBe(400);
      expect(
        (
          await post(
            "/v1/sequences",
            seqBody("E32", 101, 200, { terminalId: randomUUID() }),
            b.cookie,
          )
        ).status,
      ).toBe(422);
    });

    it("permite ampliar el rango pero no recortarlo por debajo de lo emitido", async () => {
      const b = await billing("f3", { seqs: [["E32", 1, 10]] });
      const d = await createDraft(b);
      await issue(b, d.id);

      const seq = (await json(await get("/v1/sequences", b.cookie))).data[0];
      expect(seq).toMatchObject({ nextNumber: 2, remaining: 9 });
      expect(
        (await patch(`/v1/sequences/${seq.id}`, { toNumber: 50 }, b.cookie)).status,
      ).toBe(200);
      expect(
        (await patch(`/v1/sequences/${seq.id}`, { toNumber: 0 }, b.cookie)).status,
      ).toBe(400);
      expect(
        (await patch(`/v1/sequences/${seq.id}`, { active: false }, b.cookie)).status,
      ).toBe(200);
    });

    it("el cajero (member) no puede cambiar datos fiscales ni secuencias", async () => {
      const b = await billing("f4");
      const cashier = await signUp("f4c");
      await prisma.member.create({
        data: {
          id: randomUUID(),
          organizationId: b.orgId,
          userId: cashier.userId,
          role: "member",
        },
      });
      const cookie = await setActive(b.orgId, cashier.cookie);

      expect((await send("PUT", "/v1/company", profileBody, cookie)).status).toBe(403);
      expect((await post("/v1/sequences", seqBody("E32", 1, 10), cookie)).status).toBe(
        403,
      );
      expect((await get("/v1/company", cookie)).status).toBe(200); // puede leerlos
    });
  });

  describe("borradores", () => {
    it("calcula los totales en el servidor e ignora los que envíe el cliente", async () => {
      const b = await billing("d1");
      const d = await createDraft(b, { total: "1.00", totals: { total: "1.00" } });
      expect(d.status).toBe("DRAFT");
      expect(d.encf).toBeNull();
      expect(d.totals).toMatchObject({
        base18: "200.00",
        tax18: "36.00",
        tax: "36.00",
        total: "236.00",
      });
      expect(d.lines[0]).toMatchObject({
        name: "Producto 118",
        quantity: "2",
        unitPrice: "118.00",
        total: "236.00",
      });
    });

    it("aplica descuentos antes del impuesto", async () => {
      const b = await billing("d2");
      const d = await createDraft(b, {
        lines: [
          {
            productId: b.product.id,
            quantity: "2",
            discount: { type: "percent", bps: 1000 },
          },
        ],
        payments: [],
      });
      expect(d.totals).toMatchObject({
        discount: "23.60",
        total: "212.40",
        tax: "32.40",
      });
    });

    it("copia los datos del producto: cambiar el precio después no altera el comprobante", async () => {
      const b = await billing("d3");
      const d = await createDraft(b);
      await patch(
        `/v1/products/${b.product.id}`,
        { price: "999.00", name: "Renombrado" },
        b.cookie,
      );
      const again = (await json(await get(`/v1/documents/${d.id}`, b.cookie))).data;
      expect(again.lines[0]).toMatchObject({ name: "Producto 118", unitPrice: "118.00" });
      expect(again.totals.total).toBe("236.00");
    });

    it("valida las líneas", async () => {
      const b = await billing("d4");
      const lines = (l: Json[]) =>
        post("/v1/documents", draftBody(b, { lines: l, payments: [] }), b.cookie);

      // Sin producto, hay que dar nombre, precio e impuesto.
      expect((await lines([{ quantity: "1", name: "Servicio" }])).status).toBe(422);
      const manual = await lines([
        { quantity: "1", name: "Servicio", unitPrice: "100.00", tax: "ITBIS18" },
      ]);
      expect(manual.status).toBe(201);
      expect((await json(manual)).data.totals.total).toBe("118.00");

      expect((await lines([{ productId: randomUUID(), quantity: "1" }])).status).toBe(
        422,
      );
      expect((await lines([{ productId: b.product.id, quantity: "1.5" }])).status).toBe(
        422,
      ); // no admite decimales
      expect((await lines([{ productId: b.product.id, quantity: "0" }])).status).toBe(
        422,
      );
      expect((await lines([])).status).toBe(400);
      expect(
        (
          await lines([
            {
              productId: b.product.id,
              quantity: "1",
              discount: { type: "amount", amount: "500.00" },
            },
          ])
        ).status,
      ).toBe(422); // descuento mayor que la línea

      await call(`/v1/products/${b.product.id}`, { method: "DELETE", cookie: b.cookie });
      expect((await lines([{ productId: b.product.id, quantity: "1" }])).status).toBe(
        422,
      ); // producto inactivo
    });

    it("exige tasa de cambio solo en dólares", async () => {
      const b = await billing("d5");
      const usd = (rate: string) =>
        post(
          "/v1/documents",
          draftBody(b, { currency: "USD", exchangeRate: rate, payments: [] }),
          b.cookie,
        );
      expect((await usd("1")).status).toBe(400);
      const ok = await usd("58.75");
      expect(ok.status).toBe(201);
      expect((await json(ok)).data.exchangeRate).toBe("58.75");
      expect(
        (
          await post(
            "/v1/documents",
            draftBody(b, { exchangeRate: "58.75", payments: [] }),
            b.cookie,
          )
        ).status,
      ).toBe(400);
    });

    it("se puede reemplazar y eliminar mientras es borrador", async () => {
      const b = await billing("d6");
      const d = await createDraft(b);
      const put = await send(
        "PUT",
        `/v1/documents/${d.id}`,
        draftBody(b, {
          lines: [{ productId: b.product.id, quantity: "1" }],
          payments: [],
        }),
        b.cookie,
      );
      expect(put.status).toBe(200);
      const updated = (await json(put)).data;
      expect(updated.lines).toHaveLength(1);
      expect(updated.totals.total).toBe("118.00");
      expect(updated.payments).toHaveLength(0);

      expect(
        (await call(`/v1/documents/${d.id}`, { method: "DELETE", cookie: b.cookie }))
          .status,
      ).toBe(204);
      expect((await get(`/v1/documents/${d.id}`, b.cookie)).status).toBe(404);
    });

    it("rechaza sucursales, cajas y clientes de otra empresa", async () => {
      const a = await billing("d7a");
      const other = await billing("d7b");
      const customer = (
        await json(await post("/v1/customers", { name: "De A" }, a.cookie))
      ).data;

      const forBranch = await post(
        "/v1/documents",
        draftBody(other, { branchId: a.branch.id }),
        other.cookie,
      );
      expect(forBranch.status).toBe(422);
      const forCustomer = await post(
        "/v1/documents",
        draftBody(other, { customerId: customer.id }),
        other.cookie,
      );
      expect(forCustomer.status).toBe(422);
    });
  });

  describe("emisión", () => {
    it("exige los datos fiscales de la empresa", async () => {
      const b = await billing("e1", { profile: false, seqs: [["E32", 1, 10]] });
      const d = await createDraft(b);
      const res = await issue(b, d.id);
      expect(res.status).toBe(422);
      expect(await error(res)).toMatch(/datos fiscales/i);
    });

    it("exige una secuencia vigente del tipo correspondiente", async () => {
      const b = await billing("e2");
      const d = await createDraft(b);
      const none = await issue(b, d.id);
      expect(none.status).toBe(422);
      expect(await error(none)).toMatch(/secuencia/i);

      // Una secuencia vencida no sirve.
      await post(
        "/v1/sequences",
        seqBody("E32", 1, 10, { expiresAt: "2020-01-01" }),
        b.cookie,
      );
      expect((await issue(b, d.id)).status).toBe(422);
      // Una de otro tipo tampoco.
      await post("/v1/sequences", seqBody("E31", 1, 10), b.cookie);
      expect((await issue(b, d.id)).status).toBe(422);
      // El borrador sigue intacto y se puede emitir al registrar una secuencia válida.
      await post("/v1/sequences", seqBody("E32", 100, 110), b.cookie);
      const ok = await issue(b, d.id);
      expect(ok.status).toBe(200);
      expect((await json(ok)).data.encf).toBe("E320000000100");
    });

    it("emite con e-NCF consecutivo y congela el comprobante", async () => {
      const b = await billing("e3", { seqs: [["E32", 1, 2]] });
      const first = await issue(b, (await createDraft(b)).id);
      expect(first.status).toBe(200);
      const doc = (await json(first)).data;
      expect(doc).toMatchObject({ status: "ISSUED", encf: "E320000000001" });
      expect(doc.issuedAt).toBeTruthy();

      expect((await json(await issue(b, (await createDraft(b)).id))).data.encf).toBe(
        "E320000000002",
      );

      // Rango agotado.
      const third = await issue(b, (await createDraft(b)).id);
      expect(third.status).toBe(422);

      // Un comprobante emitido no se modifica, no se elimina ni se vuelve a emitir.
      expect(
        (await send("PUT", `/v1/documents/${doc.id}`, draftBody(b), b.cookie)).status,
      ).toBe(409);
      expect(
        (await call(`/v1/documents/${doc.id}`, { method: "DELETE", cookie: b.cookie }))
          .status,
      ).toBe(409);
      expect((await issue(b, doc.id)).status).toBe(409);
    });

    it("exige que los pagos sumen el total", async () => {
      const b = await billing("e4", { seqs: [["E32", 1, 10]] });
      const short = await createDraft(b, {
        payments: [{ method: "CASH", amount: "100.00" }],
      });
      const res = await issue(b, short.id);
      expect(res.status).toBe(422);
      expect(await error(res)).toMatch(/pagos/i);

      const none = await createDraft(b, { payments: [] });
      expect((await issue(b, none.id)).status).toBe(422);

      const mixed = await createDraft(b, {
        payments: [
          { method: "CASH", amount: "136.00" },
          { method: "CARD", amount: "100.00", reference: "AUTH-123" },
        ],
      });
      expect((await issue(b, mixed.id)).status).toBe(200);
    });

    it("prefiere la secuencia de la caja sobre la general", async () => {
      const b = await billing("e5", { seqs: [["E32", 1, 100]] });
      const terminal = (
        await json(
          await post(
            "/v1/terminals",
            { branchId: b.branch.id, name: "Caja 1", code: "C1" },
            b.cookie,
          ),
        )
      ).data;
      expect(
        (
          await post(
            "/v1/sequences",
            seqBody("E32", 500, 510, { terminalId: terminal.id }),
            b.cookie,
          )
        ).status,
      ).toBe(201);

      const withTerminal = await createDraft(b, { terminalId: terminal.id });
      expect((await json(await issue(b, withTerminal.id))).data.encf).toBe(
        "E320000000500",
      );
      const without = await createDraft(b);
      expect((await json(await issue(b, without.id))).data.encf).toBe("E320000000001");
    });

    it("no duplica e-NCF cuando varias cajas emiten a la vez", async () => {
      const b = await billing("e6", { seqs: [["E32", 1, 50]] });
      const drafts = await Promise.all(Array.from({ length: 8 }, () => createDraft(b)));
      const results = await Promise.all(drafts.map((d) => issue(b, d.id)));
      expect(results.map((r) => r.status)).toEqual(Array(8).fill(200));

      const encfs = (
        await Promise.all(results.map(async (r) => (await json(r)).data.encf as string))
      ).sort();
      expect(encfs).toEqual(
        Array.from({ length: 8 }, (_, i) => `E32${String(i + 1).padStart(10, "0")}`),
      );
      expect((await json(await get("/v1/sequences", b.cookie))).data[0].nextNumber).toBe(
        9,
      );
    });

    it("la factura de crédito fiscal (E31) exige un cliente con RNC o cédula", async () => {
      const b = await billing("e7", { seqs: [["E31", 1, 10]] });
      const consumer = (
        await json(
          await post(
            "/v1/customers",
            { name: "Juan", documentType: "CEDULA", documentNumber: "00112345678" },
            b.cookie,
          ),
        )
      ).data;
      const company = (
        await json(
          await post(
            "/v1/customers",
            { name: "Acme SRL", documentType: "RNC", documentNumber: "131246796" },
            b.cookie,
          ),
        )
      ).data;

      const noCustomer = await createDraft(b, { type: "E31" });
      expect(await error(await issue(b, noCustomer.id))).toMatch(/RNC/);
      // Una persona física contribuyente usa su cédula como RNC (RNCComprador admite 11 dígitos).
      const cedula = await createDraft(b, { type: "E31", customerId: consumer.id });
      const withCedula = await issue(b, cedula.id);
      expect(withCedula.status, JSON.stringify(await withCedula.clone().json())).toBe(200);
      expect((await json(withCedula)).data).toMatchObject({ encf: "E310000000001", buyerDocType: "CEDULA", buyerDocNumber: "00112345678" });
      // Con pasaporte no hay RNCComprador posible.
      const passport = await createDraft(b, { type: "E31", buyer: { name: "John Doe", docType: "PASAPORTE", docNumber: "AB123456" } });
      expect(await error(await issue(b, passport.id))).toMatch(/RNC o cédula/);

      const ok = await createDraft(b, { type: "E31", customerId: company.id });
      const issued = (await json(await issue(b, ok.id))).data;
      expect(issued).toMatchObject({
        encf: "E310000000002",
        buyerName: "Acme SRL",
        buyerDocType: "RNC",
        buyerDocNumber: "131246796",
      });
    });

    it("las facturas de consumo desde RD$250,000 exigen identificar al comprador", async () => {
      const b = await billing("e8", { seqs: [["E32", 1, 10]] });
      const big = {
        lines: [{ name: "Equipo", unitPrice: "300000.00", tax: "EXENTO", quantity: "1" }],
        payments: [{ method: "TRANSFER", amount: "300000.00" }],
      };
      const anonymous = await createDraft(b, big);
      const res = await issue(b, anonymous.id);
      expect(res.status).toBe(422);
      expect(await error(res)).toMatch(/250,000/);

      const identified = await createDraft(b, {
        ...big,
        buyer: { name: "Juan Pérez", docType: "CEDULA", docNumber: "001-1234567-8" },
      });
      const issued = (await json(await issue(b, identified.id))).data;
      expect(issued).toMatchObject({ status: "ISSUED", buyerDocNumber: "00112345678" });

      // Por debajo del umbral no hace falta.
      const small = await createDraft(b);
      expect((await issue(b, small.id)).status).toBe(200);
    });

    it("toma el comprador de la ficha del cliente al momento de emitir", async () => {
      const b = await billing("e9", { seqs: [["E32", 1, 10]] });
      const customer = (
        await json(await post("/v1/customers", { name: "Nombre Viejo" }, b.cookie))
      ).data;
      const d = await createDraft(b, { customerId: customer.id });
      expect(d.buyerName).toBe("Nombre Viejo");
      await patch(`/v1/customers/${customer.id}`, { name: "Nombre Nuevo" }, b.cookie);
      expect((await json(await issue(b, d.id))).data.buyerName).toBe("Nombre Nuevo");
      // Después de emitido, la ficha puede cambiar sin tocar el comprobante.
      await patch(`/v1/customers/${customer.id}`, { name: "Otro más" }, b.cookie);
      expect(
        (await json(await get(`/v1/documents/${d.id}`, b.cookie))).data.buyerName,
      ).toBe("Nombre Nuevo");
    });
  });

  describe("notas de crédito y débito", () => {
    /** Factura de consumo emitida por RD$236.00 lista para ser modificada. */
    async function issuedInvoice(label: string) {
      const b = await billing(label, {
        seqs: [
          ["E32", 1, 20],
          ["E34", 1, 20],
          ["E33", 1, 20],
        ],
      });
      const customer = (
        await json(
          await post(
            "/v1/customers",
            { name: "Cliente Nota", documentType: "RNC", documentNumber: "101001577" },
            b.cookie,
          ),
        )
      ).data;
      const invoice = await createDraft(b, {
        customerId: customer.id,
        currency: "USD",
        exchangeRate: "58.50",
      });
      const original = (await json(await issue(b, invoice.id))).data as Json;
      return { b, original };
    }
    const note = (b: Billing, original: Json, amount: string, over: Json = {}) =>
      createDraft(b, {
        type: "E34",
        referencedDocumentId: original.id,
        modificationCode: 3,
        lines: [{ name: "Ajuste", unitPrice: amount, tax: "EXENTO", quantity: "1" }],
        payments: [],
        ...over,
      });

    it("hereda comprador y moneda del comprobante original", async () => {
      const { b, original } = await issuedInvoice("n1");
      const n = await note(b, original, "50.00");
      expect(n).toMatchObject({
        type: "E34",
        referencedEncf: original.encf,
        buyerName: "Cliente Nota",
        currency: "USD",
        exchangeRate: "58.5",
        modificationCode: 3,
      });
      const issued = (await json(await issue(b, n.id))).data;
      expect(issued.encf).toBe("E340000000001");
    });

    it("solo admite los códigos 1 a 3, y el 2 (corrige texto) va con montos en cero", async () => {
      const { b, original } = await issuedInvoice("n1c");
      for (const code of [4, 5]) {
        const res = await post("/v1/documents", draftBody(b, { type: "E34", referencedDocumentId: original.id, modificationCode: code, lines: [{ name: "Ajuste", unitPrice: "1.00", tax: "EXENTO", quantity: "1" }], payments: [] }), b.cookie);
        expect(res.status).toBe(400);
      }

      const withAmount = await issue(b, (await note(b, original, "10.00", { modificationCode: 2 })).id);
      expect(withAmount.status).toBe(422);
      expect(await error(withAmount)).toMatch(/código 2/);

      const textOnly = await issue(b, (await note(b, original, "0.00", { modificationCode: 2, notes: "Corrige la dirección del cliente" })).id);
      expect(textOnly.status, JSON.stringify(await textOnly.clone().json())).toBe(200);
      expect((await json(textOnly)).data).toMatchObject({ encf: "E340000000001", modificationCode: 2 });
      // Una nota normal (código 3) sigue exigiendo monto.
      expect((await issue(b, (await note(b, original, "0.00")).id)).status).toBe(422);
    });

    it("no permite acreditar más que el total del original", async () => {
      const { b, original } = await issuedInvoice("n2");
      expect((await issue(b, (await note(b, original, "50.00")).id)).status).toBe(200);

      const tooMuch = await issue(b, (await note(b, original, "200.00")).id);
      expect(tooMuch.status).toBe(422);
      expect(await error(tooMuch)).toMatch(/excede/);

      expect((await issue(b, (await note(b, original, "186.00")).id)).status).toBe(200); // lo que queda
      expect((await issue(b, (await note(b, original, "0.01")).id)).status).toBe(422); // ya no queda nada
    });

    it("el código 1 (anular) exige acreditar el total completo", async () => {
      const { b, original } = await issuedInvoice("n3");
      const partial = await note(b, original, "100.00", { modificationCode: 1 });
      expect(await error(await issue(b, partial.id))).toMatch(/anular/i);

      const full = await note(b, original, "236.00", { modificationCode: 1 });
      expect((await issue(b, full.id)).status).toBe(200);
    });

    it("una nota de débito no tiene tope", async () => {
      const { b, original } = await issuedInvoice("n4");
      const debit = await note(b, original, "500.00", { type: "E33" });
      const issued = (await json(await issue(b, debit.id))).data;
      expect(issued).toMatchObject({ type: "E33", encf: "E330000000001" });
    });

    it("exige un comprobante emitido y los datos de modificación", async () => {
      const b = await billing("n5", {
        seqs: [
          ["E32", 1, 5],
          ["E34", 1, 5],
        ],
      });
      const draft = await createDraft(b);

      const body = (over: Json) =>
        post(
          "/v1/documents",
          draftBody(b, {
            type: "E34",
            lines: [{ name: "x", unitPrice: "10", tax: "EXENTO", quantity: "1" }],
            payments: [],
            ...over,
          }),
          b.cookie,
        );
      expect((await body({})).status).toBe(400); // sin referencia
      expect(
        (await body({ referencedDocumentId: draft.id, modificationCode: 3 })).status,
      ).toBe(422); // aún es borrador
      expect(
        (await body({ referencedDocumentId: randomUUID(), modificationCode: 3 })).status,
      ).toBe(422);
      expect((await body({ referencedDocumentId: draft.id })).status).toBe(400); // sin código
      // Un comprobante normal no puede traer referencia.
      expect(
        (
          await post(
            "/v1/documents",
            draftBody(b, { referencedDocumentId: draft.id, modificationCode: 3 }),
            b.cookie,
          )
        ).status,
      ).toBe(400);
    });

    it("no se pueden referenciar comprobantes de otra empresa", async () => {
      const { original } = await issuedInvoice("n6a");
      const other = await billing("n6b", { seqs: [["E34", 1, 5]] });
      const res = await post(
        "/v1/documents",
        draftBody(other, {
          type: "E34",
          referencedDocumentId: original.id,
          modificationCode: 3,
          lines: [{ name: "x", unitPrice: "10", tax: "EXENTO", quantity: "1" }],
          payments: [],
        }),
        other.cookie,
      );
      expect(res.status).toBe(422);
    });
  });

  describe("consulta, aislamiento y roles", () => {
    it("lista y filtra comprobantes", async () => {
      const b = await billing("l1", {
        seqs: [
          ["E32", 1, 10],
          ["E31", 1, 10],
        ],
      });
      const customer = (
        await json(
          await post(
            "/v1/customers",
            {
              name: "Distribuidora Norte",
              documentType: "RNC",
              documentNumber: "131246796",
            },
            b.cookie,
          ),
        )
      ).data;
      await createDraft(b); // borrador
      const e32 = await createDraft(b);
      await issue(b, e32.id);
      const e31 = await createDraft(b, { type: "E31", customerId: customer.id });
      await issue(b, e31.id);

      const all = await json(await get("/v1/documents", b.cookie));
      expect(all.total).toBe(3);
      expect(all.data[0].total).toBe("236.00");

      const ids = async (qs: string) =>
        (await json(await get(`/v1/documents?${qs}`, b.cookie))).data.map(
          (d: Json) => d.id,
        );
      expect(await ids("status=DRAFT")).toHaveLength(1);
      expect(await ids("type=E31")).toEqual([e31.id]);
      expect(await ids("q=E310000000001")).toEqual([e31.id]);
      expect(await ids("q=norte")).toEqual([e31.id]);
      expect(await ids("q=131-24679-6")).toEqual([e31.id]);
      expect(await ids(`customerId=${customer.id}`)).toEqual([e31.id]);
      expect(await ids("pageSize=2")).toHaveLength(2);
      expect(await ids("from=2099-01-01")).toEqual([]);
    });

    it("otra empresa no ve, emite ni elimina los comprobantes ajenos", async () => {
      const a = await billing("i1a", { seqs: [["E32", 1, 10]] });
      const b = await billing("i1b", { seqs: [["E32", 1, 10]] });
      const draft = await createDraft(a);
      const issued = await createDraft(a);
      await issue(a, issued.id);

      for (const id of [draft.id, issued.id]) {
        expect((await get(`/v1/documents/${id}`, b.cookie)).status).toBe(404);
        expect((await issue(b, id)).status).toBe(404);
        expect(
          (await call(`/v1/documents/${id}`, { method: "DELETE", cookie: b.cookie }))
            .status,
        ).toBe(404);
        expect(
          (await send("PUT", `/v1/documents/${id}`, draftBody(b), b.cookie)).status,
        ).toBe(404);
      }
      expect((await json(await get("/v1/documents", b.cookie))).total).toBe(0);
      // Cada empresa usa su propia numeración.
      expect((await json(await issue(b, (await createDraft(b)).id))).data.encf).toBe(
        "E320000000001",
      );
    });

    it("el cajero puede crear y emitir, y todo queda en la bitácora", async () => {
      const boss = await billing("rl1", { seqs: [["E32", 1, 10]] });
      const cashier = await signUp("rl1c");
      await prisma.member.create({
        data: {
          id: randomUUID(),
          organizationId: boss.orgId,
          userId: cashier.userId,
          role: "member",
        },
      });
      const cookie = await setActive(boss.orgId, cashier.cookie);

      const created = await post("/v1/documents", draftBody(boss), cookie);
      expect(created.status).toBe(201);
      const id = (await json(created)).data.id;
      expect((await post(`/v1/documents/${id}/issue`, {}, cookie)).status).toBe(200);

      const logs = await withTenant(prisma, boss.orgId).auditLog.findMany({
        where: { entity: "document" },
        orderBy: { createdAt: "asc" },
      });
      expect(logs.map((l) => l.action)).toEqual(["document.create", "document.issue"]);
      expect(logs.every((l) => l.actorUserId === cashier.userId)).toBe(true);
    });

    it("sin sesión no se accede a nada de facturación", async () => {
      for (const path of ["/v1/documents", "/v1/sequences", "/v1/company"]) {
        expect((await get(path)).status).toBe(401);
      }
    });
  });

  describe("equipo e invitaciones", () => {
    const invite = (cookie: string, email: string, role = "member") =>
      post("/api/auth/organization/invite-member", { email, role }, cookie);
    const accept = (cookie: string, invitationId: string) =>
      post("/api/auth/organization/accept-invitation", { invitationId }, cookie);

    /** Dueño + una persona que ya tiene cuenta (con su propia empresa vacía) lista para ser invitada. */
    async function team(label: string) {
      const boss = await billing(label, { seqs: [["E32", 1, 20]] });
      const guest = await signUp(`${label}g`);
      const email = `${label}g-${tag}@example.com`;
      return { boss, guest, email };
    }

    it("el dueño invita a un cajero, que acepta y trabaja con permisos limitados", async () => {
      const { boss, guest, email } = await team("q1");
      const res = await invite(boss.cookie, email);
      expect(res.status).toBe(200);
      const invitation = await json(res);
      expect(invitation).toMatchObject({ email, role: "member", status: "pending" });

      // Aún sin aceptar no tiene acceso.
      expect((await get("/v1/documents", guest.cookie)).status).toBe(409);

      expect((await accept(guest.cookie, invitation.id)).status).toBe(200);
      const cookie = await setActive(boss.orgId, guest.cookie);

      const draft = await post("/v1/documents", draftBody(boss), cookie);
      expect(draft.status).toBe(201);
      expect(
        (await post(`/v1/documents/${(await json(draft)).data.id}/issue`, {}, cookie))
          .status,
      ).toBe(200);
      expect((await post("/v1/sequences", seqBody("E31", 1, 5), cookie)).status).toBe(
        403,
      );
      expect((await invite(cookie, `otro-${tag}@example.com`)).status).toBe(403);

      const members = await json(
        await get(
          `/api/auth/organization/list-members?organizationId=${boss.orgId}`,
          boss.cookie,
        ),
      );
      expect(members.members.map((m: Json) => m.role).sort()).toEqual([
        "member",
        "owner",
      ]);
    });

    it("solo puede aceptar quien recibió la invitación", async () => {
      const { boss, email } = await team("q2");
      const stranger = await signUp("q2x");
      const invitation = await json(await invite(boss.cookie, email));
      expect((await accept(stranger.cookie, invitation.id)).status).toBe(403);
    });

    it("una invitación cancelada ya no se puede aceptar", async () => {
      const { boss, guest, email } = await team("q3");
      const invitation = await json(await invite(boss.cookie, email));

      const pending = await json(
        await get(
          `/api/auth/organization/list-invitations?organizationId=${boss.orgId}`,
          boss.cookie,
        ),
      );
      expect(pending.map((i: Json) => i.id)).toContain(invitation.id);

      expect(
        (
          await post(
            "/api/auth/organization/cancel-invitation",
            { invitationId: invitation.id },
            boss.cookie,
          )
        ).status,
      ).toBe(200);
      expect((await accept(guest.cookie, invitation.id)).status).not.toBe(200);
    });

    it("cambiar el rol a administrador le da acceso a la configuración fiscal", async () => {
      const { boss, guest, email } = await team("q4");
      const invitation = await json(await invite(boss.cookie, email));
      await accept(guest.cookie, invitation.id);
      const cookie = await setActive(boss.orgId, guest.cookie);
      expect((await post("/v1/sequences", seqBody("E31", 1, 5), cookie)).status).toBe(
        403,
      );

      const members = await json(
        await get(
          `/api/auth/organization/list-members?organizationId=${boss.orgId}`,
          boss.cookie,
        ),
      );
      const member = members.members.find((m: Json) => m.role === "member");
      const upd = await post(
        "/api/auth/organization/update-member-role",
        { memberId: member.id, role: "admin" },
        boss.cookie,
      );
      expect(upd.status).toBe(200);

      expect((await post("/v1/sequences", seqBody("E31", 1, 5), cookie)).status).toBe(
        201,
      );
    });

    it("al quitar a un miembro pierde el acceso de inmediato", async () => {
      const { boss, guest, email } = await team("q5");
      const invitation = await json(await invite(boss.cookie, email));
      await accept(guest.cookie, invitation.id);
      const cookie = await setActive(boss.orgId, guest.cookie);
      expect((await get("/v1/documents", cookie)).status).toBe(200);

      const rm = await post(
        "/api/auth/organization/remove-member",
        { memberIdOrEmail: email },
        boss.cookie,
      );
      expect(rm.status).toBe(200);
      expect((await get("/v1/documents", cookie)).status).toBe(403);
      expect((await get("/v1/branches", cookie)).status).toBe(403);
    });

    it("no se puede invitar a quien ya es miembro, ni quitar al único dueño", async () => {
      const { boss, guest, email } = await team("q6");
      const invitation = await json(await invite(boss.cookie, email));
      await accept(guest.cookie, invitation.id);
      expect((await invite(boss.cookie, email)).status).toBe(400);

      const bossEmail = `q6-${tag}@example.com`;
      const rm = await post(
        "/api/auth/organization/remove-member",
        { memberIdOrEmail: bossEmail },
        boss.cookie,
      );
      expect(rm.status).not.toBe(200);
    });
  });

  describe("reportes de ventas", () => {
    const today = new Intl.DateTimeFormat("sv-SE", {
      timeZone: "America/Santo_Domingo",
    }).format(new Date());
    const range = (from = today, to = today, extra = "") =>
      `from=${from}&to=${to}${extra}`;

    /** Escenario: 2 facturas en pesos, 1 en dólares, 1 nota de crédito y 1 borrador. */
    async function scenario(label: string) {
      const b = await billing(label, {
        seqs: [
          ["E32", 1, 50],
          ["E34", 1, 50],
        ],
      });
      const first = await issue(b, (await createDraft(b)).id); // 2 × 118.00 con ITBIS = 236.00 (ITBIS 36.00)
      const original = (await json(first)).data as Json;
      await issue(
        b,
        (
          await createDraft(b, {
            lines: [
              {
                name: "Servicio de flete",
                unitPrice: "100.00",
                tax: "EXENTO",
                quantity: "1",
              },
            ],
            payments: [{ method: "TRANSFER", amount: "100.00" }],
          })
        ).id,
      );
      await issue(
        b,
        (
          await createDraft(b, {
            currency: "USD",
            exchangeRate: "60",
            lines: [
              {
                name: "Servicio en dólares",
                unitPrice: "10.00",
                tax: "EXENTO",
                quantity: "1",
              },
            ],
            payments: [{ method: "CARD", amount: "10.00" }],
          })
        ).id,
      ); // US$10.00 × 60 = RD$600.00
      await issue(
        b,
        (
          await createDraft(b, {
            type: "E34",
            referencedDocumentId: original.id,
            modificationCode: 3,
            lines: [{ name: "Ajuste", unitPrice: "50.00", tax: "EXENTO", quantity: "1" }],
            payments: [],
          })
        ).id,
      );
      await createDraft(b); // el borrador no cuenta
      return b;
    }

    it("suma lo emitido, resta las notas de crédito y convierte los dólares a pesos", async () => {
      const b = await scenario("s1");
      const res = await get(`/v1/reports/sales?${range()}`, b.cookie);
      expect(res.status).toBe(200);
      const { data } = await json(res);

      // 236.00 + 100.00 + 600.00 − 50.00
      expect(data.totals).toMatchObject({
        documents: 4,
        net: "886.00",
        tax: "36.00",
        propina: "0.00",
      });
      expect(data.series).toHaveLength(1);
      expect(data.series[0]).toMatchObject({ period: today, count: 4, total: "886.00" });

      const type = (t: string) => data.byType.find((r: Json) => r.type === t);
      expect(type("E32")).toMatchObject({ count: 3, total: "936.00", tax: "36.00" });
      expect(type("E34")).toMatchObject({ count: 1, total: "50.00" });
    });

    it("desglosa el ITBIS por tasa y las ventas por forma de pago", async () => {
      const b = await scenario("s2");
      const { data } = await json(await get(`/v1/reports/sales?${range()}`, b.cookie));
      // Base 200.00 con ITBIS 18 %; exentos: 100.00 + 600.00 − 50.00 de la nota.
      expect(data.taxes).toMatchObject({
        base18: "200.00",
        tax18: "36.00",
        base16: "0.00",
        exempt: "650.00",
      });
      const pay = Object.fromEntries(
        data.payments.map((p: Json) => [p.method, p.amount]),
      );
      expect(pay).toEqual({ CARD: "600.00", CASH: "236.00", TRANSFER: "100.00" });
    });

    it("lista los productos más vendidos sin contar las notas de crédito", async () => {
      const b = await scenario("s3");
      const { data } = await json(await get(`/v1/reports/sales?${range()}`, b.cookie));
      expect(data.topProducts[0]).toMatchObject({
        name: "Servicio en dólares",
        total: "600.00",
      });
      const normal = data.topProducts.find((p: Json) => p.name === "Producto 118");
      expect(normal).toMatchObject({ quantity: "2", total: "236.00" });
      expect(data.topProducts.some((p: Json) => p.name === "Ajuste")).toBe(false);
    });

    it("respeta el rango de fechas y agrupa por mes", async () => {
      const b = await scenario("s4");
      const past = await json(
        await get(`/v1/reports/sales?${range("2020-01-01", "2020-12-31")}`, b.cookie),
      );
      expect(past.data.totals).toMatchObject({ documents: 0, net: "0.00" });
      expect(past.data.series).toEqual([]);

      const month = await json(
        await get(
          `/v1/reports/sales?${range(`${today.slice(0, 7)}-01`, today, "&groupBy=month")}`,
          b.cookie,
        ),
      );
      expect(month.data.series).toHaveLength(1);
      expect(month.data.series[0]).toMatchObject({
        period: `${today.slice(0, 7)}-01`,
        count: 4,
      });
    });

    it("valida el rango", async () => {
      const b = await billing("s5");
      expect(
        (await get(`/v1/reports/sales?${range("2026-02-01", "2026-01-01")}`, b.cookie))
          .status,
      ).toBe(400);
      expect(
        (await get(`/v1/reports/sales?${range("2024-01-01", "2026-01-01")}`, b.cookie))
          .status,
      ).toBe(400);
      expect((await get("/v1/reports/sales?from=hoy&to=mañana", b.cookie)).status).toBe(
        400,
      );
    });

    it("exporta un CSV con los comprobantes emitidos", async () => {
      const b = await scenario("s6");
      const res = await get(`/v1/reports/sales.csv?${range()}`, b.cookie);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/csv");
      expect(res.headers.get("content-disposition")).toContain(
        `ventas-${today}_${today}.csv`,
      );

      const lines = (await res.text()).replace("﻿", "").trim().split("\r\n");
      expect(lines[0]).toContain("e-NCF");
      expect(lines).toHaveLength(1 + 4); // encabezado + 4 emitidos (el borrador no sale)
      expect(
        lines.some((l) => l.includes("E340000000001") && l.includes("E320000000001")),
      ).toBe(true);
      expect(lines.some((l) => l.includes("USD") && l.includes("60"))).toBe(true);
    });

    it("neutraliza fórmulas en el CSV", async () => {
      const b = await billing("s7", { seqs: [["E32", 1, 5]] });
      const d = await createDraft(b, { buyer: { name: '=HYPERLINK("http://x")' } });
      await issue(b, d.id);
      const csv = await (await get(`/v1/reports/sales.csv?${range()}`, b.cookie)).text();
      expect(csv).toContain("'=HYPERLINK");
      expect(csv).not.toMatch(/,=HYPERLINK/);
    });

    it("solo propietarios y administradores, y cada empresa ve lo suyo", async () => {
      const a = await scenario("s8a");
      const other = await billing("s8b");
      const cashier = await signUp("s8c");
      await prisma.member.create({
        data: {
          id: randomUUID(),
          organizationId: a.orgId,
          userId: cashier.userId,
          role: "member",
        },
      });
      const cookie = await setActive(a.orgId, cashier.cookie);

      expect((await get(`/v1/reports/sales?${range()}`, cookie)).status).toBe(403);
      expect((await get(`/v1/reports/sales.csv?${range()}`, cookie)).status).toBe(403);
      expect((await get(`/v1/reports/sales?${range()}`)).status).toBe(401);

      const mine = await json(await get(`/v1/reports/sales?${range()}`, other.cookie));
      expect(mine.data.totals.documents).toBe(0);
    });
  });

  describe("inventario", () => {
    /** Empresa lista para facturar con un producto que controla inventario (precio RD$100.00 exento). */
    async function stocked(
      label: string,
      opts: { min?: string; decimals?: boolean } = {},
    ) {
      const b = await billing(label, {
        seqs: [
          ["E32", 1, 100],
          ["E34", 1, 100],
        ],
      });
      const tracked = (
        await json(
          await post(
            "/v1/products",
            {
              name: "Martillo",
              price: "100.00",
              tax: "EXENTO",
              trackInventory: true,
              minStock: opts.min ?? "0",
              allowsDecimals: opts.decimals ?? false,
            },
            b.cookie,
          ),
        )
      ).data;
      return { ...b, tracked };
    }
    type Stocked = Awaited<ReturnType<typeof stocked>>;

    const receipt = (s: Stocked, qty: string, extra: Json = {}) =>
      post(
        "/v1/inventory/receipts",
        { productId: s.tracked.id, branchId: s.branch.id, quantity: qty, ...extra },
        s.cookie,
      );
    const adjust = (s: Stocked, mode: string, qty: string, reason = "Conteo de prueba") =>
      post(
        "/v1/inventory/adjustments",
        { productId: s.tracked.id, branchId: s.branch.id, mode, quantity: qty, reason },
        s.cookie,
      );
    const onHand = async (s: Stocked) => {
      const res = await json(
        await get(`/v1/inventory/stock?branchId=${s.branch.id}`, s.cookie),
      );
      return res.data.find((r: Json) => r.productId === s.tracked.id)?.quantity as
        string | undefined;
    };
    const sell = async (s: Stocked, qty: string, over: Json = {}) => {
      const total = (Number(qty) * 100).toFixed(2);
      const d = await createDraft(s, {
        lines: [{ productId: s.tracked.id, quantity: qty }],
        payments: [{ method: "CASH", amount: total }],
        ...over,
      });
      return issue(s, d.id);
    };
    const setNegative = (s: Stocked, allow: boolean) =>
      send("PATCH", "/v1/inventory/settings", { allowNegativeStock: allow }, s.cookie);

    it("el producto guarda si controla inventario y su mínimo", async () => {
      const s = await stocked("v1", { min: "5" });
      expect(s.tracked).toMatchObject({ trackInventory: true, minStock: "5" });
      const upd = await patch(
        `/v1/products/${s.tracked.id}`,
        { minStock: "8.5" },
        s.cookie,
      );
      expect((await json(upd)).data).toMatchObject({
        trackInventory: true,
        minStock: "8.5",
        name: "Martillo",
      });
      const plain = (
        await json(
          await post("/v1/products", { name: "Sin control", price: "5" }, s.cookie),
        )
      ).data;
      expect(plain).toMatchObject({ trackInventory: false, minStock: "0" });
    });

    it("las entradas suman y quedan en el libro con el saldo resultante", async () => {
      const s = await stocked("v2");
      expect(await onHand(s)).toBe("0");

      const first = await receipt(s, "20", {
        unitCost: "55.50",
        reason: "Compra a proveedor",
      });
      expect(first.status).toBe(201);
      expect((await json(first)).data.balance).toBe("20");
      await receipt(s, "5");
      expect(await onHand(s)).toBe("25");

      const moves = await json(
        await get(`/v1/inventory/movements?productId=${s.tracked.id}`, s.cookie),
      );
      expect(moves.total).toBe(2);
      expect(moves.data[0]).toMatchObject({
        type: "RECEIPT",
        quantity: "5",
        balanceAfter: "25",
      });
      expect(moves.data[1]).toMatchObject({
        quantity: "20",
        unitCost: "55.50",
        reason: "Compra a proveedor",
      });
      expect(moves.data[0].product.name).toBe("Martillo");
    });

    it("valida entradas y exige que el producto controle inventario", async () => {
      const s = await stocked("v3");
      expect((await receipt(s, "0")).status).toBe(422);
      expect((await receipt(s, "-4")).status).toBe(400);
      expect((await receipt(s, "1.5")).status).toBe(422); // no se vende en fracciones
      const plain = (
        await json(
          await post("/v1/products", { name: "Sin control", price: "5" }, s.cookie),
        )
      ).data;
      const res = await post(
        "/v1/inventory/receipts",
        { productId: plain.id, branchId: s.branch.id, quantity: "3" },
        s.cookie,
      );
      expect(res.status).toBe(422);
      expect(await error(res)).toMatch(/inventario/i);
      expect((await receipt(s, "2", { productId: randomUUID() })).status).toBe(422);
    });

    it("los productos por peso admiten fracciones", async () => {
      const s = await stocked("v4", { decimals: true });
      expect((await receipt(s, "12.5")).status).toBe(201);
      expect(await onHand(s)).toBe("12.5");
      expect((await sell(s, "2.25")).status).toBe(200);
      expect(await onHand(s)).toBe("10.25");
    });

    it("ajusta por diferencia y por conteo, y pide motivo", async () => {
      const s = await stocked("v5");
      await receipt(s, "20");

      expect((await adjust(s, "delta", "-3", "Merma")).status).toBe(201);
      expect(await onHand(s)).toBe("17");

      const count = await adjust(s, "count", "10", "Conteo físico");
      expect((await json(count)).data).toMatchObject({ balance: "10", delta: "-7" });
      expect(await onHand(s)).toBe("10");

      expect((await adjust(s, "count", "10")).status).toBe(422); // ya coincide
      expect((await adjust(s, "count", "-1")).status).toBe(422);
      expect((await adjust(s, "delta", "5", "ab")).status).toBe(400); // motivo muy corto

      const moves = (
        await json(await get("/v1/inventory/movements?type=ADJUSTMENT", s.cookie))
      ).data;
      expect(moves.map((m: Json) => m.quantity)).toEqual(["-7", "-3"]);
      expect(moves[0].reason).toBe("Conteo físico");
    });

    it("emitir una factura descuenta la existencia y enlaza el movimiento con el e-NCF", async () => {
      const s = await stocked("v6");
      await receipt(s, "10");
      const issued = (await json(await sell(s, "3"))).data;
      expect(issued.encf).toBe("E320000000001");
      expect(await onHand(s)).toBe("7");

      const [sale] = (
        await json(await get("/v1/inventory/movements?type=SALE", s.cookie))
      ).data;
      expect(sale).toMatchObject({ quantity: "-3", balanceAfter: "7" });
      expect(sale.document).toMatchObject({ encf: "E320000000001", type: "E32" });
    });

    it("un borrador no toca el inventario ni un producto sin control genera movimientos", async () => {
      const s = await stocked("v7");
      await receipt(s, "10");
      await createDraft(s, {
        lines: [{ productId: s.tracked.id, quantity: "4" }],
        payments: [],
      });
      expect(await onHand(s)).toBe("10");

      await issue(s, (await createDraft(s)).id); // línea de "Producto 118", que no controla inventario
      expect(
        (await json(await get("/v1/inventory/movements?type=SALE", s.cookie))).total,
      ).toBe(0);
    });

    it("por defecto permite vender sin existencia y el saldo queda en negativo", async () => {
      const s = await stocked("v8");
      await receipt(s, "2");
      expect((await sell(s, "5")).status).toBe(200);
      expect(await onHand(s)).toBe("-3");
      const row = (await json(await get("/v1/inventory/stock", s.cookie))).data[0];
      expect(row.status).toBe("OUT");
    });

    it("si se prohíbe vender sin existencia, la emisión falla sin quemar el e-NCF", async () => {
      const s = await stocked("v9");
      expect((await setNegative(s, false)).status).toBe(200);
      await receipt(s, "2");

      const draft = await createDraft(s, {
        lines: [{ productId: s.tracked.id, quantity: "5" }],
        payments: [{ method: "CASH", amount: "500.00" }],
      });
      const res = await issue(s, draft.id);
      expect(res.status).toBe(422);
      expect(await error(res)).toMatch(
        /Sin existencia suficiente de "Martillo" \(disponible: 2\)/,
      );
      expect(await onHand(s)).toBe("2");
      expect(
        (await json(await get(`/v1/documents/${draft.id}`, s.cookie))).data.status,
      ).toBe("DRAFT");

      // El número del comprobante no se consumió: el siguiente sigue siendo el 1.
      expect((await json(await sell(s, "2"))).data.encf).toBe("E320000000001");
      expect(await onHand(s)).toBe("0");
    });

    it("varias cajas vendiendo la última existencia: solo se emiten las que alcanzan", async () => {
      const s = await stocked("v10");
      await setNegative(s, false);
      await receipt(s, "3");
      const drafts = await Promise.all(
        Array.from({ length: 6 }, () =>
          createDraft(s, {
            lines: [{ productId: s.tracked.id, quantity: "1" }],
            payments: [{ method: "CASH", amount: "100.00" }],
          }),
        ),
      );
      const statuses = (await Promise.all(drafts.map((d) => issue(s, d.id))))
        .map((r) => r.status)
        .sort();
      expect(statuses).toEqual([200, 200, 200, 422, 422, 422]);
      expect(await onHand(s)).toBe("0");
      const sales = await json(await get("/v1/inventory/movements?type=SALE", s.cookie));
      expect(sales.total).toBe(3);
    });

    it("anular una factura (nota de crédito código 1) devuelve las existencias; otras notas no", async () => {
      const s = await stocked("v11");
      await receipt(s, "10");
      const sale = (await json(await sell(s, "4"))).data;
      expect(await onHand(s)).toBe("6");

      const partial = await createDraft(s, {
        type: "E34",
        referencedDocumentId: sale.id,
        modificationCode: 3,
        lines: [
          { name: "Ajuste de precio", unitPrice: "50.00", tax: "EXENTO", quantity: "1" },
        ],
        payments: [],
      });
      expect((await issue(s, partial.id)).status).toBe(200);
      expect(await onHand(s)).toBe("6"); // un ajuste de monto no mueve inventario

      // Ya se acreditaron 50.00: la anulación completa del original no es posible; se prueba con otra venta.
      const sale2 = (await json(await sell(s, "2"))).data;
      expect(await onHand(s)).toBe("4");
      const void2 = await createDraft(s, {
        type: "E34",
        referencedDocumentId: sale2.id,
        modificationCode: 1,
        lines: [{ name: "Anulación", unitPrice: "200.00", tax: "EXENTO", quantity: "1" }],
        payments: [],
      });
      expect((await issue(s, void2.id)).status).toBe(200);
      expect(await onHand(s)).toBe("6");

      const ret = (await json(await get("/v1/inventory/movements?type=RETURN", s.cookie)))
        .data;
      expect(ret).toHaveLength(1);
      expect(ret[0]).toMatchObject({ quantity: "2", balanceAfter: "6" });
      expect(ret[0].reason).toMatch(/Anulación de E32/);
    });

    it("filtra stock bajo y agotado, y busca por nombre", async () => {
      const s = await stocked("v12", { min: "5" });
      const other = (
        await json(
          await post(
            "/v1/products",
            { name: "Tornillo", price: "1", trackInventory: true, minStock: "10" },
            s.cookie,
          ),
        )
      ).data;
      await receipt(s, "20"); // Martillo: 20 > 5, OK
      await post(
        "/v1/inventory/receipts",
        { productId: other.id, branchId: s.branch.id, quantity: "4" },
        s.cookie,
      ); // Tornillo: 4 <= 10

      const all = (await json(await get("/v1/inventory/stock", s.cookie))).data;
      expect(Object.fromEntries(all.map((r: Json) => [r.name, r.status]))).toEqual({
        Martillo: "OK",
        Tornillo: "LOW",
      });

      const low = await json(await get("/v1/inventory/stock?low=true", s.cookie));
      expect(low.data.map((r: Json) => r.name)).toEqual(["Tornillo"]);
      expect(low.total).toBe(1);
      expect(
        (await json(await get("/v1/inventory/stock?q=marti", s.cookie))).data,
      ).toHaveLength(1);
      expect(
        (await json(await get("/v1/inventory/stock?q=%25", s.cookie))).data,
      ).toHaveLength(0); // % no es comodín
    });

    it("suma las sucursales cuando no se indica una", async () => {
      const s = await stocked("v13");
      const second = (
        await json(await post("/v1/branches", { name: "Segunda", code: "S2" }, s.cookie))
      ).data;
      await receipt(s, "6");
      await post(
        "/v1/inventory/receipts",
        { productId: s.tracked.id, branchId: second.id, quantity: "4" },
        s.cookie,
      );

      expect(
        (await json(await get("/v1/inventory/stock", s.cookie))).data[0].quantity,
      ).toBe("10");
      expect(
        (await json(await get(`/v1/inventory/stock?branchId=${second.id}`, s.cookie)))
          .data[0].quantity,
      ).toBe("4");
      expect(await onHand(s)).toBe("6");
    });

    it("la configuración exige datos fiscales y solo la cambian los administradores", async () => {
      const noProfile = await billing("v14a", { profile: false });
      expect(
        (
          await send(
            "PATCH",
            "/v1/inventory/settings",
            { allowNegativeStock: false },
            noProfile.cookie,
          )
        ).status,
      ).toBe(422);
      expect(
        (await json(await get("/v1/inventory/settings", noProfile.cookie))).data,
      ).toMatchObject({ configured: false, allowNegativeStock: true });

      const s = await stocked("v14b");
      const cashier = await signUp("v14c");
      await prisma.member.create({
        data: {
          id: randomUUID(),
          organizationId: s.orgId,
          userId: cashier.userId,
          role: "member",
        },
      });
      const cookie = await setActive(s.orgId, cashier.cookie);

      expect(
        (
          await send(
            "PATCH",
            "/v1/inventory/settings",
            { allowNegativeStock: false },
            cookie,
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await post(
            "/v1/inventory/receipts",
            { productId: s.tracked.id, branchId: s.branch.id, quantity: "1" },
            cookie,
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await post(
            "/v1/inventory/adjustments",
            {
              productId: s.tracked.id,
              branchId: s.branch.id,
              mode: "delta",
              quantity: "1",
              reason: "intento",
            },
            cookie,
          )
        ).status,
      ).toBe(403);
      // El cajero sí puede consultar las existencias.
      expect((await get("/v1/inventory/stock", cookie)).status).toBe(200);
      expect((await get("/v1/inventory/movements", cookie)).status).toBe(200);
    });

    it("cada empresa ve solo su inventario", async () => {
      const a = await stocked("v15a");
      const b = await stocked("v15b");
      await receipt(a, "9");

      expect((await json(await get("/v1/inventory/movements", b.cookie))).total).toBe(0);
      expect(await onHand(b)).toBe("0");
      // No se puede mover el stock de un producto o sucursal ajenos.
      const steal = await post(
        "/v1/inventory/receipts",
        { productId: a.tracked.id, branchId: b.branch.id, quantity: "5" },
        b.cookie,
      );
      expect(steal.status).toBe(422);
      const stealBranch = await post(
        "/v1/inventory/receipts",
        { productId: b.tracked.id, branchId: a.branch.id, quantity: "5" },
        b.cookie,
      );
      expect(stealBranch.status).toBe(422);
      expect(await onHand(a)).toBe("9");
    });

    it("sin sesión no se accede al inventario", async () => {
      for (const path of [
        "/v1/inventory/stock",
        "/v1/inventory/movements",
        "/v1/inventory/settings",
      ]) {
        expect((await get(path)).status).toBe(401);
      }
    });
  });

  describe("proveedores y compras", () => {
    const todayStr = new Intl.DateTimeFormat("sv-SE", {
      timeZone: "America/Santo_Domingo",
    }).format(new Date());

    /** Empresa con secuencias E41/E43, un proveedor formal, uno informal y un producto con inventario. */
    async function buying(label: string) {
      const b = await billing(label, {
        seqs: [
          ["E32", 1, 50],
          ["E41", 1, 50],
          ["E43", 1, 50],
        ],
      });
      const supplier = (
        await json(
          await post(
            "/v1/suppliers",
            {
              name: "Distribuidora Norte",
              documentType: "RNC",
              documentNumber: "131246796",
            },
            b.cookie,
          ),
        )
      ).data;
      const informal = (
        await json(
          await post(
            "/v1/suppliers",
            {
              name: "Juan Pérez",
              documentType: "CEDULA",
              documentNumber: "001-1234567-8",
            },
            b.cookie,
          ),
        )
      ).data;
      const tracked = (
        await json(
          await post(
            "/v1/products",
            { name: "Martillo", price: "100.00", tax: "EXENTO", trackInventory: true },
            b.cookie,
          ),
        )
      ).data;
      return { ...b, supplier, informal, tracked };
    }
    type Buying = Awaited<ReturnType<typeof buying>>;

    const purchaseBody = (s: Buying, over: Json = {}) => ({
      kind: "SUPPLIER_INVOICE",
      branchId: s.branch.id,
      supplierId: s.supplier.id,
      ncf: "B0100000123",
      invoiceDate: todayStr,
      lines: [
        { productId: s.tracked.id, quantity: "10", unitCost: "50.00", tax: "ITBIS18" },
      ],
      ...over,
    });
    const draftPurchase = async (s: Buying, over: Json = {}) => {
      const res = await post("/v1/purchases", purchaseBody(s, over), s.cookie);
      expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
      return (await json(res)).data as Json;
    };
    const postPurchase = (s: Buying, id: string) =>
      post(`/v1/purchases/${id}/post`, {}, s.cookie);
    const stockOf = async (s: Buying, productId = s.tracked.id) => {
      const rows = (
        await json(await get(`/v1/inventory/stock?branchId=${s.branch.id}`, s.cookie))
      ).data as Json[];
      return rows.find((r) => r.productId === productId)?.quantity as string | undefined;
    };
    const movements = async (s: Buying, type = "RECEIPT") =>
      (await json(await get(`/v1/inventory/movements?type=${type}`, s.cookie)))
        .data as Json[];

    describe("proveedores", () => {
      it("normaliza el documento, evita repetidos y busca", async () => {
        const s = await buying("pv1");
        expect(s.informal).toMatchObject({
          documentType: "CEDULA",
          documentNumber: "00112345678",
        });

        const bad = await post(
          "/v1/suppliers",
          { name: "Mal", documentType: "RNC", documentNumber: "123" },
          s.cookie,
        );
        expect(bad.status).toBe(422);
        const dup = await post(
          "/v1/suppliers",
          { name: "Otro", documentType: "RNC", documentNumber: "1-31-24679-6" },
          s.cookie,
        );
        expect(dup.status).toBe(409);

        expect((await json(await get("/v1/suppliers?q=norte", s.cookie))).total).toBe(1);
        expect((await json(await get("/v1/suppliers?q=131-24679", s.cookie))).total).toBe(
          1,
        );

        const upd = await patch(
          `/v1/suppliers/${s.supplier.id}`,
          { phone: "809-555-0100", active: false },
          s.cookie,
        );
        expect((await json(upd)).data).toMatchObject({
          phone: "809-555-0100",
          active: false,
        });
        expect((await json(await get("/v1/suppliers?active=true", s.cookie))).total).toBe(
          1,
        );
      });

      it("un proveedor inactivo no sirve para comprar", async () => {
        const s = await buying("pv2");
        await patch(`/v1/suppliers/${s.supplier.id}`, { active: false }, s.cookie);
        expect((await post("/v1/purchases", purchaseBody(s), s.cookie)).status).toBe(422);
      });

      it("solo propietarios y administradores; cada empresa ve los suyos", async () => {
        const a = await buying("pv3a");
        const b = await buying("pv3b");
        const cashier = await signUp("pv3c");
        await prisma.member.create({
          data: {
            id: randomUUID(),
            organizationId: a.orgId,
            userId: cashier.userId,
            role: "member",
          },
        });
        const cookie = await setActive(a.orgId, cashier.cookie);

        for (const path of ["/v1/suppliers", "/v1/purchases"])
          expect((await get(path, cookie)).status).toBe(403);
        expect((await post("/v1/suppliers", { name: "X" }, cookie)).status).toBe(403);
        expect((await get(`/v1/suppliers/${a.supplier.id}`, b.cookie)).status).toBe(404);
        // Mismo RNC en otra empresa: permitido.
        expect(
          (
            await post(
              "/v1/suppliers",
              { name: "Igual", documentType: "RNC", documentNumber: "131246796" },
              b.cookie,
            )
          ).status,
        ).toBe(409); // b ya tiene el suyo
        const c2 = await buying("pv3d");
        expect((await json(await get("/v1/suppliers", c2.cookie))).total).toBe(2);
        expect((await get("/v1/suppliers")).status).toBe(401);
      });
    });

    describe("factura de proveedor", () => {
      it("calcula los totales en el servidor y valida el NCF", async () => {
        const s = await buying("pf1");
        const d = await draftPurchase(s, { ncf: "b01-0000 0123" });
        expect(d).toMatchObject({
          kind: "SUPPLIER_INVOICE",
          status: "DRAFT",
          ncf: "B0100000123",
          supplierName: "Distribuidora Norte",
        });
        expect(d.totals).toMatchObject({
          subtotal: "500.00",
          tax18: "90.00",
          tax: "90.00",
          total: "590.00",
        });

        for (const ncf of [undefined, "", "B01", "X0100000123", "E41000000001"]) {
          const res = await post("/v1/purchases", purchaseBody(s, { ncf }), s.cookie);
          expect(res.status, String(ncf)).toBe(422);
        }
        expect(
          (await post("/v1/purchases", purchaseBody(s, { supplierId: null }), s.cookie))
            .status,
        ).toBe(422);
      });

      it("no se repite el NCF de un mismo proveedor, pero otro proveedor puede usar el mismo número", async () => {
        const s = await buying("pf2");
        await draftPurchase(s);
        const dup = await post("/v1/purchases", purchaseBody(s), s.cookie);
        expect(dup.status).toBe(409);
        expect(await error(dup)).toMatch(/ese NCF/);
        expect(
          (
            await post(
              "/v1/purchases",
              purchaseBody(s, { supplierId: s.informal.id }),
              s.cookie,
            )
          ).status,
        ).toBe(201);
      });

      it("al registrar da entrada al inventario con el costo neto y actualiza el último costo", async () => {
        const s = await buying("pf3");
        const d = await draftPurchase(s);
        expect(await stockOf(s)).toBe("0");

        const res = await postPurchase(s, d.id);
        expect(res.status).toBe(200);
        expect((await json(res)).data).toMatchObject({
          status: "POSTED",
          ncf: "B0100000123",
        });

        expect(await stockOf(s)).toBe("10");
        const mv = (await movements(s))[0]!;
        expect(mv).toMatchObject({
          type: "RECEIPT",
          quantity: "10",
          balanceAfter: "10",
          unitCost: "50.00",
        });
        expect(mv.reason).toContain("B0100000123");

        const product = (await json(await get(`/v1/products/${s.tracked.id}`, s.cookie)))
          .data;
        expect(product.lastCost).toBe("50.00"); // el administrador ve el último costo…
        const row = await withTenant(prisma, s.orgId).product.findFirstOrThrow({
          where: { id: s.tracked.id },
        });
        expect(row.lastCost).toBe(5000n);

        // …y el cajero no.
        const cashier = await signUp("pf3c");
        await prisma.member.create({
          data: {
            id: randomUUID(),
            organizationId: s.orgId,
            userId: cashier.userId,
            role: "member",
          },
        });
        const cashierCookie = await setActive(s.orgId, cashier.cookie);
        const asCashier = (
          await json(await get(`/v1/products/${s.tracked.id}`, cashierCookie))
        ).data;
        expect(asCashier.lastCost).toBeUndefined();
        const list = (await json(await get("/v1/products", cashierCookie)))
          .data as Json[];
        expect(list.every((p) => p.lastCost === undefined)).toBe(true);
      });

      it("el costo unitario sale de la base sin impuesto, también con precio con ITBIS incluido y descuento", async () => {
        const s = await buying("pf4");
        // 4 unidades a RD$59.00 con ITBIS incluido → base 200.00 → costo 50.00
        await postPurchase(
          s,
          (
            await draftPurchase(s, {
              lines: [
                {
                  productId: s.tracked.id,
                  quantity: "4",
                  unitCost: "59.00",
                  tax: "ITBIS18",
                  priceIncludesTax: true,
                },
              ],
            })
          ).id,
        );
        // 2 unidades a RD$100.00 con 10 % de descuento → base 180.00 → costo 90.00
        await postPurchase(
          s,
          (
            await draftPurchase(s, {
              ncf: "B0100000124",
              lines: [
                {
                  productId: s.tracked.id,
                  quantity: "2",
                  unitCost: "100.00",
                  tax: "EXENTO",
                  discount: { type: "percent", bps: 1000 },
                },
              ],
            })
          ).id,
        );
        const costs = (await movements(s)).map((m) => m.unitCost).sort();
        expect(costs).toEqual(["50.00", "90.00"]);
        expect(await stockOf(s)).toBe("6");
      });

      it("promedia el costo cuando el mismo producto aparece en varias líneas", async () => {
        const s = await buying("pf5");
        const d = await draftPurchase(s, {
          lines: [
            { productId: s.tracked.id, quantity: "1", unitCost: "10.00", tax: "EXENTO" },
            { productId: s.tracked.id, quantity: "3", unitCost: "20.00", tax: "EXENTO" },
          ],
        });
        await postPurchase(s, d.id);
        const moves = await movements(s);
        expect(moves).toHaveLength(1);
        expect(moves[0]).toMatchObject({ quantity: "4", unitCost: "17.50" }); // (10 + 60) / 4
      });

      it("convierte a pesos el costo de una compra en dólares", async () => {
        const s = await buying("pf6");
        const d = await draftPurchase(s, {
          currency: "USD",
          exchangeRate: "60",
          lines: [
            { productId: s.tracked.id, quantity: "5", unitCost: "10.00", tax: "EXENTO" },
          ],
        });
        await postPurchase(s, d.id);
        expect((await movements(s))[0]).toMatchObject({
          quantity: "5",
          unitCost: "600.00",
        });
      });

      it("un producto sin control de inventario no genera movimientos", async () => {
        const s = await buying("pf7");
        const plain = (
          await json(
            await post("/v1/products", { name: "Sin control", price: "5" }, s.cookie),
          )
        ).data;
        const d = await draftPurchase(s, {
          lines: [
            { productId: plain.id, quantity: "3", unitCost: "2.00", tax: "ITBIS18" },
          ],
        });
        expect((await postPurchase(s, d.id)).status).toBe(200);
        expect(await movements(s)).toHaveLength(0);
      });

      it("una compra registrada no se modifica ni se elimina, y no se registra dos veces", async () => {
        const s = await buying("pf8");
        const d = await draftPurchase(s);
        await postPurchase(s, d.id);
        expect((await postPurchase(s, d.id)).status).toBe(409);
        expect(
          (await send("PUT", `/v1/purchases/${d.id}`, purchaseBody(s), s.cookie)).status,
        ).toBe(409);
        expect(
          (await call(`/v1/purchases/${d.id}`, { method: "DELETE", cookie: s.cookie }))
            .status,
        ).toBe(409);
        expect(await stockOf(s)).toBe("10"); // no se duplicó la entrada
      });

      it("un borrador se puede reemplazar y eliminar sin tocar el inventario", async () => {
        const s = await buying("pf9");
        const d = await draftPurchase(s);
        const put = await send(
          "PUT",
          `/v1/purchases/${d.id}`,
          purchaseBody(s, {
            lines: [
              { productId: s.tracked.id, quantity: "1", unitCost: "9.00", tax: "EXENTO" },
            ],
          }),
          s.cookie,
        );
        expect((await json(put)).data.totals.total).toBe("9.00");
        // Reemplazar conservando su propio NCF no cuenta como duplicado.
        expect(put.status).toBe(200);
        expect(
          (await call(`/v1/purchases/${d.id}`, { method: "DELETE", cookie: s.cookie }))
            .status,
        ).toBe(204);
        expect(await stockOf(s)).toBe("0");
        expect((await get(`/v1/purchases/${d.id}`, s.cookie)).status).toBe(404);
      });

      it("valida las líneas", async () => {
        const s = await buying("pf10");
        let n = 0;
        const lines = (l: Json[]) =>
          post(
            "/v1/purchases",
            purchaseBody(s, {
              ncf: `B01000002${String(++n).padStart(2, "0")}`,
              lines: l,
            }),
            s.cookie,
          );
        expect((await lines([{ quantity: "1", unitCost: "5.00" }])).status).toBe(422); // sin producto ni nombre
        expect(
          (await lines([{ name: "Algo", quantity: "1", unitCost: "5.00" }])).status,
        ).toBe(422); // sin impuesto
        expect(
          (
            await lines([
              { name: "Algo", quantity: "1", unitCost: "5.00", tax: "EXENTO" },
            ])
          ).status,
        ).toBe(201);
        expect(
          (
            await lines([
              {
                productId: s.tracked.id,
                quantity: "1.5",
                unitCost: "5.00",
                tax: "EXENTO",
              },
            ])
          ).status,
        ).toBe(422); // no admite fracciones
        expect(
          (
            await lines([
              { productId: s.tracked.id, quantity: "0", unitCost: "5.00", tax: "EXENTO" },
            ])
          ).status,
        ).toBe(422);
        expect(
          (
            await lines([
              { productId: randomUUID(), quantity: "1", unitCost: "5.00", tax: "EXENTO" },
            ])
          ).status,
        ).toBe(422);
        expect((await lines([])).status).toBe(400);
      });
    });

    describe("comprobante de compras (E41)", () => {
      const e41 = (s: Buying, over: Json = {}) =>
        purchaseBody(s, {
          kind: "E41",
          ncf: undefined,
          supplierId: s.informal.id,
          expenseType: 2,
          ...over,
        });

      it("recibe el e-NCF de la empresa al registrarse y también mueve el inventario", async () => {
        const s = await buying("pe1");
        const d = (await json(await post("/v1/purchases", e41(s), s.cookie))).data;
        expect(d).toMatchObject({ kind: "E41", status: "DRAFT", ncf: null });
        const posted = (await json(await postPurchase(s, d.id))).data;
        expect(posted).toMatchObject({ status: "POSTED", ncf: "E410000000001" });
        expect(await stockOf(s)).toBe("10");
        // La numeración de E41 es independiente de la de venta.
        const sale = await createDraft(s);
        expect((await json(await issue(s, sale.id))).data.encf).toBe("E320000000001");
      });

      it("no admite NCF escrito a mano y exige proveedor con documento", async () => {
        const s = await buying("pe2");
        expect(
          (await post("/v1/purchases", e41(s, { ncf: "E410000000099" }), s.cookie))
            .status,
        ).toBe(422);
        expect(
          (await post("/v1/purchases", e41(s, { supplierId: null }), s.cookie)).status,
        ).toBe(422);

        const noDoc = (
          await json(await post("/v1/suppliers", { name: "Sin documento" }, s.cookie))
        ).data;
        const d = (
          await json(
            await post("/v1/purchases", e41(s, { supplierId: noDoc.id }), s.cookie),
          )
        ).data;
        const res = await postPurchase(s, d.id);
        expect(res.status).toBe(422);
        expect(await error(res)).toMatch(/cédula o RNC/);
      });

      it("registra las retenciones sin pasarse del ITBIS ni de la base", async () => {
        const s = await buying("pe3");
        const lines = [
          { name: "Servicio", quantity: "1", unitCost: "100.00", tax: "ITBIS18" },
        ]; // ITBIS 18.00
        const ok = await post(
          "/v1/purchases",
          e41(s, { lines, itbisWithheld: "18.00", isrWithheld: "10.00" }),
          s.cookie,
        );
        expect(ok.status).toBe(201);
        expect((await json(ok)).data.totals).toMatchObject({
          itbisWithheld: "18.00",
          isrWithheld: "10.00",
        });
        expect(
          (
            await post(
              "/v1/purchases",
              e41(s, { lines, itbisWithheld: "18.01" }),
              s.cookie,
            )
          ).status,
        ).toBe(422);
        expect(
          (
            await post(
              "/v1/purchases",
              e41(s, { lines, isrWithheld: "100.01" }),
              s.cookie,
            )
          ).status,
        ).toBe(422);
      });

      it("sin secuencia vigente no se registra y el borrador queda intacto", async () => {
        const s = await buying("pe4");
        const other = await billing("pe4b", { seqs: [["E32", 1, 5]] }); // sin E41
        const supplier = (
          await json(
            await post(
              "/v1/suppliers",
              { name: "Informal", documentType: "CEDULA", documentNumber: "00112345678" },
              other.cookie,
            ),
          )
        ).data;
        const body = {
          kind: "E41",
          branchId: other.branch.id,
          supplierId: supplier.id,
          invoiceDate: todayStr,
          lines: [{ name: "Servicio", quantity: "1", unitCost: "10.00", tax: "EXENTO" }],
        };
        const d = (await json(await post("/v1/purchases", body, other.cookie))).data;
        const res = await post(`/v1/purchases/${d.id}/post`, {}, other.cookie);
        expect(res.status).toBe(422);
        expect(await error(res)).toMatch(/secuencia/i);
        expect(
          (await json(await get(`/v1/purchases/${d.id}`, other.cookie))).data.status,
        ).toBe("DRAFT");
        void s;
      });

      it("registrar varias a la vez no repite el e-NCF", async () => {
        const s = await buying("pe5");
        const drafts = await Promise.all(
          Array.from({ length: 5 }, () =>
            (async () =>
              (
                await json(
                  await post(
                    "/v1/purchases",
                    e41(s, {
                      lines: [
                        {
                          name: "Servicio",
                          quantity: "1",
                          unitCost: "10.00",
                          tax: "EXENTO",
                        },
                      ],
                    }),
                    s.cookie,
                  ),
                )
              ).data as Json)(),
          ),
        );
        const results = await Promise.all(drafts.map((d) => postPurchase(s, d.id)));
        expect(results.map((r) => r.status)).toEqual(Array(5).fill(200));
        const ncfs = (
          await Promise.all(results.map(async (r) => (await json(r)).data.ncf as string))
        ).sort();
        expect(ncfs).toEqual(
          Array.from({ length: 5 }, (_, i) => `E41${String(i + 1).padStart(10, "0")}`),
        );
      });
    });

    describe("gastos menores (E43)", () => {
      const e43 = (s: Buying, over: Json = {}) => ({
        kind: "E43",
        branchId: s.branch.id,
        invoiceDate: todayStr,
        expenseType: 2,
        lines: [
          { name: "Taxi al banco", quantity: "1", unitCost: "350.00", tax: "EXENTO" },
        ],
        ...over,
      });

      it("no necesita proveedor y recibe su e-NCF sin tocar el inventario", async () => {
        const s = await buying("pg1");
        const d = (await json(await post("/v1/purchases", e43(s), s.cookie))).data;
        expect(d).toMatchObject({
          kind: "E43",
          supplierName: null,
          totals: { total: "350.00" },
        });
        const posted = (await json(await postPurchase(s, d.id))).data;
        expect(posted.ncf).toBe("E430000000001");
        expect(await movements(s)).toHaveLength(0);
      });

      it("no admite productos de inventario ni retenciones", async () => {
        const s = await buying("pg2");
        const withProduct = await post(
          "/v1/purchases",
          e43(s, {
            lines: [
              { productId: s.tracked.id, quantity: "1", unitCost: "5.00", tax: "EXENTO" },
            ],
          }),
          s.cookie,
        );
        expect(withProduct.status).toBe(422);
        expect(
          (await post("/v1/purchases", e43(s, { itbisWithheld: "1.00" }), s.cookie))
            .status,
        ).toBe(422);
      });
    });

    describe("reporte de compras", () => {
      async function scenario(label: string) {
        const s = await buying(label);
        // 1) Factura de proveedor: 2 × 50.00 + ITBIS 18 % = 118.00 (tipo 9)
        await postPurchase(
          s,
          (
            await draftPurchase(s, {
              lines: [
                {
                  productId: s.tracked.id,
                  quantity: "2",
                  unitCost: "50.00",
                  tax: "ITBIS18",
                },
              ],
            })
          ).id,
        );
        // 2) Gasto menor de 30.00 (tipo 2)
        await postPurchase(
          s,
          (
            await json(
              await post(
                "/v1/purchases",
                {
                  kind: "E43",
                  branchId: s.branch.id,
                  invoiceDate: todayStr,
                  expenseType: 2,
                  paymentMethod: "CARD",
                  lines: [
                    { name: "Parqueo", quantity: "1", unitCost: "30.00", tax: "EXENTO" },
                  ],
                },
                s.cookie,
              ),
            )
          ).data.id,
        );
        // 3) Comprobante de compras en dólares: US$10.00 × 60 = RD$600.00 con retención de ISR de US$1.00
        await postPurchase(
          s,
          (
            await json(
              await post(
                "/v1/purchases",
                {
                  kind: "E41",
                  branchId: s.branch.id,
                  supplierId: s.informal.id,
                  invoiceDate: todayStr,
                  expenseType: 2,
                  currency: "USD",
                  exchangeRate: "60",
                  isrWithheld: "1.00",
                  lines: [
                    {
                      name: "Servicio profesional",
                      quantity: "1",
                      unitCost: "10.00",
                      tax: "EXENTO",
                    },
                  ],
                },
                s.cookie,
              ),
            )
          ).data.id,
        );
        // 4) Un borrador que no debe contar.
        await draftPurchase(s, { ncf: "B0100000999" });
        return s;
      }

      it("suma lo registrado en pesos y separa ITBIS y retenciones", async () => {
        const s = await scenario("pr1");
        const { data } = await json(
          await get(`/v1/reports/purchases?from=${todayStr}&to=${todayStr}`, s.cookie),
        );
        expect(data.totals).toMatchObject({
          documents: 3,
          subtotal: "730.00",
          tax: "18.00",
          total: "748.00",
          itbisWithheld: "0.00",
          isrWithheld: "60.00",
        });
        expect(data.series).toHaveLength(1);
        expect(data.series[0]).toMatchObject({
          period: todayStr,
          count: 3,
          total: "748.00",
        });
        const kind = Object.fromEntries(data.byKind.map((k: Json) => [k.kind, k.total]));
        expect(kind).toEqual({ E41: "600.00", SUPPLIER_INVOICE: "118.00", E43: "30.00" });
        const expense = Object.fromEntries(
          data.byExpense.map((e: Json) => [e.expenseType, e.total]),
        );
        expect(expense).toEqual({ 2: "630.00", 9: "118.00" });
        expect(data.topSuppliers[0]).toMatchObject({
          name: "Juan Pérez",
          total: "600.00",
        });
      });

      it("respeta el rango y exige fechas válidas", async () => {
        const s = await scenario("pr2");
        const past = await json(
          await get("/v1/reports/purchases?from=2020-01-01&to=2020-12-31", s.cookie),
        );
        expect(past.data.totals).toMatchObject({ documents: 0, total: "0.00" });
        expect(
          (await get("/v1/reports/purchases?from=2026-02-01&to=2026-01-01", s.cookie))
            .status,
        ).toBe(400);
      });

      it("exporta un CSV con las columnas del 606", async () => {
        const s = await scenario("pr3");
        const res = await get(
          `/v1/reports/purchases.csv?from=${todayStr}&to=${todayStr}`,
          s.cookie,
        );
        expect(res.status).toBe(200);
        expect(res.headers.get("content-disposition")).toContain(
          `compras-${todayStr}_${todayStr}.csv`,
        );
        const lines = (await res.text()).replace("﻿", "").trim().split("\r\n");
        expect(lines[0]).toContain("Tipo de bienes y servicios (606)");
        expect(lines).toHaveLength(1 + 3);
        expect(
          lines.some(
            (l) =>
              l.includes("B0100000123") && l.includes("131246796") && l.includes(",1,"),
          ),
        ).toBe(true); // RNC → tipo 1
        expect(
          lines.some(
            (l) =>
              l.includes("E410000000001") &&
              l.includes("00112345678") &&
              l.includes(",2,"),
          ),
        ).toBe(true); // cédula → tipo 2
      });

      it("solo administradores y cada empresa ve lo suyo", async () => {
        const a = await scenario("pr4a");
        const b = await buying("pr4b");
        const cashier = await signUp("pr4c");
        await prisma.member.create({
          data: {
            id: randomUUID(),
            organizationId: a.orgId,
            userId: cashier.userId,
            role: "member",
          },
        });
        const cookie = await setActive(a.orgId, cashier.cookie);
        expect(
          (await get(`/v1/reports/purchases?from=${todayStr}&to=${todayStr}`, cookie))
            .status,
        ).toBe(403);
        expect(
          (await get(`/v1/reports/purchases.csv?from=${todayStr}&to=${todayStr}`, cookie))
            .status,
        ).toBe(403);
        expect(
          (
            await json(
              await get(
                `/v1/reports/purchases?from=${todayStr}&to=${todayStr}`,
                b.cookie,
              ),
            )
          ).data.totals.documents,
        ).toBe(0);
      });
    });

    it("los comprobantes de compra no se pueden emitir como ventas", async () => {
      const s = await buying("px1");
      for (const type of ["E41", "E43"]) {
        expect(
          (await post("/v1/documents", draftBody(s, { type }), s.cookie)).status,
        ).toBe(400);
      }
      // Y las compras no aparecen en el reporte de ventas.
      await postPurchase(s, (await draftPurchase(s)).id);
      const sales = await json(
        await get(`/v1/reports/sales?from=${todayStr}&to=${todayStr}`, s.cookie),
      );
      expect(sales.data.totals.documents).toBe(0);
    });

    // ───────────── Formatos de la DGII: 606, 607 y 608 ─────────────

    describe("formatos 606 y 607 de la DGII", () => {
      const period = todayStr.slice(0, 7).replace("-", "");
      const preview = async (cookie: string, format: number | string, p = period) =>
        json(await get(`/v1/reports/dgii/${format}?period=${p}`, cookie));
      const file = (cookie: string, format: number, p = period) => get(`/v1/reports/dgii/${format}/file?period=${p}`, cookie);

      it("606: junta las compras registradas, convierte los dólares y pide el tipo de retención de ISR antes de dejar enviar", async () => {
        const s = await buying("fm1");
        // Factura de proveedor al contado: 10 × 50.00 + ITBIS 18 % = 590.00 (tipo 9: bienes)
        await postPurchase(s, (await draftPurchase(s)).id);
        // Gasto menor con tarjeta de 30.00 (tipo 2: servicios), sin RNC
        await postPurchase(s, (await json(await post("/v1/purchases", { kind: "E43", branchId: s.branch.id, invoiceDate: todayStr, expenseType: 2, paymentMethod: "CARD", lines: [{ name: "Parqueo", quantity: "1", unitCost: "30.00", tax: "EXENTO" }] }, s.cookie))).data.id);
        // Servicio de un informal en dólares: US$10.00 × 60 con ISR retenido de US$1.00
        const e41 = (await json(await post("/v1/purchases", { kind: "E41", branchId: s.branch.id, supplierId: s.informal.id, invoiceDate: todayStr, expenseType: 2, currency: "USD", exchangeRate: "60", isrWithheld: "1.00", lines: [{ name: "Servicio profesional", quantity: "1", unitCost: "10.00", tax: "EXENTO" }] }, s.cookie))).data;
        await postPurchase(s, e41.id);
        // Un borrador del período no cuenta, pero se avisa.
        await draftPurchase(s, { ncf: "B0100000999" });

        const p1 = (await preview(s.cookie, 606)).data;
        expect(p1).toMatchObject({ format: 606, period, count: 3, ready: false, filename: `DGII_F_606_101001577_${period}.TXT` });
        expect(p1.columns).toHaveLength(23);
        expect(p1.rows.map((r: string[]) => r[3])).toEqual(["B0100000123", "E410000000001", "E430000000001"]);
        expect(p1.errors).toEqual([{ ref: expect.stringContaining("E410000000001"), message: "Con retención de renta hay que indicar el tipo de retención en ISR" }]);
        expect(p1.warnings.join(" ")).toMatch(/1 compra\(s\) en borrador/);
        expect(p1.totals).toMatchObject({ "Total facturado": "1130.00", "ITBIS facturado": "90.00", "Retención de renta": "60.00" });
        const refused = await file(s.cookie, 606);
        expect(refused.status).toBe(422);
        expect((await json(refused)).issues).toHaveLength(1);

        // Se completa el dato aun con la compra registrada.
        const fixed = await send("PATCH", `/v1/purchases/${e41.id}/dgii`, { isrWithholdingType: 2 }, s.cookie);
        expect(fixed.status).toBe(200);
        expect((await json(fixed)).data).toMatchObject({ isrWithholdingType: 2, status: "POSTED" });

        const res = await file(s.cookie, 606);
        expect(res.status).toBe(200);
        expect(res.headers.get("content-disposition")).toContain(`DGII_F_606_101001577_${period}.TXT`);
        const lines = (await res.text()).split("\r\n");
        expect(lines[0]).toBe(`606|101001577|${period}|3`);
        const d = todayStr.replaceAll("-", "");
        expect(lines[1]!.split("|")).toEqual(["131246796", "1", "09", "B0100000123", "", d, d, "0.00", "500.00", "500.00", "90.00", "", "", "", "90.00", "", "", "", "", "", "", "", "01"]);
        // E41 en dólares: 600.00 de servicios, cédula, retención de ISR tipo 02 por 60.00
        expect(lines[2]!.split("|")).toEqual(["00112345678", "2", "02", "E410000000001", "", d, d, "600.00", "0.00", "600.00", "0.00", "", "", "", "0.00", "", "02", "60.00", "", "", "", "", "01"]);
        // Gasto menor con tarjeta: sin RNC, forma de pago 03
        expect(lines[3]!.split("|")).toEqual(["", "", "02", "E430000000001", "", d, d, "30.00", "0.00", "30.00", "0.00", "", "", "", "0.00", "", "", "", "", "", "", "", "03"]);
        expect(lines[4]).toBe("");
      });

      it("606: una compra a crédito va sin fecha de pago hasta que se indique, y con retenciones la exige", async () => {
        const s = await buying("fm2");
        const credit = await draftPurchase(s, { paymentMethod: "CREDIT", itbisWithheld: "10.00" });
        await postPurchase(s, credit.id);
        const p1 = (await preview(s.cookie, 606)).data;
        expect(p1.rows[0][6]).toBe("");
        expect(p1.errors.map((e: Json) => e.message)).toEqual(["Con retenciones hace falta la fecha de pago"]);
        expect(p1.rows[0][23 - 12]).toBe("10.00"); // ITBIS retenido

        const paid = await send("PATCH", `/v1/purchases/${credit.id}/dgii`, { paymentDate: todayStr }, s.cookie);
        expect((await json(paid)).data.paymentDate).toBe(todayStr);
        const p2 = (await preview(s.cookie, 606)).data;
        expect(p2).toMatchObject({ ready: true, errors: [] });
        expect(p2.rows[0][6]).toBe(todayStr.replaceAll("-", ""));
        expect(p2.rows[0][22]).toBe("04"); // compra a crédito
      });

      it("606: fecha de pago anterior al comprobante o tipo de retención sin ISR se rechazan", async () => {
        const s = await buying("fm3");
        const d = await draftPurchase(s, { paymentMethod: "CREDIT" });
        const early = await post("/v1/purchases", purchaseBody(s, { ncf: "B0100000777", paymentDate: "2020-01-01" }), s.cookie);
        expect(early.status).toBe(422);
        await postPurchase(s, d.id);
        expect((await send("PATCH", `/v1/purchases/${d.id}/dgii`, { paymentDate: "2020-01-01" }, s.cookie)).status).toBe(422);
        const noIsr = await send("PATCH", `/v1/purchases/${d.id}/dgii`, { isrWithholdingType: 2 }, s.cookie);
        expect(noIsr.status).toBe(422);
        expect(await error(noIsr)).toMatch(/no tiene ISR retenido/);
        expect((await send("PATCH", `/v1/purchases/${d.id}/dgii`, { isrWithholdingType: 12 }, s.cookie)).status).toBe(400);
        expect((await send("PATCH", `/v1/purchases/${randomUUID()}/dgii`, { paymentDate: todayStr }, s.cookie)).status).toBe(404);
      });

      it("607: lista lo emitido, deja las facturas de consumo pequeñas en el resumen y las notas llevan el NCF que modifican", async () => {
        const b = await billing("fm4", { seqs: [["E31", 1, 10], ["E32", 1, 10], ["E34", 1, 10]] });
        const company = (await json(await post("/v1/customers", { name: "Cliente SRL", documentType: "RNC", documentNumber: "131246796" }, b.cookie))).data;
        const ok = async (id: string) => (await json(await issue(b, id))).data as Json;
        // E31 pagada mitad efectivo, mitad tarjeta: 2 × 118.00 = 236.00
        const e31 = await ok((await createDraft(b, { type: "E31", customerId: company.id, payments: [{ method: "CASH", amount: "100.00" }, { method: "CARD", amount: "136.00" }] })).id);
        // Consumo pequeño: solo va en el resumen.
        await ok((await createDraft(b)).id);
        // Consumo grande (2,200 × 118.00 = 259,600.00): se lista, con el comprador.
        const big = await ok((await createDraft(b, { customerId: company.id, lines: [{ productId: b.product.id, quantity: "2200" }], payments: [{ method: "CASH", amount: "259600.00" }] })).id);
        // Nota de crédito sobre la E31, sin pagos: queda como a crédito.
        const nc = await ok((await createDraft(b, { type: "E34", referencedDocumentId: e31.id, modificationCode: 3, lines: [{ name: "Ajuste", unitPrice: "50.00", tax: "EXENTO", quantity: "1" }], payments: [] })).id);
        // Un borrador no cuenta.
        await createDraft(b);

        const p = (await preview(b.cookie, 607)).data;
        expect(p).toMatchObject({ format: 607, count: 3, ready: true, errors: [] });
        expect(p.columns).toHaveLength(23);
        expect(p.rows.map((r: string[]) => r[2])).toEqual([e31.encf, big.encf, nc.encf]);
        const d = todayStr.replaceAll("-", "");
        expect(p.rows[0]).toEqual(["131246796", "1", e31.encf, "", "01", d, "", "200.00", "36.00", "", "", "", "", "", "", "", "100.00", "", "136.00", "", "", "", ""]);
        expect(p.rows[1].slice(7, 9)).toEqual(["220000.00", "39600.00"]);
        expect(p.rows[1][16]).toBe("259600.00");
        const r = p.rows[2] as string[];
        expect([r[2], r[3], r[4], r[5], r[7], r[8], r[19]]).toEqual([nc.encf, e31.encf, "01", d, "50.00", "0.00", "50.00"]);
        expect(r.filter((v, i) => v !== "" && ![0, 1, 2, 3, 4, 5, 7, 8, 19].includes(i))).toEqual([]);
        expect(p.consumerSummary).toEqual({ count: 2, billed: "220200.00", listedInFile: 1, belowThreshold: { count: 1, billed: "200.00" } });
        expect(p.totals).toMatchObject({ "Monto facturado": "220250.00", "ITBIS facturado": "39636.00" });

        const res = await file(b.cookie, 607);
        expect(res.status).toBe(200);
        const lines = (await res.text()).split("\r\n");
        expect(lines[0]).toBe(`607|101001577|${period}|3`);
        expect(lines).toHaveLength(5);
      });

      it("606: el ITBIS llevado al costo y el sujeto a proporcionalidad se completan después y alimentan el ITBIS por adelantar", async () => {
        const s = await buying("fm8");
        const p = await draftPurchase(s); // ITBIS 90.00
        await postPurchase(s, p.id);
        const patch = (body: Json) => send("PATCH", `/v1/purchases/${p.id}/dgii`, body, s.cookie);
        const ok = await patch({ itbisToCost: "30.00", itbisProportional: "20.00" });
        expect(ok.status).toBe(200);
        expect((await json(ok)).data).toMatchObject({ itbisToCost: "30.00", itbisProportional: "20.00" });
        const row = (await preview(s.cookie, 606)).data.rows[0] as string[];
        expect(row.slice(10, 15)).toEqual(["90.00", "", "20.00", "30.00", "60.00"]);

        const tooMuch = await patch({ itbisToCost: "80.00" });
        expect(tooMuch.status).toBe(422);
        expect(await error(tooMuch)).toMatch(/no pueden sumar más/);
        expect((await patch({ itbisToCost: "-1" })).status).toBe(400);
        // Lo anterior queda como estaba.
        expect(((await preview(s.cookie, 606)).data.rows[0] as string[])[13]).toBe("30.00");
      });

      it("607: las retenciones del cliente se anotan después de emitir y van con su fecha en el mismo mes", async () => {
        const b = await billing("fm9", { seqs: [["E31", 1, 10], ["E34", 1, 10]] });
        const company = (await json(await post("/v1/customers", { name: "Cliente SRL", documentType: "RNC", documentNumber: "131246796" }, b.cookie))).data;
        const draft = await createDraft(b, { type: "E31", customerId: company.id, payments: [{ method: "CASH", amount: "236.00" }] });
        const patch = (id: string, body: Json, cookie = b.cookie) => send("PATCH", `/v1/documents/${id}/retentions`, body, cookie);

        const early = await patch(draft.id, { itbisWithheld: "10.00", date: todayStr });
        expect(early.status).toBe(422); // un borrador no lleva retenciones
        const e31 = (await json(await issue(b, draft.id))).data as Json;
        expect(e31.retentions).toEqual({ itbisWithheld: "0.00", isrWithheld: "0.00", date: null });

        const bad = async (body: Json, message: RegExp) => {
          const res = await patch(e31.id, body);
          expect(res.status, JSON.stringify(body)).toBe(422);
          expect(await error(res)).toMatch(message);
        };
        await bad({ itbisWithheld: "36.01", date: todayStr }, /ITBIS retenido no puede superar/);
        await bad({ isrWithheld: "200.01", date: todayStr }, /retención de renta no puede superar/);
        await bad({ itbisWithheld: "10.00" }, /fecha de retención/);
        await bad({ itbisWithheld: "10.00", date: "2020-01-01" }, /anterior a la emisión/);

        const res = await patch(e31.id, { itbisWithheld: "36.00", isrWithheld: "20.00", date: todayStr });
        expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
        expect((await json(res)).data.retentions).toEqual({ itbisWithheld: "36.00", isrWithheld: "20.00", date: todayStr });

        const p = (await preview(b.cookie, 607)).data;
        expect(p.errors).toEqual([]);
        const r = p.rows[0] as string[];
        expect([r[6], r[9], r[11]]).toEqual([todayStr.replaceAll("-", ""), "36.00", "20.00"]);
        expect(p.totals["Retenido por clientes"]).toBe("56.00");

        // Se puede quitar: en cero y sin fecha.
        const cleared = await patch(e31.id, { itbisWithheld: "0", isrWithheld: "0" });
        expect((await json(cleared)).data.retentions).toEqual({ itbisWithheld: "0.00", isrWithheld: "0.00", date: null });

        // Solo propietarios y administradores.
        const worker = await signUp("fm9w");
        await prisma.member.create({ data: { id: randomUUID(), organizationId: b.orgId, userId: worker.userId, role: "member" } });
        expect((await patch(e31.id, { itbisWithheld: "1.00", date: todayStr }, await setActive(b.orgId, worker.cookie))).status).toBe(403);
      });

      it("607: si el cliente retiene en un mes posterior, la venta se repite en ese mes con la retención", async () => {
        const b = await billing("fm10", { seqs: [["E31", 1, 10]] });
        const company = (await json(await post("/v1/customers", { name: "Cliente SRL", documentType: "RNC", documentNumber: "131246796" }, b.cookie))).data;
        const e31 = (
          await json(
            await issue(
              b,
              (await createDraft(b, { type: "E31", customerId: company.id, payments: [{ method: "CREDIT", amount: "236.00" }], paymentDueDate: "2099-12-31" })).id,
            ),
          )
        ).data as Json;
        const next = new Date(`${todayStr.slice(0, 7)}-01T00:00:00Z`);
        next.setUTCMonth(next.getUTCMonth() + 1);
        const nextDay = next.toISOString().slice(0, 10);
        const nextPeriod = nextDay.slice(0, 7).replace("-", "");
        expect((await send("PATCH", `/v1/documents/${e31.id}/retentions`, { itbisWithheld: "36.00", date: nextDay }, b.cookie)).status).toBe(200);

        // En el mes de la emisión va sin retención (a crédito) y no se repite nada.
        const now = (await preview(b.cookie, 607)).data;
        expect(now.count).toBe(1);
        expect((now.rows[0] as string[]).slice(6, 12)).toEqual(["", "200.00", "36.00", "", "", ""]);
        expect((now.rows[0] as string[])[19]).toBe("236.00");

        // En el mes de la retención aparece otra vez, con la fecha y el monto retenido.
        const later = (await preview(b.cookie, 607, nextPeriod)).data;
        expect(later).toMatchObject({ count: 1, errors: [] });
        const r = later.rows[0] as string[];
        expect([r[2], r[5], r[6], r[9]]).toEqual([e31.encf, todayStr.replaceAll("-", ""), nextDay.replaceAll("-", ""), "36.00"]);
        expect(later.warnings.join(" ")).toMatch(/1 venta\(s\) de meses anteriores/);
        expect(later.consumerSummary.count).toBe(0);
      });

      it("607: el comprobante en dólares se convierte a pesos y las formas de pago cuadran con el total", async () => {
        const b = await billing("fm5", { seqs: [["E31", 1, 10]] });
        const company = (await json(await post("/v1/customers", { name: "Cliente SRL", documentType: "RNC", documentNumber: "131246796" }, b.cookie))).data;
        const e = (await json(await issue(b, (await createDraft(b, { type: "E31", customerId: company.id, currency: "USD", exchangeRate: "58.50", payments: [{ method: "TRANSFER", amount: "236.00" }] })).id))).data;
        const p = (await preview(b.cookie, 607)).data;
        expect(p.errors).toEqual([]);
        // US$200.00 × 58.50 = 11,700.00; ITBIS 36.00 × 58.50 = 2,106.00; transferencia 236.00 × 58.50 = 13,806.00
        expect(p.rows[0]).toEqual(["131246796", "1", e.encf, "", "01", todayStr.replaceAll("-", ""), "", "11700.00", "2106.00", "", "", "", "", "", "", "", "", "13806.00", "", "", "", "", ""]);
      });

      it("períodos sin movimiento dan el archivo en cero, y los datos no se mezclan entre empresas", async () => {
        const s = await buying("fm6");
        await postPurchase(s, (await draftPurchase(s)).id);
        const other = await buying("fm6b");
        for (const f of [606, 607]) {
          const mine = (await preview(other.cookie, f)).data;
          expect(mine).toMatchObject({ count: 0, ready: true, errors: [] });
        }
        expect((await preview(s.cookie, 606)).data.count).toBe(1);
        const empty = await file(s.cookie, 606, "199901");
        expect(empty.status).toBe(200);
        expect(await empty.text()).toBe("606|101001577|199901|0\r\n");
      });

      it("pide período válido, formato válido, datos fiscales, sesión y rol de administración", async () => {
        const s = await buying("fm7");
        expect((await get(`/v1/reports/dgii/606?period=${period}`)).status).toBe(401);
        for (const path of [`/v1/reports/dgii/609?period=${period}`, "/v1/reports/dgii/606", "/v1/reports/dgii/606?period=2026-10", "/v1/reports/dgii/606?period=202613"]) {
          expect((await get(path, s.cookie)).status, path).toBe(400);
        }
        const bare = await billing("fm7b", { profile: false });
        const res = await get(`/v1/reports/dgii/606?period=${period}`, bare.cookie);
        expect(res.status).toBe(409);
        expect(await error(res)).toMatch(/datos fiscales/);

        const worker = await signUp("fm7w");
        await prisma.member.create({ data: { id: randomUUID(), organizationId: s.orgId, userId: worker.userId, role: "member" } });
        const cookie = await setActive(s.orgId, worker.cookie);
        expect((await get(`/v1/reports/dgii/606?period=${period}`, cookie)).status).toBe(403);
        expect((await send("PATCH", `/v1/purchases/${randomUUID()}/dgii`, { paymentDate: todayStr }, cookie)).status).toBe(403);
      });
    });

    it("sin sesión no se accede a las compras", async () => {
      for (const path of [
        "/v1/purchases",
        "/v1/suppliers",
        "/v1/reports/purchases?from=2026-01-01&to=2026-01-02",
      ]) {
        expect((await get(path)).status).toBe(401);
      }
    });

    it("cada empresa ve solo sus compras y no puede usar proveedores ajenos", async () => {
      const a = await buying("pz1a");
      const b = await buying("pz1b");
      const d = await draftPurchase(a);
      expect((await get(`/v1/purchases/${d.id}`, b.cookie)).status).toBe(404);
      expect((await postPurchase(b, d.id)).status).toBe(404);
      expect((await json(await get("/v1/purchases", b.cookie))).total).toBe(0);
      const steal = await post(
        "/v1/purchases",
        purchaseBody(b, { supplierId: a.supplier.id }),
        b.cookie,
      );
      expect(steal.status).toBe(422);
    });
  });

  describe("restaurante", () => {
    /**
     * Restaurante con 3 mesas y tres productos:
     *  - Pollo guisado RD$350.00 (cocina), Cerveza RD$120.00 (bar, con inventario), Agua RD$50.00 (sin preparación).
     * Precios con ITBIS 18 % incluido.
     */
    async function resto(label: string) {
      const b = await billing(label, { seqs: [["E32", 1, 100], ["E31", 1, 50]] });
      const mk = async (body: Json) => (await json(await post("/v1/products", body, b.cookie))).data as Json;
      const pollo = await mk({ name: "Pollo guisado", price: "350.00", prepStation: "KITCHEN" });
      const cerveza = await mk({ name: "Cerveza", price: "120.00", prepStation: "BAR", trackInventory: true });
      const agua = await mk({ name: "Agua", price: "50.00", prepStation: "NONE" });
      expect((await post("/v1/restaurant/tables/bulk", { branchId: b.branch.id, count: 3 }, b.cookie)).status).toBe(201);
      const tables = (await json(await get("/v1/restaurant/tables", b.cookie))).data as Json[];
      return { ...b, pollo, cerveza, agua, tables };
    }
    type Resto = Awaited<ReturnType<typeof resto>>;

    const R = "/v1/restaurant";
    const openOrder = async (r: Resto, tableIndex = 0, covers?: number) => {
      const res = await post(`${R}/orders`, { tableId: r.tables[tableIndex]!.id, covers }, r.cookie);
      expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
      return (await json(res)).data as Json;
    };
    const addItem = (r: Resto, orderId: string, productId: string, qty = "1", notes?: string) =>
      post(`${R}/orders/${orderId}/items`, { productId, quantity: qty, notes }, r.cookie);
    const getOrder = async (r: Resto, id: string) => (await json(await get(`${R}/orders/${id}`, r.cookie))).data as Json;
    const send = (r: Resto, id: string) => post(`${R}/orders/${id}/send`, {}, r.cookie);
    const bill = (r: Resto, id: string, body: Json = {}) =>
      post(`${R}/orders/${id}/bill`, { payments: [{ method: "CASH", amount: "889.49" }], ...body }, r.cookie);
    const itemOf = (order: Json, name: string) => (order.items as Json[]).find((i) => i.name === name)!;

    /** Mesa con 2 pollos y 1 cerveza: subtotal 694.91 + ITBIS 125.09 = 820.00; propina 69.49 → 889.49. */
    async function tableWithOrder(r: Resto, tableIndex = 0) {
      const o = await openOrder(r, tableIndex, 3);
      await addItem(r, o.id, r.pollo.id, "2");
      await addItem(r, o.id, r.cerveza.id, "1");
      return (await getOrder(r, o.id)) as Json;
    }

    describe("mesas", () => {
      it("crea mesas en lote sin repetir y valida los datos", async () => {
        const r = await resto("rm1");
        expect(r.tables.map((t) => t.name)).toEqual(["Mesa 1", "Mesa 2", "Mesa 3"]);

        const again = await post(`${R}/tables/bulk`, { branchId: r.branch.id, count: 5, zone: "Terraza" }, r.cookie);
        expect((await json(again)).data).toEqual({ created: 2, skipped: 3 });

        expect((await post(`${R}/tables`, { branchId: r.branch.id, name: "Barra 1", zone: "Barra", seats: 2 }, r.cookie)).status).toBe(201);
        expect((await post(`${R}/tables`, { branchId: r.branch.id, name: "Barra 1" }, r.cookie)).status).toBe(409);
        expect((await post(`${R}/tables`, { branchId: r.branch.id, name: "Mala", seats: 0 }, r.cookie)).status).toBe(400);
        expect((await post(`${R}/tables`, { branchId: randomUUID(), name: "X" }, r.cookie)).status).toBe(422);
      });

      it("no se puede desactivar una mesa con comanda abierta", async () => {
        const r = await resto("rm2");
        const o = await openOrder(r);
        expect((await patch(`${R}/tables/${r.tables[0]!.id}`, { active: false }, r.cookie)).status).toBe(409);
        await post(`${R}/orders/${o.id}/cancel`, { reason: "Se fueron" }, r.cookie);
        expect((await patch(`${R}/tables/${r.tables[0]!.id}`, { active: false }, r.cookie)).status).toBe(200);
        const active = (await json(await get(`${R}/tables`, r.cookie))).data as Json[];
        expect(active).toHaveLength(2);
        expect(((await json(await get(`${R}/tables?all=true`, r.cookie))).data as Json[])).toHaveLength(3);
      });

      it("el mesero ve el salón pero no administra las mesas", async () => {
        const r = await resto("rm3");
        const waiter = await signUp("rm3w");
        await prisma.member.create({ data: { id: randomUUID(), organizationId: r.orgId, userId: waiter.userId, role: "member" } });
        const cookie = await setActive(r.orgId, waiter.cookie);
        expect((await get(`${R}/tables`, cookie)).status).toBe(200);
        expect((await post(`${R}/tables`, { branchId: r.branch.id, name: "Nueva" }, cookie)).status).toBe(403);
        expect((await post(`${R}/tables/bulk`, { branchId: r.branch.id, count: 2 }, cookie)).status).toBe(403);
        expect((await patch(`${R}/tables/${r.tables[0]!.id}`, { name: "X" }, cookie)).status).toBe(403);
        expect((await get(`${R}/tables`)).status).toBe(401);
      });
    });

    describe("comandas", () => {
      it("abre una comanda por mesa con consecutivo y la muestra en el salón", async () => {
        const r = await resto("rc1");
        const first = await openOrder(r, 0, 4);
        expect(first).toMatchObject({ number: 1, status: "OPEN", covers: 4, table: { name: "Mesa 1" } });
        expect((await post(`${R}/orders`, { tableId: r.tables[0]!.id }, r.cookie)).status).toBe(409);
        expect((await openOrder(r, 1)).number).toBe(2);
        expect((await post(`${R}/orders`, { tableId: randomUUID() }, r.cookie)).status).toBe(422);

        await addItem(r, first.id, r.pollo.id, "2");
        const salon = (await json(await get(`${R}/tables`, r.cookie))).data as Json[];
        expect(salon.find((t) => t.name === "Mesa 1")!.order).toMatchObject({ number: 1, covers: 4, items: 1, unsent: 1, total: "700.00" });
        expect(salon.find((t) => t.name === "Mesa 3")!.order).toBeNull();
      });

      it("dos meseros abriendo la misma mesa a la vez: solo una comanda", async () => {
        const r = await resto("rc2");
        const results = await Promise.all(
          Array.from({ length: 4 }, () => post(`${R}/orders`, { tableId: r.tables[0]!.id }, r.cookie)),
        );
        expect(results.map((x) => x.status).sort()).toEqual([201, 409, 409, 409]);
      });

      it("anota productos con el precio de ese momento y suma los iguales sin enviar", async () => {
        const r = await resto("rc3");
        const o = await openOrder(r);
        await addItem(r, o.id, r.pollo.id, "1");
        await addItem(r, o.id, r.pollo.id, "2");
        await addItem(r, o.id, r.pollo.id, "1", "sin cebolla"); // otras notas = otra línea
        let order = await getOrder(r, o.id);
        expect(order.items).toHaveLength(2);
        expect(itemOf(order, "Pollo guisado")).toMatchObject({ quantity: "3", unitPrice: "350.00", status: "PENDING", station: "KITCHEN" });

        // Cambiar el precio del producto después no afecta lo ya anotado.
        await patch(`/v1/products/${r.pollo.id}`, { price: "999.00" }, r.cookie);
        order = await getOrder(r, o.id);
        expect(itemOf(order, "Pollo guisado").unitPrice).toBe("350.00");
        expect(order.totals.total).toBe("1400.00"); // 4 × 350.00
      });

      it("valida productos, cantidades y fracciones", async () => {
        const r = await resto("rc4");
        const o = await openOrder(r);
        expect((await addItem(r, o.id, r.pollo.id, "0")).status).toBe(422);
        expect((await addItem(r, o.id, r.pollo.id, "1.5")).status).toBe(422);
        expect((await addItem(r, o.id, randomUUID())).status).toBe(422);
        await call(`/v1/products/${r.agua.id}`, { method: "DELETE", cookie: r.cookie });
        expect((await addItem(r, o.id, r.agua.id)).status).toBe(422); // inactivo
      });

      it("modifica cantidad y notas solo antes de enviar; después se anula con motivo", async () => {
        const r = await resto("rc5");
        const o = await openOrder(r);
        const withItem = (await json(await addItem(r, o.id, r.pollo.id, "2"))).data;
        const itemId = withItem.items[0].id;

        const upd = await patch(`${R}/orders/${o.id}/items/${itemId}`, { quantity: "3", notes: "término medio" }, r.cookie);
        expect(itemOf((await json(upd)).data, "Pollo guisado")).toMatchObject({ quantity: "3", notes: "término medio" });

        await send(r, o.id);
        expect((await patch(`${R}/orders/${o.id}/items/${itemId}`, { quantity: "1" }, r.cookie)).status).toBe(409);
        const noReason = await post(`${R}/orders/${o.id}/items/${itemId}/void`, {}, r.cookie);
        expect(noReason.status).toBe(422);
        const voided = await post(`${R}/orders/${o.id}/items/${itemId}/void`, { reason: "El cliente se fue" }, r.cookie);
        expect(itemOf((await json(voided)).data, "Pollo guisado")).toMatchObject({ status: "VOID", voidReason: "El cliente se fue" });
        expect((await post(`${R}/orders/${o.id}/items/${itemId}/void`, { reason: "otra vez" }, r.cookie)).status).toBe(409);
        expect((await getOrder(r, o.id)).totals.total).toBe("0.00"); // lo anulado no se cobra
      });

      it("un producto sin enviar se quita sin dejar rastro", async () => {
        const r = await resto("rc6");
        const o = await openOrder(r);
        const itemId = (await json(await addItem(r, o.id, r.pollo.id))).data.items[0].id;
        const res = await post(`${R}/orders/${o.id}/items/${itemId}/void`, {}, r.cookie);
        expect((await json(res)).data.items).toEqual([]);
      });

      it("calcula la pre-cuenta con ITBIS y propina legal del 10 % sobre el subtotal", async () => {
        const r = await resto("rc7");
        const order = await tableWithOrder(r);
        expect(order.totals).toEqual({ subtotal: "694.91", tax: "125.09", total: "820.00", propina: "69.49", totalWithTip: "889.49" });
      });

      it("cambia la comanda de mesa solo a una libre", async () => {
        const r = await resto("rc8");
        const a = await openOrder(r, 0);
        await openOrder(r, 1);
        expect((await post(`${R}/orders/${a.id}/transfer`, { tableId: r.tables[1]!.id }, r.cookie)).status).toBe(409);
        expect((await post(`${R}/orders/${a.id}/transfer`, { tableId: r.tables[0]!.id }, r.cookie)).status).toBe(422); // ya está ahí
        const moved = await post(`${R}/orders/${a.id}/transfer`, { tableId: r.tables[2]!.id }, r.cookie);
        expect((await json(moved)).data.table.name).toBe("Mesa 3");
        // La mesa original quedó libre.
        expect((await post(`${R}/orders`, { tableId: r.tables[0]!.id }, r.cookie)).status).toBe(201);
      });

      it("cancelar: libre antes de enviar; con productos en cocina, solo un administrador", async () => {
        const r = await resto("rc9");
        const waiter = await signUp("rc9w");
        await prisma.member.create({ data: { id: randomUUID(), organizationId: r.orgId, userId: waiter.userId, role: "member" } });
        const wCookie = await setActive(r.orgId, waiter.cookie);

        const plain = await openOrder(r, 0);
        await addItem(r, plain.id, r.pollo.id);
        expect((await post(`${R}/orders/${plain.id}/cancel`, { reason: "Se fueron" }, wCookie)).status).toBe(204);

        const cooking = await tableWithOrder(r, 1);
        await send(r, cooking.id);
        expect((await post(`${R}/orders/${cooking.id}/cancel`, { reason: "Error de mesa" }, wCookie)).status).toBe(403);
        expect((await post(`${R}/orders/${cooking.id}/cancel`, { reason: "x" }, r.cookie)).status).toBe(400); // motivo muy corto
        expect((await post(`${R}/orders/${cooking.id}/cancel`, { reason: "Error de mesa" }, r.cookie)).status).toBe(204);

        // Una comanda cancelada ya no admite cambios.
        expect((await addItem(r, cooking.id, r.agua.id)).status).toBe(409);
        const final = await getOrder(r, cooking.id);
        expect(final).toMatchObject({ status: "CANCELLED", cancelReason: "Error de mesa" });
      });
    });

    describe("cocina y bar", () => {
      it("envía a cada estación, deja listo lo que no se prepara y arma el ticket", async () => {
        const r = await resto("rk1");
        const o = await openOrder(r, 0, 2);
        await addItem(r, o.id, r.pollo.id, "2", "sin cebolla");
        await addItem(r, o.id, r.cerveza.id, "3");
        await addItem(r, o.id, r.agua.id, "1");

        const res = await send(r, o.id);
        expect(res.status).toBe(200);
        const { data } = await json(res);
        expect(data.ticket).toMatchObject({ number: 1, table: "Mesa 1", covers: 2 });
        const byStation = Object.fromEntries(data.ticket.stations.map((s: Json) => [s.station, s.items.map((i: Json) => `${i.quantity} ${i.name}${i.notes ? ` (${i.notes})` : ""}`)]));
        expect(byStation).toEqual({ KITCHEN: ["2 Pollo guisado (sin cebolla)"], BAR: ["3 Cerveza"] });

        expect(itemOf(data.order, "Pollo guisado").status).toBe("SENT");
        expect(itemOf(data.order, "Agua").status).toBe("READY"); // no pasa por cocina
        expect((await send(r, o.id)).status).toBe(422); // nada pendiente
      });

      it("la pantalla de cocina lista lo enviado por estación y se marca listo", async () => {
        const r = await resto("rk2");
        const a = await tableWithOrder(r, 0);
        const b = await openOrder(r, 1);
        await addItem(r, b.id, r.pollo.id, "1");
        await send(r, a.id);
        await send(r, b.id);

        const kitchen = (await json(await get(`${R}/kitchen?station=KITCHEN`, r.cookie))).data as Json[];
        expect(kitchen.map((g) => g.table)).toEqual(["Mesa 1", "Mesa 2"]); // el más antiguo primero
        expect(kitchen[0]!.items.map((i: Json) => i.name)).toEqual(["Pollo guisado"]);
        const bar = (await json(await get(`${R}/kitchen?station=BAR`, r.cookie))).data as Json[];
        expect(bar).toHaveLength(1);
        expect(bar[0]!.items[0].name).toBe("Cerveza");

        const itemId = kitchen[0]!.items[0].id;
        expect((await post(`${R}/items/${itemId}/ready`, {}, r.cookie)).status).toBe(204);
        expect((await post(`${R}/items/${itemId}/ready`, {}, r.cookie)).status).toBe(409); // ya estaba listo
        const after = (await json(await get(`${R}/kitchen?station=KITCHEN`, r.cookie))).data as Json[];
        expect(after.map((g) => g.table)).toEqual(["Mesa 2"]);
        expect(itemOf(await getOrder(r, a.id), "Pollo guisado").status).toBe("READY");

        expect((await get(`${R}/kitchen?station=NONE`, r.cookie)).status).toBe(400);
        const salon = (await json(await get(`${R}/tables`, r.cookie))).data as Json[];
        expect(salon.find((t) => t.name === "Mesa 1")!.order).toMatchObject({ waiting: 1, ready: 1 }); // cerveza en el bar, pollo listo
      });
    });

    describe("cobro", () => {
      it("cobra la cuenta completa con propina legal, emite el e-NCF y cierra la mesa", async () => {
        const r = await resto("rb1");
        const order = await tableWithOrder(r);
        await send(r, order.id);

        const res = await bill(r, order.id);
        expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
        const { data } = await json(res);
        expect(data.closed).toBe(true);
        expect(data.document).toMatchObject({ status: "ISSUED", encf: "E320000000001", type: "E32" });
        expect(data.document.totals).toMatchObject({ subtotal: "694.91", tax: "125.09", propina: "69.49", total: "889.49" });
        expect(data.document.lines.map((l: Json) => l.name)).toEqual(["Pollo guisado", "Cerveza"]);
        expect(data.order.status).toBe("CLOSED");
        expect(data.order.items.every((i: Json) => i.remaining === "0")).toBe(true);

        // La mesa vuelve a estar libre.
        const salon = (await json(await get(`${R}/tables`, r.cookie))).data as Json[];
        expect(salon.find((t) => t.name === "Mesa 1")!.order).toBeNull();
        expect((await post(`${R}/orders`, { tableId: r.tables[0]!.id }, r.cookie)).status).toBe(201);
        // Y no se puede cobrar dos veces.
        expect((await bill(r, order.id)).status).toBe(409);
      });

      it("sin propina el total es el de la consumición", async () => {
        const r = await resto("rb2");
        const order = await tableWithOrder(r);
        const res = await bill(r, order.id, { propinaLegal: false, payments: [{ method: "CARD", amount: "820.00" }] });
        expect((await json(res)).data.document.totals).toMatchObject({ propina: "0.00", total: "820.00" });
      });

      it("divide la cuenta cobrando por partes y cierra al cobrar lo último", async () => {
        const r = await resto("rb3");
        const order = await tableWithOrder(r); // 2 pollos + 1 cerveza
        const pollo = itemOf(order, "Pollo guisado");
        const cerveza = itemOf(order, "Cerveza");

        // Primer cliente: 1 pollo (350.00 → base 296.61 + ITBIS 53.39; propina 29.66 → 379.66)
        const first = await bill(r, order.id, {
          items: [{ itemId: pollo.id, quantity: "1" }],
          payments: [{ method: "CASH", amount: "379.66" }],
        });
        expect(first.status, JSON.stringify(await first.clone().json())).toBe(201);
        const one = (await json(first)).data;
        expect(one.closed).toBe(false);
        expect(one.document.totals.total).toBe("379.66");
        expect(itemOf(one.order, "Pollo guisado")).toMatchObject({ billedQuantity: "1", remaining: "1" });

        // No se puede cobrar más de lo que queda, ni un producto ajeno.
        expect((await bill(r, order.id, { items: [{ itemId: pollo.id, quantity: "2" }] })).status).toBe(422);
        expect((await bill(r, order.id, { items: [{ itemId: randomUUID(), quantity: "1" }] })).status).toBe(422);
        expect((await bill(r, order.id, { items: [{ itemId: pollo.id, quantity: "0.5" }] })).status).toBe(422); // no se parte un pollo

        // El resto de la mesa: 1 pollo + 1 cerveza.
        const rest = await getOrder(r, order.id);
        expect(rest.totals.total).toBe("470.00");
        const second = await bill(r, order.id, { payments: [{ method: "CASH", amount: String(rest.totals.totalWithTip) }] });
        expect(second.status, JSON.stringify(await second.clone().json())).toBe(201);
        const last = (await json(second)).data;
        expect(last.closed).toBe(true);
        expect(last.document.encf).toBe("E320000000002");
        expect(cerveza.name).toBe("Cerveza");
      });

      it("si los pagos no suman, no se cobra nada y no se gasta ningún número", async () => {
        const r = await resto("rb4");
        const order = await tableWithOrder(r);
        const bad = await bill(r, order.id, { payments: [{ method: "CASH", amount: "800.00" }] });
        expect(bad.status).toBe(422);
        expect(await error(bad)).toMatch(/pagos/i);

        const after = await getOrder(r, order.id);
        expect(after.status).toBe("OPEN");
        expect(after.items.every((i: Json) => i.billedQuantity === "0")).toBe(true);
        expect((await json(await get("/v1/documents", r.cookie))).total).toBe(0);
        // El siguiente cobro correcto sigue siendo el e-NCF 1.
        expect((await json(await bill(r, order.id))).data.document.encf).toBe("E320000000001");
      });

      it("descuenta del inventario lo cobrado y anotar o enviar no lo toca", async () => {
        const r = await resto("rb5");
        await post("/v1/inventory/receipts", { productId: r.cerveza.id, branchId: r.branch.id, quantity: "24" }, r.cookie);
        const order = await tableWithOrder(r); // 1 cerveza
        await send(r, order.id);
        const stock = async () => ((await json(await get(`/v1/inventory/stock?branchId=${r.branch.id}`, r.cookie))).data as Json[]).find((x) => x.productId === r.cerveza.id)!.quantity;
        expect(await stock()).toBe("24");
        await bill(r, order.id);
        expect(await stock()).toBe("23");
      });

      it("factura de crédito fiscal exige cliente con RNC", async () => {
        const r = await resto("rb6");
        const company = (await json(await post("/v1/customers", { name: "Acme SRL", documentType: "RNC", documentNumber: "131246796" }, r.cookie))).data;
        const order = await tableWithOrder(r);
        const noRnc = await bill(r, order.id, { type: "E31" });
        expect(noRnc.status).toBe(422);
        expect(await error(noRnc)).toMatch(/RNC/);

        const ok = await bill(r, order.id, { type: "E31", customerId: company.id });
        expect(ok.status).toBe(201);
        expect((await json(ok)).data.document).toMatchObject({ type: "E31", encf: "E310000000001", buyerName: "Acme SRL" });
      });

      it("cobra a pesar de que el producto se desactive después de anotarlo", async () => {
        const r = await resto("rb7");
        const order = await tableWithOrder(r);
        await call(`/v1/products/${r.pollo.id}`, { method: "DELETE", cookie: r.cookie });
        expect((await bill(r, order.id)).status).toBe(201);
      });

      it("lo anulado no se cobra y lo ya cobrado no se puede anular ni cancelar", async () => {
        const r = await resto("rb8");
        const order = await tableWithOrder(r);
        await send(r, order.id);
        const cerveza = itemOf(order, "Cerveza");
        const pollo = itemOf(order, "Pollo guisado");
        await post(`${R}/orders/${order.id}/items/${cerveza.id}/void`, { reason: "La pidieron fría y no hay" }, r.cookie);

        const rest = await getOrder(r, order.id);
        expect(rest.totals.total).toBe("700.00");
        const res = await bill(r, order.id, { items: [{ itemId: pollo.id, quantity: "1" }], payments: [{ method: "CASH", amount: "379.66" }] });
        expect(res.status).toBe(201);
        expect((await bill(r, order.id, { items: [{ itemId: cerveza.id, quantity: "1" }] })).status).toBe(422); // anulado
        expect((await post(`${R}/orders/${order.id}/items/${pollo.id}/void`, { reason: "ya cobrado" }, r.cookie)).status).toBe(409);
        expect((await post(`${R}/orders/${order.id}/cancel`, { reason: "intento" }, r.cookie)).status).toBe(409);
      });

      it("dos cobros simultáneos de la misma mesa: uno cobra y el otro no", async () => {
        const r = await resto("rb9");
        const order = await tableWithOrder(r);
        const results = await Promise.all([bill(r, order.id), bill(r, order.id)]);
        const statuses = results.map((x) => x.status).sort();
        expect(statuses[0]).toBe(201);
        expect([409, 422]).toContain(statuses[1]);
        expect((await json(await get("/v1/documents", r.cookie))).total).toBe(1);
      });

      it("el cajero (member) opera la mesa de punta a punta, y las ventas aparecen en el reporte", async () => {
        const r = await resto("rb10");
        const waiter = await signUp("rb10w");
        await prisma.member.create({ data: { id: randomUUID(), organizationId: r.orgId, userId: waiter.userId, role: "member" } });
        const cookie = await setActive(r.orgId, waiter.cookie);

        const o = (await json(await post(`${R}/orders`, { tableId: r.tables[0]!.id }, cookie))).data;
        expect((await post(`${R}/orders/${o.id}/items`, { productId: r.pollo.id, quantity: "2" }, cookie)).status).toBe(201);
        expect((await post(`${R}/orders/${o.id}/send`, {}, cookie)).status).toBe(200);
        const total = (await json(await get(`${R}/orders/${o.id}`, cookie))).data.totals.totalWithTip;
        expect((await post(`${R}/orders/${o.id}/bill`, { payments: [{ method: "CASH", amount: total }] }, cookie)).status).toBe(201);

        const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Santo_Domingo" }).format(new Date());
        const sales = (await json(await get(`/v1/reports/sales?from=${today}&to=${today}`, r.cookie))).data;
        expect(sales.totals).toMatchObject({ documents: 1, propina: "59.32", net: "759.32" }); // 700.00 + 10 % de 593.22 sin ITBIS
      });
    });

    describe("carta: modificadores, cursos y combos", () => {
      const put = (path: string, body: unknown, cookie?: string) =>
        call(path, { method: "PUT", body: JSON.stringify(body), cookie });
      const product = async (r: Resto, body: Json) => {
        const res = await post("/v1/products", body, r.cookie);
        expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
        return (await json(res)).data as Json;
      };
      const group = (r: Resto, body: Json) => post(`${R}/modifier-groups`, body, r.cookie);
      const terminoBody = {
        name: "Término",
        minSelect: 1,
        maxSelect: 1,
        modifiers: [{ name: "Medio" }, { name: "Bien cocido" }],
      };
      const extrasBody = {
        name: "Extras",
        minSelect: 0,
        maxSelect: 2,
        modifiers: [
          { name: "Queso", price: "50.00" },
          { name: "Tocino", price: "60.00" },
          { name: "Huevo", price: "30.00" },
        ],
      };
      const stockOf = async (r: Resto, productId: string) =>
        ((await json(await get(`/v1/inventory/stock?branchId=${r.branch.id}`, r.cookie))).data as Json[]).find(
          (x) => x.productId === productId,
        )?.quantity;

      /** Hamburguesa RD$300.00 con «Término» (obligatorio) y «Extras» (hasta 2). */
      async function burger(r: Resto) {
        const termino = (await json(await group(r, terminoBody))).data as Json;
        const extras = (await json(await group(r, extrasBody))).data as Json;
        const hamburguesa = await product(r, { name: "Hamburguesa", price: "300.00", prepStation: "KITCHEN" });
        const cfg = await put(`${R}/products/${hamburguesa.id}/menu`, { modifierGroupIds: [termino.id, extras.id] }, r.cookie);
        expect(cfg.status).toBe(204);
        const mod = (g: Json, name: string) => (g.modifiers as Json[]).find((m) => m.name === name)!.id as string;
        return { termino, extras, hamburguesa, mod };
      }

      describe("grupos de modificadores", () => {
        it("crea, lista, edita y borra grupos con sus opciones", async () => {
          const r = await resto("cm1");
          const created = await group(r, extrasBody);
          expect(created.status).toBe(201);
          const g = (await json(created)).data as Json;
          expect(g).toMatchObject({ name: "Extras", minSelect: 0, maxSelect: 2, active: true, products: 0 });
          expect(g.modifiers.map((m: Json) => `${m.name}:${m.price}`)).toEqual(["Queso:50.00", "Tocino:60.00", "Huevo:30.00"]);
          expect((await group(r, extrasBody)).status).toBe(409); // mismo nombre

          // Editar: renombrar una opción, cambiar su precio, quitar otra y agregar una nueva.
          const [queso, tocino] = g.modifiers as [Json, Json, Json];
          const upd = await put(
            `${R}/modifier-groups/${g.id}`,
            {
              name: "Adicionales",
              minSelect: 0,
              maxSelect: 3,
              modifiers: [
                { id: queso.id, name: "Queso cheddar", price: "55.00" },
                { id: tocino.id, name: "Tocino", price: "60.00", active: false },
                { name: "Aguacate", price: "40.00" },
              ],
            },
            r.cookie,
          );
          expect(upd.status, JSON.stringify(await upd.clone().json())).toBe(200);
          const after = (await json(upd)).data as Json;
          expect(after).toMatchObject({ name: "Adicionales", maxSelect: 3 });
          expect(after.modifiers.map((m: Json) => `${m.name}:${m.price}:${m.active}`)).toEqual([
            "Queso cheddar:55.00:true",
            "Tocino:60.00:false",
            "Aguacate:40.00:true",
          ]);
          expect(after.modifiers[0].id).toBe(queso.id); // se conserva el id

          // Un intercambio de nombres no choca con la unicidad.
          const swap = await put(
            `${R}/modifier-groups/${g.id}`,
            {
              name: "Adicionales",
              modifiers: [
                { id: after.modifiers[0].id, name: "Aguacate", price: "40.00" },
                { id: after.modifiers[2].id, name: "Queso cheddar", price: "55.00" },
              ],
            },
            r.cookie,
          );
          expect(swap.status).toBe(200);

          const list = (await json(await get(`${R}/modifier-groups`, r.cookie))).data as Json[];
          expect(list.map((x) => x.name)).toEqual(["Adicionales"]);
          expect((await call(`${R}/modifier-groups/${g.id}`, { method: "DELETE", cookie: r.cookie })).status).toBe(204);
          expect(((await json(await get(`${R}/modifier-groups`, r.cookie))).data as Json[])).toEqual([]);
        });

        it("valida mínimos, máximos, nombres repetidos y precios", async () => {
          const r = await resto("cm2");
          const bad = (over: Json) => group(r, { ...extrasBody, ...over });
          expect((await bad({ minSelect: 3, maxSelect: 2 })).status).toBe(400);
          expect((await bad({ maxSelect: 0 })).status).toBe(400);
          expect((await bad({ minSelect: 4, maxSelect: 5 })).status).toBe(400); // más que las opciones activas
          expect((await bad({ modifiers: [] })).status).toBe(400);
          expect((await bad({ modifiers: [{ name: "A" }, { name: "a" }] })).status).toBe(400);
          expect((await bad({ modifiers: [{ name: "A", price: "-5" }] })).status).toBe(400);
          expect((await bad({ name: "" })).status).toBe(400);
        });

        it("el mesero lee los grupos pero no los administra; cada empresa ve los suyos", async () => {
          const a = await resto("cm3a");
          const b = await resto("cm3b");
          const g = (await json(await group(a, extrasBody))).data as Json;
          const waiter = await signUp("cm3w");
          await prisma.member.create({ data: { id: randomUUID(), organizationId: a.orgId, userId: waiter.userId, role: "member" } });
          const cookie = await setActive(a.orgId, waiter.cookie);
          expect((await get(`${R}/modifier-groups`, cookie)).status).toBe(200);
          expect((await post(`${R}/modifier-groups`, extrasBody, cookie)).status).toBe(403);
          expect((await put(`${R}/modifier-groups/${g.id}`, extrasBody, cookie)).status).toBe(403);
          expect((await call(`${R}/modifier-groups/${g.id}`, { method: "DELETE", cookie })).status).toBe(403);

          expect(((await json(await get(`${R}/modifier-groups`, b.cookie))).data as Json[])).toEqual([]);
          expect((await put(`${R}/modifier-groups/${g.id}`, extrasBody, b.cookie)).status).toBe(404);
          expect((await call(`${R}/modifier-groups/${g.id}`, { method: "DELETE", cookie: b.cookie })).status).toBe(404);
        });
      });

      describe("modificadores en la comanda", () => {
        it("la carta ofrece los grupos de cada producto con sus precios", async () => {
          const r = await resto("cm4");
          const { hamburguesa } = await burger(r);
          const menu = (await json(await get(`${R}/menu`, r.cookie))).data as Json[];
          const h = menu.find((p) => p.id === hamburguesa.id)!;
          expect(h.modifierGroups.map((g: Json) => `${g.name}(${g.minSelect}-${g.maxSelect})`)).toEqual(["Término(1-1)", "Extras(0-2)"]);
          expect(h.modifierGroups[1].modifiers.map((m: Json) => m.price)).toEqual(["50.00", "60.00", "30.00"]);
          expect(menu.find((p) => p.name === "Pollo guisado")!.modifierGroups).toEqual([]);
          const cfg = (await json(await get(`${R}/products/${hamburguesa.id}/menu`, r.cookie))).data;
          expect(cfg.modifierGroupIds).toHaveLength(2);
          // Filtros
          expect(((await json(await get(`${R}/menu?q=hambur`, r.cookie))).data as Json[]).map((p) => p.name)).toEqual(["Hamburguesa"]);
        });

        it("suma el recargo de las opciones al precio y lo cobra", async () => {
          const r = await resto("cm5");
          const { hamburguesa, termino, extras, mod } = await burger(r);
          const o = await openOrder(r);
          const res = await post(
            `${R}/orders/${o.id}/items`,
            { productId: hamburguesa.id, quantity: "2", notes: "sin cebolla", modifierIds: [mod(termino, "Medio"), mod(extras, "Queso"), mod(extras, "Tocino")] },
            r.cookie,
          );
          expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
          const order = (await json(res)).data as Json;
          const item = itemOf(order, "Hamburguesa");
          expect(item.unitPrice).toBe("410.00"); // 300 + 50 + 60
          expect(item.modifiers.map((m: Json) => `${m.name}:${m.price}`)).toEqual(["Medio:0.00", "Queso:50.00", "Tocino:60.00"]);
          expect(order.totals.total).toBe("820.00");

          // Cambiar el precio de la opción después no altera lo ya anotado.
          const g = (await json(await get(`${R}/modifier-groups`, r.cookie))).data as Json[];
          const ex = g.find((x) => x.name === "Extras")!;
          await put(`${R}/modifier-groups/${ex.id}`, { ...ex, modifiers: ex.modifiers.map((m: Json) => ({ ...m, price: "999.00" })) }, r.cookie);
          expect(itemOf(await getOrder(r, o.id), "Hamburguesa").unitPrice).toBe("410.00");

          // El comprobante dice qué se cobró y a qué precio.
          const billed = await post(`${R}/orders/${o.id}/bill`, { propinaLegal: false, payments: [{ method: "CASH", amount: "820.00" }] }, r.cookie);
          expect(billed.status, JSON.stringify(await billed.clone().json())).toBe(201);
          const line = (await json(billed)).data.document.lines[0];
          expect(line).toMatchObject({ name: "Hamburguesa", unitPrice: "410.00", quantity: "2" });
          expect(line.description).toBe("Medio, Queso, Tocino · sin cebolla");
        });

        it("exige el mínimo, respeta el máximo y rechaza opciones ajenas o repetidas", async () => {
          const r = await resto("cm6");
          const { hamburguesa, termino, extras, mod } = await burger(r);
          const o = await openOrder(r);
          const add = (modifierIds: string[]) => post(`${R}/orders/${o.id}/items`, { productId: hamburguesa.id, modifierIds }, r.cookie);

          const none = await add([]);
          expect(none.status).toBe(422);
          expect(await error(none)).toMatch(/Término/);
          expect((await add([mod(termino, "Medio"), mod(termino, "Bien cocido")])).status).toBe(422); // máximo 1
          expect((await add([mod(termino, "Medio"), mod(extras, "Queso"), mod(extras, "Tocino"), mod(extras, "Huevo")])).status).toBe(422); // máximo 2
          expect((await add([mod(termino, "Medio"), mod(termino, "Medio")])).status).toBe(422); // repetida
          expect((await add([mod(termino, "Medio"), randomUUID()])).status).toBe(422); // ajena
          // Una opción de otro producto tampoco vale.
          const other = await group(r, { name: "Salsas", modifiers: [{ name: "Ranch" }] });
          const ranch = ((await json(other)).data.modifiers as Json[])[0]!.id;
          expect((await add([mod(termino, "Medio"), ranch])).status).toBe(422);

          expect((await add([mod(termino, "Bien cocido")])).status).toBe(201);
          expect((await getOrder(r, o.id)).items).toHaveLength(1);
        });

        it("junta las líneas iguales y separa las que tienen opciones distintas", async () => {
          const r = await resto("cm7");
          const { hamburguesa, termino, extras, mod } = await burger(r);
          const o = await openOrder(r);
          const add = (modifierIds: string[]) => post(`${R}/orders/${o.id}/items`, { productId: hamburguesa.id, modifierIds }, r.cookie);
          await add([mod(termino, "Medio"), mod(extras, "Queso")]);
          await add([mod(extras, "Queso"), mod(termino, "Medio")]); // mismo conjunto, otro orden
          await add([mod(termino, "Medio")]);
          const items = (await getOrder(r, o.id)).items as Json[];
          expect(items.map((i) => `${i.quantity}:${i.unitPrice}`).sort()).toEqual(["1:300.00", "2:350.00"]);
        });

        it("las opciones desactivadas o de un grupo inactivo ya no se ofrecen", async () => {
          const r = await resto("cm8");
          const { hamburguesa, termino, extras, mod } = await burger(r);
          const o = await openOrder(r);
          const queso = mod(extras, "Queso");
          await put(`${R}/modifier-groups/${extras.id}`, { ...extras, modifiers: (extras.modifiers as Json[]).map((m) => ({ ...m, active: m.name !== "Queso" })) }, r.cookie);
          expect((await post(`${R}/orders/${o.id}/items`, { productId: hamburguesa.id, modifierIds: [mod(termino, "Medio"), queso] }, r.cookie)).status).toBe(422);
          const menu = (await json(await get(`${R}/menu`, r.cookie))).data as Json[];
          expect(menu.find((p) => p.id === hamburguesa.id)!.modifierGroups[1].modifiers.map((m: Json) => m.name)).toEqual(["Tocino", "Huevo"]);

          await put(`${R}/modifier-groups/${termino.id}`, { ...termino, active: false }, r.cookie);
          // Con el grupo obligatorio inactivo ya no se pide.
          expect((await post(`${R}/orders/${o.id}/items`, { productId: hamburguesa.id }, r.cookie)).status).toBe(201);
        });
      });

      describe("cursos", () => {
        it("el producto trae su curso y se puede cambiar al anotarlo o antes de enviar", async () => {
          const r = await resto("cu1");
          const flan = await product(r, { name: "Flan", price: "100.00", course: 3 });
          expect(flan.course).toBe(3);
          expect((await post("/v1/products", { name: "Malo", price: "1.00", course: 6 }, r.cookie)).status).toBe(400);
          expect((await patch(`/v1/products/${flan.id}`, { course: 0 }, r.cookie)).status).toBe(400);

          const o = await openOrder(r);
          const res = await post(`${R}/orders/${o.id}/items`, { productId: flan.id }, r.cookie);
          expect(itemOf((await json(res)).data, "Flan").course).toBe(3);
          const over = await post(`${R}/orders/${o.id}/items`, { productId: r.pollo.id, course: 2 }, r.cookie);
          const pollo = itemOf((await json(over)).data, "Pollo guisado");
          expect(pollo.course).toBe(2);

          const moved = await patch(`${R}/orders/${o.id}/items/${pollo.id}`, { course: 1 }, r.cookie);
          expect(itemOf((await json(moved)).data, "Pollo guisado").course).toBe(1);
          expect((await patch(`${R}/orders/${o.id}/items/${pollo.id}`, { course: 9 }, r.cookie)).status).toBe(400);
          // El mismo producto en otro curso es otra línea.
          await post(`${R}/orders/${o.id}/items`, { productId: r.pollo.id, course: 2 }, r.cookie);
          expect(((await getOrder(r, o.id)).items as Json[]).filter((i) => i.name === "Pollo guisado")).toHaveLength(2);
        });

        it("envía a cocina un curso a la vez", async () => {
          const r = await resto("cu2");
          const ensalada = await product(r, { name: "Ensalada", price: "150.00", prepStation: "KITCHEN", course: 1 });
          const flan = await product(r, { name: "Flan", price: "100.00", prepStation: "KITCHEN", course: 3 });
          const o = await openOrder(r);
          await addItem(r, o.id, ensalada.id);
          await addItem(r, o.id, r.pollo.id); // curso 1 por defecto
          await post(`${R}/orders/${o.id}/items`, { productId: r.cerveza.id, course: 2 }, r.cookie);
          await addItem(r, o.id, flan.id);

          const first = await post(`${R}/orders/${o.id}/send`, { course: 1 }, r.cookie);
          expect(first.status).toBe(200);
          const t1 = (await json(first)).data;
          expect(t1.ticket.course).toBe(1);
          expect(t1.ticket.stations[0].items.map((i: Json) => i.name).sort()).toEqual(["Ensalada", "Pollo guisado"]);
          const states = (order: Json) => Object.fromEntries((order.items as Json[]).map((i) => [i.name, i.status]));
          expect(states(t1.order)).toEqual({ Ensalada: "SENT", "Pollo guisado": "SENT", Cerveza: "PENDING", Flan: "PENDING" });

          // La cocina solo ve lo enviado; el postre espera.
          const kitchen = (await json(await get(`${R}/kitchen?station=KITCHEN`, r.cookie))).data as Json[];
          expect(kitchen[0]!.items.map((i: Json) => i.name).sort()).toEqual(["Ensalada", "Pollo guisado"]);

          // Un curso sin pendientes no se puede enviar.
          expect((await post(`${R}/orders/${o.id}/send`, { course: 1 }, r.cookie)).status).toBe(422);
          const second = await post(`${R}/orders/${o.id}/send`, { course: 2 }, r.cookie);
          expect((await json(second)).data.ticket.stations.map((s: Json) => s.station)).toEqual(["BAR"]);
          // Sin curso: todo lo que quede.
          const rest = await send(r, o.id);
          expect(states((await json(rest)).data.order)).toEqual({ Ensalada: "SENT", "Pollo guisado": "SENT", Cerveza: "SENT", Flan: "SENT" });
          expect((await post(`${R}/orders/${o.id}/send`, { course: 7 }, r.cookie)).status).toBe(400);
        });
      });

      describe("combos", () => {
        /** «Combo Pollo» RD$400.00: 1 pollo (cocina) + 2 cervezas (bar, con inventario). */
        async function combo(r: Resto, extra: Json = {}) {
          const c = await product(r, { name: "Combo Pollo", price: "400.00", ...extra });
          const cfg = await put(
            `${R}/products/${c.id}/menu`,
            { components: [{ productId: r.pollo.id, quantity: 1 }, { productId: r.cerveza.id, quantity: 2 }] },
            r.cookie,
          );
          expect(cfg.status).toBe(204);
          return c;
        }

        it("se configura con componentes y aparece en la carta", async () => {
          const r = await resto("co1");
          const c = await combo(r);
          const cfg = (await json(await get(`${R}/products/${c.id}/menu`, r.cookie))).data;
          expect(cfg.isCombo).toBe(true);
          expect(cfg.components.map((k: Json) => `${k.quantity} ${k.name}`).sort()).toEqual(["1 Pollo guisado", "2 Cerveza"]);
          const menu = (await json(await get(`${R}/menu`, r.cookie))).data as Json[];
          expect(menu.find((p) => p.id === c.id)).toMatchObject({ isCombo: true });
          expect((await json(await get(`/v1/products/${c.id}`, r.cookie))).data.isCombo).toBe(true);

          // Vaciar los componentes lo devuelve a producto normal.
          expect((await put(`${R}/products/${c.id}/menu`, { components: [] }, r.cookie)).status).toBe(204);
          expect((await json(await get(`/v1/products/${c.id}`, r.cookie))).data.isCombo).toBe(false);
        });

        it("rechaza combos inválidos", async () => {
          const r = await resto("co2");
          const c = await product(r, { name: "Combo X", price: "100.00" });
          const cfg = (components: Json[], extra: Json = {}) => put(`${R}/products/${c.id}/menu`, { components, ...extra }, r.cookie);
          expect((await cfg([{ productId: c.id, quantity: 1 }])).status).toBe(422); // a sí mismo
          expect((await cfg([{ productId: r.pollo.id, quantity: 1 }, { productId: r.pollo.id, quantity: 2 }])).status).toBe(422); // repetido
          expect((await cfg([{ productId: randomUUID(), quantity: 1 }])).status).toBe(422); // no existe
          expect((await cfg([{ productId: r.pollo.id, quantity: 0 }])).status).toBe(400);
          const g = (await json(await group(r, extrasBody))).data;
          expect((await cfg([{ productId: r.pollo.id, quantity: 1 }], { modifierGroupIds: [g.id] })).status).toBe(422); // combo sin modificadores
          expect((await put(`${R}/products/${r.pollo.id}/menu`, { modifierGroupIds: [randomUUID()] }, r.cookie)).status).toBe(422);
          expect((await put(`${R}/products/${randomUUID()}/menu`, {}, r.cookie)).status).toBe(404);

          // Un combo no contiene otro combo, ni un componente puede volverse combo.
          await cfg([{ productId: r.pollo.id, quantity: 1 }]);
          const outer = await product(r, { name: "Combo grande", price: "900.00" });
          expect((await put(`${R}/products/${outer.id}/menu`, { components: [{ productId: c.id, quantity: 1 }] }, r.cookie)).status).toBe(422);
          expect((await put(`${R}/products/${r.pollo.id}/menu`, { components: [{ productId: r.agua.id, quantity: 1 }] }, r.cookie)).status).toBe(422);
          // Ni uno con inventario propio, ni productos por peso como parte.
          const tracked = await product(r, { name: "Combo con stock", price: "10.00", trackInventory: true });
          expect((await put(`${R}/products/${tracked.id}/menu`, { components: [{ productId: r.agua.id, quantity: 1 }] }, r.cookie)).status).toBe(422);
          const peso = await product(r, { name: "Arroz", price: "10.00", allowsDecimals: true, unit: "LB" });
          expect((await put(`${R}/products/${c.id}/menu`, { components: [{ productId: peso.id, quantity: 1 }] }, r.cookie)).status).toBe(422);
          // Y un combo ya configurado no puede pasar a llevar inventario.
          expect((await patch(`/v1/products/${c.id}`, { trackInventory: true }, r.cookie)).status).toBe(422);
        });

        it("anota el combo como una línea que se cobra y sus partes que van a cocina y bar", async () => {
          const r = await resto("co3");
          const c = await combo(r);
          const o = await openOrder(r);
          const res = await addItem(r, o.id, c.id, "2");
          expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
          const order = (await json(res)).data as Json;

          const parent = itemOf(order, "Combo Pollo");
          const parts = (order.items as Json[]).filter((i) => i.parentItemId === parent.id);
          expect(parent).toMatchObject({ quantity: "2", unitPrice: "400.00", parentItemId: null });
          expect(parts.map((p) => `${p.quantity} ${p.name} ${p.unitPrice} ${p.station} ${p.remaining}`).sort()).toEqual([
            "2 Pollo guisado 0.00 KITCHEN 0",
            "4 Cerveza 0.00 BAR 0",
          ]);
          expect(order.totals.total).toBe("800.00"); // solo se cobra el combo
          expect((await patch(`${R}/orders/${o.id}/items/${parts[0]!.id}`, { quantity: "9" }, r.cookie)).status).toBe(409);
          expect((await post(`${R}/orders/${o.id}/items/${parts[0]!.id}/void`, {}, r.cookie)).status).toBe(409);

          // Cambiar los combos mantiene la proporción de las partes.
          const upd = await patch(`${R}/orders/${o.id}/items/${parent.id}`, { quantity: "3", notes: "sin hielo" }, r.cookie);
          const after = (await json(upd)).data as Json;
          const parts3 = (after.items as Json[]).filter((i) => i.parentItemId === parent.id);
          expect(parts3.map((p) => `${p.quantity} ${p.name} ${p.notes}`).sort()).toEqual(["3 Pollo guisado sin hielo", "6 Cerveza sin hielo"]);
          expect(after.totals.total).toBe("1200.00");

          // Cada combo es una línea aparte (no se juntan) y no admite fracciones ni modificadores.
          await addItem(r, o.id, c.id, "1");
          expect(((await getOrder(r, o.id)).items as Json[]).filter((i) => i.name === "Combo Pollo" && !i.parentItemId)).toHaveLength(2);
          expect((await addItem(r, o.id, c.id, "1.5")).status).toBe(422);
        });

        it("al enviar, las partes van a su estación y el combo queda listo; la cocina ve de qué combo son", async () => {
          const r = await resto("co4");
          const c = await combo(r);
          const o = await openOrder(r);
          await addItem(r, o.id, c.id, "1");
          const sent = (await json(await send(r, o.id))).data;
          const byStation = Object.fromEntries(sent.ticket.stations.map((s: Json) => [s.station, s.items.map((i: Json) => `${i.quantity} ${i.name} (${i.combo})`)]));
          expect(byStation).toEqual({ KITCHEN: ["1 Pollo guisado (Combo Pollo)"], BAR: ["2 Cerveza (Combo Pollo)"] });
          expect(itemOf(sent.order, "Combo Pollo").status).toBe("READY");

          const kitchen = (await json(await get(`${R}/kitchen?station=KITCHEN`, r.cookie))).data as Json[];
          expect(kitchen[0]!.items[0]).toMatchObject({ name: "Pollo guisado", combo: "Combo Pollo", quantity: "1" });
          const salon = (await json(await get(`${R}/tables`, r.cookie))).data as Json[];
          expect(salon[0]!.order).toMatchObject({ items: 1, waiting: 2 }); // el combo cuenta como un producto
        });

        it("anular un combo enviado anula sus partes; uno sin enviar se quita completo", async () => {
          const r = await resto("co5");
          const c = await combo(r);
          const o = await openOrder(r, 0);
          const o2 = await openOrder(r, 1);

          const p = itemOf((await json(await addItem(r, o.id, c.id, "1"))).data, "Combo Pollo");
          await send(r, o.id);
          const voided = await post(`${R}/orders/${o.id}/items/${p.id}/void`, { reason: "Cliente se fue" }, r.cookie);
          const items = ((await json(voided)).data.items as Json[]);
          expect(items).toHaveLength(3);
          expect(items.every((i) => i.status === "VOID")).toBe(true);
          expect((await json(await get(`${R}/kitchen?station=KITCHEN`, r.cookie))).data).toEqual([]);

          const q = itemOf((await json(await addItem(r, o2.id, c.id, "1"))).data, "Combo Pollo");
          const removed = await post(`${R}/orders/${o2.id}/items/${q.id}/void`, {}, r.cookie);
          expect((await json(removed)).data.items).toEqual([]);
        });

        it("cobrar el combo factura una línea y descuenta del inventario sus componentes", async () => {
          const r = await resto("co6");
          const c = await combo(r);
          await post("/v1/inventory/receipts", { productId: r.cerveza.id, branchId: r.branch.id, quantity: "24" }, r.cookie);
          const o = await openOrder(r);
          const parent = itemOf((await json(await addItem(r, o.id, c.id, "2"))).data, "Combo Pollo");
          await send(r, o.id);
          expect(await stockOf(r, r.cerveza.id)).toBe("24"); // anotar o enviar no toca el inventario

          // Primero 1 de 2 combos: 2 cervezas.
          const first = await bill(r, o.id, { propinaLegal: false, items: [{ itemId: parent.id, quantity: "1" }], payments: [{ method: "CASH", amount: "400.00" }] });
          expect(first.status, JSON.stringify(await first.clone().json())).toBe(201);
          const d1 = (await json(first)).data;
          expect(d1.closed).toBe(false);
          expect(d1.document.lines.map((l: Json) => `${l.name} x${l.quantity}`)).toEqual(["Combo Pollo x1"]);
          expect(await stockOf(r, r.cerveza.id)).toBe("22");

          // El resto cierra la mesa y descuenta las otras 2.
          const second = await bill(r, o.id, { propinaLegal: false, payments: [{ method: "CASH", amount: "400.00" }] });
          expect(second.status).toBe(201);
          expect((await json(second)).data.closed).toBe(true);
          expect(await stockOf(r, r.cerveza.id)).toBe("20");
          const movements = (await json(await get(`/v1/inventory/movements?productId=${r.cerveza.id}&type=SALE`, r.cookie))).data as Json[];
          expect(movements.map((m) => m.quantity).sort()).toEqual(["-2", "-2"]);
        });

        it("sin existencia suficiente de un componente no se cobra nada", async () => {
          const r = await resto("co7");
          await patch("/v1/inventory/settings", { allowNegativeStock: false }, r.cookie);
          const c = await combo(r);
          await post("/v1/inventory/receipts", { productId: r.cerveza.id, branchId: r.branch.id, quantity: "1" }, r.cookie);
          const o = await openOrder(r);
          await addItem(r, o.id, c.id, "1"); // necesita 2 cervezas
          const res = await bill(r, o.id, { propinaLegal: false, payments: [{ method: "CASH", amount: "400.00" }] });
          expect(res.status).toBe(422);
          expect(await error(res)).toMatch(/Cerveza/);
          const after = await getOrder(r, o.id);
          expect(after.status).toBe("OPEN");
          expect((await json(await get("/v1/documents", r.cookie))).total).toBe(0);
          expect(await stockOf(r, r.cerveza.id)).toBe("1");
          // Con el siguiente cobro correcto, el e-NCF sigue siendo el 1.
          await post("/v1/inventory/receipts", { productId: r.cerveza.id, branchId: r.branch.id, quantity: "5" }, r.cookie);
          expect((await json(await bill(r, o.id, { propinaLegal: false, payments: [{ method: "CASH", amount: "400.00" }] }))).data.document.encf).toBe("E320000000001");
        });

        it("cobrar un combo sin enviar deja sus partes como entregadas", async () => {
          const r = await resto("co8");
          const c = await combo(r);
          const o = await openOrder(r);
          await addItem(r, o.id, c.id, "1");
          const res = await bill(r, o.id, { propinaLegal: false, payments: [{ method: "CASH", amount: "400.00" }] });
          expect(res.status).toBe(201);
          const order = (await json(res)).data.order as Json;
          expect(order.status).toBe("CLOSED");
          expect((order.items as Json[]).map((i) => i.status)).toEqual(["READY", "READY", "READY"]);
          expect((await json(await get(`${R}/kitchen?station=KITCHEN`, r.cookie))).data).toEqual([]);
        });

        it("un componente desactivado impide anotar el combo, y los combos aislados por empresa", async () => {
          const r = await resto("co9");
          const other = await resto("co9b");
          const c = await combo(r);
          expect((await put(`${R}/products/${c.id}/menu`, { components: [{ productId: other.pollo.id, quantity: 1 }] }, r.cookie)).status).toBe(422);
          await call(`/v1/products/${r.pollo.id}`, { method: "DELETE", cookie: r.cookie });
          const o = await openOrder(r);
          const res = await addItem(r, o.id, c.id, "1");
          expect(res.status).toBe(422);
          expect(await error(res)).toMatch(/Pollo guisado/);
          expect(((await json(await get(`${R}/menu`, other.cookie))).data as Json[]).some((p) => p.isCombo)).toBe(false);
          expect((await get(`${R}/products/${c.id}/menu`, other.cookie)).status).toBe(404);
        });
      });
    });

    describe("aislamiento", () => {
      it("cada empresa ve solo sus mesas y comandas", async () => {
        const a = await resto("ra1");
        const b = await resto("ra2");
        const order = await tableWithOrder(a);

        expect((await get(`${R}/orders/${order.id}`, b.cookie)).status).toBe(404);
        expect((await send(b, order.id)).status).toBe(404);
        expect((await bill(b, order.id)).status).toBe(404);
        expect((await post(`${R}/orders`, { tableId: a.tables[1]!.id }, b.cookie)).status).toBe(422);
        expect((await post(`${R}/orders/${order.id}/items`, { productId: b.pollo.id }, b.cookie)).status).toBe(404);
        const salonB = (await json(await get(`${R}/tables`, b.cookie))).data as Json[];
        expect(salonB.every((t) => t.order === null)).toBe(true);
        expect((await json(await get(`${R}/kitchen?station=KITCHEN`, b.cookie))).data).toEqual([]);
      });

      it("el producto guarda su estación de preparación", async () => {
        const r = await resto("ra3");
        expect(r.pollo.prepStation).toBe("KITCHEN");
        expect(r.agua.prepStation).toBe("NONE");
        const upd = await patch(`/v1/products/${r.agua.id}`, { prepStation: "BAR" }, r.cookie);
        expect((await json(upd)).data).toMatchObject({ prepStation: "BAR", name: "Agua" });
      });
    });
  });

  // ───────────── Turnos de caja ─────────────

  describe("turnos de caja", () => {
    const S = "/v1/shifts";
    /** Empresa con una caja y secuencias E32/E34. */
    async function caja(label: string) {
      const b = await billing(label, { seqs: [["E32", 1, 100], ["E34", 1, 50]] });
      const res = await post("/v1/terminals", { branchId: b.branch.id, name: "Caja 1", code: "C1" }, b.cookie);
      expect(res.status).toBe(201);
      const terminal = (await json(res)).data as Json;
      return { ...b, terminal };
    }
    type Caja = Awaited<ReturnType<typeof caja>>;

    const open = (c: Caja, amount = "1000.00", cookie = c.cookie) =>
      post(S, { terminalId: c.terminal.id, openingAmount: amount }, cookie);
    const close = (c: Caja, id: string, body: Json, cookie = c.cookie) => post(`${S}/${id}/close`, body, cookie);
    const current = async (c: Caja, cookie = c.cookie) =>
      (await json(await get(`${S}/current?terminalId=${c.terminal.id}`, cookie))).data as Json | null;
    /** Vende RD$236.00 en la caja (dos productos de RD$118.00) con el medio de pago indicado. */
    async function sell(c: Caja, method = "CASH") {
      const d = await createDraft(c, { terminalId: c.terminal.id, payments: [{ method, amount: "236.00" }] });
      const res = await issue(c, d.id);
      expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
      return (await json(res)).data as Json;
    }
    const cashier = async (c: Caja, label: string) => {
      const u = await signUp(label);
      await prisma.member.create({ data: { id: randomUUID(), organizationId: c.orgId, userId: u.userId, role: "member" } });
      return setActive(c.orgId, u.cookie);
    };

    describe("apertura", () => {
      it("abre un turno con su fondo y lo muestra como el turno actual", async () => {
        const c = await caja("sh1");
        expect(await current(c)).toBeNull();
        const res = await open(c, "1500.50");
        expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
        const shift = (await json(res)).data as Json;
        expect(shift).toMatchObject({ status: "OPEN", openingAmount: "1500.50", closedAt: null, countedCash: null });
        expect(shift.terminal).toMatchObject({ code: "C1" });
        expect(shift.openedBy.name).toMatch(/Usuario/);

        const now = (await current(c))!;
        expect(now.id).toBe(shift.id);
        expect(now.report).toMatchObject({ documents: 0, openingAmount: "1500.50", expectedCash: "1500.50", cashReceived: "0.00", net: "0.00" });
      });

      it("el fondo es opcional (cero) y no puede ser negativo", async () => {
        const c = await caja("sh2");
        expect((await post(S, { terminalId: c.terminal.id, openingAmount: "-5" }, c.cookie)).status).toBe(400);
        expect((await post(S, { terminalId: c.terminal.id, openingAmount: "abc" }, c.cookie)).status).toBe(400);
        const res = await post(S, { terminalId: c.terminal.id }, c.cookie);
        expect((await json(res)).data.openingAmount).toBe("0.00");
      });

      it("una caja tiene un solo turno abierto, aunque lo intenten a la vez", async () => {
        const c = await caja("sh3");
        const results = await Promise.all(Array.from({ length: 4 }, () => open(c)));
        expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409]);
        expect((await open(c)).status).toBe(409);
      });

      it("rechaza cajas inexistentes, inactivas o de otra empresa", async () => {
        const c = await caja("sh4");
        const other = await caja("sh4b");
        expect((await post(S, { terminalId: randomUUID() }, c.cookie)).status).toBe(422);
        expect((await post(S, { terminalId: other.terminal.id }, c.cookie)).status).toBe(422);
        await patch(`/v1/terminals/${c.terminal.id}`, { active: false }, c.cookie);
        expect((await open(c)).status).toBe(422);
        expect((await get(S)).status).toBe(401);
      });
    });

    describe("informe y cierre", () => {
      it("el informe suma ventas por forma de pago, resta notas de crédito y calcula el efectivo esperado", async () => {
        const c = await caja("sh5");
        const shift = (await json(await open(c, "1000.00"))).data as Json;
        const first = await sell(c, "CASH");
        await sell(c, "CARD");
        const note = await createDraft(c, {
          type: "E34",
          terminalId: c.terminal.id,
          referencedDocumentId: first.id,
          modificationCode: 3,
          lines: [{ name: "Ajuste", unitPrice: "50.00", tax: "EXENTO", quantity: "1" }],
          payments: [],
        });
        expect((await issue(c, note.id)).status).toBe(200);

        const x = (await current(c))!.report;
        expect(x).toMatchObject({
          documents: 3,
          sales: { subtotal: "400.00", tax: "72.00", propina: "0.00", total: "472.00" },
          credits: "50.00",
          net: "422.00",
          payments: { CARD: "236.00", CASH: "236.00" },
          cashReceived: "236.00",
          expectedCash: "1236.00",
        });
        expect(x.byType.E32).toEqual({ count: 2, total: "472.00" });
        expect(x.byType.E34).toEqual({ count: 1, total: "50.00" });
        // Los comprobantes quedan marcados con su turno.
        const doc = (await json(await get(`/v1/documents/${first.id}`, c.cookie))).data;
        expect(doc.shiftId).toBe(shift.id);
      });

      it("cierra con el cuadre y congela el informe Z; el turno cerrado no se toca más", async () => {
        const c = await caja("sh6");
        const shift = (await json(await open(c, "1000.00"))).data as Json;
        await sell(c, "CASH");

        const res = await close(c, shift.id, { countedCash: "1236.00" });
        expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
        const closed = (await json(res)).data as Json;
        expect(closed).toMatchObject({ status: "CLOSED", countedCash: "1236.00", expectedCash: "1236.00", difference: "0.00" });
        expect(closed.closedBy.id).toBe(closed.openedBy.id);
        expect(closed.report).toMatchObject({ documents: 1, expectedCash: "1236.00", countedCash: "1236.00", difference: "0.00" });

        expect((await close(c, shift.id, { countedCash: "1.00" })).status).toBe(409);
        expect(await current(c)).toBeNull();
        const detail = (await json(await get(`${S}/${shift.id}`, c.cookie))).data;
        expect(detail.report).toEqual(closed.report);
        // Lo que se venda después ya no entra en ese turno; el siguiente turno parte de cero.
        const later = await sell(c, "CASH");
        expect((await json(await get(`/v1/documents/${later.id}`, c.cookie))).data.shiftId).toBeNull();
        const next = (await json(await open(c, "200.00"))).data as Json;
        expect((await current(c))!.report).toMatchObject({ documents: 0, expectedCash: "200.00" });
        expect(next.id).not.toBe(shift.id);
      });

      it("una diferencia de efectivo exige el motivo y queda registrada", async () => {
        const c = await caja("sh7");
        const shift = (await json(await open(c, "1000.00"))).data as Json;
        await sell(c, "CASH"); // esperado 1236.00

        const short = await close(c, shift.id, { countedCash: "1200.00" });
        expect(short.status).toBe(422);
        expect(await error(short)).toMatch(/diferencia/);
        expect((await current(c))!.status).toBe("OPEN"); // nada cambió

        const ok = await close(c, shift.id, { countedCash: "1200.00", notes: "Faltaron 36 pesos del cambio" });
        expect((await json(ok)).data).toMatchObject({ difference: "-36.00", notes: "Faltaron 36 pesos del cambio" });

        const c2 = await caja("sh7b");
        const s2 = (await json(await open(c2, "100.00"))).data as Json;
        const over = await close(c2, s2.id, { countedCash: "150.00", notes: "Propina en la gaveta" });
        expect((await json(over)).data.difference).toBe("50.00");
        expect((await close(c2, s2.id, { countedCash: "-1", notes: "x" })).status).toBe(400);
      });

      it("un comprobante preparado antes de abrir el turno entra al turno en que se emite", async () => {
        const c = await caja("sh8");
        const draft = await createDraft(c, { terminalId: c.terminal.id, payments: [{ method: "CASH", amount: "236.00" }] });
        const shift = (await json(await open(c))).data as Json;
        const issued = (await json(await issue(c, draft.id))).data;
        expect(issued.shiftId).toBe(shift.id);
        // Sin terminal (facturación desde el back-office) no hay turno.
        const web = await createDraft(c);
        expect((await json(await issue(c, web.id))).data.shiftId).toBeNull();
        expect((await current(c))!.report.documents).toBe(1);
      });

      it("emisiones y cierre simultáneos: cada comprobante cae en el informe o fuera del turno, nunca se pierde", async () => {
        const c = await caja("sh9");
        const shift = (await json(await open(c, "0"))).data as Json;
        const drafts = await Promise.all(
          Array.from({ length: 5 }, () => createDraft(c, { terminalId: c.terminal.id, payments: [{ method: "CASH", amount: "236.00" }] })),
        );
        const [closeRes, ...issues] = await Promise.all([
          close(c, shift.id, { countedCash: "0.00", notes: "Cierre durante ventas" }),
          ...drafts.map((d) => issue(c, d.id)),
        ]);
        expect(issues.every((r) => r.status === 200)).toBe(true);
        expect(closeRes.status, JSON.stringify(await closeRes.clone().json())).toBe(200);

        // Lo contado en el informe Z es exactamente lo que quedó atado al turno.
        const z = (await json(await get(`${S}/${shift.id}`, c.cookie))).data.report;
        // (El listado no trae el turno: se consulta el detalle de cada comprobante.)
        const docs = await Promise.all(drafts.map(async (d) => (await json(await get(`/v1/documents/${d.id}`, c.cookie))).data as Json));
        const attached = docs.filter((d) => d.shiftId === shift.id).length;
        expect(z.documents).toBe(attached);
      });
    });

    describe("permisos", () => {
      it("el cajero abre su turno y lo cierra; otro cajero no ve ni cierra turnos ajenos, el administrador sí", async () => {
        const c = await caja("sh10");
        const ana = await cashier(c, "sh10a");
        const luis = await cashier(c, "sh10l");

        const shift = (await json(await open(c, "500.00", ana))).data as Json;
        expect((await current(c, ana))!.id).toBe(shift.id);
        expect((await get(`${S}/current?terminalId=${c.terminal.id}`, luis)).status).toBe(403);
        expect((await get(`${S}/${shift.id}`, luis)).status).toBe(404);
        expect((await close(c, shift.id, { countedCash: "500.00" }, luis)).status).toBe(403);
        expect((await open(c, "0", luis)).status).toBe(409); // la caja está en uso

        const mine = (await json(await get(S, luis))).data as Json[];
        expect(mine).toEqual([]);
        expect(((await json(await get(S, ana))).data as Json[]).map((s) => s.id)).toEqual([shift.id]);
        expect(((await json(await get(S, c.cookie))).data as Json[]).map((s) => s.id)).toEqual([shift.id]);

        // El administrador puede cerrar el turno de otra persona.
        const res = await close(c, shift.id, { countedCash: "500.00" }, c.cookie);
        expect(res.status).toBe(200);
        const closedShift = (await json(res)).data;
        expect(closedShift.openedBy.id).not.toBe(closedShift.closedBy.id);
        // Y el cajero cierra el suyo.
        const own = (await json(await open(c, "10.00", luis))).data as Json;
        expect((await close(c, own.id, { countedCash: "10.00" }, luis)).status).toBe(200);
      });

      it("filtra el listado por caja, estado y fechas, y pagina", async () => {
        const c = await caja("sh11");
        const a = (await json(await open(c, "1.00"))).data as Json;
        await close(c, a.id, { countedCash: "1.00" });
        await open(c, "2.00");

        const list = async (q: string) => (await json(await get(`${S}${q}`, c.cookie))) as Json;
        expect((await list("")).data.map((s: Json) => s.openingAmount)).toEqual(["2.00", "1.00"]); // el más reciente primero
        expect((await list("?status=OPEN")).data).toHaveLength(1);
        expect((await list("?status=CLOSED")).data[0].id).toBe(a.id);
        expect((await list(`?terminalId=${randomUUID()}`)).total).toBe(0);
        const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Santo_Domingo" }).format(new Date());
        expect((await list(`?from=${today}&to=${today}`)).total).toBe(2);
        expect((await list("?from=2020-01-01&to=2020-01-02")).total).toBe(0);
        const page = await list("?pageSize=1&page=2");
        expect(page).toMatchObject({ total: 2, page: 2, pageSize: 1 });
        expect(page.data).toHaveLength(1);
        expect((await get(`${S}?status=otro`, c.cookie)).status).toBe(400);
      });

      it("cada empresa ve solo sus turnos", async () => {
        const a = await caja("sh12a");
        const b = await caja("sh12b");
        const shift = (await json(await open(a))).data as Json;
        expect((await get(`${S}/${shift.id}`, b.cookie)).status).toBe(404);
        expect((await close(b, shift.id, { countedCash: "0" })).status).toBe(404);
        expect(((await json(await get(S, b.cookie))).data as Json[])).toEqual([]);
        expect(await current({ ...b, terminal: a.terminal } as Caja, b.cookie)).toBeNull();
      });
    });
  });

  // ───────────── Sincronización con la caja ─────────────

  describe("sincronización con la caja", () => {
    const Y = "/v1/sync";

    async function pos(label: string, seqTo = 100) {
      const b = await billing(label, { seqs: [["E32", 1, seqTo], ["E31", 1, 50]] });
      const t = await post("/v1/terminals", { branchId: b.branch.id, name: "Caja 1", code: "C1" }, b.cookie);
      expect(t.status).toBe(201);
      return { ...b, terminal: (await json(t)).data as Json };
    }
    type Pos = Awaited<ReturnType<typeof pos>>;

    const block = (p: Pos, size: number, type = "E32", terminalId = p.terminal.id, cookie = p.cookie) =>
      post(`${Y}/sequence-blocks`, { terminalId, ecfType: type, size }, cookie);
    const encfOf = (type: string, n: number) => `E${type.slice(1)}${String(n).padStart(10, "0")}`;
    const saleBody = (p: Pos, n: number, over: Json = {}) => ({
      clientId: randomUUID(),
      terminalId: p.terminal.id,
      type: "E32",
      encf: encfOf("E32", n),
      issuedAt: "2026-10-20T15:30:00.000Z",
      lines: [{ productId: p.product.id, name: "Producto 118", quantity: "2", unitPrice: "118.00", tax: "ITBIS18", priceIncludesTax: true }],
      payments: [{ method: "CASH", amount: "236.00" }],
      total: "236.00",
      ...over,
    });
    const upload = (p: Pos, body: Json, cookie = p.cookie) => post(`${Y}/sales`, body, cookie);

    describe("catálogo", () => {
      it("baja productos, clientes, categorías y datos fiscales, y luego solo lo que cambió", async () => {
        const p = await pos("sy1");
        await post("/v1/categories", { name: "Bebidas" }, p.cookie);
        await post("/v1/customers", { name: "Cliente Uno", documentType: "RNC", documentNumber: "131246796" }, p.cookie);

        const first = (await json(await get(`${Y}/catalog`, p.cookie))) as Json;
        expect(first.hasMore).toBe(false);
        expect(first.data.products.map((x: Json) => x.name)).toEqual(["Producto 118"]);
        expect(first.data.products[0]).toMatchObject({ price: "118.00", tax: "ITBIS18", priceIncludesTax: true, active: true, barcode: null });
        expect(first.data.customers[0]).toMatchObject({ name: "Cliente Uno", documentType: "RNC", documentNumber: "131246796" });
        expect(first.data.categories.map((x: Json) => x.name)).toEqual(["Bebidas"]);
        expect(first.data.company).toMatchObject({ legalName: "Empresa de Prueba SRL", rnc: "101001577" });

        // Sin cambios: nada nuevo y el cursor se conserva.
        const same = (await json(await get(`${Y}/catalog?cursor=${first.cursor}`, p.cookie))) as Json;
        expect(same.data.products).toEqual([]);
        expect(same.data.customers).toEqual([]);
        expect(same.cursor).toBe(first.cursor);

        // Un cambio y un producto nuevo (y uno desactivado, que también baja).
        await patch(`/v1/products/${p.product.id}`, { price: "130.00" }, p.cookie);
        const nuevo = (await json(await post("/v1/products", { name: "Agua", price: "50.00", barcode: "7461" }, p.cookie))).data;
        await call(`/v1/products/${nuevo.id}`, { method: "DELETE", cookie: p.cookie });
        const delta = (await json(await get(`${Y}/catalog?cursor=${first.cursor}`, p.cookie))) as Json;
        expect(delta.data.products.map((x: Json) => `${x.name}:${x.price}:${x.active}`)).toEqual(["Producto 118:130.00:true", "Agua:50.00:false"]);
        expect(delta.data.customers).toEqual([]);
      });

      it("pagina con límite sin saltarse ni repetir filas", async () => {
        const p = await pos("sy2");
        for (let i = 0; i < 6; i++) await post("/v1/products", { name: `Prod ${i}`, price: "10.00" }, p.cookie);
        const seen: string[] = [];
        let cursor = "";
        for (let guard = 0; guard < 10; guard++) {
          const page = (await json(await get(`${Y}/catalog?limit=3${cursor ? `&cursor=${cursor}` : ""}`, p.cookie))) as Json;
          seen.push(...page.data.products.map((x: Json) => x.id));
          cursor = page.cursor;
          if (!page.hasMore) break;
        }
        expect(seen).toHaveLength(7); // el de billing() + 6
        expect(new Set(seen).size).toBe(7);
      });

      it("valida el cursor y aísla por empresa", async () => {
        const a = await pos("sy3a");
        const b = await pos("sy3b");
        expect((await get(`${Y}/catalog?cursor=basura`, a.cookie)).status).toBe(422);
        expect((await get(`${Y}/catalog?limit=0`, a.cookie)).status).toBe(400);
        expect((await get(`${Y}/catalog`)).status).toBe(401);
        await post("/v1/products", { name: "Solo de A", price: "1.00" }, a.cookie);
        const names = ((await json(await get(`${Y}/catalog`, b.cookie))).data.products as Json[]).map((x) => x.name);
        expect(names).not.toContain("Solo de A");
      });
    });

    describe("bloques de e-NCF", () => {
      it("corta un bloque del final del rango general y lo entrega a la caja", async () => {
        const p = await pos("sy4");
        const res = await block(p, 30);
        expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
        const b = (await json(res)).data as Json;
        expect(b).toMatchObject({ terminalId: p.terminal.id, ecfType: "E32", fromNumber: 71, toNumber: 100, nextNumber: 71, remaining: 30 });

        const seqs = ((await json(await get("/v1/sequences", p.cookie))).data as Json[]).filter((s) => s.ecfType === "E32");
        const general = seqs.find((s) => !s.terminalId)!;
        expect(general).toMatchObject({ fromNumber: 1, toNumber: 70 });
        expect((await json(await get(`${Y}/sequence-blocks?terminalId=${p.terminal.id}`, p.cookie))).data).toHaveLength(1);

        // La nube nunca asigna números del bloque: al agotar el rango general ya no se puede emitir en línea.
        const sell = async () => {
          const d = await createDraft(p, { terminalId: p.terminal.id });
          return (await issue(p, d.id)).status;
        };
        expect(await sell()).toBe(200);
        const next = (await json(await post("/v1/documents/" + (await createDraft(p)).id + "/issue", {}, p.cookie))).data.encf;
        expect(next).toBe(encfOf("E32", 2)); // sigue por el general, no por el bloque
      });

      it("la emisión en línea no toca el bloque de la caja", async () => {
        const p = await pos("sy5", 10);
        expect((await block(p, 9)).status).toBe(201); // general queda con 1 número
        const d1 = await createDraft(p, { terminalId: p.terminal.id });
        expect((await json(await issue(p, d1.id))).data.encf).toBe(encfOf("E32", 1));
        const d2 = await createDraft(p, { terminalId: p.terminal.id });
        const second = await issue(p, d2.id);
        expect(second.status).toBe(422); // los 9 números del bloque pertenecen a la caja
        expect(await error(second)).toMatch(/No hay una secuencia vigente/);
      });

      it("no entrega más de lo que hay y los bloques simultáneos no se solapan", async () => {
        const p = await pos("sy6", 100);
        expect((await block(p, 101)).status).toBe(422);
        const results = await Promise.all([block(p, 40), block(p, 40), block(p, 40)]);
        expect(results.map((r) => r.status).sort()).toEqual([201, 201, 422]);
        const blocks = (await Promise.all(results.filter((r) => r.status === 201).map(async (r) => (await json(r)).data))) as Json[];
        const [a, b] = blocks.sort((x, y) => x.fromNumber - y.fromNumber);
        expect(a!.toNumber).toBeLessThan(b!.fromNumber);
        expect(a!.toNumber - a!.fromNumber + 1).toBe(40);
      });

      it("rechaza cajas inválidas, tipos que no son de venta y tamaños fuera de rango", async () => {
        const p = await pos("sy7");
        const other = await pos("sy7b");
        expect((await block(p, 10, "E32", randomUUID())).status).toBe(422);
        expect((await block(p, 10, "E32", other.terminal.id)).status).toBe(422); // de otra empresa
        expect((await block(p, 0)).status).toBe(400);
        expect((await block(p, 5001)).status).toBe(400);
        expect((await block(p, 10, "E33")).status).toBe(400);
        expect((await block(p, 10, "E31")).status).toBe(201);
        await patch(`/v1/terminals/${p.terminal.id}`, { active: false }, p.cookie);
        expect((await block(p, 10)).status).toBe(422);
      });

      it("el cajero (member) puede pedir el bloque de su caja", async () => {
        const p = await pos("sy8");
        const u = await signUp("sy8c");
        await prisma.member.create({ data: { id: randomUUID(), organizationId: p.orgId, userId: u.userId, role: "member" } });
        const cookie = await setActive(p.orgId, u.cookie);
        expect((await block(p, 10, "E32", p.terminal.id, cookie)).status).toBe(201);
      });
    });

    describe("subida de ventas", () => {
      it("crea el comprobante emitido con el e-NCF y la fecha de la caja, y avanza el bloque", async () => {
        const p = await pos("sy9");
        const b = (await json(await block(p, 20))).data as Json; // 81..100
        const body = saleBody(p, b.fromNumber);
        const res = await upload(p, body);
        expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
        const doc = (await json(res)).data as Json;
        expect(doc).toMatchObject({ status: "ISSUED", encf: encfOf("E32", 81), type: "E32", duplicate: false, total: "236.00" });
        expect(doc.issuedAt).toBe("2026-10-20T15:30:00.000Z");
        expect(doc.totals).toMatchObject({ subtotal: "200.00", tax: "36.00", total: "236.00" });

        const detail = (await json(await get(`/v1/documents/${doc.id}`, p.cookie))).data;
        expect(detail).toMatchObject({ terminalId: p.terminal.id, shiftId: null });
        expect(detail.payments).toHaveLength(1);
        const after = ((await json(await get(`${Y}/sequence-blocks?terminalId=${p.terminal.id}`, p.cookie))).data as Json[])[0]!;
        expect(after).toMatchObject({ nextNumber: 82, remaining: 19 });
      });

      it("reintentar la misma venta no duplica nada", async () => {
        const p = await pos("sy10");
        const b = (await json(await block(p, 10))).data as Json;
        const body = saleBody(p, b.fromNumber);
        const first = await upload(p, body);
        const again = await upload(p, body);
        expect(first.status).toBe(201);
        expect(again.status).toBe(200);
        const [x, y] = [(await json(first)).data, (await json(again)).data];
        expect(y).toMatchObject({ id: x.id, encf: x.encf, duplicate: true });
        expect((await json(await get("/v1/documents", p.cookie))).total).toBe(1);
      });

      it("subidas simultáneas de la misma venta dan un solo comprobante", async () => {
        const p = await pos("sy11");
        const b = (await json(await block(p, 10))).data as Json;
        const body = saleBody(p, b.fromNumber);
        const results = await Promise.all(Array.from({ length: 4 }, () => upload(p, body)));
        expect(results.every((r) => r.status === 200 || r.status === 201)).toBe(true);
        expect(new Set(await Promise.all(results.map(async (r) => (await json(r)).data.id))).size).toBe(1);
        expect((await json(await get("/v1/documents", p.cookie))).total).toBe(1);
      });

      it("solo acepta e-NCF del bloque de esa caja, del tipo correcto y sin usar", async () => {
        const p = await pos("sy12");
        const other = (await json(await post("/v1/terminals", { branchId: p.branch.id, name: "Caja 2", code: "C2" }, p.cookie))).data as Json;
        const mine = (await json(await block(p, 10))).data as Json; // 91..100
        const theirs = (await json(await block(p, 10, "E32", other.id))).data as Json; // 81..90

        const outside = await upload(p, saleBody(p, 5));
        expect(outside.status).toBe(422);
        expect(await error(outside)).toMatch(/no pertenece a un bloque/);
        expect((await upload(p, saleBody(p, theirs.fromNumber))).status).toBe(422); // número de la otra caja
        expect((await upload(p, saleBody(p, mine.fromNumber, { encf: "E310000000091" }))).status).toBe(422); // tipo distinto del e-NCF
        expect((await upload(p, saleBody(p, mine.fromNumber, { encf: "basura" }))).status).toBe(400);
        expect((await upload(p, saleBody(p, mine.fromNumber, { terminalId: randomUUID() }))).status).toBe(422);

        expect((await upload(p, saleBody(p, mine.fromNumber))).status).toBe(201);
        const reused = await upload(p, saleBody(p, mine.fromNumber)); // otro clientId con el mismo número
        expect(reused.status).toBe(409);
        // Y no se pierde el siguiente número.
        expect((await upload(p, saleBody(p, mine.fromNumber + 1))).status).toBe(201);
      });

      it("el total de la caja debe coincidir con el de la nube", async () => {
        const p = await pos("sy13");
        const b = (await json(await block(p, 10))).data as Json;
        const bad = await upload(p, saleBody(p, b.fromNumber, { total: "235.00" }));
        expect(bad.status).toBe(422);
        expect(await error(bad)).toMatch(/no coincide/);
        const short = await upload(p, saleBody(p, b.fromNumber, { payments: [{ method: "CASH", amount: "100.00" }] }));
        expect(short.status).toBe(422); // los pagos no suman
        expect((await json(await get("/v1/documents", p.cookie))).total).toBe(0);
        // Nada se quemó: el mismo número sirve después.
        expect((await upload(p, saleBody(p, b.fromNumber))).status).toBe(201);
      });

      it("respeta los precios impresos aunque el producto cambie o se desactive, y no rechaza por inventario", async () => {
        const p = await pos("sy14");
        await patch("/v1/inventory/settings", { allowNegativeStock: false }, p.cookie);
        await patch(`/v1/products/${p.product.id}`, { trackInventory: true }, p.cookie);
        const b = (await json(await block(p, 10))).data as Json;

        await patch(`/v1/products/${p.product.id}`, { price: "999.00", active: false }, p.cookie);
        const res = await upload(p, saleBody(p, b.fromNumber));
        expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
        const doc = (await json(await get(`/v1/documents/${(await json(res)).data.id}`, p.cookie))).data;
        expect(doc.lines[0]).toMatchObject({ unitPrice: "118.00", quantity: "2" });
        // La venta ya ocurrió: el inventario queda en negativo en vez de rechazarla.
        const moves = (await json(await get(`/v1/inventory/movements?productId=${p.product.id}&type=SALE`, p.cookie))).data as Json[];
        expect(moves.map((m) => m.quantity)).toEqual(["-2"]);
        expect(moves[0]!.balanceAfter).toBe("-2");
      });

      it("aplica las reglas del comprador y usa al cliente sincronizado", async () => {
        const p = await pos("sy15");
        const b = (await json(await block(p, 20, "E31"))).data as Json; // 31..50
        const e31 = (n: number, over: Json = {}) => saleBody(p, n, { type: "E31", encf: encfOf("E31", n), ...over });
        const noRnc = await upload(p, e31(b.fromNumber));
        expect(noRnc.status).toBe(422);
        expect(await error(noRnc)).toMatch(/RNC/);

        const customer = (await json(await post("/v1/customers", { name: "Acme SRL", documentType: "RNC", documentNumber: "131246796" }, p.cookie))).data;
        const ok = await upload(p, e31(b.fromNumber, { customerId: customer.id }));
        expect(ok.status, JSON.stringify(await ok.clone().json())).toBe(201);
        expect((await json(ok)).data).toMatchObject({ type: "E31", buyerName: "Acme SRL", encf: encfOf("E31", b.fromNumber) });
      });

      it("la propina legal y los pagos mixtos se suben tal como se cobraron", async () => {
        const p = await pos("sy16");
        const b = (await json(await block(p, 10))).data as Json;
        const res = await upload(
          p,
          saleBody(p, b.fromNumber, {
            propinaLegal: true,
            total: "259.60", // 236.00 + 10 % de 200.00 (subtotal sin ITBIS) = 256.00; con ITBIS de la propina no aplica
            payments: [{ method: "CASH", amount: "100.00" }, { method: "CARD", amount: "156.00" }],
          }),
        );
        expect(res.status, JSON.stringify(await res.clone().json())).toBe(422);
        const ok = await upload(
          p,
          saleBody(p, b.fromNumber, {
            propinaLegal: true,
            total: "256.00",
            payments: [{ method: "CASH", amount: "100.00" }, { method: "CARD", amount: "156.00" }],
          }),
        );
        expect(ok.status, JSON.stringify(await ok.clone().json())).toBe(201);
        expect((await json(ok)).data.totals).toMatchObject({ propina: "20.00", total: "256.00" });
      });

      it("las ventas subidas no se atan al turno abierto y cada empresa queda aislada", async () => {
        const a = await pos("sy17a");
        const other = await pos("sy17b");
        const b = (await json(await block(a, 10))).data as Json;
        await post("/v1/shifts", { terminalId: a.terminal.id, openingAmount: "0" }, a.cookie);
        const doc = (await json(await upload(a, saleBody(a, b.fromNumber)))).data;
        expect((await json(await get(`/v1/documents/${doc.id}`, a.cookie))).data.shiftId).toBeNull();

        // Otra empresa no puede subir al bloque ajeno ni ver el comprobante.
        expect((await upload(other, saleBody(a, b.fromNumber, { terminalId: a.terminal.id }), other.cookie)).status).toBe(422);
        expect((await get(`/v1/documents/${doc.id}`, other.cookie)).status).toBe(404);
        expect((await get(`${Y}/sequence-blocks?terminalId=${a.terminal.id}`, other.cookie)).status).toBe(200);
        expect(((await json(await get(`${Y}/sequence-blocks?terminalId=${a.terminal.id}`, other.cookie))).data as Json[])).toEqual([]);
        expect((await post(`${Y}/sales`, saleBody(a, b.fromNumber))).status).toBe(401);
      });
    });
  });

  // ───────────── La caja (apps/pos) contra la API real ─────────────

  describe("caja offline de punta a punta", () => {
    const PASSWORD = "una-clave-bien-larga-123";
    const toApp = (net: { up: boolean; dropResponses?: boolean }): FetchLike => async (url, init) => {
      if (!net.up) throw new TypeError("fetch failed");
      const u = new URL(url);
      const res = await app.request(u.pathname + u.search, init);
      if (net.dropResponses && u.pathname === "/v1/sync/sales") throw new TypeError("fetch failed"); // la nube recibió, la caja no se enteró
      return res;
    };

    /** Empresa con caja, producto con código de barras e inventario, y un cliente con RNC. */
    async function tienda(label: string) {
      const b = await billing(label, { seqs: [["E32", 1, 500], ["E31", 1, 100], ["E34", 1, 100]] });
      const t = (await json(await post("/v1/terminals", { branchId: b.branch.id, name: "Caja 1", code: "C1" }, b.cookie))).data as Json;
      const producto = (await json(await post("/v1/products", { name: "Cafe 118", price: "118.00", barcode: "7461234", trackInventory: true }, b.cookie))).data as Json;
      await post("/v1/inventory/receipts", { productId: producto.id, branchId: b.branch.id, quantity: "10" }, b.cookie);
      const cliente = (await json(await post("/v1/customers", { name: "Acme SRL", documentType: "RNC", documentNumber: "131246796" }, b.cookie))).data as Json;
      return { ...b, terminal: t, producto, cliente, email: `${label}-${tag}@example.com` };
    }
    type Tienda = Awaited<ReturnType<typeof tienda>>;

    const policy = { types: ["E32", "E31"] as ("E32" | "E31")[], size: 50, low: 10 };
    async function conectar(t: Tienda, net: { up: boolean; dropResponses?: boolean }, dbPath = ":memory:") {
      const engine = PosEngine.open({ dbPath, fetch: toApp(net), policy });
      const { organizations } = await engine.signIn({ serverUrl: "http://api.test", email: t.email, password: PASSWORD });
      const org = organizations.find((o) => o.id === t.orgId)!;
      const first = await engine.selectTerminal({ organization: org, terminalId: t.terminal.id });
      return { engine, first };
    }
    const stockOf = async (t: Tienda) =>
      ((await json(await get(`/v1/inventory/stock?branchId=${t.branch.id}`, t.cookie))).data as Json[]).find((s) => s.productId === t.producto.id)?.quantity;

    it("configura la caja, vende sin internet y sube las ventas al volver la conexión", async () => {
      const t = await tienda("cajaoff1");
      const net = { up: true };
      const { engine, first } = await conectar(t, net);

      // Primera sincronización: catálogo, datos fiscales y un bloque de e-NCF por tipo.
      expect(first).toMatchObject({ online: true, authRequired: false, blocks: { requested: 2, error: null } });
      expect(first.catalog!.products).toBeGreaterThanOrEqual(2);
      let state = engine.state();
      expect(state).toMatchObject({ stage: "ready", signedIn: true, pendingSales: 0, numbers: { E32: 50, E31: 50 } });
      expect(state.terminal).toMatchObject({ code: "C1" });
      expect(state.organization?.id).toBe(t.orgId);
      expect(state.company).toMatchObject({ legalName: "Empresa de Prueba SRL" });

      // Sin internet: el lector, el catálogo y la venta siguen funcionando.
      net.up = false;
      const cafe = engine.productByBarcode("7461234")!;
      expect(cafe).toMatchObject({ name: "Cafe 118", priceCents: 11800 });
      const acme = engine.customers("acme")[0]!;
      const r1 = engine.sell({ type: "E32", lines: [{ productId: cafe.id, quantity: "2" }], payments: [{ method: "CASH", amount: "236.00" }] });
      const r2 = engine.sell({ type: "E31", customerId: acme.id, lines: [{ productId: cafe.id, quantity: "1" }], payments: [{ method: "CARD", amount: "118.00" }] });
      expect(r1.sale.encf).toBe("E320000000451"); // el bloque sale del final del rango general (451–500)
      expect(r2.sale.encf).toBe("E310000000051");
      expect(engine.state()).toMatchObject({ pendingSales: 2, numbers: { E32: 49, E31: 49 } });

      const offline = await engine.sync();
      expect(offline).toMatchObject({ online: false, sales: { pending: 2 } });
      expect((await json(await get("/v1/documents", t.cookie))).total).toBe(0);

      // Vuelve la conexión: las ventas suben con el e-NCF y la fecha que se imprimieron.
      net.up = true;
      const online = await engine.sync();
      expect(online).toMatchObject({ online: true, sales: { uploaded: 2, duplicates: 0, rejected: 0, pending: 0 } });
      const docs = (await json(await get("/v1/documents?pageSize=10", t.cookie))).data as Json[];
      expect(docs.map((d) => d.encf).sort()).toEqual(["E310000000051", "E320000000451"]);
      expect(docs.every((d) => d.status === "ISSUED")).toBe(true);
      const cloud1 = docs.find((d) => d.encf === "E320000000451")!;
      expect(cloud1.issuedAt).toBe(r1.sale.issuedAt);
      expect(cloud1.total).toBe("236.00");
      expect(await stockOf(t)).toBe("7"); // 10 − 2 − 1
      expect(engine.sales().map((s) => s.status)).toEqual(["SYNCED", "SYNCED"]);

      // Otra ronda no repite nada, y la nube sigue facturando en línea por el rango general sin chocar con la caja.
      expect((await engine.sync()).sales).toMatchObject({ uploaded: 0, duplicates: 0, pending: 0 });
      const draft = await createDraft(t, { terminalId: t.terminal.id });
      expect((await json(await issue(t, draft.id))).data.encf).toBe("E320000000001");
      engine.close();
    });

    it("si se pierde la respuesta de la nube, el reintento no duplica la venta", async () => {
      const t = await tienda("cajaoff2");
      const net = { up: true, dropResponses: false };
      const { engine } = await conectar(t, net);
      const cafe = engine.productByBarcode("7461234")!;
      engine.sell({ type: "E32", lines: [{ productId: cafe.id, quantity: "1" }], payments: [{ method: "CASH", amount: "118.00" }] });

      net.dropResponses = true; // la nube guarda la venta pero la caja no recibe la respuesta
      const lost = await engine.sync();
      expect(lost.online).toBe(false);
      expect(engine.state().pendingSales).toBe(1);
      expect((await json(await get("/v1/documents", t.cookie))).total).toBe(1);

      net.dropResponses = false;
      const again = await engine.sync();
      expect(again.sales).toMatchObject({ uploaded: 0, duplicates: 1, pending: 0 });
      expect((await json(await get("/v1/documents", t.cookie))).total).toBe(1);
      expect(await stockOf(t)).toBe("9"); // se descontó una sola vez
      engine.close();
    });

    it("recuerda todo al reabrir el programa: ventas pendientes, bloques y sesión", async () => {
      const t = await tienda("cajaoff3");
      const file = join(tmpdir(), `pos-${randomUUID()}.sqlite`);
      const net = { up: true };
      try {
        const a = await conectar(t, net, file);
        const cafe = a.engine.productByBarcode("7461234")!;
        net.up = false;
        a.engine.sell({ type: "E32", lines: [{ productId: cafe.id, quantity: "1" }], payments: [{ method: "CASH", amount: "118.00" }] });
        a.engine.close();

        // "Reinicio": la caja arranca otra vez, sin conexión primero.
        const b = PosEngine.open({ dbPath: file, fetch: toApp(net), policy });
        expect(b.state()).toMatchObject({ stage: "ready", pendingSales: 1, signedIn: true, numbers: { E32: 49, E31: 50 } });
        expect(b.productByBarcode("7461234")?.name).toBe("Cafe 118");
        const next = b.sell({ type: "E32", lines: [{ productId: cafe.id, quantity: "1" }], payments: [{ method: "CASH", amount: "118.00" }] });
        expect(next.sale.encf).toBe("E320000000452"); // continúa la numeración, no repite

        net.up = true;
        expect((await b.sync()).sales).toMatchObject({ uploaded: 2, pending: 0 });
        expect((await json(await get("/v1/documents", t.cookie))).total).toBe(2);
        b.close();
      } finally {
        await rm(file, { force: true });
        await rm(`${file}-wal`, { force: true });
        await rm(`${file}-shm`, { force: true });
      }
    });

    it("con la sesión cerrada la caja sigue vendiendo y al iniciar sesión de nuevo sincroniza lo pendiente", async () => {
      const t = await tienda("cajaoff4");
      const net = { up: true };
      const { engine } = await conectar(t, net);
      const cafe = engine.productByBarcode("7461234")!;
      await engine.signOut();
      expect(engine.state().signedIn).toBe(false);
      engine.sell({ type: "E32", lines: [{ productId: cafe.id, quantity: "1" }], payments: [{ method: "CASH", amount: "118.00" }] });
      expect(await engine.sync()).toMatchObject({ authRequired: true, sales: { pending: 1 } });

      await engine.signIn({ serverUrl: "http://api.test", email: t.email, password: PASSWORD });
      expect(engine.state()).toMatchObject({ signedIn: true, stage: "ready", pendingSales: 1 });
      expect((await engine.sync()).sales).toMatchObject({ uploaded: 1, pending: 0 });
      // Una contraseña incorrecta no pierde nada.
      await expect(engine.signIn({ serverUrl: "http://api.test", email: t.email, password: "mala-clave-123" })).rejects.toMatchObject({ status: 401 });
      expect(engine.state().pendingSales).toBe(0);
      engine.close();
    });

    it("al agotarse los números la caja avisa y vuelve a vender cuando la nube entrega otro bloque", async () => {
      const t = await tienda("cajaoff5");
      const net = { up: true };
      const small = { types: ["E32"] as "E32"[], size: 2, low: 1 };
      const engine = PosEngine.open({ dbPath: ":memory:", fetch: toApp(net), policy: small });
      const { organizations } = await engine.signIn({ serverUrl: "http://api.test", email: t.email, password: PASSWORD });
      await engine.selectTerminal({ organization: organizations.find((o) => o.id === t.orgId)!, terminalId: t.terminal.id });
      const cafe = engine.productByBarcode("7461234")!;
      const sell = () => engine.sell({ type: "E32", lines: [{ productId: cafe.id, quantity: "1" }], payments: [{ method: "CASH", amount: "118.00" }] });
      sell();
      sell();
      net.up = false;
      expect(() => sell()).toThrow(/No quedan números de E32/);
      net.up = true;
      const sync = await engine.sync(); // sube las 2 y pide un bloque nuevo
      expect(sync).toMatchObject({ sales: { uploaded: 2 }, blocks: { requested: 1 } });
      expect(sell().sale.encf).toBe("E320000000497");
      engine.close();
    });
    it("PIN, turno y devolución: todo se hace sin internet y la nube lo recibe completo y en orden", async () => {
      const t = await tienda("cajaoff6");
      const put = (path: string, body: unknown, cookie: string) => call(path, { method: "PUT", body: JSON.stringify(body), cookie });
      // La nube: PIN del dueño y de una cajera.
      const ana = await signUp("cajaoff6a");
      await prisma.member.create({ data: { id: randomUUID(), organizationId: t.orgId, userId: ana.userId, role: "member" } });
      const anaCookie = await setActive(t.orgId, ana.cookie);
      expect((await put("/v1/pins/me", { pin: "2580" }, t.cookie)).status).toBe(204);
      expect((await put("/v1/pins/me", { pin: "4096" }, anaCookie)).status).toBe(204);

      const net = { up: true };
      const engine = PosEngine.open({ dbPath: ":memory:", fetch: toApp(net), policy: { types: ["E32", "E34"], size: 50, low: 10 } });
      const { organizations } = await engine.signIn({ serverUrl: "http://api.test", email: t.email, password: PASSWORD });
      await engine.selectTerminal({ organization: organizations.find((o) => o.id === t.orgId)!, terminalId: t.terminal.id });

      // Con PIN configurado la caja está bloqueada hasta identificarse.
      expect(engine.state()).toMatchObject({ pinRequired: true, locked: true, cashier: null });
      expect(engine.cashiers().map((c) => c.name).sort()).toEqual(["Usuario cajaoff6", "Usuario cajaoff6a"]);
      const cafe = engine.productByBarcode("7461234")!;
      const line = { productId: cafe.id, quantity: "2" };
      expect(() => engine.sell({ type: "E32", lines: [line], payments: [{ method: "CASH", amount: "236.00" }] })).toThrow(/Identifícate/);

      // Sin internet: PIN equivocado, PIN correcto, turno, venta, devolución y cierre.
      net.up = false;
      await expect(engine.unlock(ana.userId, "0000")).rejects.toThrow("PIN incorrecto");
      expect((await engine.unlock(ana.userId, "4096")).name).toBe("Usuario cajaoff6a");
      expect(engine.state()).toMatchObject({ locked: false, cashier: { userId: ana.userId } });

      const shift = engine.openShift("1000");
      const sale = engine.sell({ type: "E32", lines: [line], payments: [{ method: "CASH", amount: "236.00" }] });
      expect(sale.cashierName).toBe("Usuario cajaoff6a");
      const refund = engine.refund({ saleId: sale.sale.id, items: [{ index: 0, quantity: "1" }], method: "CASH" });
      expect(refund.sale).toMatchObject({ type: "E34", encf: "E340000000051", refundOf: sale.sale.encf, total: "118.00" });
      const closed = engine.closeShift({ countedCash: "1118.00" }); // 1000 + 236 − 118
      expect(closed.report).toMatchObject({ expectedCash: "1118.00", difference: "0.00", credits: "118.00", net: "118.00" });
      engine.lock();
      expect(() => engine.sell({ type: "E32", lines: [line], payments: [{ method: "CASH", amount: "236.00" }] })).toThrow(/Identifícate/);

      // Vuelve internet: sube el turno, la venta, la nota de crédito y el cierre.
      net.up = true;
      const report = await engine.sync();
      expect(report).toMatchObject({ online: true, error: null, shiftErrors: [], sales: { uploaded: 2, pending: 0 } });

      const cloudShift = ((await json(await get("/v1/shifts", t.cookie))).data as Json[])[0]!;
      expect(cloudShift).toMatchObject({ status: "CLOSED", openingAmount: "1000.00", expectedCash: "1118.00", countedCash: "1118.00", difference: "0.00" });
      expect(cloudShift.openedBy.id).toBe(ana.userId);
      const detail = (await json(await get(`/v1/shifts/${cloudShift.id}`, t.cookie))).data;
      expect(detail.report).toMatchObject({ documents: 2, credits: "118.00", net: "118.00", payments: { CASH: "118.00" } });

      const docs = (await json(await get("/v1/documents?pageSize=10", t.cookie))).data as Json[];
      expect(docs.map((d) => d.type).sort()).toEqual(["E32", "E34"]);
      const nc = docs.find((d) => d.type === "E34")!;
      expect(nc).toMatchObject({ referencedEncf: sale.sale.encf, total: "118.00" });
      const owners = await withTenant(prisma, t.orgId).document.findMany({ select: { type: true, createdById: true, shiftId: true, returnsStock: true } });
      expect(owners.every((d) => d.createdById === ana.userId && d.shiftId === cloudShift.id)).toBe(true);
      expect(owners.find((d) => d.type === "E34")!.returnsStock).toBe(true);
      expect(await stockOf(t)).toBe("9"); // 10 − 2 vendidos + 1 devuelto

      // Una segunda ronda no repite nada.
      expect((await engine.sync()).sales).toMatchObject({ uploaded: 0, duplicates: 0, pending: 0 });
      expect(engine.shifts()[0]).toMatchObject({ synced: true });

      // La empresa exige turno: la caja no vende sin uno abierto.
      await send("PUT", "/v1/company", { rnc: "1-01-00157-7", legalName: "Empresa de Prueba SRL", address: "Calle Principal 1, Santo Domingo", environment: "TEST", requireShift: true }, t.cookie);
      await engine.sync();
      await engine.unlock(ana.userId, "4096");
      expect(engine.state().requireShift).toBe(true);
      expect(() => engine.sell({ type: "E32", lines: [line], payments: [{ method: "CASH", amount: "236.00" }] })).toThrow(/Abre un turno/);
      engine.openShift("0");
      expect(engine.sell({ type: "E32", lines: [line], payments: [{ method: "CASH", amount: "236.00" }] }).sale.status).toBe("PENDING");
      expect(shift.id).toBeTruthy();
      engine.close();
    });

    it("la cajera ve solo su propio PIN al sincronizar, y una venta de otra persona se atribuye a quien se identificó", async () => {
      const t = await tienda("cajaoff7");
      const ana = await signUp("cajaoff7a");
      await prisma.member.create({ data: { id: randomUUID(), organizationId: t.orgId, userId: ana.userId, role: "member" } });
      const anaCookie = await setActive(t.orgId, ana.cookie);
      await call("/v1/pins/me", { method: "PUT", body: JSON.stringify({ pin: "4096" }), cookie: anaCookie });
      await call("/v1/pins/me", { method: "PUT", body: JSON.stringify({ pin: "2580" }), cookie: t.cookie });

      // La caja se configura con la cuenta de la cajera: solo conoce su PIN.
      const net = { up: true };
      const engine = PosEngine.open({ dbPath: ":memory:", fetch: toApp(net), policy: { types: ["E32"], size: 10, low: 2 } });
      await engine.signIn({ serverUrl: "http://api.test", email: `cajaoff7a-${tag}@example.com`, password: PASSWORD });
      await engine.selectTerminal({ organization: { id: t.orgId, name: "x" }, terminalId: t.terminal.id });
      expect(engine.cashiers().map((c) => c.userId)).toEqual([ana.userId]);
      await engine.unlock(ana.userId, "4096");
      const cafe = engine.productByBarcode("7461234")!;
      engine.sell({ type: "E32", lines: [{ productId: cafe.id, quantity: "1" }], payments: [{ method: "CASH", amount: "118.00" }] });
      expect((await engine.sync()).sales.uploaded).toBe(1);
      expect((await withTenant(prisma, t.orgId).document.findMany({ select: { createdById: true } }))[0]!.createdById).toBe(ana.userId);
      engine.close();
    });

  });

  // ───────────── Caja: PIN, turnos y devoluciones ─────────────

  describe("caja: PIN, turnos y devoluciones", () => {
    const Y = "/v1/sync";
    const put = (path: string, body: unknown, cookie?: string) =>
      call(path, { method: "PUT", body: JSON.stringify(body), cookie });
    const del = (path: string, cookie?: string) => call(path, { method: "DELETE", cookie });

    async function caja(label: string) {
      const b = await billing(label, { seqs: [["E32", 1, 500], ["E34", 1, 100]] });
      const t = (await json(await post("/v1/terminals", { branchId: b.branch.id, name: "Caja 1", code: "C1" }, b.cookie))).data as Json;
      // Producto con inventario (10 en existencia).
      await patch(`/v1/products/${b.product.id}`, { trackInventory: true }, b.cookie);
      await post("/v1/inventory/receipts", { productId: b.product.id, branchId: b.branch.id, quantity: "10" }, b.cookie);
      return { ...b, terminal: t };
    }
    type Caja = Awaited<ReturnType<typeof caja>>;
    const member = async (c: Caja, label: string) => {
      const u = await signUp(label);
      await prisma.member.create({ data: { id: randomUUID(), organizationId: c.orgId, userId: u.userId, role: "member" } });
      return { ...u, cookie: await setActive(c.orgId, u.cookie) };
    };
    const block = async (c: Caja, type: string, size = 20) => {
      const res = await post(`${Y}/sequence-blocks`, { terminalId: c.terminal.id, ecfType: type, size }, c.cookie);
      expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
      return (await json(res)).data as Json;
    };
    const encf = (type: string, n: number) => `E${type.slice(1)}${String(n).padStart(10, "0")}`;
    const sale = (c: Caja, n: number, over: Json = {}) => ({
      clientId: randomUUID(),
      terminalId: c.terminal.id,
      type: "E32",
      encf: encf("E32", n),
      issuedAt: "2026-10-20T15:30:00.000Z",
      lines: [{ productId: c.product.id, name: "Producto 118", quantity: "2", unitPrice: "118.00", tax: "ITBIS18", priceIncludesTax: true }],
      payments: [{ method: "CASH", amount: "236.00" }],
      total: "236.00",
      ...over,
    });
    /** Nota de crédito por `qty` unidades del producto de RD$118.00. */
    const credit = (c: Caja, n: number, original: string, qty: number, over: Json = {}) => ({
      clientId: randomUUID(),
      terminalId: c.terminal.id,
      type: "E34",
      encf: encf("E34", n),
      issuedAt: "2026-10-20T16:00:00.000Z",
      referencedEncf: original,
      modificationCode: 3,
      returnsStock: true,
      lines: [{ productId: c.product.id, name: "Producto 118", quantity: String(qty), unitPrice: "118.00", tax: "ITBIS18", priceIncludesTax: true }],
      payments: [{ method: "CASH", amount: (118 * qty).toFixed(2) }],
      total: (118 * qty).toFixed(2),
      ...over,
    });
    const upload = (c: Caja, body: Json, cookie = c.cookie) => post(`${Y}/sales`, body, cookie);
    const stockOf = async (c: Caja) =>
      ((await json(await get(`/v1/inventory/stock?branchId=${c.branch.id}`, c.cookie))).data as Json[]).find((s) => s.productId === c.product.id)?.quantity;

    describe("PIN de cajero", () => {
      it("cada quien define el suyo; el administrador define o quita el de otros y ve quién tiene", async () => {
        const c = await caja("pn1");
        const ana = await member(c, "pn1a");
        const luis = await member(c, "pn1l");

        expect((await put("/v1/pins/me", { pin: "2580" }, ana.cookie)).status).toBe(204);
        expect((await put(`/v1/pins/${luis.userId}`, { pin: "4096" }, c.cookie)).status).toBe(204);
        const list = (await json(await get("/v1/pins", c.cookie))).data as Json[];
        expect(list.find((m) => m.userId === ana.userId)).toMatchObject({ hasPin: true, role: "member" });
        expect(list.find((m) => m.userId === luis.userId)!.hasPin).toBe(true);
        expect(list.find((m) => m.userId === c.userId)!.hasPin).toBe(false); // el dueño aún no
        expect(JSON.stringify(list)).not.toMatch(/pbkdf2|2580|4096/); // nunca se devuelve el PIN ni su resumen

        // Cambiarlo es sobrescribir; el cajero no administra a otros ni ve el listado.
        expect((await put("/v1/pins/me", { pin: "7391" }, ana.cookie)).status).toBe(204);
        expect((await put(`/v1/pins/${luis.userId}`, { pin: "7391" }, ana.cookie)).status).toBe(403);
        expect((await get("/v1/pins", ana.cookie)).status).toBe(403);
        expect((await del(`/v1/pins/${luis.userId}`, ana.cookie)).status).toBe(403);
        expect((await del(`/v1/pins/${ana.userId}`, ana.cookie)).status).toBe(204); // el suyo, sí
        expect((await del(`/v1/pins/${ana.userId}`, ana.cookie)).status).toBe(404); // ya no tenía
        expect((await del(`/v1/pins/${luis.userId}`, c.cookie)).status).toBe(204); // admin quita el de otro
      });

      it("rechaza PIN débiles y a quien no es de la empresa", async () => {
        const c = await caja("pn2");
        const other = await caja("pn2b");
        for (const pin of ["12", "1234", "1111", "abcd", "1234567", ""]) {
          expect((await put("/v1/pins/me", { pin }, c.cookie)).status, pin).toBe(400);
        }
        const res = await put("/v1/pins/me", { pin: "1111" }, c.cookie);
        expect(await error(res)).toMatch(/PIN|dígito|valor/i);
        expect((await put(`/v1/pins/${other.userId}`, { pin: "2580" }, c.cookie)).status).toBe(404);
        expect((await put("/v1/pins/me", { pin: "2580" })).status).toBe(401);
      });

      it("la caja baja los resúmenes: el administrador de todos, el cajero solo el suyo", async () => {
        const c = await caja("pn3");
        const ana = await member(c, "pn3a");
        const luis = await member(c, "pn3l");
        await put("/v1/pins/me", { pin: "2580" }, c.cookie);
        await put("/v1/pins/me", { pin: "4096" }, ana.cookie);
        await put("/v1/pins/me", { pin: "7391" }, luis.cookie);

        const all = (await json(await get(`${Y}/cashiers`, c.cookie))).data as Json[];
        expect(all.map((x) => x.userId).sort()).toEqual([c.userId, ana.userId, luis.userId].sort());
        const mine = (await json(await get(`${Y}/cashiers`, ana.cookie))).data as Json[];
        expect(mine.map((x) => x.userId)).toEqual([ana.userId]);

        // El resumen se verifica en la caja, sin internet, con el mismo código.
        const entry = all.find((x) => x.userId === ana.userId)!;
        expect(await verifyPin("4096", entry.pin)).toBe(true);
        expect(await verifyPin("2580", entry.pin)).toBe(false);
        expect(entry).toMatchObject({ name: "Usuario pn3a", role: "member" });

        // Aislamiento: otra empresa no ve nada de esta.
        const o = await caja("pn3b");
        expect(((await json(await get(`${Y}/cashiers`, o.cookie))).data as Json[])).toEqual([]);
      });
    });

    describe("devoluciones (nota de crédito) desde la caja", () => {
      it("anular un comprobante completo devuelve el inventario y no se puede repetir", async () => {
        const c = await caja("dv1");
        const b32 = await block(c, "E32");
        const b34 = await block(c, "E34");
        await upload(c, sale(c, b32.fromNumber));
        expect(await stockOf(c)).toBe("8");

        const res = await upload(c, credit(c, b34.fromNumber, encf("E32", b32.fromNumber), 2, { modificationCode: 1, returnsStock: false }));
        expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
        const nc = (await json(res)).data as Json;
        expect(nc).toMatchObject({ type: "E34", status: "ISSUED", encf: encf("E34", b34.fromNumber), referencedEncf: encf("E32", b32.fromNumber), total: "236.00" });
        expect(await stockOf(c)).toBe("10"); // código 1: vuelve lo vendido
        expect((await upload(c, credit(c, b34.fromNumber + 1, encf("E32", b32.fromNumber), 2, { modificationCode: 1, returnsStock: false }))).status).toBe(422);
      });

      it("las devoluciones parciales con mercancía restituyen solo lo devuelto y nunca exceden lo vendido", async () => {
        const c = await caja("dv2");
        const b32 = await block(c, "E32");
        const b34 = await block(c, "E34");
        const original = encf("E32", b32.fromNumber);
        await upload(c, sale(c, b32.fromNumber));
        expect(await stockOf(c)).toBe("8");

        expect((await upload(c, credit(c, b34.fromNumber, original, 1))).status).toBe(201);
        expect(await stockOf(c)).toBe("9");
        // Una corrección de montos que no devuelve mercancía no toca el inventario.
        expect((await upload(c, credit(c, b34.fromNumber + 1, original, 1, { returnsStock: false }))).status).toBe(201);
        expect(await stockOf(c)).toBe("9");
        // Ya se acreditó todo: otra nota excede.
        const over = await upload(c, credit(c, b34.fromNumber + 2, original, 1));
        expect(over.status).toBe(422);
        expect(await error(over)).toMatch(/excede/);
      });

      it("valida el comprobante que se modifica y el cuerpo de la nota", async () => {
        const c = await caja("dv3");
        const other = await caja("dv3b");
        const b32 = await block(c, "E32");
        const b34 = await block(c, "E34");
        const original = encf("E32", b32.fromNumber);
        await upload(c, sale(c, b32.fromNumber));

        const missing = await upload(c, credit(c, b34.fromNumber, "E320000000999", 1));
        expect(missing.status).toBe(422);
        expect(await error(missing)).toMatch(/no existe en la nube/);
        // Un comprobante de otra empresa tampoco existe para esta.
        const ob32 = await block(other, "E32", 5); // números distintos a los de esta empresa
        await upload(other, sale(other, ob32.fromNumber));
        expect((await upload(c, credit(c, b34.fromNumber, encf("E32", ob32.fromNumber), 1))).status).toBe(422);

        expect((await upload(c, credit(c, b34.fromNumber, original, 1, { referencedEncf: null }))).status).toBe(400);
        expect((await upload(c, credit(c, b34.fromNumber, original, 1, { modificationCode: null }))).status).toBe(400);
        expect((await upload(c, sale(c, b32.fromNumber + 1, { referencedEncf: original }))).status).toBe(400); // una venta no referencia nada
        expect((await upload(c, credit(c, b34.fromNumber, original, 1, { encf: encf("E34", 500) }))).status).toBe(422); // fuera del bloque
        expect((await upload(c, credit(c, b34.fromNumber, original, 1, { payments: [{ method: "CASH", amount: "50.00" }] }))).status).toBe(422); // no coincide con el total
      });

      it("el bloque de notas de crédito se pide igual que los demás y es idempotente al subir", async () => {
        const c = await caja("dv4");
        const b32 = await block(c, "E32");
        const b34 = await block(c, "E34", 5);
        expect(b34).toMatchObject({ ecfType: "E34", remaining: 5 });
        await upload(c, sale(c, b32.fromNumber));
        const body = credit(c, b34.fromNumber, encf("E32", b32.fromNumber), 1);
        expect((await upload(c, body)).status).toBe(201);
        expect((await upload(c, body)).status).toBe(200); // reintento
        expect(await stockOf(c)).toBe("9"); // una sola devolución
      });
    });

    describe("turnos subidos desde la caja", () => {
      const shiftBody = (c: Caja, over: Json = {}) => ({
        terminalId: c.terminal.id,
        openedAt: "2026-10-20T13:00:00.000Z",
        openingAmount: "1000.00",
        ...over,
      });

      it("abre el turno, ata las ventas y al cerrarlo calcula el cuadre con lo cobrado y lo devuelto en efectivo", async () => {
        const c = await caja("tn1");
        const b32 = await block(c, "E32");
        const b34 = await block(c, "E34");
        const shiftClientId = randomUUID();

        const open = await put(`${Y}/shifts/${shiftClientId}`, shiftBody(c), c.cookie);
        expect(open.status, JSON.stringify(await open.clone().json())).toBe(200);
        const opened = (await json(open)).data as Json;
        expect(opened).toMatchObject({ clientId: shiftClientId, status: "OPEN", expectedCash: null });
        // Idempotente: repetir devuelve el mismo turno.
        expect((await json(await put(`${Y}/shifts/${shiftClientId}`, shiftBody(c), c.cookie))).data.id).toBe(opened.id);

        // Dos ventas (efectivo y tarjeta) y una devolución en efectivo, todas del turno.
        const s1 = sale(c, b32.fromNumber, { shiftClientId });
        const s2 = sale(c, b32.fromNumber + 1, { shiftClientId, payments: [{ method: "CARD", amount: "236.00" }] });
        expect((await upload(c, s1)).status).toBe(201);
        expect((await upload(c, s2)).status).toBe(201);
        expect((await upload(c, credit(c, b34.fromNumber, s1.encf, 1, { shiftClientId }))).status).toBe(201);
        const last = (await json(await get("/v1/documents?pageSize=1", c.cookie))).data[0];
        expect((await json(await get(`/v1/documents/${last.id}`, c.cookie))).data.shiftId).toBe(opened.id);

        // Esperado: 1000 + 236 (efectivo) − 118 (devuelto en efectivo) = 1118.00; se cuentan 1100.00.
        const close = await put(`${Y}/shifts/${shiftClientId}`, shiftBody(c, { close: { closedAt: "2026-10-20T21:00:00.000Z", countedCash: "1100.00", notes: "Faltaron 18 pesos" } }), c.cookie);
        expect((await json(close)).data).toMatchObject({ status: "CLOSED", expectedCash: "1118.00", difference: "-18.00" });
        const detail = (await json(await get(`/v1/shifts/${opened.id}`, c.cookie))).data;
        expect(detail).toMatchObject({ status: "CLOSED", closedAt: "2026-10-20T21:00:00.000Z", notes: "Faltaron 18 pesos" });
        expect(detail.report).toMatchObject({
          documents: 3,
          sales: { total: "472.00" },
          credits: "118.00",
          net: "354.00",
          payments: { CARD: "236.00", CASH: "118.00" }, // el efectivo ya descuenta lo devuelto
          expectedCash: "1118.00",
          countedCash: "1100.00",
        });
        // Repetir el cierre no cambia nada.
        const again = await put(`${Y}/shifts/${shiftClientId}`, shiftBody(c, { close: { closedAt: "2026-10-21T01:00:00.000Z", countedCash: "5.00" } }), c.cookie);
        expect((await json(again)).data).toMatchObject({ status: "CLOSED", difference: "-18.00" });
      });

      it("no pisa un turno abierto en la nube y rechaza cajas inválidas; un turno desconocido no bloquea la venta", async () => {
        const c = await caja("tn2");
        await post("/v1/shifts", { terminalId: c.terminal.id, openingAmount: "0" }, c.cookie); // abierto desde el panel web
        const clash = await put(`${Y}/shifts/${randomUUID()}`, shiftBody(c), c.cookie);
        expect(clash.status).toBe(409);
        expect(await error(clash)).toMatch(/ya tiene un turno abierto/);
        expect((await put(`${Y}/shifts/${randomUUID()}`, shiftBody(c, { terminalId: randomUUID() }), c.cookie)).status).toBe(422);
        expect((await put(`${Y}/shifts/no-es-uuid`, shiftBody(c), c.cookie)).status).toBe(400);

        const b32 = await block(c, "E32");
        const res = await upload(c, sale(c, b32.fromNumber, { shiftClientId: randomUUID() }));
        expect(res.status).toBe(201);
        expect((await json(res)).data.shiftId).toBeNull();
      });
    });

    describe("quién vendió", () => {
      it("atribuye la venta al cajero identificado (miembro de la empresa) aunque la sesión sea de otra persona", async () => {
        const c = await caja("cj1");
        const ana = await member(c, "cj1a");
        const outsider = await caja("cj1b");
        const b32 = await block(c, "E32");
        expect((await upload(c, sale(c, b32.fromNumber, { cashierId: ana.userId }))).status).toBe(201);
        expect((await upload(c, sale(c, b32.fromNumber + 1, { cashierId: outsider.userId }))).status).toBe(422);
        expect((await upload(c, sale(c, b32.fromNumber + 2, { cashierId: "no-existe" }))).status).toBe(422);

        const docs = await withTenant(prisma, c.orgId).document.findMany({ orderBy: { createdAt: "asc" }, select: { encf: true, createdById: true } });
        expect(docs).toEqual([{ encf: encf("E32", b32.fromNumber), createdById: ana.userId }]);
      });
    });

    describe("turno obligatorio", () => {
      it("si la empresa lo exige, emitir desde una caja requiere un turno abierto (la facturación sin caja no)", async () => {
        const c = await caja("rq1");
        expect((await send("PUT", "/v1/company", { rnc: "1-01-00157-7", legalName: "Empresa de Prueba SRL", address: "Calle Principal 1, Santo Domingo", environment: "TEST", requireShift: true }, c.cookie)).status).toBe(200);
        expect(((await json(await get(`${Y}/catalog`, c.cookie))).data.company as Json).requireShift).toBe(true);

        const draft = await createDraft(c, { terminalId: c.terminal.id });
        const blocked = await issue(c, draft.id);
        expect(blocked.status).toBe(422);
        expect(await error(blocked)).toMatch(/Abre un turno/);
        expect((await json(await get(`/v1/documents/${draft.id}`, c.cookie))).data.status).toBe("DRAFT"); // no se gastó número

        expect((await issue(c, (await createDraft(c)).id)).status).toBe(200); // sin caja: factura normal
        await post("/v1/shifts", { terminalId: c.terminal.id, openingAmount: "0" }, c.cookie);
        expect((await issue(c, draft.id)).status).toBe(200);

        // Quitar la exigencia la desactiva; un PUT sin el campo la conserva.
        await send("PUT", "/v1/company", { rnc: "1-01-00157-7", legalName: "Empresa de Prueba SRL", address: "Calle Principal 1, Santo Domingo", environment: "TEST" }, c.cookie);
        expect((await json(await get("/v1/company", c.cookie))).data.requireShift).toBe(true);
      });
    });
  });

  describe("firma del e-CF", () => {
    const certBody = (over: Json = {}) => {
      const { p12, password } = testP12();
      return { p12: Buffer.from(p12).toString("base64"), password, ...over };
    };
    const putCert = (b: Billing, body: Json) => send("PUT", "/v1/company/certificate", body, b.cookie);
    const docOf = async (b: Billing, id: string) => (await json(await get(`/v1/documents/${id}`, b.cookie))).data as Json;
    const rawDoc = (b: Billing, id: string) => withTenant(prisma, b.orgId).document.findFirstOrThrow({ where: { id } });

    it("guarda el certificado cifrado, sin devolver el archivo ni la contraseña", async () => {
      const b = await billing("sig1");
      expect((await json(await get("/v1/company/certificate", b.cookie))).data).toBeNull();

      const body = certBody();
      const res = await putCert(b, body);
      expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
      const info = (await json(res)).data;
      expect(info).toMatchObject({ subject: "EMISOR DE PRUEBA SRL", problem: null });
      expect(JSON.stringify(info)).not.toContain(body.password);
      expect((await json(await get("/v1/company/certificate", b.cookie))).data.subject).toBe("EMISOR DE PRUEBA SRL");

      // En la base de datos no queda ni la contraseña ni el .p12 en claro, y solo esa empresa lo abre.
      const row = await withTenant(prisma, b.orgId).companyCertificate.findFirstOrThrow();
      const stored = Buffer.from(row.secret);
      expect(stored.includes(Buffer.from(body.password))).toBe(false);
      expect(stored.includes(Buffer.from(body.p12.slice(0, 40)))).toBe(false);
      expect(JSON.parse(open(env, b.orgId, row.secret).toString()).password).toBe(body.password);
      expect(() => open(env, "otra-empresa", row.secret)).toThrow();

      expect((await call("/v1/company/certificate", { method: "DELETE", cookie: b.cookie })).status).toBe(204);
      expect((await json(await get("/v1/company/certificate", b.cookie))).data).toBeNull();
      expect((await call("/v1/company/certificate", { method: "DELETE", cookie: b.cookie })).status).toBe(404);
    });

    it("rechaza contraseñas incorrectas, archivos inválidos, certificados vencidos y falta de datos fiscales", async () => {
      const b = await billing("sig2");
      const wrong = await putCert(b, certBody({ password: "otra-clave" }));
      expect(wrong.status).toBe(422);
      expect(await error(wrong)).toMatch(/contraseña/);
      const junk = await putCert(b, { p12: Buffer.alloc(300, 7).toString("base64"), password: "x" });
      expect(junk.status).toBe(422);
      const old = testP12({ notBefore: new Date("2020-01-01"), notAfter: new Date("2021-01-01") });
      const expired = await putCert(b, { p12: Buffer.from(old.p12).toString("base64"), password: old.password });
      expect(expired.status).toBe(422);
      expect(await error(expired)).toMatch(/vencido/);

      const sinDatos = await billing("sig2b", { profile: false });
      const res = await putCert(sinDatos, certBody());
      expect(res.status).toBe(422);
      expect(await error(res)).toMatch(/datos fiscales/i);
    });

    it("firma al emitir: guarda el XML, el código de seguridad y la fecha, y arma el QR", async () => {
      const b = await billing("sig3", { seqs: [["E32", 1, 10]] });
      expect((await putCert(b, certBody())).status).toBe(200);
      const res = await issue(b, (await createDraft(b)).id);
      expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
      const doc = (await json(res)).data;

      expect(doc.ecf.securityCode).toMatch(/^.{6}$/);
      expect(doc.ecf.signedAt).toBeTruthy();
      // Factura de consumo menor a RD$250,000: consulta del resumen.
      expect(doc.ecf.qrUrl).toContain("https://fc.dgii.gov.do/testecf/consultatimbrefc?rncemisor=101001577&encf=E320000000001&montototal=236.00");
      expect(doc.ecf.qrUrl).toContain(`codigoseguridad=${encodeURIComponent(doc.ecf.securityCode)}`);

      const row = await rawDoc(b, doc.id);
      expect(row.securityCode).toBe(doc.ecf.securityCode);
      expect(row.ecfXml).toContain("<eNCF>E320000000001</eNCF>");
      expect(row.ecfXml).toContain("<MontoTotal>236.00</MontoTotal>");
      expect(row.ecfXml).toContain("<FechaHoraFirma>");
      expect(verifyEcfSignature(row.ecfXml!)).toBe(true);
      expect(securityCodeOf(row.ecfXml!)).toBe(row.securityCode);

      // Aparece al consultar el comprobante, y el XML no sale por la API.
      const again = await docOf(b, doc.id);
      expect(again.ecf).toEqual(doc.ecf);
      expect(JSON.stringify(again)).not.toContain("SignatureValue");
      // La firma queda congelada junto con el comprobante.
      await expect(
        withTenant(prisma, b.orgId).document.update({ where: { id: doc.id }, data: { securityCode: "AAAAAA" } }),
      ).rejects.toThrow(/firma|modificar/i);
    });

    it("el crédito fiscal lleva el RNC del comprador en el QR y el vencimiento de la secuencia en el XML", async () => {
      const b = await billing("sig4", { seqs: [["E31", 1, 10]] });
      await putCert(b, certBody());
      const cust = (
        await json(await post("/v1/customers", { name: "Cliente Fiscal", documentType: "RNC", documentNumber: "131246796" }, b.cookie))
      ).data;
      const doc = (await json(await issue(b, (await createDraft(b, { type: "E31", customerId: cust.id })).id))).data;
      expect(doc.ecf.qrUrl).toContain("https://ecf.dgii.gov.do/testecf/consultatimbre?rncemisor=101001577&rnccomprador=131246796&encf=E310000000001");
      const xml = (await rawDoc(b, doc.id)).ecfXml!;
      expect(xml).toContain("<RNCComprador>131246796</RNCComprador>");
      expect(xml).toMatch(/<FechaVencimientoSecuencia>\d{2}-\d{2}-\d{4}<\/FechaVencimientoSecuencia>/);
    });

    it("en producción no se emite sin certificado (y no se gasta el e-NCF); en pruebas sí", async () => {
      const b = await billing("sig4x", { profile: false, seqs: [] });
      expect((await send("PUT", "/v1/company", { ...profileBody, environment: "PROD" }, b.cookie)).status).toBe(200);
      expect((await post("/v1/sequences", seqBody("E32", 1, 10), b.cookie)).status).toBe(201);
      const draft = await createDraft(b);
      const res = await issue(b, draft.id);
      expect(res.status).toBe(422);
      expect(await error(res)).toMatch(/certificado digital/);

      expect((await putCert(b, certBody())).status).toBe(200);
      const ok = (await json(await issue(b, draft.id))).data;
      expect(ok).toMatchObject({ status: "ISSUED", encf: "E320000000001" });
      expect(ok.ecf.securityCode).toHaveLength(6);
      // Las empresas nuevas envían solas a la DGII.
      expect(ok.fiscal).toMatchObject({ kind: "RFCE", state: "PENDING" });
    });

    it("un emisor persona física registra su cédula como RNC y firma con ella", async () => {
      const b = await billing("sig4p", { profile: false, seqs: [] });
      const bad = await send("PUT", "/v1/company", { ...profileBody, rnc: "1234567890" }, b.cookie);
      expect(bad.status).toBe(422);
      expect(await error(bad)).toMatch(/9 dígitos.*11/);

      const res = await send("PUT", "/v1/company", { ...profileBody, rnc: "001-1234567-8", legalName: "Juan Pérez" }, b.cookie);
      expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
      expect((await json(res)).data.rnc).toBe("00112345678");
      expect((await post("/v1/sequences", seqBody("E32", 1, 10), b.cookie)).status).toBe(201);
      expect((await putCert(b, certBody())).status).toBe(200);

      const doc = (await json(await issue(b, (await createDraft(b)).id))).data;
      expect(doc.ecf.qrUrl).toContain("consultatimbrefc?rncemisor=00112345678&encf=E320000000001");
      const xml = (await rawDoc(b, doc.id)).ecfXml!;
      expect(xml).toContain("<RNCEmisor>00112345678</RNCEmisor>");
      expect(verifyEcfSignature(xml)).toBe(true);
    });

    it("una venta a crédito exige la fecha límite de pago y la lleva en el e-CF", async () => {
      const b = await billing("sig4c", { seqs: [["E31", 1, 10]] });
      await putCert(b, certBody());
      const cust = (
        await json(await post("/v1/customers", { name: "Cliente a Crédito", documentType: "RNC", documentNumber: "131246796" }, b.cookie))
      ).data;
      const credit = (over: Json = {}) =>
        createDraft(b, { type: "E31", customerId: cust.id, payments: [{ method: "CREDIT", amount: "236.00" }], ...over });

      // Sin fecha, o con una fecha pasada, no se emite (y no se gasta ningún e-NCF).
      const sinFecha = await issue(b, (await credit()).id);
      expect(sinFecha.status).toBe(422);
      expect(await error(sinFecha)).toMatch(/fecha límite de pago/);
      const pasada = await issue(b, (await credit({ paymentDueDate: "2020-01-01" })).id);
      expect(pasada.status).toBe(422);
      expect(await error(pasada)).toMatch(/anterior a la fecha de emisión/);

      const due = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Santo_Domingo" }).format(new Date(Date.now() + 30 * 86_400_000));
      const res = await issue(b, (await credit({ paymentDueDate: due })).id);
      expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
      const doc = (await json(res)).data;
      expect(doc.encf).toBe("E310000000001");
      expect(doc.paymentDueDate).toBe(due);
      const xml = (await rawDoc(b, doc.id)).ecfXml!;
      const [y, m, d] = due.split("-");
      expect(xml).toContain(`<TipoPago>2</TipoPago><FechaLimitePago>${d}-${m}-${y}</FechaLimitePago>`);

      // Si no toda la venta es a crédito, la fecha no se guarda.
      const mixto = await createDraft(b, {
        type: "E31",
        customerId: cust.id,
        paymentDueDate: due,
        payments: [{ method: "CREDIT", amount: "100.00" }, { method: "CASH", amount: "136.00" }],
      });
      expect(mixto.paymentDueDate).toBeNull();
    });

    it("sin certificado se emite sin firma, y después se firma uno por uno o todos a la vez", async () => {
      const b = await billing("sig5", { seqs: [["E32", 1, 10]] });
      const first = (await json(await issue(b, (await createDraft(b)).id))).data;
      const second = (await json(await issue(b, (await createDraft(b)).id))).data;
      expect(first.ecf).toBeNull();
      expect((await rawDoc(b, first.id)).ecfXml).toBeNull();

      // Sin certificado no hay con qué firmar.
      const none = await post(`/v1/documents/${first.id}/sign`, {}, b.cookie);
      expect(none.status).toBe(422);
      expect(await error(none)).toMatch(/certificado/i);

      await putCert(b, certBody());
      const signed = await post(`/v1/documents/${first.id}/sign`, {}, b.cookie);
      expect(signed.status, JSON.stringify(await signed.clone().json())).toBe(200);
      expect((await json(signed)).data.ecf.securityCode).toHaveLength(6);
      expect((await post(`/v1/documents/${first.id}/sign`, {}, b.cookie)).status).toBe(409);

      const rest = await json(await post("/v1/documents/sign-pending", {}, b.cookie));
      expect(rest.data).toMatchObject({ signed: 1, failed: [] });
      expect((await docOf(b, second.id)).ecf.securityCode).toHaveLength(6);
      expect((await json(await post("/v1/documents/sign-pending", {}, b.cookie))).data.signed).toBe(0);
      // Un borrador no se firma.
      const draft = await createDraft(b);
      expect((await post(`/v1/documents/${draft.id}/sign`, {}, b.cookie)).status).toBe(409);
    });

    it("un dato que impide armar el e-CF cancela la emisión sin gastar el número", async () => {
      const b = await billing("sig6", { seqs: [["E32", 1, 10]] });
      await putCert(b, certBody());
      const odd = await createDraft(b, {
        lines: [{ name: "Queso", quantity: "1.255", unitPrice: "100.00", tax: "ITBIS18" }],
        payments: [{ method: "CASH", amount: "148.09" }],
      });
      const res = await issue(b, odd.id);
      expect(res.status).toBe(422);
      expect(await error(res)).toMatch(/no se pudo firmar.*2 decimales/i);
      expect((await docOf(b, odd.id)).status).toBe("DRAFT");
      // El siguiente comprobante recibe el número 1: el rechazado no consumió ninguno.
      expect((await json(await issue(b, (await createDraft(b)).id))).data.encf).toBe("E320000000001");
    });

    it("una nota de crédito se firma con la referencia al comprobante original", async () => {
      const b = await billing("sig7", { seqs: [["E32", 1, 10], ["E34", 1, 10]] });
      await putCert(b, certBody());
      const original = (await json(await issue(b, (await createDraft(b)).id))).data;
      const note = await createDraft(b, {
        type: "E34",
        referencedDocumentId: original.id,
        modificationCode: 3,
        lines: [{ productId: b.product.id, quantity: "1" }],
        payments: [{ method: "CASH", amount: "118.00" }],
      });
      const res = await issue(b, note.id);
      expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
      const xml = (await rawDoc(b, note.id)).ecfXml!;
      expect(xml).toContain("<TipoeCF>34</TipoeCF>");
      expect(xml).toContain("<NCFModificado>E320000000001</NCFModificado>");
      expect(xml).toContain("<CodigoModificacion>3</CodigoModificacion>");
      expect(xml).not.toContain("TablaFormasPago");
    });

    it("una venta de la caja sin conexión se firma al subirla y devuelve su código", async () => {
      const b = await billing("sig8", { seqs: [["E32", 1, 100]] });
      const t = (await json(await post("/v1/terminals", { branchId: b.branch.id, name: "Caja 1", code: "C1" }, b.cookie))).data;
      const blk = await json(await post("/v1/sync/sequence-blocks", { terminalId: t.id, ecfType: "E32", size: 10 }, b.cookie));
      const first = BigInt(blk.data.fromNumber);
      const sale = (n: bigint) => ({
        clientId: randomUUID(),
        terminalId: t.id,
        type: "E32",
        encf: `E32${String(n).padStart(10, "0")}`,
        issuedAt: "2026-10-20T15:30:00.000Z",
        lines: [{ productId: b.product.id, name: "Producto 118", quantity: "2", unitPrice: "118.00", tax: "ITBIS18", priceIncludesTax: true }],
        payments: [{ method: "CASH", amount: "236.00" }],
        total: "236.00",
      });

      // Antes de tener certificado la venta entra sin firma; el comprobante ya está impreso.
      const early = await post("/v1/sync/sales", sale(first), b.cookie);
      expect(early.status, JSON.stringify(await early.clone().json())).toBe(201);
      expect((await json(early)).data.ecf).toBeNull();

      await putCert(b, certBody());
      const body = sale(first + 1n);
      const late = await post("/v1/sync/sales", body, b.cookie);
      expect(late.status).toBe(201);
      const data = (await json(late)).data;
      expect(data.ecf.securityCode).toHaveLength(6);
      expect(data.ecf.qrUrl).toContain(`encf=E32${String(first + 1n).padStart(10, "0")}`);
      // La firma lleva la hora del momento en que se subió, no la de la venta.
      expect(new Date(data.ecf.signedAt).getTime()).toBeGreaterThan(new Date("2026-10-21T00:00:00Z").getTime());
      // Reintentar la subida no firma otra vez ni cambia el código.
      const dup = await post("/v1/sync/sales", body, b.cookie);
      expect(dup.status).toBe(200);
      expect((await json(dup)).data.ecf).toEqual(data.ecf);
    });
  });


  describe("envío a la DGII", () => {
    const deps = (over: { fetch?: typeof dgii.fetch } = {}) => ({ env, prisma, logger: createLogger(env), fetch: over.fetch ?? dgii.fetch });
    const certBody = () => {
      const { p12, password } = testP12();
      return { p12: Buffer.from(p12).toString("base64"), password };
    };
    const customers = new WeakMap<object, Json>();
    /** Empresa con certificado, secuencias y (opcional) envío automático. */
    async function emisor(label: string, auto = true) {
      const b = await billing(label, { seqs: [["E31", 1, 50], ["E32", 1, 50]] });
      expect((await send("PUT", "/v1/company/certificate", certBody(), b.cookie)).status).toBe(200);
      // Las empresas nacen con el envío automático activado; sin él, se apaga a propósito.
      expect((await send("PUT", "/v1/company", { ...profileBody, sendToDgii: auto }, b.cookie)).status).toBe(200);
      const cust = (await json(await post("/v1/customers", { name: "Cliente Fiscal", documentType: "RNC", documentNumber: "131246796" }, b.cookie))).data;
      customers.set(b, cust);
      return b;
    }
    const e31 = async (b: Billing) => (await json(await issue(b, (await createDraft(b, { type: "E31", customerId: customers.get(b)!.id })).id))).data as Json;
    const detail = async (b: Billing, id: string) => (await json(await get(`/v1/documents/${id}`, b.cookie))).data as Json;
    const rawStored = (b: Billing, id: string) => withTenant(prisma, b.orgId).document.findFirstOrThrow({ where: { id } });
    const run = (b: Billing, now: Date) => processDue(deps(), { now, organizationId: b.orgId });
    let clock = Date.now() + 5_000;
    /** Cada paso del trabajador ocurre unos segundos después del anterior. */
    const step = (seconds = 5) => new Date((clock += seconds * 1000));

    beforeEach(() => {
      dgii.reset();
      clock = Date.now() + 5_000; // la hora del trabajador arranca justo después de «ahora» en cada prueba
    });

    it("envía el comprobante firmado, consulta el resultado y lo deja aceptado", async () => {
      const b = await emisor("dg1");
      const doc = await e31(b);
      expect(doc.status).toBe("ISSUED");
      expect(doc.fiscal).toMatchObject({ state: "PENDING", trackId: null });

      expect(await run(b, step())).toMatchObject({ claimed: 1, sent: 1 });
      const sent = await detail(b, doc.id);
      expect(sent.status).toBe("SENT");
      expect(sent.fiscal).toMatchObject({ state: "SENT", trackId: "trk-1" });
      // La DGII recibió el XML firmado, con el nombre RNC + e-NCF.
      expect(dgii.received).toHaveLength(1);
      expect(dgii.received[0]!.name).toBe(`101001577${doc.encf}.xml`);
      expect(verifyEcfSignature(dgii.received[0]!.xml)).toBe(true);
      expect(dgii.received[0]!.xml).toBe((await withTenant(prisma, b.orgId).document.findFirstOrThrow({ where: { id: doc.id } })).ecfXml);
      expect(dgii.received[0]!.auth).toMatch(/^bearer tok-/);

      // Todavía no toca consultar: no hace nada.
      expect(await run(b, step(1))).toMatchObject({ claimed: 0 });
      expect(await run(b, step())).toMatchObject({ claimed: 1, accepted: 1 });
      const done = await detail(b, doc.id);
      expect(done.status).toBe("ACCEPTED");
      expect(done.fiscal).toMatchObject({ state: "DONE", dgiiStatus: "Aceptado", sequenceUsed: true, messages: [] });
      expect(done.fiscal.finishedAt).toBeTruthy();
      // Terminado: no vuelve a entrar en la cola.
      expect(await run(b, step(3600))).toMatchObject({ claimed: 0 });
    });

    it("un rechazo deja el comprobante rechazado con los motivos y si el número se gastó", async () => {
      const b = await emisor("dg2");
      const doc = await e31(b);
      dgii.resultOf(doc.encf, { codigo: 2, estado: "Rechazado", secuenciaUtilizada: false, mensajes: [{ valor: "Firma inválida", codigo: 102 }] });
      await run(b, step());
      expect(await run(b, step())).toMatchObject({ rejected: 1 });
      const d = await detail(b, doc.id);
      expect(d.status).toBe("REJECTED");
      expect(d.fiscal).toMatchObject({ state: "DONE", dgiiStatus: "Rechazado", sequenceUsed: false, messages: [{ code: "102", text: "Firma inválida" }] });

      // Aparece en la cola para revisión y no cuenta en las ventas.
      const queue = (await json(await get("/v1/fiscal/queue", b.cookie))).data;
      expect(queue.rejected).toEqual([expect.objectContaining({ documentId: doc.id, encf: doc.encf, messages: ["Firma inválida"], sequenceUsed: false })]);
      const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Santo_Domingo" }).format(new Date());
      const sales = (await json(await get(`/v1/reports/sales?from=${today}&to=${today}`, b.cookie))).data;
      expect(sales.totals.documents).toBe(0);

      // Se sustituye: borrador con los mismos datos (sin mover inventario otra vez) y un e-NCF nuevo al emitirlo.
      const replaced = await post(`/v1/documents/${doc.id}/replace`, {}, b.cookie);
      expect(replaced.status, JSON.stringify(await replaced.clone().json())).toBe(201);
      const draft = (await json(replaced)).data;
      expect(draft).toMatchObject({ status: "DRAFT", type: "E31", customerId: doc.customerId, totals: { total: doc.totals.total } });
      expect(draft.notes).toContain(`Sustituye el e-CF ${doc.encf}`);
      expect(draft.lines.every((l: Json) => l.productId === null)).toBe(true);
      const again = (await json(await issue(b, draft.id))).data;
      expect(again.encf).not.toBe(doc.encf);
      expect(again.status).toBe("ISSUED");
      // Lo que no fue rechazado no se sustituye.
      expect((await post(`/v1/documents/${again.id}/replace`, {}, b.cookie)).status).toBe(409);
    });

    it("NCF de papel: nota de crédito sobre un B01 y E31 que reemplaza un comprobante de contingencia (solo a la DGII)", async () => {
      const b = await emisor("dgpap");
      expect((await post("/v1/sequences", seqBody("E34", 1, 10), b.cookie)).status).toBe(201);
      const cust = customers.get(b)!;
      dgii.directory.set("131246796", { nombre: "Cliente", rnc: "131246796", urlRecepcion: "https://comprador.example", urlAceptacion: null, urlOpcional: null });

      // Nota de crédito sobre una factura de papel anterior a la facturación electrónica.
      const note = await createDraft(b, {
        type: "E34", customerId: cust.id, referencedNcf: "b01-00000050", referencedDate: "2026-02-01", modificationCode: 3, notes: "Devolución",
        lines: [{ name: "Devolución", unitPrice: "100.00", tax: "ITBIS18", quantity: "1" }], payments: [],
      });
      expect(note).toMatchObject({ referencedEncf: "B0100000050", referencedIssuedAt: "2026-02-01", referencedDocumentId: null });
      const issuedNote = (await json(await issue(b, note.id))).data;
      expect(issuedNote.encf).toBe("E340000000001");
      const noteXml = (await withTenant(prisma, b.orgId).document.findFirstOrThrow({ where: { id: note.id } })).ecfXml!;
      expect(noteXml).toContain("<InformacionReferencia><NCFModificado>B0100000050</NCFModificado><FechaNCFModificado>01-02-2026</FechaNCFModificado><CodigoModificacion>3</CodigoModificacion>");

      // E31 que reemplaza un B01 entregado durante una contingencia: código 4, va a la DGII pero no al comprador.
      const repl = await createDraft(b, { type: "E31", customerId: cust.id, referencedNcf: "B0100000077", referencedDate: "2026-03-09", modificationCode: 4 });
      const issued = (await json(await issue(b, repl.id))).data;
      const xml = (await withTenant(prisma, b.orgId).document.findFirstOrThrow({ where: { id: repl.id } })).ecfXml!;
      expect(xml).toContain("<NCFModificado>B0100000077</NCFModificado><FechaNCFModificado>09-03-2026</FechaNCFModificado><CodigoModificacion>4</CodigoModificacion></InformacionReferencia>");
      await run(b, step());
      await run(b, step());
      expect((await detail(b, issued.id)).status).toBe("ACCEPTED");
      expect((await detail(b, issued.id)).delivery).toBeNull();

      // Reglas: un E31 solo reemplaza un B01; una nota no usa el código 4; el NCF debe ser de papel y llevar fecha.
      const bad = (over: Json) => post("/v1/documents", draftBody(b, { type: "E31", customerId: cust.id, ...over }), b.cookie);
      expect((await bad({ referencedNcf: "B0200000001", referencedDate: "2026-03-09", modificationCode: 4 })).status).toBe(400);
      expect((await bad({ referencedNcf: "B0100000001", referencedDate: "2026-03-09", modificationCode: 3 })).status).toBe(400);
      expect((await bad({ referencedNcf: "E310000000001", referencedDate: "2026-03-09", modificationCode: 4 })).status).toBe(400);
      expect((await bad({ referencedNcf: "B0100000001", modificationCode: 4 })).status).toBe(400);
      const badNote = await post("/v1/documents", draftBody(b, { type: "E34", customerId: cust.id, referencedNcf: "B0100000050", referencedDate: "2026-02-01", modificationCode: 4, payments: [] }), b.cookie);
      expect(badNote.status).toBe(400);
    });

    it("una compra E41 se firma al registrarla y se envía a la DGII por la misma cola", async () => {
      const b = await emisor("dg41");
      expect((await post("/v1/sequences", seqBody("E41", 1, 10), b.cookie)).status).toBe(201);
      const supplier = (await json(await post("/v1/suppliers", { name: "Pedro Mecánico", documentType: "CEDULA", documentNumber: "00112345678" }, b.cookie))).data;
      const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Santo_Domingo" }).format(new Date());
      const draft = (await json(await post("/v1/purchases", {
        kind: "E41", branchId: b.branch.id, supplierId: supplier.id, invoiceDate: today, expenseType: 2, isrWithheld: "10.00",
        lines: [{ name: "Reparación", quantity: "1", unitCost: "100.00", tax: "EXENTO" }],
      }, b.cookie))).data;
      const posted = await post(`/v1/purchases/${draft.id}/post`, {}, b.cookie);
      expect(posted.status, JSON.stringify(await posted.clone().json())).toBe(200);
      const p = (await json(posted)).data;
      expect(p).toMatchObject({ status: "POSTED", ncf: "E410000000001", fiscal: { state: "PENDING" } });
      expect(p.ecf.securityCode).toHaveLength(6);

      expect(await run(b, step())).toMatchObject({ sent: 1 });
      const file = dgii.received.at(-1)!;
      expect(file.name).toBe("101001577E410000000001.xml");
      expect(file.xml).toContain("<RNCComprador>00112345678</RNCComprador>");
      expect(file.xml).toContain("<TotalISRRetencion>10.00</TotalISRRetencion>");
      expect(verifyEcfSignature(file.xml)).toBe(true);
      expect(await run(b, step())).toMatchObject({ accepted: 1 });
      const done = (await json(await get(`/v1/purchases/${draft.id}`, b.cookie))).data;
      expect(done.fiscal).toMatchObject({ state: "DONE", dgiiStatus: "Aceptado" });
      // No genera entrega a un comprador (es una compra) y no rompe la cola del Resumen.
      expect((await get("/v1/fiscal/queue", b.cookie)).status).toBe(200);
    });

    it("API de emisión: llave, emitir con y sin e-NCF, idempotencia, envío a la DGII, aviso firmado y revocación", async () => {
      const b = await emisor("dgapi");
      const seller = { ...SELLER_ECF, rnc: "101001577" };
      const apiCall = (method: string, path: string, key: string | null, body?: Json, headers: Record<string, string> = {}) =>
        app.request(`/ecf-api/v1${path}`, {
          method,
          headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body ? { "content-type": "application/json" } : {}), ...headers },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });

      // Sin llave o con una inventada no entra.
      expect((await apiCall("GET", "/documentos", null)).status).toBe(401);
      expect((await apiCall("GET", "/documentos", "fe_test_inventadainventadainventada")).status).toBe(401);

      // El administrador crea la llave en el panel: se muestra completa una sola vez.
      const created = (await json(await post("/v1/api/keys", { name: "ERP del cliente" }, b.cookie))).data;
      expect(created.key).toMatch(/^fe_test_/);
      const keys = (await json(await get("/v1/api/keys", b.cookie))).data;
      expect(JSON.stringify(keys)).not.toContain(created.key);
      const key = created.key as string;

      // Webhook para recibir las respuestas de la DGII.
      const hook = (await json(await send("PUT", "/v1/api/webhook", { url: "https://erp.example/avisos" }, b.cookie))).data;
      expect(hook.secret).toMatch(/^whsec_/);

      // E31 sin e-NCF: la plataforma lo asigna de las secuencias de la empresa y completa el vencimiento.
      const e31 = fieldsFromXml(buildEcf(sampleEcf("E31", { seller, buyer: { docType: "RNC", docNumber: "131246796", name: "Cliente SRL" } })).xml) as { ECF: FieldObject };
      const idDoc = (e31.ECF.Encabezado as FieldObject).IdDoc as FieldObject;
      delete idDoc.eNCF;
      delete idDoc.FechaVencimientoSecuencia;
      const res = await apiCall("POST", "/documentos", key, { campos: e31 }, { "idempotency-key": "pedido-1" });
      expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
      const doc = (await json(res)).data;
      expect(doc).toMatchObject({ tipo: "31", encf: "E310000000001", estado: "emitido", rncComprador: "131246796", dgii: { envio: "completo", estadoCola: "pending" } });
      expect(doc.urlQR).toContain("rncemisor=101001577&rnccomprador=131246796&encf=E310000000001");
      // Repetir el pedido con la misma clave devuelve el mismo comprobante (no gasta otro número).
      const again = await apiCall("POST", "/documentos", key, { campos: e31 }, { "idempotency-key": "pedido-1" });
      expect(again.status).toBe(200);
      expect((await json(again)).data.id).toBe(doc.id);

      // Va a la DGII por la misma cola; al aceptarse, se avisa al sistema del cliente con la firma del secreto.
      await run(b, step());
      expect(await run(b, step())).toMatchObject({ accepted: 1 });
      expect((await json(await apiCall("GET", "/documentos/E310000000001", key))).data).toMatchObject({ estado: "aceptado", dgii: { estado: "Aceptado" } });
      expect(await processApiEvents(deps(), step(), 20, b.orgId)).toBe(1);
      const aviso = dgii.webhooks.at(-1)!;
      expect(aviso.event).toBe("documento.aceptado");
      expect(aviso.signature).toBe(signEvent(hook.secret, aviso.body));
      expect(JSON.parse(aviso.body)).toMatchObject({ evento: "documento.aceptado", encf: "E310000000001", tipo: "31", estado: "aceptado" });
      const xml = await apiCall("GET", "/documentos/E310000000001/xml", key);
      expect(xml.headers.get("content-type")).toContain("application/xml");
      expect(verifyEcfSignature(await xml.text())).toBe(true);

      // E32 pequeña con el e-NCF que manda el sistema del cliente: va como resumen (RFCE).
      const e32 = fieldsFromXml(buildEcf(sampleEcf("E32", { seller, encf: "E320000000777" })).xml);
      const consumo = (await json(await apiCall("POST", "/documentos", key, { campos: e32 }))).data;
      expect(consumo).toMatchObject({ encf: "E320000000777", dgii: { envio: "resumen" } });
      expect(await run(b, step())).toMatchObject({ accepted: 1 });
      expect(dgii.summaries.at(-1)!.xml).toContain("<eNCF>E320000000777</eNCF>");

      // Un e-NCF no se usa dos veces, ni se emite a nombre de otro RNC.
      expect((await apiCall("POST", "/documentos", key, { campos: e32 })).status).toBe(409);
      const ajeno = fieldsFromXml(buildEcf(sampleEcf("E32", { encf: "E320000000778" })).xml);
      expect((await apiCall("POST", "/documentos", key, { campos: ajeno })).status).toBe(422);
      const listado = await json(await apiCall("GET", "/documentos?estado=aceptado", key));
      expect(listado.total).toBe(2);

      // Revocada, deja de funcionar al instante.
      expect((await call(`/v1/api/keys/${created.id}`, { method: "DELETE", cookie: b.cookie })).status).toBe(204);
      expect((await apiCall("GET", "/documentos", key)).status).toBe(401);
    });

    it("modo certificación: arma, firma y envía documentos del set dados campo por campo", async () => {
      const b = await emisor("dgcert");
      // e-CF completo (un E47 del set): se envía y se consulta su resultado por TrackId.
      const res = await post("/v1/certification/ecf", { fields: setE47, send: true }, b.cookie);
      expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
      const sent = (await json(res)).data;
      expect(sent).toMatchObject({ type: "47", encf: "E470000000007", kind: "ECF", environment: "TEST", summaryXml: null });
      expect(sent.dgii.trackId).toMatch(/^trk-/);
      expect(verifyEcfSignature(sent.xml)).toBe(true);
      expect(dgii.received.at(-1)!.name).toBe("130750272E470000000007.xml");
      const result = (await json(await get(`/v1/certification/result/${sent.dgii.trackId}`, b.cookie))).data;
      expect(result).toMatchObject({ status: "ACCEPTED", encf: "E470000000007" });

      // Factura de consumo menor a RD$250,000: se firma completa y se envía el resumen.
      const consumer = fieldsFromXml(buildEcf(sampleEcf("E32", { encf: "E320000000777" })).xml);
      const rfce = (await json(await post("/v1/certification/ecf", { fields: consumer, send: true }, b.cookie))).data;
      expect(rfce).toMatchObject({ kind: "RFCE", dgii: { status: "ACCEPTED" } });
      expect(rfce.summaryXml).toContain(`<CodigoSeguridadeCF>${rfce.securityCode}</CodigoSeguridadeCF>`);
      expect(dgii.summaries.at(-1)!.xml).toBe(rfce.summaryXml);

      // Sin enviar: solo arma y firma (para revisar antes).
      const before = dgii.received.length;
      expect((await json(await post("/v1/certification/ecf", { fields: setE47 }, b.cookie))).data.dgii).toBeNull();
      expect(dgii.received).toHaveLength(before);

      // Campos que no cuadran con el XSD: 422 con la lista completa.
      const bad = await post("/v1/certification/ecf", { fields: { ...setE47, Inventado: "x", Encabezado: { ...setE47.Encabezado, Totales: {} } } }, b.cookie);
      expect(bad.status).toBe(422);
      const issues = ((await json(bad)).issues as Json[]).map((i) => i.message);
      expect(issues).toEqual(expect.arrayContaining(["Campo desconocido «ECF.Inventado» (no está en el XSD)", "Falta «ECF.Encabezado.Totales.MontoTotal»"]));

      // Aprobación comercial del set (ACECF).
      const approvalFields = fieldsFromXml(buildAcecf({ sellerRnc: "131880681", buyerRnc: "101001577", encf: "E310000000009", issuedOn: "01-03-2026", total: toCents("100"), approved: true, at: new Date() }));
      const approval = (await json(await post("/v1/certification/approval", { fields: approvalFields, send: true }, b.cookie))).data;
      expect(approval).toMatchObject({ encf: "E310000000009", dgii: { approved: true } });
      expect(dgii.dgiiApprovals.at(-1)!.xml).toBe(approval.xml);

      // Solo propietarios y administradores.
      const worker = await signUp("dgcertw");
      await prisma.member.create({ data: { id: randomUUID(), organizationId: b.orgId, userId: worker.userId, role: "member" } });
      expect((await post("/v1/certification/ecf", { fields: setE47 }, await setActive(b.orgId, worker.cookie))).status).toBe(403);
    });

    it("aceptado por la DGII, el e-CF se entrega al comprador electrónico y se guarda su acuse", async () => {
      const b = await emisor("dgdel");
      const buyer = { nombre: "Cliente Fiscal", rnc: "131246796", urlRecepcion: "https://comprador.example", urlAceptacion: null, urlOpcional: null };
      const deliver = () => processDeliveries(deps(), step(), 20, b.orgId);

      // No está en el directorio: no hay a quién entregarlo.
      const lonely = await e31(b);
      await run(b, step());
      await run(b, step());
      expect((await detail(b, lonely.id)).delivery).toMatchObject({ state: "PENDING" });
      expect(await deliver()).toBe(1);
      expect((await detail(b, lonely.id)).delivery).toMatchObject({ state: "NOT_ELECTRONIC" });

      // Ya está: se le entrega el XML firmado y responde «recibido».
      dgii.directory.set("131246796", buyer);
      const doc = await e31(b);
      await run(b, step());
      expect(await run(b, step())).toMatchObject({ accepted: 1 });
      expect(await deliver()).toBe(1);
      expect(dgii.buyerReceived).toEqual([expect.objectContaining({ url: "comprador.example/fe/recepcion/api/ecf", name: `101001577${doc.encf}.xml` })]);
      expect(dgii.buyerReceived[0]!.xml).toContain("<SignatureValue>");
      expect((await detail(b, doc.id)).delivery).toMatchObject({ state: "DELIVERED", received: true, reason: null });

      // Responde «no recibido» (firma): queda anotado y se puede reintentar desde el panel.
      dgii.buyerReason = 2;
      const other = await e31(b);
      await run(b, step());
      await run(b, step());
      await deliver();
      expect((await detail(b, other.id)).delivery).toMatchObject({ state: "NOT_RECEIVED", received: false, reason: 2 });
      dgii.buyerReason = null;
      expect((await post(`/v1/documents/${other.id}/deliver`, {}, b.cookie)).status).toBe(200);
      await deliver();
      expect((await detail(b, other.id)).delivery).toMatchObject({ state: "DELIVERED" });
      expect((await post(`/v1/documents/${other.id}/deliver`, {}, b.cookie)).status).toBe(409);

      // La factura de consumo no se entrega a nadie.
      const consumer = (await json(await issue(b, (await createDraft(b)).id))).data;
      await run(b, step());
      expect((await detail(b, consumer.id)).delivery).toBeNull();
    });

    it("«aceptado condicional» y «en proceso»: espera y vuelve a consultar con pausas crecientes", async () => {
      const b = await emisor("dg3");
      const doc = await e31(b);
      const answers = [{ codigo: 3, estado: "En Proceso" }, { codigo: 3, estado: "En Proceso" }, { codigo: 4, estado: "Aceptado Condicional", mensajes: [{ valor: "Fecha fuera de rango", codigo: 7 }] }];
      dgii.resultOf(doc.encf, () => answers.shift()!);
      await run(b, step());
      expect(await run(b, step())).toMatchObject({ retried: 1 });
      const waiting = await detail(b, doc.id);
      expect(waiting.status).toBe("SENT");
      expect(waiting.fiscal).toMatchObject({ state: "SENT", attempts: 1, dgiiStatus: "En Proceso" });
      // La segunda consulta espera más que la primera.
      const gap1 = new Date(waiting.fiscal.nextAttemptAt).getTime() - clock;
      expect(await run(b, step(60))).toMatchObject({ retried: 1 });
      const gap2 = new Date((await detail(b, doc.id)).fiscal.nextAttemptAt).getTime() - clock;
      expect(gap2).toBeGreaterThan(gap1);
      expect(await run(b, step(600))).toMatchObject({ accepted: 1 });
      expect((await detail(b, doc.id)).status).toBe("ACCEPTED_CONDITIONAL");
    });

    it("un fallo temporal se reintenta con espera; uno definitivo pide revisión y se puede reintentar", async () => {
      const b = await emisor("dg4");
      const doc = await e31(b);
      dgii.receptionFails = [() => new Response("", { status: 503 })];
      expect(await run(b, step())).toMatchObject({ claimed: 1, retried: 1 });
      const d1 = await detail(b, doc.id);
      expect(d1.fiscal).toMatchObject({ state: "PENDING", attempts: 1 });
      expect(d1.fiscal.lastError).toMatch(/503/);
      expect(new Date(d1.fiscal.nextAttemptAt).getTime() - clock).toBe(30_000);
      expect(dgii.received).toHaveLength(0);

      // Antes de la hora no se intenta; después sí.
      expect(await run(b, step(10))).toMatchObject({ claimed: 0 });
      dgii.receptionFails = [() => Response.json({ error: "XML", mensaje: "El e-NCF no está autorizado para el RNC emisor" })];
      expect(await run(b, step(30))).toMatchObject({ claimed: 1, failed: 1 });
      const d2 = await detail(b, doc.id);
      expect(d2.status).toBe("ISSUED");
      expect(d2.fiscal).toMatchObject({ state: "FAILED", lastError: "El e-NCF no está autorizado para el RNC emisor" });
      expect(await run(b, step(3600))).toMatchObject({ claimed: 0 });

      // Se corrige la causa y se reintenta desde el panel.
      const retry = await post(`/v1/documents/${doc.id}/send`, {}, b.cookie);
      expect(retry.status, JSON.stringify(await retry.clone().json())).toBe(200);
      expect((await json(retry)).data.fiscal).toMatchObject({ state: "PENDING", attempts: 0, lastError: null });
      expect(await run(b, step())).toMatchObject({ sent: 1 });
      expect((await post(`/v1/documents/${doc.id}/send`, {}, b.cookie)).status).toBe(409); // ya está en la cola
    });

    it("con la DGII caída no abandona el envío: lo sigue intentando y lo marca como atrasado", async () => {
      const b = await emisor("dg5");
      const doc = await e31(b);
      dgii.receptionFails = Array.from({ length: 30 }, () => () => new Response("", { status: 500 }));
      for (let i = 0; i < MAX_SEND_ATTEMPTS; i++) await run(b, step(4000));
      const d = await detail(b, doc.id);
      expect(d.fiscal).toMatchObject({ state: "PENDING", attempts: MAX_SEND_ATTEMPTS });
      const queue = (await json(await get("/v1/fiscal/queue", b.cookie))).data;
      expect(queue.overdue.map((o: Json) => o.documentId)).toEqual([doc.id]);

      // Cuando la DGII vuelve, se envía (antes pregunta si ya lo tenía: no lo tenía).
      dgii.receptionFails = [];
      expect(await run(b, step(4000))).toMatchObject({ sent: 1 });
      expect(dgii.received).toHaveLength(1);
    });

    it("si un envío se cortó sin respuesta, antes de reenviar retoma el TrackId que la DGII ya tiene", async () => {
      const b = await emisor("dg5b");
      const doc = await e31(b);
      // La DGII lo recibe, pero la respuesta no llega (se cae la conexión).
      dgii.receptionFails = [
        () => {
          dgii.encfOf.set("trk-perdido", doc.encf);
          return new Response("", { status: 504 });
        },
      ];
      expect(await run(b, step())).toMatchObject({ retried: 1 });
      expect(await run(b, step(30))).toMatchObject({ sent: 1 });
      expect(dgii.received).toHaveLength(0); // no se reenvió
      const d = await detail(b, doc.id);
      expect(d.fiscal).toMatchObject({ state: "SENT", trackId: "trk-perdido" });
      expect(await run(b, step(5))).toMatchObject({ accepted: 1 });
    });

    it("un error de configuración pausa los demás envíos de la empresa en vez de fallarlos uno por uno", async () => {
      const b = await emisor("dg5c");
      const first = await e31(b);
      const second = await e31(b);
      dgii.receptionFails = [() => Response.json({ mensaje: "Certificado no autorizado" }, { status: 403 }), () => Response.json({ mensaje: "Certificado no autorizado" }, { status: 403 })];
      const r = await run(b, step());
      expect(r.failed).toBe(1);
      const failed = [await detail(b, first.id), await detail(b, second.id)];
      expect(failed.filter((x) => x.fiscal.state === "FAILED")).toHaveLength(1);
      const held = failed.find((x) => x.fiscal.state === "PENDING")!;
      expect(held.fiscal.lastError).toMatch(/En pausa: Certificado no autorizado/);
      expect(new Date(held.fiscal.nextAttemptAt).getTime() - clock).toBeGreaterThanOrEqual(3_600_000);
    });

    it("sin envío automático el comprobante espera a que se pida; «consultar ahora» lo procesa en el momento", async () => {
      const b = await emisor("dg6", false);
      const doc = await e31(b);
      expect(doc.fiscal).toBeNull();
      expect(doc.fiscalBlock).toBeNull();
      expect((await run(b, step())).claimed).toBe(0);

      expect((await post(`/v1/documents/${doc.id}/send`, {}, b.cookie)).status).toBe(200);
      const sent = await json(await post(`/v1/documents/${doc.id}/fiscal/refresh`, {}, b.cookie));
      expect(sent.data.status).toBe("SENT");
      const done = await json(await post(`/v1/documents/${doc.id}/fiscal/refresh`, {}, b.cookie));
      expect(done.data.status).toBe("ACCEPTED");
      expect(done.data.fiscal.state).toBe("DONE");
    });

    it("no se puede enviar lo que no está firmado o es un borrador", async () => {
      const b = await emisor("dg7");
      const draft = await createDraft(b, { type: "E31", customerId: customers.get(b)!.id });
      expect(await error(await post(`/v1/documents/${draft.id}/send`, {}, b.cookie))).toMatch(/aún no está emitido/);

      const sinCert = await billing("dg7b", { seqs: [["E31", 1, 5]] });
      const c = (await json(await post("/v1/customers", { name: "Cliente", documentType: "RNC", documentNumber: "131246796" }, sinCert.cookie))).data;
      const unsigned = (await json(await issue(sinCert, (await createDraft(sinCert, { type: "E31", customerId: c.id })).id))).data;
      expect(unsigned.fiscalBlock).toMatch(/no está firmado/);
      expect((await post(`/v1/documents/${unsigned.id}/send`, {}, sinCert.cookie)).status).toBe(422);
    });

    const consumo = async (b: Billing) => (await json(await issue(b, (await createDraft(b)).id))).data as Json;

    it("una factura de consumo menor a RD$250,000 se envía como resumen (RFCE) con el código de seguridad del e-CF", async () => {
      const b = await emisor("dg12");
      const doc = await consumo(b);
      expect(doc.fiscal).toMatchObject({ kind: "RFCE", state: "PENDING" });
      expect(doc.ecf.securityCode).toHaveLength(6);

      expect(await run(b, step())).toMatchObject({ claimed: 1, accepted: 1 });
      // La DGII respondió en el acto: no hay TrackId ni espera.
      const done = await detail(b, doc.id);
      expect(done.status).toBe("ACCEPTED");
      expect(done.fiscal).toMatchObject({ kind: "RFCE", state: "DONE", trackId: null, dgiiStatus: "Aceptado" });

      expect(dgii.received).toHaveLength(0); // no pasó por la recepción de e-CF
      expect(dgii.summaries).toHaveLength(1);
      const sent = dgii.summaries[0]!;
      expect(sent.name).toBe(`101001577${doc.encf}.xml`);
      expect(sent.xml.startsWith('<?xml version="1.0" encoding="UTF-8"?><RFCE>')).toBe(true);
      expect(sent.xml).toContain(`<CodigoSeguridadeCF>${doc.ecf.securityCode}</CodigoSeguridadeCF>`);
      expect(sent.xml).toContain("<MontoTotal>236.00</MontoTotal>");
      expect(sent.xml).not.toContain("DetallesItems");
      expect(verifyEcfSignature(sent.xml)).toBe(true);
      // El e-CF extendido se conserva aparte.
      expect((await rawStored(b, doc.id)).ecfXml).toContain("<ECF>");
    });

    it("un resumen rechazado deja el comprobante rechazado; uno que sigue en proceso se consulta después", async () => {
      const b = await emisor("dg13");
      const rejected = await consumo(b);
      dgii.summaryOf(rejected.encf, { codigo: 2, estado: "Rechazado", secuenciaUtilizada: false, mensajes: [{ codigo: "109", valor: "El e-NCF no está autorizado" }] });
      expect(await run(b, step())).toMatchObject({ rejected: 1 });
      const r = await detail(b, rejected.id);
      expect(r.status).toBe("REJECTED");
      expect(r.fiscal).toMatchObject({ state: "DONE", sequenceUsed: false, messages: [{ code: "109", text: "El e-NCF no está autorizado" }] });

      const slow = await consumo(b);
      const answers = [{ codigo: 3, estado: "En Proceso" }, { codigo: 1, estado: "Aceptado" }];
      dgii.summaryOf(slow.encf, () => answers.shift()!);
      expect(await run(b, step())).toMatchObject({ sent: 1 });
      expect((await detail(b, slow.id)).fiscal).toMatchObject({ kind: "RFCE", state: "SENT" });
      expect(await run(b, step(10))).toMatchObject({ accepted: 1 });
      expect((await detail(b, slow.id)).status).toBe("ACCEPTED");
      expect(dgii.summaries).toHaveLength(2); // el segundo no se reenvió: se consultó
      expect(dgii.summaryQueries).toEqual([{ rnc: "101001577", encf: slow.encf, code: slow.ecf.securityCode }]);
    });

    it("el resumen reintenta ante fallos temporales con los mismos bytes", async () => {
      const b = await emisor("dg14");
      const doc = await consumo(b);
      dgii.summaryFails = [() => new Response("", { status: 502 })];
      expect(await run(b, step())).toMatchObject({ retried: 1 });
      expect((await detail(b, doc.id)).fiscal).toMatchObject({ state: "PENDING", attempts: 1 });
      expect(await run(b, step(31))).toMatchObject({ accepted: 1 });
      expect(dgii.summaries).toHaveLength(1);
    });

    it("una factura de consumo desde RD$250,000 se envía completa, no como resumen", async () => {
      const b = await emisor("dg15");
      const draft = await createDraft(b, {
        customerId: customers.get(b)!.id,
        lines: [{ name: "Equipo", quantity: "1", unitPrice: "300000.00", tax: "EXENTO" }],
        payments: [{ method: "TRANSFER", amount: "300000.00" }],
      });
      const doc = (await json(await issue(b, draft.id))).data;
      expect(doc.fiscal).toMatchObject({ kind: "ECF", state: "PENDING" });
      expect(await run(b, step())).toMatchObject({ sent: 1 });
      expect(dgii.received).toHaveLength(1);
      expect(dgii.summaries).toHaveLength(0);
    });

    it("al firmar después, el comprobante entra solo a la cola si el envío es automático", async () => {
      const b = await billing("dg8", { seqs: [["E31", 1, 5]] });
      await send("PUT", "/v1/company", { ...profileBody, sendToDgii: true }, b.cookie);
      const c = (await json(await post("/v1/customers", { name: "Cliente", documentType: "RNC", documentNumber: "131246796" }, b.cookie))).data;
      const doc = (await json(await issue(b, (await createDraft(b, { type: "E31", customerId: c.id })).id))).data;
      expect(doc.fiscal).toBeNull();
      await send("PUT", "/v1/company/certificate", certBody(), b.cookie);
      const signed = await json(await post(`/v1/documents/${doc.id}/sign`, {}, b.cookie));
      expect(signed.data.fiscal).toMatchObject({ state: "PENDING" });
    });

    it("sin certificado vigente o con la empresa borrada del trabajo, el envío queda para revisión con el motivo", async () => {
      const b = await emisor("dg9");
      const doc = await e31(b);
      expect((await call("/v1/company/certificate", { method: "DELETE", cookie: b.cookie })).status).toBe(204);
      expect(await run(b, step())).toMatchObject({ failed: 1 });
      expect((await detail(b, doc.id)).fiscal).toMatchObject({ state: "FAILED", lastError: "La empresa no tiene un certificado digital cargado" });
    });

    it("dos trabajadores a la vez no envían dos veces lo mismo, y cada empresa solo ve su cola", async () => {
      const a = await emisor("dg10a");
      const other = await emisor("dg10b");
      const docA = await e31(a);
      const docB = await e31(other);
      const now = step();
      const [r1, r2] = await Promise.all([processDue(deps(), { now }), processDue(deps(), { now })]);
      // Entre los dos procesaron cada comprobante una sola vez (puede haber filas pendientes de otras pruebas): ningún XML llegó repetido.
      expect(new Set(dgii.received.map((r) => r.xml)).size).toBe(dgii.received.length);
      const [trackA, trackB] = [(await detail(a, docA.id)).fiscal.trackId, (await detail(other, docB.id)).fiscal.trackId];
      expect(trackA).toBeTruthy();
      expect(trackB).toBeTruthy();
      expect(trackA).not.toBe(trackB);
      expect(r1.sent + r2.sent).toBeGreaterThanOrEqual(2);
      expect((await detail(a, docA.id)).fiscal.state).toBe("SENT");
      expect((await detail(other, docB.id)).fiscal.state).toBe("SENT");

      const queue = (await json(await get("/v1/fiscal/queue", a.cookie))).data;
      expect(queue).toMatchObject({ PENDING: 0, SENT: 1, DONE: 0, FAILED: 0, failed: [] });
      expect((await get("/v1/fiscal/queue")).status).toBe(401);
      const manual = await json(await post("/v1/fiscal/process", {}, a.cookie));
      expect(manual.data).toMatchObject({ claimed: 0 });
    });

    it("la cola de fallos lista lo que necesita revisión", async () => {
      const b = await emisor("dg11");
      const doc = await e31(b);
      dgii.receptionFails = [() => Response.json({ mensaje: "Estructura inválida" }, { status: 400 })];
      await run(b, step());
      const q = (await json(await get("/v1/fiscal/queue", b.cookie))).data;
      expect(q.FAILED).toBe(1);
      expect(q.failed[0]).toMatchObject({ documentId: doc.id, encf: doc.encf, error: "Estructura inválida" });
    });
  });

  describe("firma local de la caja", () => {
    const Y = "/v1/sync";
    /** Empresa con certificado en la nube y una caja con un bloque de e-NCF. */
    async function tienda(label: string) {
      const b = await billing(label, { seqs: [["E32", 1, 100]] });
      const { p12, password } = testP12();
      expect((await send("PUT", "/v1/company/certificate", { p12: Buffer.from(p12).toString("base64"), password }, b.cookie)).status).toBe(200);
      const t = (await json(await post("/v1/terminals", { branchId: b.branch.id, name: "Caja 1", code: "C1" }, b.cookie))).data;
      const first = BigInt((await json(await post(`${Y}/sequence-blocks`, { terminalId: t.id, ecfType: "E32", size: 10 }, b.cookie))).data.fromNumber);
      return { ...b, terminal: t, first, cert: loadCertificate(p12, password) };
    }
    type Tienda = Awaited<ReturnType<typeof tienda>>;

    const encfOf = (n: bigint) => `E32${String(n).padStart(10, "0")}`;
    const saleBody = (t: Tienda, n: bigint, over: Json = {}) => ({
      clientId: randomUUID(),
      terminalId: t.terminal.id,
      type: "E32",
      encf: encfOf(n),
      issuedAt: "2026-10-20T15:30:00.000Z",
      lines: [{ productId: t.product.id, name: "Producto 118", quantity: "2", unitPrice: "118.00", tax: "ITBIS18", priceIncludesTax: true }],
      payments: [{ method: "CASH", amount: "236.00" }],
      total: "236.00",
      ...over,
    });
    /** El e-CF de esa venta firmado por la caja con `cert`. */
    const signedBy = (cert: EcfCertificate, n: bigint, over: { total?: string; at?: string } = {}) => {
      const issuedAt = new Date("2026-10-20T15:30:00.000Z");
      const built = buildEcf({
        type: "E32",
        encf: encfOf(n),
        issuedAt,
        seller: { rnc: "101001577", legalName: "Empresa de Prueba SRL", address: "Calle Principal 1, Santo Domingo" },
        lines: [{ name: "Producto 118", quantity: 2000n, unitPrice: toCents(over.total ?? "118.00"), priceIncludesTax: true, tax: "ITBIS18" }],
        payments: [{ method: "CASH", amount: toCents(over.total ? String(Number(over.total) * 2) : "236.00") }],
      });
      const signed = signEcf(built.xml, cert, new Date(over.at ?? "2026-10-20T15:30:02.000Z"));
      return { xml: signed.xml, securityCode: signed.securityCode, signedAt: signed.signedAt.toISOString() };
    };
    const storedDoc = (t: Tienda, id: string) => withTenant(prisma, t.orgId).document.findFirstOrThrow({ where: { id } });

    it("entrega el certificado solo a un administrador, solo cuando cambió, y avisa si ya no hay", async () => {
      const t = await tienda("lc1");
      const first = await json(await get(`${Y}/certificate`, t.cookie));
      expect(first.data).toMatchObject({ status: "updated", subject: "EMISOR DE PRUEBA SRL" });
      expect(Buffer.from(first.data.p12, "base64").length).toBeGreaterThan(100);
      expect(first.data.password).toBeTruthy();
      expect(loadCertificate(Buffer.from(first.data.p12, "base64"), first.data.password).subject).toBe("EMISOR DE PRUEBA SRL");

      expect((await json(await get(`${Y}/certificate?version=${encodeURIComponent(first.data.version)}`, t.cookie))).data).toEqual({ status: "unchanged", version: first.data.version });
      const logs = await withTenant(prisma, t.orgId).auditLog.findMany({ where: { action: "sync.certificate" } });
      expect(logs).toHaveLength(1); // solo la entrega real queda en la bitácora

      // Un cajero (miembro sin rol de administrador) no recibe la llave privada.
      const cashier = await signUp("lc1c");
      await prisma.member.create({ data: { id: randomUUID(), organizationId: t.orgId, userId: cashier.userId, role: "member" } });
      const cookie = await setActive(t.orgId, cashier.cookie);
      const denied = await get(`${Y}/certificate`, cookie);
      expect(denied.status).toBe(403);
      expect(JSON.stringify(await denied.json())).not.toContain(first.data.password);

      await call("/v1/company/certificate", { method: "DELETE", cookie: t.cookie });
      expect((await json(await get(`${Y}/certificate?version=${encodeURIComponent(first.data.version)}`, t.cookie))).data).toEqual({ status: "none" });
      expect((await get(`${Y}/certificate`)).status).toBe(401);
    });

    it("guarda el e-CF que la caja firmó (el del QR impreso) y no firma otro", async () => {
      const t = await tienda("lc2");
      const local = signedBy(t.cert, t.first);
      const res = await post(`${Y}/sales`, saleBody(t, t.first, { ecf: local }), t.cookie);
      expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
      const data = (await json(res)).data;
      expect(data.ecf.securityCode).toBe(local.securityCode);
      expect(new Date(data.ecf.signedAt).toISOString()).toBe(local.signedAt);
      const row = await storedDoc(t, data.id);
      expect(row.ecfXml).toBe(local.xml);
      expect(row.securityCode).toBe(local.securityCode);
      expect(verifyEcfSignature(row.ecfXml!)).toBe(true);
    });

    it("no acepta una firma de otro certificado, de otro monto o con datos que no cuadran: firma la nube y lo anota", async () => {
      const t = await tienda("lc3");
      const stranger = loadCertificate(...(Object.values(testP12({ cn: "OTRO" })) as [Uint8Array, string]));
      const cases: [string, Json][] = [
        ["otro certificado", signedBy(stranger, t.first)],
        ["otro monto", signedBy(t.cert, t.first + 1n, { total: "100.00" })],
        ["otro e-NCF", signedBy(t.cert, t.first + 5n)],
        ["fecha de firma distinta", { ...signedBy(t.cert, t.first + 3n), signedAt: "2026-10-20T15:31:00.000Z" }],
        ["código distinto", { ...signedBy(t.cert, t.first + 4n), securityCode: "ZZZZZZ" }],
        ["XML alterado", (() => { const s = signedBy(t.cert, t.first + 5n); return { ...s, xml: s.xml.replace("<MontoTotal>236.00", "<MontoTotal>9.00") }; })()],
      ];
      for (const [label, ecf] of cases) {
        const n = t.first + BigInt(cases.findIndex((c) => c[0] === label));
        const res = await post(`${Y}/sales`, saleBody(t, n, { ecf }), t.cookie);
        expect(res.status, label).toBe(201);
        const doc = (await json(res)).data;
        expect(doc.ecf.securityCode, label).toHaveLength(6);
        expect(doc.ecf.securityCode, label).not.toBe(ecf.securityCode);
        expect(verifyEcfSignature((await storedDoc(t, doc.id)).ecfXml!), label).toBe(true); // la que firmó la nube sí es válida
      }
      const logs = await withTenant(prisma, t.orgId).auditLog.findMany({ where: { action: "document.local_signature_rejected" } });
      expect(logs).toHaveLength(cases.length);
    });

    it("una venta sin firma local sigue firmándose en la nube como antes", async () => {
      const t = await tienda("lc4");
      const res = await post(`${Y}/sales`, saleBody(t, t.first), t.cookie);
      expect(res.status).toBe(201);
      expect((await json(res)).data.ecf.securityCode).toHaveLength(6);
    });
  });

  describe("receptor de e-CF", () => {
    const rdeps = () => ({ env, prisma, logger: createLogger(env), fetch: dgii.fetch });
    let rncCounter = 0;
    /** Cada empresa de esta prueba lleva su propio RNC: el servicio público busca a la destinataria por RNC. */
    const newRnc = () => String(500_000_000 + ++rncCounter * 7 + Number(tag.replace(/\D/g, "").slice(0, 4) || 0));
    const proveedor = { rnc: "101672919", legalName: "Proveedor SRL", address: "Av. 27 de Febrero 1" };

    /** Empresa compradora con su certificado (para firmar los acuses) y su propio RNC. */
    async function comprador(label: string, opts: { cert?: boolean } = {}) {
      const rnc = newRnc();
      const b = await billing(label, { seqs: [["E31", 1, 50], ["E32", 1, 50]], profile: false });
      expect((await send("PUT", "/v1/company", { ...profileBody, rnc }, b.cookie)).status).toBe(200);
      if (opts.cert !== false) {
        const { p12, password } = testP12();
        expect((await send("PUT", "/v1/company/certificate", { p12: Buffer.from(p12).toString("base64"), password }, b.cookie)).status).toBe(200);
      }
      return { ...b, rnc };
    }
    type Comprador = Awaited<ReturnType<typeof comprador>>;
    const supplierCert = loadCertificate(...(Object.values(testP12({ cn: "PROVEEDOR SRL" })) as [Uint8Array, string]));
    let encfN = 0;
    /** El e-CF que el proveedor le manda a esa empresa, firmado con el certificado del proveedor. */
    function invoice(buyer: Comprador, over: { type?: "E31" | "E32"; encf?: string; total?: string; buyerRnc?: string } = {}) {
      const type = over.type ?? "E31";
      const encf = over.encf ?? `E${type.slice(1)}${String(++encfN).padStart(10, "0")}`;
      const built = buildEcf({
        type,
        encf,
        sequenceExpiry: type === "E31" ? "2027-12-31" : null,
        issuedAt: new Date("2026-10-20T15:00:00Z"),
        seller: proveedor,
        buyer: { docType: "RNC", docNumber: over.buyerRnc ?? buyer.rnc, name: "Empresa compradora SRL" },
        lines: [{ name: "Servicio", quantity: 1000n, unitPrice: toCents(over.total ?? "100.00"), tax: "ITBIS18" }],
        payments: [{ method: "TRANSFER", amount: toCents(String(Number(over.total ?? "100") * 1.18)) }],
      });
      return { encf, xml: signEcf(built.xml, supplierCert, new Date("2026-10-20T15:00:05Z")).xml };
    }
    const feSend = (path: string, xml: string) => {
      const form = new FormData();
      form.append("xml", new Blob([xml], { type: "text/xml" }), "documento.xml");
      return app.request(path, { method: "POST", body: form });
    };
    const receive = (xml: string) => feSend("/fe/recepcion/api/ecf", xml);
    const estado = (ack: string) => /<Estado>(\d)<\/Estado>/.exec(ack)?.[1];
    const motivo = (ack: string) => /<CodigoMotivoNoRecibido>(\d)<\/CodigoMotivoNoRecibido>/.exec(ack)?.[1];
    const list = async (b: Comprador, q = "") => (await json(await get(`/v1/received${q}`, b.cookie))).data as Json[];
    const detail = async (b: Comprador, id: string) => (await json(await get(`/v1/received/${id}`, b.cookie))).data as Json;
    const decision = (b: Comprador, id: string, body: Json) => post(`/v1/received/${id}/decision`, body, b.cookie);

    beforeEach(() => dgii.reset());

    it("recibe un e-CF, guarda el comprobante y contesta el acuse de recibo firmado", async () => {
      const b = await comprador("rxrc1");
      const { xml, encf } = invoice(b);
      const res = await receive(xml);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("application/xml");
      const ack = await res.text();
      expect(ack).toContain("<ARECF>");
      expect(estado(ack)).toBe("0");
      expect(ack).toContain(`<RNCEmisor>101672919</RNCEmisor><RNCComprador>${b.rnc}</RNCComprador><eNCF>${encf}</eNCF>`);
      expect(verifyEcfSignature(ack)).toBe(true); // firmado por la empresa receptora

      const rows = await list(b);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        emitterRnc: "101672919",
        emitterName: "Proveedor SRL",
        ecfType: "31",
        encf,
        issuedOn: "2026-10-20",
        total: "118.00",
        totalItbis: "18.00",
        signatureValid: true,
        approved: null,
        approvalState: "NONE",
        needsApproval: true,
      });
      // El XML se conserva tal como llegó.
      const stored = await call(`/v1/received/${rows[0]!.id}/xml`, { cookie: b.cookie });
      expect(await stored.text()).toBe(xml);
      const logs = await withTenant(prisma, b.orgId).auditLog.findMany({ where: { action: "receiver.receive" } });
      expect(logs).toHaveLength(1);
    });

    it("las rutas no distinguen mayúsculas de minúsculas y aceptan el XML como cuerpo", async () => {
      const b = await comprador("rxrc2");
      const res = await feSend("/FE/Recepcion/API/ECF", invoice(b).xml);
      expect(res.status).toBe(200);
      const raw = await app.request("/fe/recepcion/api/ecf", { method: "POST", headers: { "content-type": "application/xml" }, body: invoice(b).xml });
      expect(estado(await raw.text())).toBe("0");
      expect(await list(b)).toHaveLength(2);
    });

    it("un envío repetido, alterado o mal armado se contesta con su motivo y no se guarda", async () => {
      const b = await comprador("rxrc3");
      const first = invoice(b);
      expect(estado(await (await receive(first.xml)).text())).toBe("0");

      const dup = await (await receive(first.xml)).text();
      expect([estado(dup), motivo(dup)]).toEqual(["1", "3"]);
      expect(verifyEcfSignature(dup)).toBe(true);

      const altered = invoice(b).xml.replace("<MontoTotal>118.00", "<MontoTotal>1.00");
      const bad = await (await receive(altered)).text();
      expect([estado(bad), motivo(bad)]).toEqual(["1", "2"]);

      const noDate = invoice(b).xml.replace(/<FechaEmision>[^<]*<\/FechaEmision>/, "");
      const broken = await (await receive(noDate)).text();
      expect([estado(broken), motivo(broken)]).toEqual(["1", "1"]);

      expect(await list(b)).toHaveLength(1);
    });

    it("rechaza con error HTTP lo que no se puede ni identificar o a una empresa que no puede firmar el acuse", async () => {
      const b = await comprador("rxrc4");
      const stranger = await receive(invoice(b, { buyerRnc: "999999999" }).xml);
      expect(stranger.status).toBe(400);
      expect((await json(stranger)).error).toMatch(/no corresponde a ninguna empresa/);
      expect((await app.request("/fe/recepcion/api/ecf", { method: "POST", headers: { "content-type": "application/xml" }, body: "esto no es un xml" })).status).toBe(400);
      expect((await app.request("/fe/recepcion/api/ecf", { method: "POST", headers: { "content-type": "application/xml" }, body: "   " })).status).toBe(400);

      const sinCert = await comprador("rxrc4b", { cert: false });
      const res = await receive(invoice(sinCert).xml);
      expect(res.status).toBe(503);
      expect((await json(res)).error).toMatch(/certificado/);
      expect(await list(sinCert)).toHaveLength(0);
    });

    it("cada empresa ve solo lo que le enviaron a ella", async () => {
      const a = await comprador("rxrc5a");
      const other = await comprador("rxrc5b");
      await receive(invoice(a).xml);
      expect(await list(a)).toHaveLength(1);
      expect(await list(other)).toHaveLength(0);
      const id = (await list(a))[0]!.id;
      expect((await get(`/v1/received/${id}`, other.cookie)).status).toBe(404);
      expect((await get("/v1/received")).status).toBe(401);
    });

    // ───────────── Aprobación comercial ─────────────

    const peerHost = "prov.example";
    const entry = { nombre: "Proveedor SRL", rnc: "101672919", urlRecepcion: `https://${peerHost}`, urlAceptacion: `https://${peerHost}`, urlOpcional: "" };
    async function received(b: Comprador, over: Parameters<typeof invoice>[1] = {}) {
      const { xml } = invoice(b, over);
      expect(estado(await (await receive(xml)).text())).toBe("0");
      return (await list(b))[0]!;
    }

    it("aprobar firma la respuesta y la entrega al emisor y a la DGII", async () => {
      const b = await comprador("rxap1");
      dgii.directory.set("101672919", entry);
      const row = await received(b);
      const res = await decision(b, row.id, { approved: true });
      expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
      const d = (await json(res)).data;
      expect(d).toMatchObject({ approved: true, approvalState: "SENT", peerError: null, dgiiError: null });
      expect(d.peerSentAt).toBeTruthy();
      expect(d.dgiiSentAt).toBeTruthy();

      expect(dgii.peerApprovals).toHaveLength(1);
      expect(dgii.dgiiApprovals).toHaveLength(1);
      const sent = dgii.peerApprovals[0]!;
      expect(sent.url).toBe(`${peerHost}/fe/aprobacioncomercial/api/ecf`);
      expect(sent.name).toBe(`${b.rnc}${row.encf}.xml`);
      expect(sent.xml).toBe(dgii.dgiiApprovals[0]!.xml); // la misma respuesta firmada a los dos
      expect(verifyEcfSignature(sent.xml)).toBe(true);
      expect(sent.xml).toContain(`<DetalleAprobacionComercial><Version>1.0</Version><RNCEmisor>101672919</RNCEmisor><eNCF>${row.encf}</eNCF><FechaEmision>20-10-2026</FechaEmision><MontoTotal>118.00</MontoTotal><RNCComprador>${b.rnc}</RNCComprador><Estado>1</Estado>`);

      // Una sola decisión por comprobante.
      expect((await decision(b, row.id, { approved: false, reason: "me arrepentí" })).status).toBe(409);
      expect((await detail(b, row.id)).approved).toBe(true);
    });

    it("rechazar exige el motivo y lo manda en el ACECF", async () => {
      const b = await comprador("rxap2");
      dgii.directory.set("101672919", entry);
      const row = await received(b);
      expect((await decision(b, row.id, { approved: false })).status).toBe(422);
      expect((await decision(b, row.id, { approved: false, reason: "   " })).status).toBe(422);
      const res = await decision(b, row.id, { approved: false, reason: "Mercancía incompleta" });
      expect((await json(res)).data).toMatchObject({ approved: false, approvalReason: "Mercancía incompleta", approvalState: "SENT" });
      expect(dgii.peerApprovals[0]!.xml).toContain("<Estado>2</Estado><DetalleMotivoRechazo>Mercancía incompleta</DetalleMotivoRechazo>");
    });

    it("si el emisor no responde, la entrega se reintenta sola y solo repite lo que faltó", async () => {
      const b = await comprador("rxap3");
      dgii.directory.set("101672919", entry);
      dgii.peerFails = [() => new Response("mantenimiento", { status: 503 })];
      const row = await received(b);
      const d = (await json(await decision(b, row.id, { approved: true }))).data;
      expect(d).toMatchObject({ approvalState: "PENDING", approvalAttempts: 1 });
      expect(d.peerError).toMatch(/mantenimiento/);
      expect(d.peerSentAt).toBeNull();
      expect(d.dgiiSentAt).toBeTruthy(); // la DGII ya la tiene

      // Antes de la hora no se intenta; después sí, y la DGII no recibe otra copia.
      expect(await processApprovals(rdeps(), new Date(Date.now() + 5_000))).toBe(0);
      expect(await processApprovals(rdeps(), new Date(Date.now() + 60_000))).toBeGreaterThanOrEqual(1);
      const done = await detail(b, row.id);
      expect(done).toMatchObject({ approvalState: "SENT", peerError: null });
      expect(dgii.peerApprovals).toHaveLength(1);
      expect(dgii.dgiiApprovals).toHaveLength(1);
    });

    it("un emisor que no está en el directorio deja la entrega para revisión, y se reintenta cuando ya está", async () => {
      const b = await comprador("rxap4");
      const row = await received(b);
      const d = (await json(await decision(b, row.id, { approved: true }))).data;
      expect(d).toMatchObject({ approvalState: "FAILED" });
      expect(d.peerError).toMatch(/directorio/);
      expect(d.dgiiSentAt).toBeTruthy();
      expect(dgii.peerApprovals).toHaveLength(0);

      expect((await post(`/v1/received/${row.id}/resend`, {}, b.cookie)).status).toBe(200); // sigue sin estar: vuelve a fallar
      expect((await detail(b, row.id)).approvalState).toBe("FAILED");
      dgii.directory.set("101672919", entry);
      const ok = await json(await post(`/v1/received/${row.id}/resend`, {}, b.cookie));
      expect(ok.data).toMatchObject({ approvalState: "SENT", peerError: null });
      expect(dgii.dgiiApprovals).toHaveLength(1); // la DGII no la recibió dos veces
      expect((await post(`/v1/received/${row.id}/resend`, {}, b.cookie)).status).toBe(409); // ya está entregada
    });

    it("si la DGII aún no tiene el e-CF, la aprobación se reintenta; otro rechazo se informa, pero el emisor igual la recibe", async () => {
      const b = await comprador("rxap5");
      dgii.directory.set("101672919", entry);
      // La DGII solo recibe aprobaciones de e-CF que ya aceptó: «no encontrada» es esperar, no fallar.
      dgii.dgiiApprovalFails = [() => Response.json({ mensaje: ["Factura no encontrada para esta Aprobación comercial."], estado: "Aprobación comercial rechazada", codigo: "2" }, { status: 400 })];
      const row = await received(b);
      const d = (await json(await decision(b, row.id, { approved: true }))).data;
      expect(d).toMatchObject({ approvalState: "PENDING", dgiiError: "Factura no encontrada para esta Aprobación comercial." });
      expect(d.peerSentAt).toBeTruthy();

      const other = await comprador("rxap5b");
      dgii.dgiiApprovalFails = [() => Response.json({ mensaje: ["La firma de la aprobación no es válida"], estado: "Aprobación comercial rechazada", codigo: "2" }, { status: 400 })];
      const row2 = await received(other);
      const d2 = (await json(await decision(other, row2.id, { approved: true }))).data;
      expect(d2).toMatchObject({ approvalState: "FAILED", dgiiError: "La firma de la aprobación no es válida" });
    });

    it("la factura de consumo no lleva aprobación comercial", async () => {
      const b = await comprador("rxap6");
      const row = await received(b, { type: "E32" });
      expect(row).toMatchObject({ ecfType: "32", needsApproval: false });
      const res = await decision(b, row.id, { approved: true });
      expect(res.status).toBe(422);
      expect(await error(res)).toMatch(/no es requerida/);
      expect(await list(b, "?decision=pending")).toHaveLength(0);
    });

    it("filtra por decisión y busca por e-NCF o emisor", async () => {
      const b = await comprador("rxap7");
      dgii.directory.set("101672919", entry);
      const first = await received(b);
      await receive(invoice(b).xml);
      expect(await list(b, "?decision=pending")).toHaveLength(2);
      await decision(b, first.id, { approved: true });
      expect((await list(b, "?decision=approved")).map((r) => r.id)).toEqual([first.id]);
      expect(await list(b, "?decision=pending")).toHaveLength(1);
      expect(await list(b, "?decision=rejected")).toHaveLength(0);
      expect(await list(b, `?q=${first.encf}`)).toHaveLength(1);
      expect(await list(b, "?q=proveedor")).toHaveLength(2);
    });

    // ───────────── Endurecimiento de los servicios públicos ─────────────

    describe("límites y autenticación de /fe", () => {
      /** La misma API con otros límites (cada instancia lleva su propio contador). */
      const appWith = (over: Partial<typeof env>) => createApp({ env: { ...env, ...over }, prisma, auth: createAuth(prisma, env), logger: createLogger(env) });
      const post1 = (a: ReturnType<typeof appWith>, path: string, body: string, headers: Record<string, string> = {}) =>
        a.request(path, { method: "POST", headers: { "content-type": "application/xml", ...headers }, body });
      const multipart = (xml: string) => {
        const form = new FormData();
        form.append("xml", new Blob([xml], { type: "text/xml" }), "documento.xml");
        return form;
      };
      const authCert = (serial: string, over: Parameters<typeof testP12>[0] = {}) => loadCertificate(...(Object.values(testP12({ cn: "PROVEEDOR", serialNumber: serial, ...over })) as [Uint8Array, string]));
      const supplierAuth = authCert("IDCDO-101672919");

      /** Pide una semilla, la firma con `cert` y la cambia por un token. */
      async function login(a: ReturnType<typeof appWith>, cert: EcfCertificate = supplierAuth) {
        const seed = await (await a.request("/fe/autenticacion/api/semilla")).text();
        const res = await a.request("/fe/autenticacion/api/validacioncertificado", { method: "POST", body: multipart(signXml(seed.replace(/^<\?xml[^>]*\?>/, ""), cert)) });
        return { res, seed };
      }
      const j = async (r: Response) => (await r.json()) as Json;
      const requireAuth = async (b: Comprador) => expect((await send("PUT", "/v1/company", { ...profileBody, rnc: b.rnc, requireReceiverAuth: true }, b.cookie)).status).toBe(200);

      it("limita los pedidos por dirección (429 con Retry-After) e ignora X-Forwarded-For si no hay proxy de confianza", async () => {
        const a = appWith({ FE_RATE_LIMIT_PER_MINUTE: 3 });
        for (let i = 0; i < 3; i++) expect((await post1(a, "/fe/recepcion/api/ecf", "x", { "x-forwarded-for": `10.0.0.${i}` })).status).toBe(400);
        const blocked = await post1(a, "/fe/recepcion/api/ecf", "x", { "x-forwarded-for": "10.9.9.9" });
        expect(blocked.status).toBe(429);
        expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
        expect((await j(blocked)).error).toMatch(/Demasiados pedidos/);
        // También la aprobación comercial y la autenticación comparten el límite de recepción o el suyo.
        expect((await post1(a, "/fe/aprobacioncomercial/api/ecf", "x")).status).toBe(429);
      });

      it("con proxy de confianza cuenta cada dirección real por separado", async () => {
        const a = appWith({ FE_RATE_LIMIT_PER_MINUTE: 2, TRUST_PROXY: "true" });
        const as = (ip: string) => post1(a, "/fe/recepcion/api/ecf", "x", { "x-forwarded-for": `${ip}, 172.16.0.1` });
        expect((await as("203.0.113.1")).status).toBe(400);
        expect((await as("203.0.113.1")).status).toBe(400);
        expect((await as("203.0.113.1")).status).toBe(429);
        expect((await as("203.0.113.2")).status).toBe(400); // otra dirección: su propio contador
      });

      it("limita lo que recibe cada empresa, sin afectar a las demás", async () => {
        const a = appWith({ FE_RATE_LIMIT_PER_RNC_PER_MINUTE: 2 });
        const x = await comprador("rxfe1");
        const y = await comprador("rxfe2");
        const sendTo = (b: Comprador) => a.request("/fe/recepcion/api/ecf", { method: "POST", body: multipart(invoice(b).xml) });
        expect((await sendTo(x)).status).toBe(200);
        expect((await sendTo(x)).status).toBe(200);
        expect((await sendTo(x)).status).toBe(429);
        expect((await sendTo(y)).status).toBe(200);
        expect(await list(x)).toHaveLength(2);
      });

      it("rechaza lo demasiado grande, de otro tipo de contenido, con DOCTYPE o ENTITY", async () => {
        const a = appWith({});
        const big = await post1(a, "/fe/recepcion/api/ecf", "x".repeat(6_200_000));
        expect(big.status).toBe(413);
        const json = await a.request("/fe/recepcion/api/ecf", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
        expect(json.status).toBe(415);
        const plain = await a.request("/fe/aprobacioncomercial/api/ecf", { method: "POST", headers: { "content-type": "text/plain" }, body: "x" });
        expect(plain.status).toBe(415);

        const lol = '<?xml version="1.0"?><!DOCTYPE ECF [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;">]><ECF>&b;</ECF>';
        const doctype = await post1(a, "/fe/recepcion/api/ecf", lol);
        expect(doctype.status).toBe(400);
        expect((await j(doctype)).error).toMatch(/DOCTYPE/);
        expect((await post1(a, "/fe/aprobacioncomercial/api/ecf", lol)).status).toBe(400);
        const seed = await a.request("/fe/autenticacion/api/validacioncertificado", { method: "POST", headers: { "content-type": "application/xml" }, body: lol });
        expect(seed.status).toBe(400);
      });

      it("limita las semillas y los tokens por dirección, con un contador aparte", async () => {
        const a = appWith({ FE_AUTH_RATE_LIMIT_PER_MINUTE: 2 });
        expect((await a.request("/fe/autenticacion/api/semilla")).status).toBe(200);
        expect((await a.request("/fe/autenticacion/api/semilla")).status).toBe(200);
        expect((await a.request("/fe/autenticacion/api/semilla")).status).toBe(429);
        expect((await post1(a, "/fe/recepcion/api/ecf", "x")).status).toBe(400); // la recepción sigue disponible
      });

      it("cambia una semilla firmada por un token, y solo una vez", async () => {
        const a = appWith({});
        const seed = await (await a.request("/fe/autenticacion/api/semilla")).text();
        expect(seed).toMatch(/<SemillaModel[^>]*><valor>[^<]+<\/valor><fecha>/);
        const { res } = await login(a);
        expect(res.status, await res.clone().text()).toBe(200);
        const body = await j(res);
        expect(body.token).toBeTruthy();
        expect(body.expira).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
        expect(new Date(body.expira).getTime() - new Date(body.expedido).getTime()).toBe(3_600_000);
        expect(verifyToken(env, body.token)).toEqual({ rnc: "101672919" });

        // En XML si se pide.
        const xmlSeed = await (await a.request("/fe/autenticacion/api/semilla")).text();
        const asXml = await a.request("/fe/autenticacion/api/validacioncertificado", { method: "POST", headers: { accept: "application/xml" }, body: multipart(signXml(xmlSeed.replace(/^<\?xml[^>]*\?>/, ""), supplierAuth)) });
        expect(await asXml.text()).toMatch(/<RespuestaAutenticacion><token>.+<\/token><expira>.+<\/expira><expedido>.+<\/expedido><\/RespuestaAutenticacion>/);

        // La misma semilla firmada no sirve dos veces.
        const signed = signXml(seed.replace(/^<\?xml[^>]*\?>/, ""), supplierAuth);
        const once = await a.request("/fe/autenticacion/api/validacioncertificado", { method: "POST", body: multipart(signed) });
        expect(once.status).toBe(200);
        const twice = await a.request("/fe/autenticacion/api/validacioncertificado", { method: "POST", body: multipart(signed) });
        expect(twice.status).toBe(400);
        expect((await j(twice)).error).toMatch(/ya se usó/);
      });

      it("no da token por una semilla sin firmar, ajena, alterada, vencida ni con un certificado que no sirve", async () => {
        const a = appWith({});
        const exchange = async (xml: string) => a.request("/fe/autenticacion/api/validacioncertificado", { method: "POST", body: multipart(xml) });
        const fresh = async () => (await (await a.request("/fe/autenticacion/api/semilla")).text()).replace(/^<\?xml[^>]*\?>/, "");
        const reason = async (res: Response) => ((await res.json()) as { error: string }).error;

        const unsigned = await exchange(await fresh());
        expect(unsigned.status).toBe(400);
        expect(await reason(unsigned)).toMatch(/firma/);

        const foreign = '<SemillaModel><valor>inventada.9999999999999.abc</valor><fecha>x</fecha></SemillaModel>';
        expect(await reason(await exchange(signXml(foreign, supplierAuth)))).toMatch(/no fue emitida/);

        const tampered = signXml(await fresh(), supplierAuth).replace(/<valor>([^<.]+)/, "<valor>X$1");
        expect((await exchange(tampered)).status).toBe(400);

        const old = issueSeed(env, Date.now() - 10 * 60_000).replace(/^<\?xml[^>]*\?>/, "");
        expect(await reason(await exchange(signXml(old, supplierAuth)))).toMatch(/venció/);

        const expired = authCert("101672919", { notBefore: new Date("2020-01-01"), notAfter: new Date("2021-01-01") });
        expect(await reason(await exchange(signXml(await fresh(), expired)))).toMatch(/vencido/);

        const anonymous = loadCertificate(...(Object.values(testP12({ cn: "SIN IDENTIFICAR" })) as [Uint8Array, string]));
        expect(await reason(await exchange(signXml(await fresh(), anonymous)))).toMatch(/no identifica/);

        expect((await exchange("esto no es xml")).status).toBe(400);
        expect((await exchange("<Otro/>")).status).toBe(400);
      });

      it("una empresa que exige autenticación solo recibe de quien se autentica con el certificado del emisor", async () => {
        const a = appWith({});
        const b = await comprador("rxfe3");
        await requireAuth(b);
        const post = (xml: string, token?: string) => a.request("/fe/recepcion/api/ecf", { method: "POST", headers: token ? { authorization: `bearer ${token}` } : {}, body: multipart(xml) });

        const anonymous = await post(invoice(b).xml);
        expect(anonymous.status).toBe(401);
        expect((await j(anonymous)).error).toMatch(/exige autenticación/);
        expect(await list(b)).toHaveLength(0);

        const { token } = await j((await login(a)).res);
        const ok = await post(invoice(b).xml, token);
        expect(ok.status).toBe(200);
        expect(estado(await ok.text())).toBe("0");
        expect(await list(b)).toHaveLength(1);

        // El certificado es de otro contribuyente: no puede mandar el e-CF del proveedor.
        const other = await j((await login(a, authCert("IDCDO-131246796"))).res);
        const forged = await post(invoice(b).xml, other.token);
        expect(forged.status).toBe(403);
        expect((await j(forged)).error).toMatch(/no corresponde al emisor/);

        // Un token inválido, alterado o vencido se rechaza siempre.
        expect((await post(invoice(b).xml, "basura")).status).toBe(401);
        expect((await post(invoice(b).xml, token.slice(0, -2) + "xx")).status).toBe(401);
        const past = Date.now() - 3 * 3_600_000;
        const oldSeed = issueSeed(env, past).replace(/^<\?xml[^>]*\?>/, "");
        const old = exchangeSeed(env, signXml(oldSeed, supplierAuth), new SeedStore(), past);
        expect(old.ok).toBe(true);
        expect((await post(invoice(b).xml, old.ok ? old.token : "")).status).toBe(401);
        expect(await list(b)).toHaveLength(1);
      });

      it("sin la opción activada nadie necesita autenticarse, pero un token inválido igual se rechaza", async () => {
        const a = appWith({});
        const b = await comprador("rxfe4");
        const post = (xml: string, token?: string) => a.request("/fe/recepcion/api/ecf", { method: "POST", headers: token ? { authorization: `bearer ${token}` } : {}, body: multipart(xml) });
        expect((await post(invoice(b).xml)).status).toBe(200);
        expect((await post(invoice(b).xml, "basura")).status).toBe(401);
        // Con token válido de otro RNC también se rechaza: el token identifica a quien envía.
        const other = await j((await login(a, authCert("IDCDO-131246796"))).res);
        expect((await post(invoice(b).xml, other.token)).status).toBe(403);
      });

      it("la aprobación comercial de un cliente también exige autenticación y que el certificado sea el del comprador", async () => {
        const a = appWith({});
        const rnc = newRnc();
        const e = await billing("rxfe5", { seqs: [["E31", 1, 10]], profile: false });
        expect((await send("PUT", "/v1/company", { ...profileBody, rnc, requireReceiverAuth: true }, e.cookie)).status).toBe(200);
        const cust = (await json(await post("/v1/customers", { name: "Cliente Fiscal", documentType: "RNC", documentNumber: "131246796" }, e.cookie))).data;
        const doc = (await json(await issue(e, (await createDraft(e, { type: "E31", customerId: cust.id })).id))).data;
        const clientCert = authCert("IDCDO-131246796");
        const xml = signReply(buildAcecf({ sellerRnc: rnc, buyerRnc: "131246796", encf: doc.encf, issuedOn: "22-10-2026", total: toCents("236.00"), approved: true, at: new Date() }), clientCert, "ACECF");
        const send1 = (token?: string) => a.request("/fe/aprobacioncomercial/api/ecf", { method: "POST", headers: token ? { authorization: `bearer ${token}` } : {}, body: multipart(xml) });

        expect((await send1()).status).toBe(401);
        const wrong = await j((await login(a, supplierAuth)).res); // el RNC del proveedor no es el del comprador
        expect((await send1(wrong.token)).status).toBe(403);
        const right = await j((await login(a, clientCert)).res);
        const ok = await send1(right.token);
        expect(ok.status).toBe(200);
        expect((await json(await get(`/v1/documents/${doc.id}`, e.cookie))).data.approval).toMatchObject({ approved: true });
      });
    });

    // ───────────── Registrar como compra ─────────────

    describe("registrar un e-CF recibido como compra", () => {
      const lines = [
        { name: "Café molido", code: "CAF-01", quantity: 10_000n, unitPrice: toCents("150.00"), tax: "ITBIS18" as const },
        { name: "Arroz", quantity: 5_000n, unitPrice: toCents("40.00"), tax: "EXENTO" as const },
        { name: "Flete", quantity: 1_000n, unitPrice: toCents("100.00"), tax: "ITBIS18" as const, isService: true },
      ];
      /** Lo que el proveedor factura: café (código CAF-01), arroz (solo coincide por nombre) y un flete sin producto. */
      function conLineas(buyer: Comprador, over: { propina?: boolean; type?: "E31" | "E32" } = {}) {
        const type = over.type ?? "E31";
        const base = {
          type,
          encf: `E${type.slice(1)}${String(++encfN).padStart(10, "0")}`,
          sequenceExpiry: type === "E31" ? "2027-12-31" : null,
          issuedAt: new Date("2026-10-20T15:00:00Z"),
          seller: { ...proveedor, email: "ventas@proveedor.example", phones: ["809-555-0100"] },
          buyer: { docType: "RNC" as const, docNumber: buyer.rnc, name: "Empresa compradora SRL" },
          lines,
          ...(over.propina ? { propinaLegal: true } : {}),
        };
        const total = buildEcf({ ...base, payments: [{ method: "TRANSFER", amount: 1n }] }).amounts.total;
        return signEcf(buildEcf({ ...base, payments: [{ method: "TRANSFER", amount: total }] }).xml, supplierCert, new Date("2026-10-20T15:00:05Z")).xml;
      }
      async function conProductos(label: string) {
        const b = await comprador(label);
        const mk = async (body: Json) => (await json(await post("/v1/products", { trackInventory: true, ...body }, b.cookie))).data as Json;
        const cafe = await mk({ name: "Café 1 lb", sku: "CAF-01", price: "250.00", tax: "ITBIS18" });
        const arroz = await mk({ name: "ARROZ", price: "60.00", tax: "EXENTO", allowsDecimals: true });
        const flete = await mk({ name: "Servicio de transporte", price: "150.00", tax: "ITBIS18", trackInventory: false });
        return { ...b, cafe, arroz, flete };
      }
      type ConProductos = Awaited<ReturnType<typeof conProductos>>;
      const recibir = async (b: Comprador, xml: string) => {
        expect(estado(await (await receive(xml)).text())).toBe("0");
        return (await list(b))[0]!;
      };
      const onHand = async (b: ConProductos, productId: string) =>
        ((await json(await get(`/v1/inventory/stock?branchId=${b.branch.id}`, b.cookie))).data as Json[]).find((r) => r.productId === productId)?.quantity as string | undefined;
      const toPurchase = (b: Comprador, id: string, body: Json = {}) => post(`/v1/received/${id}/purchase`, body, b.cookie);

      it("de un clic: crea el proveedor, arma las líneas con su ITBIS y da entrada al inventario", async () => {
        const b = await conProductos("rxrp1");
        const row = await recibir(b, conLineas(b));
        expect(row.purchaseId).toBeNull();

        const res = await toPurchase(b, row.id);
        expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
        const { purchase, received: after } = (await json(res)).data;
        expect(purchase).toMatchObject({
          kind: "SUPPLIER_INVOICE",
          status: "POSTED",
          ncf: row.encf,
          supplierName: "Proveedor SRL",
          supplierDocNumber: "101672919",
          invoiceDate: "2026-10-20",
          paymentMethod: "TRANSFER",
          notes: expect.stringContaining(row.encf),
        });
        // 10 × 150 + 1 × 100 con ITBIS 18 % = 1,600 + 288; 5 × 40 exento = 200.
        expect(purchase.totals).toMatchObject({ base18: "1600.00", tax18: "288.00", baseExempt: "200.00", total: "2088.00" });
        expect(purchase.lines.map((l: Json) => [l.name, l.quantity, l.unitCost, l.tax])).toEqual([
          ["Café molido", "10", "150.00", "ITBIS18"],
          ["Arroz", "5", "40.00", "EXENTO"],
          ["Flete", "1", "100.00", "ITBIS18"],
        ]);
        expect(after.purchaseId).toBe(purchase.id);
        expect(purchase.lines[0].productId).toBe(b.cafe.id); // por el código del proveedor
        expect(purchase.lines[1].productId).toBe(b.arroz.id); // por el nombre
        expect(purchase.lines[2].productId).toBeNull(); // el flete no es un producto

        // Entró al inventario lo que se reconoció, y el proveedor quedó en el catálogo.
        expect(await onHand(b, b.cafe.id)).toBe("10");
        expect(await onHand(b, b.arroz.id)).toBe("5");
        const suppliers = (await json(await get("/v1/suppliers", b.cookie))).data as Json[];
        expect(suppliers.filter((s) => s.documentNumber === "101672919")).toHaveLength(1);
        expect(suppliers.find((s) => s.documentNumber === "101672919")).toMatchObject({ name: "Proveedor SRL", email: "ventas@proveedor.example", phone: "809-555-0100" });
        expect((await json(await get(`/v1/purchases/${purchase.id}`, b.cookie))).data.status).toBe("POSTED");

        // Una vez registrada no se registra otra vez.
        expect((await toPurchase(b, row.id)).status).toBe(409);
        expect((await detail(b, row.id)).purchaseId).toBe(purchase.id);
      });

      it("muestra antes cómo quedaría: proveedor, líneas y qué producto es cada una", async () => {
        const b = await conProductos("rxrp2");
        const row = await recibir(b, conLineas(b));
        const plan = (await json(await get(`/v1/received/${row.id}/purchase-plan`, b.cookie))).data;
        expect(plan.supplier).toMatchObject({ id: null, name: "Proveedor SRL", rnc: "101672919", willCreate: true });
        expect(plan.lines.map((l: Json) => l.match && [l.match.productName, l.match.by])).toEqual([["Café 1 lb", "code"], ["ARROZ", "name"], null]);
        expect(plan).toMatchObject({ reportedTotal: "2088.00", computedTotal: "2088.00", warnings: [] });
        expect(plan.input).toBeUndefined();
        // Solo mira: nada se creó.
        expect(((await json(await get("/v1/suppliers", b.cookie))).data as Json[]).some((s) => s.documentNumber === "101672919")).toBe(false);
        expect((await detail(b, row.id)).purchaseId).toBeNull();
      });

      it("usa el proveedor que ya existe y respeta los productos que se elijan a mano", async () => {
        const b = await conProductos("rxrp3");
        const existing = (await json(await post("/v1/suppliers", { name: "Proveedor (ficha propia)", documentType: "RNC", documentNumber: "101672919" }, b.cookie))).data;
        const row = await recibir(b, conLineas(b));
        const res = await toPurchase(b, row.id, { mappings: { "1": null, "3": b.flete.id } });
        expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
        const { purchase } = (await json(res)).data;
        expect(purchase).toMatchObject({ supplierId: existing.id, supplierName: "Proveedor (ficha propia)" });
        expect(purchase.lines.map((l: Json) => l.productId)).toEqual([null, b.arroz.id, b.flete.id]);
        expect(await onHand(b, b.cafe.id)).toBe("0"); // el café se descartó a mano: no entró
        expect(await onHand(b, b.arroz.id)).toBe("5");
        expect(((await json(await get("/v1/suppliers", b.cookie))).data as Json[]).filter((s) => s.documentNumber === "101672919")).toHaveLength(1);
      });

      it("puede dejar la compra en borrador para revisarla, y el inventario entra al registrarla", async () => {
        const b = await conProductos("rxrp4");
        const row = await recibir(b, conLineas(b));
        const { purchase } = (await json(await toPurchase(b, row.id, { post: false }))).data;
        expect(purchase.status).toBe("DRAFT");
        expect(await onHand(b, b.cafe.id)).toBe("0");
        expect((await post(`/v1/purchases/${purchase.id}/post`, {}, b.cookie)).status).toBe(200);
        expect(await onHand(b, b.cafe.id)).toBe("10");
      });

      it("pide la sucursal cuando hay varias, y rechaza lo que ya existe o no cuadra", async () => {
        const b = await conProductos("rxrp5");
        const second = (await json(await post("/v1/branches", { name: "Segunda", code: "S2" }, b.cookie))).data;
        const row = await recibir(b, conLineas(b));
        const ambiguous = await toPurchase(b, row.id);
        expect(ambiguous.status).toBe(422);
        expect(await error(ambiguous)).toMatch(/sucursal/);
        expect((await toPurchase(b, row.id, { branchId: second.id })).status).toBe(201);
        expect(await onHand({ ...b, branch: second }, b.cafe.id)).toBe("10");

        // El mismo NCF de ese proveedor ya registrado a mano.
        const c = await conProductos("rxrp5b");
        const dupRow = await recibir(c, conLineas(c));
        const sup = (await json(await post("/v1/suppliers", { name: "Proveedor", documentType: "RNC", documentNumber: "101672919" }, c.cookie))).data;
        await post("/v1/purchases", { kind: "SUPPLIER_INVOICE", branchId: c.branch.id, supplierId: sup.id, ncf: dupRow.encf, invoiceDate: "2026-10-20", lines: [{ name: "x", quantity: "1", unitCost: "10.00", tax: "EXENTO" }] }, c.cookie);
        const dup = await toPurchase(c, dupRow.id);
        expect(dup.status).toBe(409);
        expect(await error(dup)).toMatch(/Ya registraste/);

        // Con impuestos adicionales el total del e-CF no sale de sus líneas: se pide registrarlo a mano.
        const d = await conProductos("rxrp5c");
        const withTip = await recibir(d, conLineas(d, { propina: true }));
        const mismatch = await toPurchase(d, withTip.id);
        expect(mismatch.status).toBe(422);
        expect(await error(mismatch)).toMatch(/no coincide con el del e-CF/);
        expect((await detail(d, withTip.id)).purchaseId).toBeNull();
      });

      it("las facturas de consumo del proveedor también se registran, y solo un administrador puede", async () => {
        const b = await conProductos("rxrp6");
        const row = await recibir(b, conLineas(b, { type: "E32" }));
        expect(row.ecfType).toBe("32");
        const cashier = await signUp("rxrp6c");
        await prisma.member.create({ data: { id: randomUUID(), organizationId: b.orgId, userId: cashier.userId, role: "member" } });
        const cookie = await setActive(b.orgId, cashier.cookie);
        expect((await post(`/v1/received/${row.id}/purchase`, {}, cookie)).status).toBe(403);
        expect((await get(`/v1/received/${row.id}/purchase-plan`, cookie)).status).toBe(403);
        expect((await toPurchase(b, row.id)).status).toBe(201);
      });
    });

    // ───────────── Aprobaciones que nos mandan nuestros clientes ─────────────

    describe("aprobación de un cliente sobre lo que emitimos", () => {
      const clientCert = loadCertificate(...(Object.values(testP12({ cn: "CLIENTE SRL" })) as [Uint8Array, string]));
      async function emitida(label: string) {
        const rnc = newRnc();
        const b = await billing(label, { seqs: [["E31", 1, 50], ["E32", 1, 50]], profile: false });
        await send("PUT", "/v1/company", { ...profileBody, rnc }, b.cookie);
        const cust = (await json(await post("/v1/customers", { name: "Cliente Fiscal", documentType: "RNC", documentNumber: "131246796" }, b.cookie))).data;
        const doc = (await json(await issue(b, (await createDraft(b, { type: "E31", customerId: cust.id })).id))).data;
        return { ...b, rnc, doc };
      }
      const acecf = (rnc: string, encf: string, over: { total?: string; approved?: boolean; buyer?: string } = {}) =>
        signReply(
          buildAcecf({
            sellerRnc: rnc,
            buyerRnc: over.buyer ?? "131246796",
            encf,
            issuedOn: "22-10-2026",
            total: toCents(over.total ?? "236.00"),
            approved: over.approved ?? true,
            rejectReason: over.approved === false ? "No lo pedí" : null,
            at: new Date("2026-10-22T16:00:00Z"),
          }),
          clientCert,
          "ACECF",
        );
      const sendApproval = (xml: string) => feSend("/fe/aprobacioncomercial/api/ecf", xml);

      it("la guarda junto al comprobante y la muestra", async () => {
        const e = await emitida("rxai1");
        const res = await sendApproval(acecf(e.rnc, e.doc.encf));
        expect(res.status).toBe(200);
        expect(await json(res)).toMatchObject({ codigo: "1", mensaje: ["Aprobación comercial recibida"] });
        const doc = (await json(await get(`/v1/documents/${e.doc.id}`, e.cookie))).data;
        expect(doc.approval).toMatchObject({ approved: true, reason: null, at: "22-10-2026 12:00:00" });

        // Una segunda respuesta reemplaza a la primera.
        await sendApproval(acecf(e.rnc, e.doc.encf, { approved: false }));
        expect((await json(await get(`/v1/documents/${e.doc.id}`, e.cookie))).data.approval).toMatchObject({ approved: false, reason: "No lo pedí" });
      });

      it("rechaza lo que no cuadra con el comprobante, con los mensajes de la DGII", async () => {
        const e = await emitida("rxai2");
        const refuse = async (xml: string, message: RegExp) => {
          const res = await sendApproval(xml);
          expect(res.status).toBe(400);
          const body = await json(res);
          expect(body).toMatchObject({ codigo: "2", estado: "Aprobación comercial rechazada" });
          expect(body.mensaje[0]).toMatch(message);
        };
        await refuse(acecf(e.rnc, "E310000009999"), /Factura no encontrada/);
        await refuse(acecf(e.rnc, e.doc.encf, { total: "10.00" }), /No se encuentra un e-CF válido/);
        await refuse(acecf(e.rnc, e.doc.encf, { buyer: "999999999" }), /No se encuentra un e-CF válido/);
        await refuse(acecf(e.rnc, e.doc.encf).replace("<Estado>1</Estado>", "<Estado>2</Estado>"), /firma/);
        await refuse(acecf("888888888", e.doc.encf), /No se encuentra un e-CF válido/);
        await refuse("<ACECF/>", /estructura/);
        const consumo = (await json(await issue(e, (await createDraft(e)).id))).data;
        await refuse(acecf(e.rnc, consumo.encf), /no es requerida/);
        expect((await json(await get(`/v1/documents/${e.doc.id}`, e.cookie))).data.approval).toBeNull();
      });
    });
  });

  describe("anulación de rangos de e-NCF", () => {
    const Z = "/v1/sequences/annulments";
    const ok = (extra: Json = {}) => Response.json({ rnc: "x", codigo: "1", nombre: "Anulación", mensajes: ["Las secuencias fueron anuladas correctamente."], ...extra });

    /** Empresa con certificado y una secuencia E32 1–100 de la que ya se usaron 3 números. */
    async function usada(label: string, opts: { cert?: boolean } = {}) {
      const b = await billing(label, { seqs: [["E32", 1, 100]] });
      if (opts.cert !== false) {
        const { p12, password } = testP12();
        expect((await send("PUT", "/v1/company/certificate", { p12: Buffer.from(p12).toString("base64"), password }, b.cookie)).status).toBe(200);
      }
      for (let i = 0; i < 3; i++) expect((await issue(b, (await createDraft(b)).id)).status).toBe(200);
      const seq = ((await json(await get("/v1/sequences", b.cookie))).data as Json[])[0]!;
      return { ...b, seq };
    }
    type Usada = Awaited<ReturnType<typeof usada>>;
    const annul = (b: Usada, body: Json = {}, cookie = b.cookie) => post(Z, { sequenceId: b.seq.id, ...body }, cookie);
    const seqNow = async (b: Usada) => ((await json(await get("/v1/sequences", b.cookie))).data as Json[]).find((s) => s.id === b.seq.id)!;
    const nextEncf = async (b: Usada) => (await json(await issue(b, (await createDraft(b)).id))).data?.encf as string | undefined;

    beforeEach(() => dgii.reset());

    it("anula lo que queda sin usar: lo envía firmado a la DGII y agota la secuencia", async () => {
      const b = await usada("an1");
      expect(b.seq).toMatchObject({ nextNumber: 4, toNumber: 100, remaining: 97 });
      const res = await annul(b);
      expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
      const row = (await json(res)).data;
      expect(row).toMatchObject({ ecfType: "E32", fromNumber: 4, toNumber: 100, count: 97, state: "DONE", error: null });
      expect(row.messages).toEqual(["Las secuencias fueron anuladas correctamente."]);

      expect(dgii.annulments).toHaveLength(1);
      const sent = dgii.annulments[0]!;
      expect(sent.name).toMatch(/^\d{9}E320000000004\.xml$/);
      expect(verifyEcfSignature(sent.xml)).toBe(true);
      expect(sent.xml).toContain("<CantidadeNCFAnulados>97</CantidadeNCFAnulados>");
      expect(sent.xml).toContain("<SecuenciaeNCFDesde>E320000000004</SecuenciaeNCFDesde><SecuenciaeNCFHasta>E320000000100</SecuenciaeNCFHasta>");

      // La secuencia ya no da esos números y sigue disponible para consulta.
      expect(await seqNow(b)).toMatchObject({ nextNumber: 101, toNumber: 100, remaining: 0, active: true });
      const failed = await issue(b, (await createDraft(b)).id);
      expect(failed.status).toBe(422);
      expect(((await json(await get(Z, b.cookie))).data as Json[]).map((a) => [a.state, a.count])).toEqual([["DONE", 97]]);
    });

    it("anula el final: la secuencia se acorta y el siguiente número sigue siendo el que tocaba", async () => {
      const b = await usada("an2");
      const res = await annul(b, { from: 51 });
      expect((await json(res)).data).toMatchObject({ fromNumber: 51, toNumber: 100, count: 50, state: "DONE" });
      expect(await seqNow(b)).toMatchObject({ nextNumber: 4, toNumber: 50, remaining: 47 });
      expect(await nextEncf(b)).toBe("E320000000004");
    });

    it("anula el inicio: se saltan esos números", async () => {
      const b = await usada("an3");
      const res = await annul(b, { to: 10 });
      expect((await json(res)).data).toMatchObject({ fromNumber: 4, toNumber: 10, count: 7, state: "DONE" });
      expect(await seqNow(b)).toMatchObject({ nextNumber: 11, toNumber: 100 });
      expect(await nextEncf(b)).toBe("E320000000011");
    });

    it("rechaza un tramo del medio, números ya usados, fuera de la secuencia o una secuencia agotada", async () => {
      const b = await usada("an4");
      const bad = async (body: Json, message: RegExp) => {
        const res = await annul(b, body);
        expect(res.status, JSON.stringify(body)).toBe(422);
        expect(await error(res)).toMatch(message);
      };
      await bad({ from: 20, to: 30 }, /inicio o el final/);
      await bad({ from: 2, to: 10 }, /sin usar/); // el 2 ya se usó
      await bad({ from: 90, to: 101 }, /sin usar/);
      await bad({ from: 50, to: 40 }, /sin usar/);
      expect(dgii.annulments).toHaveLength(0);
      expect(await seqNow(b)).toMatchObject({ nextNumber: 4, toNumber: 100, active: true });

      expect((await annul(b)).status).toBe(201);
      const again = await annul(b);
      expect(again.status).toBe(422);
      expect(await error(again)).toMatch(/no le quedan números/);
      expect((await post(Z, { sequenceId: randomUUID() }, b.cookie)).status).toBe(404);
    });

    it("si la DGII no anula, la secuencia queda exactamente como estaba y se deja constancia", async () => {
      const b = await usada("an5");
      dgii.annulFails = [() => Response.json({ mensajes: ["Las secuencias que está intentando anular han sido utilizadas"] }, { status: 400 })];
      const res = await annul(b);
      expect(res.status).toBe(200);
      const row = (await json(res)).data;
      expect(row).toMatchObject({ state: "FAILED" });
      expect(row.error).toMatch(/han sido utilizadas/);
      expect(await seqNow(b)).toMatchObject({ nextNumber: 4, toNumber: 100, remaining: 97, active: true });
      expect(await nextEncf(b)).toBe("E320000000004");

      // Una respuesta parcial tampoco se da por buena.
      dgii.annulFails = [() => Response.json({ codigo: "2", mensajes: ["Las secuencias fueron anuladas correctamente. Con excepción de las secuencias del detalle"] })];
      const partial = (await json(await annul(b))).data;
      expect(partial.state).toBe("FAILED");
      expect(await seqNow(b)).toMatchObject({ nextNumber: 5, toNumber: 100 });
    });

    it("sin respuesta de la DGII no se anula, avisa que se revise en la Oficina Virtual y reactiva la secuencia", async () => {
      const b = await usada("an6");
      dgii.annulFails = [() => new Response("", { status: 503 })];
      const row = (await json(await annul(b))).data;
      expect(row.state).toBe("FAILED");
      expect(row.error).toMatch(/No se pudo confirmar.*Oficina Virtual/);
      expect(await seqNow(b)).toMatchObject({ nextNumber: 4, toNumber: 100, active: true });
    });

    it("mientras se anula la secuencia está desactivada, y una secuencia que estaba inactiva queda inactiva", async () => {
      const b = await usada("an7");
      const observed: boolean[] = [];
      dgii.onAnnul = async () => void observed.push((await withTenant(prisma, b.orgId).sequence.findFirstOrThrow({ where: { id: b.seq.id } })).active);
      expect((await annul(b, { from: 90 })).status).toBe(201);
      expect(observed).toEqual([false]);
      expect((await seqNow(b)).active).toBe(true);

      expect((await send("PATCH", `/v1/sequences/${b.seq.id}`, { active: false }, b.cookie)).status).toBe(200);
      expect((await annul(b, { from: 80 })).status).toBe(201);
      expect((await seqNow(b)).active).toBe(false); // como estaba
    });

    it("no anula bloques de una caja sin conexión, ni sin certificado, ni a un cajero", async () => {
      const b = await usada("an8");
      const t = (await json(await post("/v1/terminals", { branchId: b.branch.id, name: "Caja 1", code: "C1" }, b.cookie))).data;
      await post("/v1/sync/sequence-blocks", { terminalId: t.id, ecfType: "E32", size: 10 }, b.cookie);
      const block = await withTenant(prisma, b.orgId).sequence.findFirstOrThrow({ where: { offline: true } });
      const res = await post(Z, { sequenceId: block.id }, b.cookie);
      expect(res.status).toBe(422);
      expect(await error(res)).toMatch(/caja sin conexión/);

      const bare = await usada("an8b", { cert: false });
      const noCert = await annul(bare);
      expect(noCert.status).toBe(422);
      expect(await error(noCert)).toMatch(/certificado/);

      const cashier = await signUp("an8c");
      await prisma.member.create({ data: { id: randomUUID(), organizationId: b.orgId, userId: cashier.userId, role: "member" } });
      const cookie = await setActive(b.orgId, cashier.cookie);
      expect((await annul(b, {}, cookie)).status).toBe(403);
      expect((await get(Z, cookie)).status).toBe(403);
      expect(dgii.annulments).toHaveLength(0);
    });

    it("una anulación que se quedó sin respuesta bloquea la secuencia hasta que se cancela", async () => {
      const b = await usada("an9");
      const tenant = withTenant(prisma, b.orgId);
      await tenant.sequence.update({ where: { id: b.seq.id }, data: { active: false } });
      const stuck = await tenant.sequenceAnnulment.create({
        data: { organizationId: b.orgId, sequenceId: b.seq.id, ecfType: "E32", fromNumber: 4n, toNumber: 100n, count: 97, wasActive: true, requestedById: b.userId },
      });
      const busy = await annul(b);
      expect(busy.status).toBe(409);
      expect(await error(busy)).toMatch(/en curso/);
      const tooSoon = await post(`${Z}/${stuck.id}/cancel`, {}, b.cookie);
      expect(tooSoon.status).toBe(409);

      await tenant.sequenceAnnulment.update({ where: { id: stuck.id }, data: { createdAt: new Date(Date.now() - 10 * 60_000) } });
      const cancelled = await post(`${Z}/${stuck.id}/cancel`, {}, b.cookie);
      expect(cancelled.status).toBe(200);
      expect((await json(cancelled)).data).toMatchObject({ state: "FAILED" });
      expect((await seqNow(b)).active).toBe(true);
      expect((await post(`${Z}/${stuck.id}/cancel`, {}, b.cookie)).status).toBe(409);
      expect((await annul(b)).status).toBe(201); // ya se puede anular
    });

    // 608: los números anulados de un rango (ANECF) se informan uno por uno.
    it("608: informa cada número de los rangos anulados en el período, con el tipo 08", async () => {
      const b = await usada("an608");
      const period = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Santo_Domingo" }).format(new Date()).slice(0, 7).replace("-", "");
      const today = period + new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Santo_Domingo" }).format(new Date()).slice(8, 10);
      const before = (await json(await get(`/v1/reports/dgii/608?period=${period}`, b.cookie))).data;
      expect(before).toMatchObject({ count: 0, ready: true });

      expect((await annul(b, { from: 51 })).status).toBe(201);
      const p = (await json(await get(`/v1/reports/dgii/608?period=${period}`, b.cookie))).data;
      expect(p).toMatchObject({ format: 608, count: 50, ready: true, errors: [], totals: { "Comprobantes anulados": "50" }, columns: ["NCF", "Fecha comprobante", "Tipo de anulación"] });
      expect(p.rows[0]).toEqual(["E320000000051", expect.stringMatching(/^[0-9]{8}$/), "08"]);
      expect(p.rows[49][0]).toBe("E320000000100");
      expect(p.warnings.join(" ")).toMatch(/ANECF/);

      const res = await get(`/v1/reports/dgii/608/file?period=${period}`, b.cookie);
      expect(res.status).toBe(200);
      const lines = (await res.text()).split("\r\n");
      expect(lines[0]).toBe(`608|101001577|${period}|50`);
      expect(lines[1]).toBe(`E320000000051|${today}|08`);
      expect(lines).toHaveLength(52);

      // Otro período no lo trae.
      expect((await json(await get("/v1/reports/dgii/608?period=199901", b.cookie))).data.count).toBe(0);
    });
  });

  describe("NCF en papel (serie B)", () => {
    const Y = "/v1/sync";
    const setSeries = (b: Billing, ncfSeries: "E" | "B", extra: Json = {}) =>
      send("PUT", "/v1/company", { ...profileBody, ...extra, ncfSeries }, b.cookie);
    async function papel(label: string) {
      const b = await billing(label);
      expect((await setSeries(b, "B")).status).toBe(200);
      for (const [type, to] of [["E32", 50], ["E31", 50], ["E34", 50]] as const) {
        expect((await post("/v1/sequences", seqBody(type, 1, to, { series: "B", expiresAt: "2027-12-31" }), b.cookie)).status).toBe(201);
      }
      return b;
    }

    it("emite con B02 sin firma ni envío, también en producción, y muestra el vencimiento", async () => {
      const b = await papel("ncfb1");
      expect((await json(await get("/v1/company", b.cookie))).data.ncfSeries).toBe("B");
      expect((await setSeries(b, "B", { environment: "PROD" })).status).toBe(200);
      const d = await createDraft(b);
      const res = await issue(b, d.id);
      expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
      const doc = (await json(res)).data as Json;
      expect(doc.encf).toBe("B0200000001");
      expect(doc.ecf).toBeNull();
      expect(doc.fiscalBlock).toMatch(/NCF en papel/);
      expect(await withTenant(prisma, b.orgId).fiscalSubmission.count({ where: { documentId: doc.id } })).toBe(0);
      expect((await json(await get(`/v1/documents/${doc.id}`, b.cookie))).data.sequenceExpiry).toBe("2027-12-31");
      // No se firma: ni uno a uno ni en lote.
      expect((await post(`/v1/documents/${doc.id}/sign`, {}, b.cookie)).status).toBe(422);
      expect((await json(await post("/v1/documents/sign-pending", {}, b.cookie))).data.signed).toBe(0);
      // Sin secuencia B vigente, el mensaje lo dice.
      const e33 = await createDraft(b, { type: "E33", referencedDocumentId: doc.id, modificationCode: 3, notes: "Ajuste", lines: [{ name: "Ajuste", unitPrice: "10.00", tax: "EXENTO", quantity: "1" }], payments: [] });
      expect(await error(await issue(b, e33.id))).toMatch(/NCF en papel.*B03/);
    });

    it("se cambia de serie cuando se quiera; las notas siguen la serie del comprobante que modifican", async () => {
      const b = await papel("ncfb2");
      const paper = (await json(await issue(b, (await createDraft(b)).id))).data as Json;
      expect(paper.encf).toBe("B0200000001");
      const nota = (type: string) => ({ type, referencedDocumentId: paper.id, modificationCode: 3, notes: "Devolución", lines: [{ productId: b.product.id, quantity: "1" }], payments: [] });
      const b04 = (await json(await issue(b, (await createDraft(b, nota("E34"))).id))).data as Json;
      expect(b04.encf).toBe("B0400000001");

      // A la electrónica: lo nuevo toma e-NCF; lo ya emitido no cambia.
      expect((await setSeries(b, "E")).status).toBe(200);
      const sinRango = await issue(b, (await createDraft(b)).id);
      expect(await error(sinRango)).toMatch(/No hay una secuencia vigente con números disponibles para E32/);
      for (const type of ["E32", "E34"]) expect((await post("/v1/sequences", seqBody(type, 1, 50), b.cookie)).status).toBe(201);
      const e32 = (await json(await issue(b, (await createDraft(b)).id))).data as Json;
      expect(e32.encf).toBe("E320000000001");
      // Una nota sobre el B02 ya en modo electrónico es un E34 que referencia el NCF en papel.
      const e34 = (await json(await issue(b, (await createDraft(b, nota("E34"))).id))).data as Json;
      expect(e34.encf).toBe("E340000000001");
      expect(e34.referencedEncf).toBe("B0200000001");

      // De vuelta al papel: una nota sobre el e-CF sigue siendo electrónica.
      expect((await setSeries(b, "B")).status).toBe(200);
      const sobreEcf = await createDraft(b, { type: "E34", referencedDocumentId: e32.id, modificationCode: 3, notes: "Devolución", lines: [{ productId: b.product.id, quantity: "1" }], payments: [] });
      expect((await json(await issue(b, sobreEcf.id))).data.encf).toBe("E340000000002");
      expect((await json(await issue(b, (await createDraft(b)).id))).data.encf).toBe("B0200000002");

      const log = await withTenant(prisma, b.orgId).auditLog.findMany({ where: { action: "company.ncf_series" }, orderBy: { createdAt: "asc" } });
      expect(log.map((l) => (l.data as Json).to)).toEqual(["B", "E", "B"]);

      // El 607 incluye los NCF en papel junto a los e-CF.
      const period = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Santo_Domingo" }).format(new Date()).slice(0, 7).replace("-", "");
      const p607 = (await json(await get(`/v1/reports/dgii/607?period=${period}`, b.cookie))).data as Json;
      // El formato acepta los NCF de 11 caracteres; lo único que reclama es el comprador de las notas (regla aparte).
      expect((p607.errors as Json[]).filter((e) => !/comprador/.test(e.message))).toEqual([]);
      expect((p607.errors as Json[]).map((e) => e.ref)).toContain("B0400000001");
      expect(p607.consumerSummary.count).toBe(3);
    });

    it("secuencias: la serie B tiene su propia numeración, 8 dígitos y no se anula por e-CF", async () => {
      const b = await papel("ncfb3");
      expect((await post("/v1/sequences", seqBody("E32", 1, 50), b.cookie)).status).toBe(201); // mismos números, serie E
      expect((await post("/v1/sequences", seqBody("E32", 40, 60, { series: "B" }), b.cookie)).status).toBe(409);
      expect((await post("/v1/sequences", seqBody("E32", 100, 100_000_000, { series: "B" }), b.cookie)).status).toBe(400);
      const seqs = (await json(await get("/v1/sequences", b.cookie))).data as Json[];
      const b02 = seqs.find((s) => s.series === "B" && s.ecfType === "E32")!;
      expect(seqs.filter((s) => s.ecfType === "E32").map((s) => s.series).sort()).toEqual(["B", "E"]);
      expect((await patch(`/v1/sequences/${b02.id}`, { toNumber: 100_000_000 }, b.cookie)).status).toBe(422);
      const annul = await post("/v1/sequences/annulments", { sequenceId: b02.id }, b.cookie);
      expect(annul.status).toBe(422);
      expect(await error(annul)).toMatch(/608/);
    });

    it("la caja recibe bloques B y sube ventas con NCF en papel", async () => {
      const b = await papel("ncfb4");
      const t = (await json(await post("/v1/terminals", { branchId: b.branch.id, name: "Caja 1", code: "C1" }, b.cookie))).data as Json;
      const catalog = (await json(await get(`${Y}/catalog`, b.cookie))) as Json;
      expect(catalog.data.company.ncfSeries).toBe("B");
      const blk = (await json(await post(`${Y}/sequence-blocks`, { terminalId: t.id, ecfType: "E32", size: 10 }, b.cookie))).data as Json;
      expect(blk).toMatchObject({ series: "B", fromNumber: 41, toNumber: 50 });
      const sale = {
        clientId: randomUUID(),
        terminalId: t.id,
        type: "E32",
        encf: "B0200000041",
        issuedAt: new Date().toISOString(),
        lines: [{ productId: b.product.id, name: "Producto 118", quantity: "2", unitPrice: "118.00", tax: "ITBIS18", priceIncludesTax: true }],
        payments: [{ method: "CASH", amount: "236.00" }],
        total: "236.00",
      };
      const up = await post(`${Y}/sales`, sale, b.cookie);
      expect(up.status, JSON.stringify(await up.clone().json())).toBe(201);
      const doc = await withTenant(prisma, b.orgId).document.findFirstOrThrow({ where: { encf: "B0200000041" } });
      expect(doc.signedAt).toBeNull();
      // Un e-NCF del mismo número no pertenece al bloque B.
      expect((await post(`${Y}/sales`, { ...sale, clientId: randomUUID(), encf: "E320000000042" }, b.cookie)).status).toBe(422);
    });
  });

  describe("bitácora", () => {
    it("registra cada cambio, de forma atómica con el cambio", async () => {
      const { cookie, orgId } = await owner("log");
      const p = (
        await json(await post("/v1/products", { name: "Auditado", price: "10" }, cookie))
      ).data;
      await patch(`/v1/products/${p.id}`, { price: "11" }, cookie);
      await post("/v1/branches", { name: "Sucursal Log", code: "LOG-1" }, cookie);
      // Una operación fallida no debe dejar rastro en la bitácora.
      await post("/v1/branches", { name: "Duplicada", code: "LOG-1" }, cookie);

      const logs = await withTenant(prisma, orgId).auditLog.findMany({
        orderBy: { createdAt: "asc" },
      });
      expect(logs.map((l) => l.action).sort()).toEqual([
        "branch.create",
        "product.create",
        "product.update",
      ]);
      expect(logs.every((l) => l.actorUserId)).toBe(true);
    });
  });

  describe("agenda: citas y recordatorios", () => {
    const HOUR = 3_600_000;
    /** Una hora en punto dentro de `days` días (siempre en el futuro). */
    const future = (days: number, hourUtc = 14) => {
      const d = new Date(Date.now() + days * 86_400_000);
      d.setUTCHours(hourUtc, 0, 0, 0);
      return d;
    };
    const noticesOf = async (orgId: string, appointmentId: string) =>
      withTenant(prisma, orgId).appointmentNotice.findMany({
        where: { appointmentId },
        orderBy: [{ sendAt: "asc" }, { channel: "asc" }, { createdAt: "asc" }],
      });
    const workerDeps = () => ({ env, prisma, logger: createLogger(env), notifier });

    it("agenda una cita con cliente y servicio, programa los avisos y los envía a su hora", async () => {
      const o = await owner("ag1");
      const service = await post("/v1/agenda/services", { name: "Corte", durationMinutes: 45, price: "500.00", color: "#aa3300" }, o.cookie);
      expect(service.status).toBe(201);
      const serviceData = (await json(service)).data;
      expect(serviceData.price).toBe("500.00");
      const customer = await post("/v1/customers", { name: "Ana Pérez", phone: "809-555-1234", email: "Ana@Example.com" }, o.cookie);
      const customerId = (await json(customer)).data.id;

      const startsAt = future(3);
      const res = await post(
        "/v1/appointments",
        { startsAt: startsAt.toISOString(), serviceId: serviceData.id, customerId, staffUserId: o.userId },
        o.cookie,
      );
      expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
      const appt = (await json(res)).data;
      expect(appt).toMatchObject({
        contactName: "Ana Pérez",
        contactPhone: "18095551234",
        contactEmail: "ana@example.com",
        status: "SCHEDULED",
        service: { name: "Corte" },
        staff: { id: o.userId },
      });
      expect(new Date(appt.endsAt).getTime() - new Date(appt.startsAt).getTime()).toBe(45 * 60_000);
      expect(appt.publicToken).toMatch(/^[A-Za-z0-9_-]{40,}$/);

      // Aviso de agendado + recordatorios de 1 día y 2 horas, por los dos canales.
      const plan = await noticesOf(o.orgId, appt.id);
      expect(plan.map((n) => `${n.kind}/${n.channel}`)).toEqual([
        "CONFIRMATION/EMAIL",
        "CONFIRMATION/WHATSAPP",
        "REMINDER/EMAIL",
        "REMINDER/WHATSAPP",
        "REMINDER/EMAIL",
        "REMINDER/WHATSAPP",
      ]);
      expect(plan[2]!.sendAt.getTime()).toBe(startsAt.getTime() - 24 * HOUR);

      // El detalle trae los avisos; el listado no expone el token.
      const detail = (await json(await get(`/v1/appointments/${appt.id}`, o.cookie))).data;
      expect(detail.notices).toHaveLength(6);
      const range = `from=${new Date(startsAt.getTime() - HOUR).toISOString()}&to=${new Date(startsAt.getTime() + HOUR).toISOString()}`;
      const list = (await json(await get(`/v1/appointments?${range}`, o.cookie))).data;
      expect(list.map((a: Json) => a.id)).toEqual([appt.id]);
      expect(list[0].publicToken).toBeUndefined();

      // El trabajador manda primero los avisos de agendado…
      outbox.length = 0;
      expect(await processAppointmentNotices(workerDeps(), new Date(), 20, o.orgId)).toBe(2);
      expect(outbox.map((m) => `${m.channel}:${m.to}`).sort()).toEqual(["EMAIL:ana@example.com", "WHATSAPP:18095551234"]);
      const wa = outbox.find((m) => m.channel === "WHATSAPP")!.text;
      expect(wa).toContain("Hola Ana,");
      expect(wa).toContain("Corte");
      expect(wa).toContain(`/cita/${appt.publicToken}`);
      // …y los recordatorios cuando les toca (no antes).
      outbox.length = 0;
      expect(await processAppointmentNotices(workerDeps(), new Date(startsAt.getTime() - 25 * HOUR), 20, o.orgId)).toBe(0);
      expect(await processAppointmentNotices(workerDeps(), new Date(startsAt.getTime() - 23 * HOUR), 20, o.orgId)).toBe(2);
      expect(outbox[0]!.text).toMatch(/te recordamos tu cita de Corte/);
      const states = (await noticesOf(o.orgId, appt.id)).map((n) => n.state);
      expect(states.filter((s) => s === "SENT")).toHaveLength(4);
      expect(states.filter((s) => s === "PENDING")).toHaveLength(2);
    });

    it("no deja dos citas a la vez para la misma persona, salvo que se pida", async () => {
      const o = await owner("ag2");
      const startsAt = future(2);
      const body = { startsAt: startsAt.toISOString(), durationMinutes: 60, contactName: "Uno", staffUserId: o.userId };
      expect((await post("/v1/appointments", body, o.cookie)).status).toBe(201);
      const clash = await post(
        "/v1/appointments",
        { ...body, contactName: "Dos", startsAt: new Date(startsAt.getTime() + 30 * 60_000).toISOString() },
        o.cookie,
      );
      expect(clash.status).toBe(409);
      expect((await json(clash)).error).toMatch(/ya tiene una cita/);
      expect((await post("/v1/appointments", { ...body, contactName: "Dos", allowOverlap: true }, o.cookie)).status).toBe(201);
      // Justo al terminar la otra sí cabe; sin quien atiende no hay choque.
      const after = { ...body, contactName: "Tres", startsAt: new Date(startsAt.getTime() + HOUR).toISOString() };
      expect((await post("/v1/appointments", after, o.cookie)).status).toBe(201);
      expect((await post("/v1/appointments", { ...body, staffUserId: null, contactName: "Cuatro" }, o.cookie)).status).toBe(201);
      // Datos inválidos.
      expect((await post("/v1/appointments", { ...body, contactName: "", staffUserId: null }, o.cookie)).status).toBe(422);
      expect((await post("/v1/appointments", { ...body, contactPhone: "123", staffUserId: null }, o.cookie)).status).toBe(400);
      expect((await post("/v1/appointments", { ...body, staffUserId: "no-existe" }, o.cookie)).status).toBe(422);
    });

    it("mover la cita cambia sus avisos; cancelarla avisa y anula los recordatorios", async () => {
      const o = await owner("ag3");
      const startsAt = future(4);
      const created = (
        await json(await post("/v1/appointments", { startsAt: startsAt.toISOString(), contactName: "Luis", contactPhone: "8295550000" }, o.cookie))
      ).data;
      await processAppointmentNotices(workerDeps(), new Date(), 20, o.orgId);

      const moved = future(5, 15);
      const upd = await patch(`/v1/appointments/${created.id}`, { startsAt: moved.toISOString() }, o.cookie);
      expect(upd.status).toBe(200);
      let notices = await noticesOf(o.orgId, created.id);
      expect(notices.filter((n) => n.state === "PENDING").map((n) => n.kind)).toEqual(["RESCHEDULE", "REMINDER", "REMINDER"]);
      expect(notices.filter((n) => n.state === "CANCELLED")).toHaveLength(2);
      // Cambiar solo una nota no manda nada nuevo.
      await patch(`/v1/appointments/${created.id}`, { notes: "Trae la receta" }, o.cookie);
      expect((await noticesOf(o.orgId, created.id)).length).toBe(notices.length);

      const cancel = await post(`/v1/appointments/${created.id}/status`, { status: "CANCELLED", reason: "Lo pidió por teléfono" }, o.cookie);
      expect((await json(cancel)).data).toMatchObject({ status: "CANCELLED", cancelReason: "Lo pidió por teléfono" });
      notices = await noticesOf(o.orgId, created.id);
      expect(notices.filter((n) => n.state === "PENDING").map((n) => n.kind)).toEqual(["CANCELLATION"]);
      // Una cita cancelada no se edita ni recibe recordatorios manuales.
      expect((await patch(`/v1/appointments/${created.id}`, { notes: "x" }, o.cookie)).status).toBe(409);
      expect((await post(`/v1/appointments/${created.id}/remind`, { channels: ["WHATSAPP"] }, o.cookie)).status).toBe(409);
      // Reactivarla la vuelve a avisar.
      await post(`/v1/appointments/${created.id}/status`, { status: "SCHEDULED" }, o.cookie);
      notices = await noticesOf(o.orgId, created.id);
      expect(notices.filter((n) => n.state === "PENDING").map((n) => n.kind)).toEqual(["CONFIRMATION", "REMINDER", "REMINDER"]);
      // Atendida: lo pendiente se anula.
      await post(`/v1/appointments/${created.id}/status`, { status: "COMPLETED" }, o.cookie);
      expect((await noticesOf(o.orgId, created.id)).filter((n) => n.state === "PENDING")).toHaveLength(0);
    });

    it("los fallos de envío se reintentan o se dan por perdidos según el motivo", async () => {
      const o = await owner("ag4");
      const startsAt = future(3);
      const a = (
        await json(
          await post(
            "/v1/appointments",
            { startsAt: startsAt.toISOString(), contactName: "Eva", contactPhone: "8095550001", contactEmail: "eva@example.com" },
            o.cookie,
          ),
        )
      ).data;
      noticeFails.WHATSAPP.push(new NoticeError("Ese numero no tiene cuenta de WhatsApp", true));
      noticeFails.EMAIL.push(new NoticeError("No se pudo conectar con el servidor de correo", false));
      const now = new Date();
      await processAppointmentNotices(workerDeps(), now, 20, o.orgId);
      const confirmations = (await noticesOf(o.orgId, a.id)).filter((n) => n.kind === "CONFIRMATION");
      const email = confirmations.find((n) => n.channel === "EMAIL")!;
      const wa = confirmations.find((n) => n.channel === "WHATSAPP")!;
      expect(wa).toMatchObject({ state: "FAILED", attempts: 1, lastError: "Ese numero no tiene cuenta de WhatsApp" });
      expect(email).toMatchObject({ state: "PENDING", attempts: 1, lastError: "No se pudo conectar con el servidor de correo" });
      expect(email.nextAttemptAt.getTime()).toBe(now.getTime() + 60_000);
      outbox.length = 0;
      await processAppointmentNotices(workerDeps(), new Date(now.getTime() + 61_000), 20, o.orgId);
      expect(outbox.map((m) => m.channel)).toEqual(["EMAIL"]);

      // Recordatorio manual: sale en la próxima vuelta del trabajador.
      const r = await post(`/v1/appointments/${a.id}/remind`, { channels: ["WHATSAPP", "EMAIL"] }, o.cookie);
      expect(r.status).toBe(202);
      expect((await json(r)).data.queued).toBe(2);
      outbox.length = 0;
      await processAppointmentNotices(workerDeps(), new Date(Date.now() + 1000), 20, o.orgId);
      expect(outbox.map((m) => m.channel).sort()).toEqual(["EMAIL", "WHATSAPP"]);

      // Con el canal apagado en los ajustes, lo pendiente se omite.
      const settings = await send(
        "PUT",
        "/v1/agenda/settings",
        {
          reminderOffsets: [120, 1440, 1440],
          sendConfirmation: true,
          emailEnabled: false,
          whatsappEnabled: true,
          extraMessage: "Llega 10 minutos antes",
          dayStartMinutes: 420,
          dayEndMinutes: 1260,
        },
        o.cookie,
      );
      expect((await json(settings)).data.reminderOffsets).toEqual([1440, 120]);
      await processAppointmentNotices(workerDeps(), new Date(startsAt.getTime() - 23 * HOUR), 20, o.orgId);
      const reminders = (await noticesOf(o.orgId, a.id)).filter(
        (n) => n.kind === "REMINDER" && n.sendAt.getTime() === startsAt.getTime() - 24 * HOUR,
      );
      expect(reminders.find((n) => n.channel === "EMAIL")).toMatchObject({ state: "SKIPPED" });
      expect(reminders.find((n) => n.channel === "WHATSAPP")).toMatchObject({ state: "SENT" });
      expect(outbox.at(-1)!.text).toContain("Llega 10 minutos antes");
    });

    it("el enlace del aviso deja confirmar o cancelar sin cuenta, solo esa cita", async () => {
      const o = await owner("ag5");
      const startsAt = future(2);
      const a = (
        await json(await post("/v1/appointments", { startsAt: startsAt.toISOString(), contactName: "Rosa", contactEmail: "rosa@example.com" }, o.cookie))
      ).data;
      const view = await get(`/public/citas/${a.publicToken}`);
      expect(view.status).toBe(200);
      expect((await json(view)).data).toMatchObject({
        contactName: "Rosa",
        status: "SCHEDULED",
        canChange: true,
        businessName: "Empresa ag5",
        bookingSlug: null, // el portal de reservas está apagado
      });
      expect((await get(`/public/citas/${"x".repeat(43)}`)).status).toBe(404);
      expect((await get("/public/citas/corto")).status).toBe(400);

      const confirm = await post(`/public/citas/${a.publicToken}/confirm`, {});
      expect((await json(confirm)).data.status).toBe("CONFIRMED");
      const cancel = await post(`/public/citas/${a.publicToken}/cancel`, {});
      expect((await json(cancel)).data).toMatchObject({ status: "CANCELLED", canChange: false });
      // Sin aviso de cancelación (lo pidió ella) y sin recordatorios pendientes.
      expect((await noticesOf(o.orgId, a.id)).filter((n) => n.state === "PENDING")).toHaveLength(0);
      expect((await post(`/public/citas/${a.publicToken}/confirm`, {})).status).toBe(409);
      expect((await json(await get(`/v1/appointments/${a.id}`, o.cookie))).data.cancelReason).toMatch(/desde el enlace/);
    });

    it("permisos, módulo y aislamiento por empresa", async () => {
      const o = await owner("ag6");
      const other = await owner("ag6b");
      const a = (await json(await post("/v1/appointments", { startsAt: future(2).toISOString(), contactName: "Privada" }, o.cookie))).data;
      // Otra empresa no la ve.
      expect((await get(`/v1/appointments/${a.id}`, other.cookie)).status).toBe(404);
      expect((await patch(`/v1/appointments/${a.id}`, { notes: "x" }, other.cookie)).status).toBe(404);

      // Un cajero sin permisos de agenda no entra; con un rol de recepción sí, pero no configura.
      const password = "clave-de-cajero-larga-1";
      const email = `ag6c-${tag}@example.com`;
      const made = await post("/v1/users", { name: "Cajera", email, password, access: "member" }, o.cookie);
      expect(made.status).toBe(201);
      const userId = (await json(made)).data.userId as string;
      createdUsers.push(userId);
      const signIn = await post("/api/auth/sign-in/email", { email, password });
      const cashier = await setActive(o.orgId, cookiesOf(signIn));
      expect((await get("/v1/appointments/staff", cashier)).status).toBe(403);
      const role = (await json(await post("/v1/roles", { name: "Recepción", permissions: ["citas.usar"] }, o.cookie))).data.id;
      expect((await patch(`/v1/users/${userId}`, { access: role }, o.cookie)).status).toBeLessThan(300);
      const staff = (await json(await get("/v1/appointments/staff", cashier))).data;
      expect(staff.map((s: Json) => s.id).sort()).toEqual([o.userId, userId].sort());
      expect((await post("/v1/appointments", { startsAt: future(3).toISOString(), contactName: "Desde recepción" }, cashier)).status).toBe(201);
      expect((await post("/v1/agenda/services", { name: "X", durationMinutes: 30 }, cashier)).status).toBe(403);
      expect((await get("/v1/agenda/channels", cashier)).status).toBe(403);
      expect((await get("/v1/agenda/settings", cashier)).status).toBe(200);

      // El administrador ve el estado de los canales y manda una prueba.
      const channels = (await json(await get("/v1/agenda/channels", o.cookie))).data;
      expect(channels).toMatchObject({ email: { configured: true }, whatsapp: { configured: true, state: "conectado" } });
      outbox.length = 0;
      expect((await post("/v1/agenda/test", { channel: "WHATSAPP", to: "809 555 9999" }, o.cookie)).status).toBe(200);
      expect(outbox[0]).toMatchObject({ channel: "WHATSAPP", to: "18095559999" });
      noticeFails.EMAIL.push(new NoticeError("El correo no está configurado en el servidor (SMTP)", true));
      const failed = await post("/v1/agenda/test", { channel: "EMAIL", to: "a@example.com" }, o.cookie);
      expect(failed.status).toBe(502);
      expect((await json(failed)).error).toMatch(/SMTP/);

      // Con el módulo apagado, la agenda desaparece (también para el dueño).
      await prisma.organization.update({ where: { id: o.orgId }, data: { modules: ["caja"] } });
      expect((await get("/v1/appointments/staff", o.cookie)).status).toBe(403);
      expect((await get("/v1/agenda/settings", o.cookie)).status).toBe(403);
      expect((await json(await get("/v1/me", o.cookie))).access.permissions).not.toContain("citas.usar");
    });

    describe("portal de reservas", () => {
      const allDay = Array.from({ length: 7 }, () => [[480, 1200]]);
      const bookingSettings = (extra: Json = {}) => ({
        bookingEnabled: true,
        bookingRequiresApproval: true,
        bookingSlotMinutes: 30,
        bookingMinNoticeMinutes: 0,
        bookingMaxDays: 14,
        bookingMessage: "Bienvenida",
        bookingStaffIds: [],
        weeklyHours: allDay,
        closedDates: [],
        alertEmail: null,
        alertPhone: null,
        ...extra,
      });
      const slugOf = async (cookie: string) => (await json(await get("/v1/agenda/booking/link", cookie))).data.slug as string;

      it("solicitud desde el portal: aparta la hora, avisa, y la empresa la aprueba o la rechaza", async () => {
        const o = await owner("bk1");
        const service = (await json(await post("/v1/agenda/services", { name: "Manicure", durationMinutes: 60, description: "Con esmalte" }, o.cookie))).data;
        await post("/v1/agenda/services", { name: "Interno", durationMinutes: 30, bookable: false }, o.cookie);
        const saved = await send(
          "PUT",
          "/v1/agenda/booking",
          bookingSettings({ bookingStaffIds: [o.userId, "no-es-miembro"], alertEmail: "Dueno@Example.com", closedDates: ["2099-01-01"] }),
          o.cookie,
        );
        expect(saved.status, JSON.stringify(await saved.clone().json())).toBe(200);
        expect((await json(saved)).data).toMatchObject({ bookingStaffIds: [o.userId], alertEmail: "dueno@example.com" });
        expect((await send("PUT", "/v1/agenda/booking", bookingSettings({ weeklyHours: [[[600, 500]], [], [], [], [], [], []] }), o.cookie)).status).toBe(400);

        const slug = await slugOf(o.cookie);
        const info = (await json(await get(`/public/reservas/${slug}`))).data;
        expect(info).toMatchObject({ businessName: "Empresa bk1", requiresApproval: true, message: "Bienvenida", staff: [{ id: o.userId }] });
        expect(info.services.map((s: Json) => s.name)).toEqual(["Manicure"]);
        expect(info.services[0]).toMatchObject({ description: "Con esmalte", durationMinutes: 60, staffIds: [o.userId] });
        const date = info.days[2] as string;

        const hours = async () =>
          (await json(await get(`/public/reservas/${slug}/horas?date=${date}&serviceId=${service.id}`))).data as { startsAt: string; staffIds: string[] }[];
        const before = await hours();
        expect(before.length).toBe(23); // de 8:00 a. m. a 7:00 p. m., cada media hora
        const slot = before[4]!;

        const body = { serviceId: service.id, startsAt: slot.startsAt, name: "Carla Gómez", phone: "809-555-7777", email: "carla@example.com", notes: "Uñas cortas" };
        const res = await post(`/public/reservas/${slug}`, body);
        expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
        const booked = (await json(res)).data;
        expect(booked.status).toBe("REQUESTED");
        // La hora quedó apartada: ya no se ofrece ni se puede pedir otra vez.
        expect((await hours()).map((s) => s.startsAt)).not.toContain(slot.startsAt);
        expect((await post(`/public/reservas/${slug}`, { ...body, name: "Otra" })).status).toBe(409);
        // Tampoco el panel puede agendar encima sin pedirlo.
        expect((await post("/v1/appointments", { startsAt: slot.startsAt, contactName: "Panel", staffUserId: o.userId }, o.cookie)).status).toBe(409);

        const requests = (await json(await get("/v1/appointments/requests", o.cookie))).data;
        expect(requests).toHaveLength(1);
        const req = requests[0];
        expect(req).toMatchObject({ status: "REQUESTED", bookedOnline: true, contactPhone: "18095557777", staff: { id: o.userId }, notes: "Uñas cortas" });
        expect((await noticesOf(o.orgId, req.id)).map((n) => `${n.kind}/${n.channel}`).sort()).toEqual([
          "BOOKING_ALERT/EMAIL",
          "REQUEST_RECEIVED/EMAIL",
          "REQUEST_RECEIVED/WHATSAPP",
        ]);
        outbox.length = 0;
        await processAppointmentNotices(workerDeps(), new Date(), 20, o.orgId);
        expect(outbox.find((m) => m.to === "18095557777")!.text).toContain("Recibimos tu solicitud de cita de Manicure");
        const alert = outbox.find((m) => m.to === "dueno@example.com")!;
        expect(alert.subject).toContain("Solicitud de cita: Carla Gómez");
        expect(alert.text).toContain("Teléfono: +1 809 555 7777");

        // Desde su enlace la persona ve que espera aprobación: puede cancelar, no confirmar.
        expect((await json(await get(`/public/citas/${booked.token}`))).data).toMatchObject({ status: "REQUESTED", canChange: true });
        expect((await post(`/public/citas/${booked.token}/confirm`, {})).status).toBe(409);

        // Aprobada: pasa a agendada con su aviso y sus recordatorios.
        const approved = await post(`/v1/appointments/${req.id}/status`, { status: "SCHEDULED" }, o.cookie);
        expect((await json(approved)).data.status).toBe("SCHEDULED");
        const kinds = (await noticesOf(o.orgId, req.id)).filter((n) => n.state === "PENDING").map((n) => n.kind);
        expect(kinds).toContain("CONFIRMATION");
        expect((await json(await get("/v1/appointments/requests", o.cookie))).data).toHaveLength(0);

        // Otra solicitud, rechazada con motivo: recibe el aviso de rechazo.
        const second = (await json(await post(`/public/reservas/${slug}`, { ...body, startsAt: before[10]!.startsAt, phone: "8095558888", email: null }))).data;
        const secondId = (await json(await get("/v1/appointments/requests", o.cookie))).data[0].id;
        expect((await post(`/v1/appointments/${secondId}/status`, { status: "COMPLETED" }, o.cookie)).status).toBe(409);
        await post(`/v1/appointments/${secondId}/status`, { status: "CANCELLED", reason: "No hay cupo ese día" }, o.cookie);
        outbox.length = 0;
        await processAppointmentNotices(workerDeps(), new Date(), 20, o.orgId);
        const declined = outbox.find((m) => m.to === "18095558888")!;
        expect(declined.text).toContain("No pudimos aceptar tu solicitud");
        expect(declined.text).toContain("Motivo: No hay cupo ese día");
        expect((await json(await get(`/public/citas/${second.token}`))).data).toMatchObject({ status: "CANCELLED", canChange: false });

        // Robots y portal apagado.
        expect((await post(`/public/reservas/${slug}`, { ...body, startsAt: before[12]!.startsAt, website: "spam.example" })).status).toBe(422);
        await send("PUT", "/v1/agenda/booking", bookingSettings({ bookingEnabled: false }), o.cookie);
        expect((await get(`/public/reservas/${slug}`)).status).toBe(404);
        expect((await get("/public/reservas/no-existe-este-negocio")).status).toBe(404);
      });

      it("reserva directa en una agenda sin personas, y límite por teléfono", async () => {
        const o = await owner("bk2");
        const service = (await json(await post("/v1/agenda/services", { name: "Cejas", durationMinutes: 30 }, o.cookie))).data;
        await send("PUT", "/v1/agenda/booking", bookingSettings({ bookingRequiresApproval: false }), o.cookie);
        const slug = await slugOf(o.cookie);
        const info = (await json(await get(`/public/reservas/${slug}`))).data;
        expect(info.staff).toEqual([]);
        const date = info.days[3] as string;
        const slots = (await json(await get(`/public/reservas/${slug}/horas?date=${date}&serviceId=${service.id}`))).data;
        const body = { serviceId: service.id, name: "Pedro", phone: "8095550101" };

        const res = await post(`/public/reservas/${slug}`, { ...body, startsAt: slots[0].startsAt });
        const booked = (await json(res)).data;
        expect(booked.status).toBe("SCHEDULED");
        // El enlace de la cita lleva de vuelta al portal para reservar otra.
        expect((await json(await get(`/public/citas/${booked.token}`))).data.bookingSlug).toBe(slug);
        const appt = (await json(await get(`/v1/appointments?from=${slots[0].startsAt}&to=${slots[1].startsAt}`, o.cookie))).data[0];
        expect(appt).toMatchObject({ staffUserId: null, bookedOnline: true, status: "SCHEDULED" });
        expect((await noticesOf(o.orgId, appt.id)).map((n) => n.kind)).toContain("CONFIRMATION");
        // Agenda de un solo recurso: la misma hora ya no se puede.
        expect((await post(`/public/reservas/${slug}`, { ...body, phone: "8095550202", startsAt: slots[0].startsAt })).status).toBe(409);

        expect((await post(`/public/reservas/${slug}`, { ...body, startsAt: slots[2].startsAt })).status).toBe(201);
        expect((await post(`/public/reservas/${slug}`, { ...body, startsAt: slots[4].startsAt })).status).toBe(201);
        const fourth = await post(`/public/reservas/${slug}`, { ...body, startsAt: slots[6].startsAt });
        expect(fourth.status).toBe(409);
        expect((await json(fourth)).error).toMatch(/pendientes con este teléfono/);
        expect((await post(`/public/reservas/${slug}`, { ...body, phone: "123", startsAt: slots[6].startsAt })).status).toBe(400);

        // El teléfono es opcional: sin él la reserva entra igual (y no cuenta para el límite por teléfono), sin avisos por WhatsApp.
        for (const [i, phone] of [[6, ""], [8, null]] as const) {
          const res = await post(`/public/reservas/${slug}`, { ...body, phone, startsAt: slots[i]!.startsAt });
          expect(res.status).toBe(201);
        }
        const noPhone = await withTenant(prisma, o.orgId).appointment.findFirst({ where: { startsAt: new Date(slots[6].startsAt) } });
        expect(noPhone).toMatchObject({ contactPhone: null, contactName: "Pedro", bookedOnline: true });
        expect((await noticesOf(o.orgId, noPhone!.id)).every((n) => n.channel !== "WHATSAPP")).toBe(true);
      });
    });
  });

  describe("instancia: usuarios, roles, módulos y súper admin", () => {
    const put = (path: string, body: unknown, cookie?: string) => send("PUT", path, body, cookie);
    const del = (path: string, cookie?: string) => call(path, { method: "DELETE", cookie });
    const password = "otra-clave-bien-larga-456";
    const range = "from=2026-01-01&to=2026-12-31";

    /** Entra con correo y contraseña y deja activa la empresa. */
    async function login(email: string, pass: string, orgId: string) {
      const res = await post("/api/auth/sign-in/email", { email, password: pass });
      expect(res.status).toBe(200);
      return setActive(orgId, cookiesOf(res));
    }
    /** Crea un usuario desde /v1/users y entra con él. */
    async function addUser(boss: { cookie: string; orgId: string }, label: string, access: string) {
      const email = `${label}-${tag}@example.com`;
      const res = await post("/v1/users", { name: `Usuario ${label}`, email, password, access }, boss.cookie);
      expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
      const { userId } = (await json(res)).data;
      createdUsers.push(userId);
      return { userId: userId as string, email, cookie: await login(email, password, boss.orgId) };
    }
    async function superAdmin(orgId: string, label: string) {
      const u = await signUp(label);
      await prisma.user.update({ where: { id: u.userId }, data: { isSuperAdmin: true } });
      await prisma.member.create({ data: { id: randomUUID(), organizationId: orgId, userId: u.userId, role: "owner" } });
      return { ...u, cookie: await setActive(orgId, u.cookie) };
    }

    it("un usuario con rol solo puede lo que su rol permite, y el rol se edita en caliente", async () => {
      const boss = await billing("ur1", { seqs: [["E32", 1, 20]] });
      const created = await post("/v1/roles", { name: "Contador", permissions: ["reportes.ver", "reportes.ver"] }, boss.cookie);
      expect(created.status).toBe(201);
      const roleId = (await json(created)).data.id as string;
      expect((await json(await get("/v1/roles", boss.cookie))).data).toEqual([
        expect.objectContaining({ id: roleId, name: "Contador", permissions: ["reportes.ver"], members: 0 }),
      ]);

      const acc = await addUser(boss, "ur1a", roleId);
      const me = (await json(await get("/v1/me", acc.cookie))).access;
      expect(me).toMatchObject({
        role: "member",
        staffRole: { id: roleId, name: "Contador" },
        isSuperAdmin: false,
        permissions: ["facturas.ver", "reportes.ver"],
      });
      expect((await get(`/v1/reports/sales?${range}`, acc.cookie)).status).toBe(200);
      expect((await post("/v1/documents", draftBody(boss), acc.cookie)).status).toBe(403);
      expect((await get("/v1/users", acc.cookie)).status).toBe(403);

      // Se le agrega «emitir» al rol y puede facturar de inmediato.
      const edit = await put(`/v1/roles/${roleId}`, { name: "Contador", permissions: ["reportes.ver", "facturas.emitir"] }, boss.cookie);
      expect(edit.status).toBe(204);
      expect((await post("/v1/documents", draftBody(boss), acc.cookie)).status).toBe(201);
      expect((await json(await get("/v1/roles", boss.cookie))).data[0].members).toBe(1);

      // Un rol asignado no se borra; un permiso desconocido o un rol inexistente se rechazan.
      expect((await del(`/v1/roles/${roleId}`, boss.cookie)).status).toBe(409);
      expect((await post("/v1/roles", { name: "Malo", permissions: ["todo.poder"] }, boss.cookie)).status).toBe(400);
      const ghost = { name: "X", email: `ur1x-${tag}@example.com`, password, access: randomUUID() };
      expect((await post("/v1/users", ghost, boss.cookie)).status).toBe(404);
      // Ni el rol de otra empresa.
      const other = await owner("ur1o");
      const foreign = (await json(await post("/v1/roles", { name: "Ajeno", permissions: [] }, other.cookie))).data.id;
      expect((await patch(`/v1/users/${acc.userId}`, { access: foreign }, boss.cookie)).status).toBe(404);

      // Como cajero básico, el rol queda libre y se puede borrar.
      expect((await patch(`/v1/users/${acc.userId}`, { access: "member" }, boss.cookie)).status).toBe(204);
      expect((await del(`/v1/roles/${roleId}`, boss.cookie)).status).toBe(204);
      expect((await json(await get("/v1/me", acc.cookie))).access.permissions).toEqual([
        "facturas.ver",
        "facturas.emitir",
        "clientes.ver",
        "clientes.editar",
        "productos.ver",
        "inventario.ver",
        "restaurante.usar",
        "caja.usar",
      ]);
    });

    it("un administrador de agenda solo entra a la agenda; aprobar solicitudes es un permiso aparte", async () => {
      const boss = await billing("px5", { seqs: [["E32", 1, 20]] });
      const agendaRole = (
        await json(await post("/v1/roles", { name: "Agenda", permissions: ["citas.usar", "citas.aprobar", "citas.administrar"] }, boss.cookie))
      ).data.id;
      const keeper = await addUser(boss, "px5a", agendaRole);
      expect((await json(await get("/v1/me", keeper.cookie))).access.permissions).toEqual([
        "clientes.ver",
        "citas.ver",
        "citas.usar",
        "citas.aprobar",
        "citas.administrar",
      ]);
      for (const path of ["/v1/documents", "/v1/products", "/v1/categories", "/v1/inventory/stock", "/v1/shifts", `/v1/reports/sales?${range}`]) {
        expect((await get(path, keeper.cookie)).status, path).toBe(403);
      }
      expect((await get("/v1/customers", keeper.cookie)).status).toBe(200);
      expect((await get("/v1/agenda/channels", keeper.cookie)).status).toBe(200);
      expect((await post("/v1/customers", { name: "Nuevo" }, keeper.cookie)).status).toBe(403);

      // Una solicitud de reserva: la aprueba quien tiene «aprobar», no quien solo maneja la agenda.
      const startsAt = new Date(Date.now() + 3 * 86_400_000).toISOString();
      const appt = (await json(await post("/v1/appointments", { startsAt, contactName: "Solicitud" }, keeper.cookie))).data;
      await withTenant(prisma, boss.orgId).appointment.update({ where: { id: appt.id }, data: { status: "REQUESTED" } });
      const front = (await json(await post("/v1/roles", { name: "Recepción", permissions: ["citas.usar"] }, boss.cookie))).data.id;
      const desk = await addUser(boss, "px5r", front);
      expect((await post(`/v1/appointments/${appt.id}/status`, { status: "SCHEDULED" }, desk.cookie)).status).toBe(403);
      expect((await get("/v1/appointments/requests", desk.cookie)).status).toBe(200);
      const approved = await post(`/v1/appointments/${appt.id}/status`, { status: "SCHEDULED" }, keeper.cookie);
      expect(approved.status).toBe(200);
      // Ya agendada, la recepción sí la mueve de estado.
      expect((await post(`/v1/appointments/${appt.id}/status`, { status: "CONFIRMED" }, desk.cookie)).status).toBe(200);

      // Solo ver: ni agenda ni mueve.
      const viewer = await addUser(boss, "px5v", (await json(await post("/v1/roles", { name: "Ver", permissions: ["citas.ver"] }, boss.cookie))).data.id);
      expect((await get(`/v1/appointments/${appt.id}`, viewer.cookie)).status).toBe(200);
      expect((await post("/v1/appointments", { startsAt, contactName: "No" }, viewer.cookie)).status).toBe(403);
      expect((await patch(`/v1/appointments/${appt.id}`, { notes: "x" }, viewer.cookie)).status).toBe(403);
    });

    it("excepciones por usuario: se suman o se quitan permisos sobre su rol", async () => {
      const boss = await billing("px4", { seqs: [["E32", 1, 20]] });
      const cashier = await addUser(boss, "px4c", "member");
      const perms = async (cookie: string) => (await json(await get("/v1/me", cookie))).access.permissions as string[];
      expect(await perms(cashier.cookie)).toContain("caja.usar");
      expect((await get(`/v1/reports/sales?${range}`, cashier.cookie)).status).toBe(403);

      // Al cajero básico se le suma ver reportes y se le quita el restaurante.
      const exceptions = { granted: ["reportes.ver"], revoked: ["restaurante.usar"] };
      expect((await patch(`/v1/users/${cashier.userId}`, { exceptions }, boss.cookie)).status).toBe(204);
      expect(await perms(cashier.cookie)).toEqual(expect.arrayContaining(["reportes.ver", "facturas.emitir"]));
      expect(await perms(cashier.cookie)).not.toContain("restaurante.usar");
      expect((await get(`/v1/reports/sales?${range}`, cashier.cookie)).status).toBe(200);
      expect((await get("/v1/restaurant/tables", cashier.cookie)).status).toBe(403);
      const listed = (await json(await get("/v1/users", boss.cookie))).data.find((u: Json) => u.userId === cashier.userId);
      expect(listed.exceptions).toEqual(exceptions);

      // Quitar «ver productos» hace caer emitir (lo necesita) y la caja (necesita emitir).
      await patch(`/v1/users/${cashier.userId}`, { exceptions: { granted: [], revoked: ["productos.ver"] } }, boss.cookie);
      expect(await perms(cashier.cookie)).not.toEqual(expect.arrayContaining(["facturas.emitir"]));
      expect(await perms(cashier.cookie)).not.toContain("caja.usar");
      expect((await post("/v1/documents", draftBody(boss), cashier.cookie)).status).toBe(403);
      expect((await get("/v1/documents", cashier.cookie)).status).toBe(200);

      // No se puede sumar y quitar el mismo, ni un permiso inventado, ni ponerle excepciones a un administrador.
      const both = { granted: ["reportes.ver"], revoked: ["reportes.ver"] };
      expect((await patch(`/v1/users/${cashier.userId}`, { exceptions: both }, boss.cookie)).status).toBe(400);
      const bogus = { granted: ["todo.poder"], revoked: [] };
      expect((await patch(`/v1/users/${cashier.userId}`, { exceptions: bogus }, boss.cookie)).status).toBe(400);
      const admin = await addUser(boss, "px4a", "admin");
      const onAdmin = { exceptions: { granted: [], revoked: ["facturas.ver"] } };
      expect((await patch(`/v1/users/${admin.userId}`, onAdmin, boss.cookie)).status).toBe(409);
      // Al subir a administrador, sus excepciones se borran.
      expect((await patch(`/v1/users/${cashier.userId}`, { access: "admin" }, boss.cookie)).status).toBe(204);
      const promoted = (await json(await get("/v1/users", boss.cookie))).data.find((u: Json) => u.userId === cashier.userId);
      expect(promoted.exceptions).toEqual({ granted: [], revoked: [] });

      // Quien administra usuarios sin ser administrador no reparte permisos que él no tiene.
      const hr = (await json(await post("/v1/roles", { name: "Personal", permissions: ["usuarios.administrar", "clientes.editar"] }, boss.cookie))).data.id;
      const manager = await addUser(boss, "px4m", hr);
      const clerk = await addUser(boss, "px4k", "member");
      const tooMuch = { exceptions: { granted: ["fiscal.configurar"], revoked: [] } };
      expect((await patch(`/v1/users/${clerk.userId}`, tooMuch, manager.cookie)).status).toBe(403);
      const fine = { exceptions: { granted: ["clientes.editar"], revoked: ["caja.usar"] } };
      expect((await patch(`/v1/users/${clerk.userId}`, fine, manager.cookie)).status).toBe(204);
      expect((await post("/v1/roles", { name: "Fiscal", permissions: ["fiscal.configurar"] }, manager.cookie)).status).toBe(403);
      // Editar un rol que ya tiene permisos ajenos sí se puede, mientras no le agregue más.
      const cashierRole = (await json(await post("/v1/roles", { name: "Caja", permissions: ["facturas.emitir"] }, boss.cookie))).data.id;
      expect((await put(`/v1/roles/${cashierRole}`, { name: "Caja 2", permissions: ["facturas.emitir"] }, manager.cookie)).status).toBe(204);
      expect((await put(`/v1/roles/${cashierRole}`, { name: "Caja 2", permissions: ["facturas.emitir", "reportes.ver"] }, manager.cookie)).status).toBe(403);
    });

    it("al administrar usuarios nadie se sube de nivel ni toca al dueño", async () => {
      const boss = await owner("ur2");
      const hr = (await json(await post("/v1/roles", { name: "Personal", permissions: ["usuarios.administrar"] }, boss.cookie))).data.id;
      const manager = await addUser(boss, "ur2m", hr);
      const cashier = await addUser(boss, "ur2c", "member");

      // Con «usuarios.administrar» crea cajeros, pero no administradores, ni toca al dueño ni su propio acceso.
      const newAdmin = { name: "Nuevo", email: `ur2n-${tag}@example.com`, password, access: "admin" };
      expect((await post("/v1/users", newAdmin, manager.cookie)).status).toBe(403);
      expect((await patch(`/v1/users/${boss.userId}`, { access: "member" }, manager.cookie)).status).toBe(403);
      expect((await del(`/v1/users/${boss.userId}`, manager.cookie)).status).toBe(403);
      expect((await patch(`/v1/users/${manager.userId}`, { access: "admin" }, manager.cookie)).status).toBe(403);
      expect((await patch(`/v1/users/${cashier.userId}`, { access: "admin" }, manager.cookie)).status).toBe(403);
      // Su propio nombre sí lo cambia.
      expect((await patch(`/v1/users/${manager.userId}`, { name: "Gerente" }, manager.cookie)).status).toBe(204);

      // El dueño sí da acceso de administrador, y a ese administrador ya no lo toca quien no lo es.
      expect((await patch(`/v1/users/${cashier.userId}`, { access: "admin" }, boss.cookie)).status).toBe(204);
      expect((await patch(`/v1/users/${cashier.userId}`, { access: "member" }, manager.cookie)).status).toBe(403);
      expect((await json(await get("/v1/me", cashier.cookie))).access.permissions).toContain("fiscal.configurar");
      // Correo repetido: no. Un administrador no quita al dueño.
      const dup = { name: "Dup", email: cashier.email, password, access: "member" };
      expect((await post("/v1/users", dup, boss.cookie)).status).toBe(409);
      expect((await del(`/v1/users/${boss.userId}`, cashier.cookie)).status).toBe(403);

      // Nueva contraseña: la anterior deja de servir y sus sesiones se cierran.
      expect((await patch(`/v1/users/${cashier.userId}`, { password: "clave-renovada-789" }, boss.cookie)).status).toBe(204);
      expect((await get("/v1/me", cashier.cookie)).status).toBe(401);
      expect((await post("/api/auth/sign-in/email", { email: cashier.email, password })).status).toBe(401);
      await login(cashier.email, "clave-renovada-789", boss.orgId);

      // Quitarlo le cierra la sesión y lo saca de la lista; después se puede volver a agregar.
      expect((await del(`/v1/users/${cashier.userId}`, boss.cookie)).status).toBe(204);
      const list = (await json(await get("/v1/users", boss.cookie))).data.map((u: Json) => u.email);
      expect(list).not.toContain(cashier.email);
      expect(list).toContain(manager.email);
      await addUser(boss, "ur2c", "member");
    });

    it("el súper admin es invisible y está protegido; solo él enciende o apaga módulos", async () => {
      const boss = await owner("ur3");
      const sa = await superAdmin(boss.orgId, "ur3s");

      const ids = async (cookie: string) => (await json(await get("/v1/users", cookie))).data.map((u: Json) => u.userId);
      expect(await ids(boss.cookie)).not.toContain(sa.userId);
      expect(await ids(sa.cookie)).toContain(sa.userId);
      expect((await patch(`/v1/users/${sa.userId}`, { password: "clave-robada-12345" }, boss.cookie)).status).toBe(404);
      expect((await del(`/v1/users/${sa.userId}`, boss.cookie)).status).toBe(404);
      const saMember = await prisma.member.findFirstOrThrow({ where: { userId: sa.userId, organizationId: boss.orgId } });
      const remove = { memberIdOrEmail: saMember.id, organizationId: boss.orgId };
      expect((await post("/api/auth/organization/remove-member", remove, boss.cookie)).status).toBe(403);
      const demote = { memberId: saMember.id, role: "member", organizationId: boss.orgId };
      expect((await post("/api/auth/organization/update-member-role", demote, boss.cookie)).status).toBe(403);

      // Módulos: el dueño no los cambia; el súper admin sí, y los apagados desaparecen para todos.
      expect((await put("/v1/instance/modules", { modules: ["caja"] }, boss.cookie)).status).toBe(403);
      const changed = await put("/v1/instance/modules", { modules: ["caja", "inventario", "caja"] }, sa.cookie);
      expect((await json(changed)).data.modules).toEqual(["inventario", "caja"]);
      expect((await json(await get("/v1/instance/modules", boss.cookie))).data.modules).toEqual(["inventario", "caja"]);
      const off = [
        "/v1/restaurant/tables",
        "/v1/purchases",
        "/v1/suppliers",
        "/v1/received",
        `/v1/reports/purchases?${range}`,
        "/v1/api/keys",
        "/v1/certification/result/x",
      ];
      for (const path of off) {
        expect((await get(path, boss.cookie)).status, path).toBe(403);
        expect((await get(path, sa.cookie)).status, path).toBe(403);
      }
      expect((await get("/v1/inventory/settings", boss.cookie)).status).toBe(200);
      const me = (await json(await get("/v1/me", boss.cookie))).access;
      expect(me.modules).toEqual(["inventario", "caja"]);
      expect(me.permissions).not.toContain("compras.gestionar");
      expect(me.permissions).toContain("inventario.ajustar");

      // La API de emisión con llave también se apaga con su módulo.
      expect((await put("/v1/instance/modules", { modules: ["api"] }, sa.cookie)).status).toBe(200);
      const key = (await json(await post("/v1/api/keys", { name: "ERP" }, boss.cookie))).data.key as string;
      const byKey = () => call("/ecf-api/v1/documentos/E320000000001", { headers: { authorization: `Bearer ${key}` } });
      expect((await byKey()).status).toBe(404);
      expect((await put("/v1/instance/modules", { modules: [] }, sa.cookie)).status).toBe(200);
      expect((await byKey()).status).toBe(403);
    });

    it("instance:init crea la empresa, el súper admin, el dueño y roles de ejemplo, y repetirlo no cambia nada", async () => {
      const input = readInstanceInput({
        INSTANCE_COMPANY_NAME: "Colmado Prueba",
        SUPERADMIN_EMAIL: `ui-sa-${tag}@example.com`,
        SUPERADMIN_PASSWORD: "clave-del-proveedor-1",
        ADMIN_EMAIL: `UI-Dueno-${tag}@Example.com`,
        ADMIN_PASSWORD: "clave-del-dueno-123",
        INSTANCE_MODULES: "caja, inventario",
      });
      const first = await initInstance(prisma, input);
      createdOrgs.push(first.organization.id);
      const users = await prisma.user.findMany({
        where: { email: { in: [input.SUPERADMIN_EMAIL, input.ADMIN_EMAIL] } },
        select: { id: true, email: true, isSuperAdmin: true },
      });
      createdUsers.push(...users.map((u) => u.id));
      expect(first).toMatchObject({ organization: { created: true }, superAdmin: { created: true }, admin: { created: true } });
      expect(users.find((u) => u.email === `ui-dueno-${tag}@example.com`)?.isSuperAdmin).toBe(false);
      expect(users.find((u) => u.email === input.SUPERADMIN_EMAIL)?.isSuperAdmin).toBe(true);

      // Los dos entran con su contraseña; el dueño ve los roles de ejemplo y solo los módulos pedidos.
      const ownerCookie = await login(input.ADMIN_EMAIL, input.ADMIN_PASSWORD, first.organization.id);
      const me = (await json(await get("/v1/me", ownerCookie))).access;
      expect(me).toMatchObject({ role: "owner", isSuperAdmin: false, modules: ["inventario", "caja"] });
      const starter = (await json(await get("/v1/roles", ownerCookie))).data.map((r: Json) => r.name);
      expect(starter).toEqual(["Administrador de agenda", "Cajero", "Contador", "Mesero", "Recepción", "Supervisor"]);
      expect((await json(await get("/v1/users", ownerCookie))).data.map((u: Json) => u.email)).toEqual([input.ADMIN_EMAIL]);
      const saCookie = await login(input.SUPERADMIN_EMAIL, input.SUPERADMIN_PASSWORD, first.organization.id);
      expect((await json(await get("/v1/me", saCookie))).access.isSuperAdmin).toBe(true);

      // Repetirlo (cada arranque del contenedor) no crea nada ni cambia contraseñas o módulos.
      await put("/v1/instance/modules", { modules: ["caja"] }, saCookie);
      const again = await initInstance(prisma, { ...input, ADMIN_PASSWORD: "otra-clave-distinta-9" });
      expect(again).toMatchObject({
        organization: { id: first.organization.id, created: false },
        superAdmin: { created: false },
        admin: { created: false },
      });
      expect((await json(await get("/v1/instance/modules", ownerCookie))).data.modules).toEqual(["caja"]);
      await login(input.ADMIN_EMAIL, input.ADMIN_PASSWORD, first.organization.id);
      // Con --reset-passwords sí les pone las contraseñas de las variables.
      const reset = await initInstance(prisma, { ...input, ADMIN_PASSWORD: "otra-clave-distinta-9" }, { resetPasswords: true });
      expect(reset.admin).toMatchObject({ created: false, passwordReset: true });
      await login(input.ADMIN_EMAIL, "otra-clave-distinta-9", first.organization.id);

      expect(() => readInstanceInput({ ...input, INSTANCE_MODULES: "caja,magia" } as never)).toThrow(/magia/);
      expect(() => readInstanceInput({ ...input, ADMIN_EMAIL: input.SUPERADMIN_EMAIL, INSTANCE_MODULES: "" } as never)).toThrow(
        /distintos/,
      );
    });

    it("sin registro público nadie se registra ni crea empresas, salvo el súper admin", async () => {
      const closedEnv = { ...env, PUBLIC_SIGNUP: "false" as const };
      const closed = createApp({ env: closedEnv, prisma, auth: createAuth(prisma, closedEnv), logger: createLogger(env) });
      const req = (path: string, body: unknown, cookie?: string) =>
        closed.request(path, {
          method: "POST",
          body: JSON.stringify(body),
          headers: { origin, "content-type": "application/json", ...(cookie ? { cookie } : {}) },
        });
      const email = `ur4-${tag}@example.com`;
      expect((await req("/api/auth/sign-up/email", { name: "Nadie", email, password })).status).not.toBe(200);
      expect(await prisma.user.count({ where: { email } })).toBe(0);

      // Alguien que ya tiene cuenta tampoco crea empresas…
      const u = await signUp("ur4u");
      expect((await req("/api/auth/organization/create", { name: "Pirata", slug: `ur4p-${tag}` }, u.cookie)).status).toBe(403);
      // …pero el súper admin sí.
      await prisma.user.update({ where: { id: u.userId }, data: { isSuperAdmin: true } });
      const ok = await req("/api/auth/organization/create", { name: "Cliente nuevo", slug: `ur4c-${tag}` }, u.cookie);
      expect(ok.status).toBe(200);
      createdOrgs.push((await json(ok)).id);
    });
  });
});
