# API de emisión de e-CF

Guía para el programador que conecta su sistema (ERP, tienda en línea, punto de venta propio…) a la plataforma para
emitir **comprobantes fiscales electrónicos** de la DGII sin implementar el XML, la firma ni la comunicación con la DGII.

**Qué hace la plataforma por ti:** recibe los campos del comprobante, los acomoda en el orden exacto del XSD oficial de
su tipo, valida la estructura, **firma con el certificado digital de tu empresa**, guarda el comprobante, lo envía a la
DGII (con reintentos, sin duplicar envíos y esperando si la DGII está caída), y te avisa por webhook cuando la DGII
responde.

**Qué haces tú:** mandar los campos del e-CF y guardar lo que te devolvemos (e-NCF, código de seguridad, URL del QR)
para imprimir tu representación impresa.

---

## 1. Antes de empezar

1. La empresa está registrada en la plataforma con sus **datos fiscales** y su **certificado digital** cargado
   (Configuración fiscal). Los comprobantes se emiten a nombre de **esa** empresa y de ningún otro RNC.
2. Si quieres que la plataforma asigne los e-NCF, la empresa registra sus **secuencias** autorizadas por la DGII
   (Configuración fiscal → «Nueva secuencia»).
3. Un administrador crea una **llave** en el panel → **API de emisión** → «Nueva llave». La llave se muestra **una sola
   vez**: guárdala como un secreto (variable de entorno, no en el código). Las llaves `fe_test_…` se crean mientras la
   empresa está en ambiente de pruebas; `fe_live_…`, en producción.
4. (Recomendado) Configura el **webhook** en la misma pantalla para recibir las respuestas de la DGII.

## 2. Conexión

| | |
|---|---|
| Dirección base | `https://<servidor de la API>/ecf-api/v1` (en local: `http://localhost:3001/ecf-api/v1`) |
| Autenticación | Cabecera `Authorization: Bearer fe_test_…` (o `X-Api-Key: fe_test_…`) |
| Formato | JSON (UTF-8). Los montos van como **texto decimal** con punto: `"1180.00"` |
| Límite | 120 peticiones por minuto por llave (configurable). Al superarlo: `429` con `Retry-After` |

Errores: siempre `{ "error": "mensaje" }`; los de estructura además traen `issues: [{ "message": "…" }]` con **todos**
los problemas encontrados.

| Código | Significa |
|---|---|
| 400 | El cuerpo no es válido (p. ej. falta `campos`) |
| 401 | Falta la llave, no existe o está revocada |
| 404 | No hay un comprobante con ese e-NCF (de tu empresa) |
| 409 | El e-NCF ya fue usado, o el comprobante ya está en la cola |
| 422 | Los campos no cuadran con el XSD (lista en `issues`), el RNC emisor no es el de tu empresa, falta el certificado… |
| 429 | Demasiadas peticiones |

## 3. Emitir: `POST /documentos`

```http
POST /ecf-api/v1/documentos
Authorization: Bearer fe_test_…
Content-Type: application/json
Idempotency-Key: pedido-10045

{
  "campos": { "Encabezado": { … }, "DetallesItems": { "Item": [ … ] } },
  "enviar": true
}
```

- **`campos`**: el e-CF con los **nombres de campo de la DGII** (los del *Formato e-CF v1.0* y su XSD), anidados como el
  XML. Puede venir con o sin el elemento raíz `ECF`. Los elementos que se repiten (`Item`, `FormaDePago`,
  `TelefonoEmisor`…) van como **arreglo**. No hace falta respetar el orden: la plataforma usa el del XSD. Los campos
  vacíos se omiten. **No** mandes `FechaHoraFirma` ni la firma: los pone la plataforma.
- **`enviar`** (opcional, `true` por defecto): `false` solo firma y guarda; lo envías después con
  `POST /documentos/{encf}/enviar`.
- **`Idempotency-Key`** (opcional, recomendada): si repites el pedido con la misma clave (p. ej. tras un corte de red),
  te devolvemos **el mismo comprobante** (`200`) en vez de emitir otro.

**El e-NCF:**

- Si mandas `IdDoc.eNCF`, se usa ese (debe ser del tipo indicado y no haberse usado antes).
- Si **no** lo mandas, la plataforma lo asigna de las secuencias registradas de la empresa (tipos 31, 32, 33, 34, 41 y
  43) y completa `FechaVencimientoSecuencia` cuando el tipo la lleva. Los tipos 44 a 47 deben traer su e-NCF.

**Facturas de consumo (32) menores a RD$250,000:** se firman completas y a la DGII se envía su **resumen (RFCE)**, sacado
de los mismos campos. Lo hace la plataforma; tú mandas la E32 completa como siempre.

### Ejemplo mínimo (E32, consumo)

```json
{
  "campos": {
    "Encabezado": {
      "Version": "1.0",
      "IdDoc": { "TipoeCF": "32", "TipoIngresos": "01", "TipoPago": "1",
                 "TablaFormasPago": { "FormaDePago": [{ "FormaPago": "1", "MontoPago": "236.00" }] } },
      "Emisor": { "RNCEmisor": "101001577", "RazonSocialEmisor": "Mi Empresa SRL",
                  "DireccionEmisor": "Calle 1, Santo Domingo", "FechaEmision": "15-11-2026" },
      "Totales": { "MontoGravadoTotal": "200.00", "MontoGravadoI1": "200.00", "ITBIS1": "18",
                   "TotalITBIS": "36.00", "TotalITBIS1": "36.00", "MontoTotal": "236.00" }
    },
    "DetallesItems": {
      "Item": [{ "NumeroLinea": "1", "IndicadorFacturacion": "1", "NombreItem": "Producto",
                 "IndicadorBienoServicio": "1", "CantidadItem": "2", "UnidadMedida": "43",
                 "PrecioUnitarioItem": "100.00", "MontoItem": "200.00" }]
    }
  }
}
```

> La plataforma valida la **estructura** (campos, orden, obligatorios, repeticiones). Los **montos y reglas fiscales**
> (que las sumas cuadren, el ITBIS por tasa, el comprador desde RD$250,000…) son responsabilidad de tu sistema: la DGII
> los valida y, si no cuadran, el comprobante sale **rechazado**. Usa el *Formato e-CF v1.0* de la DGII como referencia.

### Respuesta (`201`, o `200` si fue un pedido repetido)

```json
{
  "data": {
    "id": "01a1…",
    "tipo": "32",
    "encf": "E320000000001",
    "estado": "emitido",
    "total": "236.00",
    "rncComprador": null,
    "codigoSeguridad": "Ab3dE9",
    "fechaFirma": "2026-11-15T14:03:22.000Z",
    "urlQR": "https://fc.dgii.gov.do/testecf/consultatimbrefc?rncemisor=…",
    "dgii": { "envio": "resumen", "estadoCola": "pending", "trackId": null, "estado": null, "codigo": null,
              "mensajes": [], "secuenciaUtilizada": null, "error": null },
    "creado": "2026-11-15T14:03:22.000Z"
  }
}
```

Con `urlQR`, `codigoSeguridad`, `fechaFirma` y `encf` armas tu representación impresa (ver los *Modelos ilustrativos de
Representación Impresa* de la DGII).

**`estado`:** `emitido` → `enviado` → `aceptado` | `aceptado_condicional` | `rechazado`.
Un comprobante **rechazado** no se corrige: se emite **otro** con un e-NCF nuevo.

## 4. Consultar

| Método y ruta | Devuelve |
|---|---|
| `GET /documentos/{encf}` | El comprobante y la respuesta de la DGII (`dgii.estado`, `dgii.mensajes`, `dgii.secuenciaUtilizada`) |
| `GET /documentos/{encf}/xml` | El XML firmado tal como se envió a la DGII (`application/xml`) |
| `GET /documentos?estado=&tipo=&desde=AAAA-MM-DD&hasta=AAAA-MM-DD&pagina=` | Lo emitido por la API, 50 por página, del más reciente al más antiguo |
| `POST /documentos/{encf}/enviar` | Envía uno guardado con `enviar: false`, o reintenta uno que falló al enviarse. `409` si ya está en la cola o ya tiene respuesta |

## 5. Webhook (avisos)

Cuando la DGII responde, la plataforma hace un `POST` JSON a la dirección configurada:

```http
POST https://mi-sistema.com/avisos-dgii
Content-Type: application/json
X-Evento: documento.aceptado
X-Firma: sha256=5f2c…

{ "id": "01a1…", "evento": "documento.aceptado", "encf": "E320000000001", "tipo": "32",
  "estado": "aceptado", "mensajes": [], "fecha": "2026-11-15T14:03:25.000Z" }
```

- Eventos: `documento.aceptado`, `documento.aceptado_condicional`, `documento.rechazado` (este trae los `mensajes` de la
  DGII con su `codigo` y `texto`).
- **Verifica la firma** antes de confiar en el aviso: `X-Firma` = `sha256=` + HMAC-SHA256 del **cuerpo tal cual** con el
  secreto que muestra el panel. En Node:

  ```js
  import { createHmac, timingSafeEqual } from "node:crypto";
  const esperada = "sha256=" + createHmac("sha256", process.env.FE_WEBHOOK_SECRET).update(cuerpoCrudo).digest("hex");
  const valida = timingSafeEqual(Buffer.from(esperada), Buffer.from(req.headers["x-firma"]));
  ```
- Responde con cualquier `2xx` en menos de 10 segundos. Si no, se reintenta (1 min, 5 min, 30 min, luego cada hora;
  hasta 20 intentos). Puede llegar repetido: usa `id` para ignorar duplicados.
- El webhook es un aviso: la verdad está en `GET /documentos/{encf}`.

## 6. Ambientes y certificación

- Las peticiones van a la DGII del ambiente que tenga la empresa en Configuración fiscal: **Pruebas** (TesteCF),
  **Certificación** (CerteCF) o **Producción**.
- La empresa debe estar **autorizada como emisor electrónico** por la DGII. Durante su certificación se usa el modo
  certificación del panel (ver [MANUAL.md §6](MANUAL.md)).

## 7. Lo que la API aún no hace

- Entregar el e-CF al **comprador electrónico** (sí lo hace para las facturas emitidas desde el panel).
- Consultar por la API los **e-CF recibidos** de proveedores y las aprobaciones comerciales (se ven en el panel).
- Comprobantes en **otra moneda** con `OtraMoneda`: el XML se arma y firma, pero los totales de RD$ siguen siendo tu
  responsabilidad.
