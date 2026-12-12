# Manual de uso del sistema de facturación

Recorrido completo por el sistema para manejarlo como usuario y como administrador: qué hace cada parte, dónde está cada cosa y cómo se hace cada tarea. Los textos entre «» son los que aparecen tal cual en pantalla.

> **Estado de referencia:** rama `dev`, noviembre de 2026. Lo que está pendiente se marca como **Pendiente**. Para el detalle técnico y el backlog, ver [PLAN.md](PLAN.md) (§0) y [PLAN-ECF.md](PLAN-ECF.md).

---

## Índice

1. [Mapa general](#1-mapa-general)
2. [Primeros pasos de una empresa nueva](#2-primeros-pasos-de-una-empresa-nueva)
3. [El panel web, pantalla por pantalla](#3-el-panel-web-pantalla-por-pantalla)
4. [La caja (punto de venta Electron)](#4-la-caja-punto-de-venta-electron)
5. [Facturación electrónica de punta a punta](#5-facturación-electrónica-de-punta-a-punta)
6. [Certificación de un cliente nuevo ante la DGII](#6-certificación-de-un-cliente-nuevo-ante-la-dgii)
7. [Administración y problemas frecuentes](#7-administración-y-problemas-frecuentes)

---

## 1. Mapa general

### 1.1 Las tres partes

| Parte | Dónde está | Para qué | Quién la usa |
|---|---|---|---|
| **Panel web** (Next.js) | `apps/web` · `http://localhost:3000` | Back-office: configuración fiscal, catálogo, facturas, compras, inventario, restaurante, turnos, reportes, equipo. | Propietario, administradores y cajeros (con menos opciones). |
| **API** (Hono + Better Auth) | `apps/api` · `http://localhost:3001` | Toda la lógica: sesiones, empresas, emisión, firma, cola de envío a la DGII, servicios públicos `/fe` (receptor electrónico), sincronización de la caja, versiones de la caja. | El panel, la caja y la DGII (por `/fe`). |
| **Caja** (Electron) | `apps/pos` | Punto de venta de mostrador que **vende sin internet**: PIN, turnos, cobro mixto, devoluciones, ticket térmico, firma local. | Cajeros. |

Piezas de apoyo: `packages/core` (cálculo fiscal puro), `packages/db` (Prisma + Postgres con RLS por empresa), `packages/ecf` (XML, firma, cliente DGII), `packages/pos-engine` (motor de la caja sobre SQLite), `packages/printing` (ESC/POS).

**Multiempresa:** cada cuenta de usuario puede pertenecer a una o varias empresas (organizaciones). Todo lo de negocio está aislado por empresa en la base de datos (RLS): una empresa nunca ve datos de otra.

### 1.2 Levantar el entorno en local

Requisitos: Node 24, pnpm 11, PostgreSQL 18 (o Docker). Detalle en [PLAN.md §0.2](PLAN.md).

```bash
pnpm install
# .env en la raíz con DATABASE_URL_ADMIN="postgresql://postgres:TU_CLAVE@localhost:5432/postgres"
pnpm db:bootstrap   # crea la base, los roles y completa el .env
pnpm db:deploy      # aplica las migraciones
pnpm dev            # web en :3000 y API en :3001
```

- **Solo web y API**: `pnpm turbo run dev --filter=@facturacion/web --filter=@facturacion/api` (es la configuración `facturacion-dev` de `.claude/launch.json`). Úsala si no quieres que arranque también la caja: `apps/pos` tiene su propio script `dev` y `pnpm dev` corre el `dev` de todos los paquetes.
- **La caja en desarrollo**: `pnpm --filter @facturacion/pos dev`. La primera vez descarga el binario de Electron (`node apps/pos/node_modules/electron/install.js` si no lo hizo solo).
- **Puerto 3000 ocupado**: ver la trampa en [PLAN.md §0.7](PLAN.md) (levantar API y web por separado con `WEB_ORIGIN` y `next dev -p 3100`).
- Antes de dar algo por terminado: `pnpm lint && pnpm typecheck && pnpm test && pnpm build`.

La portada `http://localhost:3000` muestra «Iniciar sesión», «Crear empresa» y un indicador «API en línea / sin conexión».

### 1.3 Roles y qué ve cada uno

| Acceso | Qué puede hacer |
|---|---|
| **Súper administrador** | Todo, en todas las empresas de la instancia, y además enciende o apaga módulos. Es el proveedor del sistema: no aparece en la lista de usuarios de los demás y nadie más lo puede cambiar. |
| **Propietario** (`owner`) | Todo. No se le puede cambiar el acceso ni quitar. |
| **Administrador** (`admin`) | Todos los permisos de los módulos encendidos. |
| **Un rol de trabajo** | Solo los permisos del rol, más o menos sus **excepciones** (ver §3.14). Vienen de fábrica Cajero, Mesero, Supervisor, Contador, Recepción y **Administrador de agenda** (solo la agenda: verla, agendar y mover citas, aprobar o rechazar solicitudes de reserva y configurar servicios, horarios y recordatorios). |
| **Cajero básico** (sin rol) | Ver y emitir facturas, ver y editar clientes, ver productos y existencias, restaurante y caja con sus propios turnos. |

Cada módulo tiene un permiso para **verlo** y otros para **trabajar** en él; sin el de ver, el módulo no aparece en el menú. Al marcar un permiso se marcan solos los que necesita (por ejemplo, «Crear y emitir facturas» incluye ver facturas, productos y clientes) y al quitar uno cae lo que dependía de él.

Menú lateral del panel (en este orden). Las marcadas con ✱ **solo las ven propietario y administradores**:

Resumen · Facturas · Turnos de caja · Reportes ✱ · Restaurante · Productos · Inventario · Compras ✱ · e-CF recibidos ✱ · Proveedores ✱ · Clientes · Sucursales y cajas · Configuración fiscal · Equipo

El cajero ve las demás, pero en modo lectura donde corresponde (Productos sin botones de edición, Configuración fiscal con «Solo propietarios y administradores pueden editar estos datos.», Sucursales sin «Nueva sucursal», etc.). Al pie del menú está el correo de la sesión y «Cerrar sesión».

> **Limitación:** el panel no tiene selector de empresa. Al iniciar sesión, si la sesión no tiene empresa activa, se activa la primera de la lista. Aceptar una invitación activa la empresa que invita.

---

## 2. Primeros pasos de una empresa nueva

Orden recomendado (cada paso depende del anterior):

### 2.1 Registro

1. Abre `/registro` (o «Crear empresa» en la portada).
2. Llena «Tu nombre», «Nombre de la empresa», «Correo» y «Contraseña (mínimo 10 caracteres)».
3. Pulsa «Crear cuenta y empresa». Entras al panel como **Propietario**.

### 2.2 Configuración fiscal (datos del emisor)

Panel → **Configuración fiscal** → sección «Datos de la empresa». Sin estos datos no se puede emitir.

1. **RNC**: el RNC de la empresa. Si el emisor es **persona física**, aquí va su **cédula** (11 dígitos); el sistema la acepta como RNC.
2. «Razón social» (obligatoria), «Nombre comercial», «Dirección fiscal» (obligatoria), «Provincia», «Municipio», «Actividad económica», «Correo», «Teléfono».
3. **«Ambiente DGII»**:
   - «Pruebas (TesteCF)»: pre-certificación. Valor por defecto.
   - «Certificación (CerteCF)»: durante las pruebas formales de la DGII.
   - «Producción (eCF)»: emisor autorizado. En producción **no se puede emitir sin certificado**.
4. Casillas:
   - «Exigir un turno abierto para vender desde una caja»: la caja y la facturación con caja no emiten sin turno abierto (la facturación «Sin caja» no se afecta).
   - «Enviar cada comprobante firmado a la DGII automáticamente» (marcada por defecto): cada e-CF firmado entra a la cola de envío al emitirse.
   - «Exigir autenticación a quienes me envían comprobantes electrónicos»: tus proveedores deben autenticarse con semilla y certificado antes de enviarte e-CF. Actívala solo si registraste la URL de autenticación en la DGII.
5. Pulsa «Guardar datos».

### 2.2.1 Tipo de facturación: NCF en papel o e-CF

En **Configuración fiscal** → «Tipo de facturación» eliges con qué se numera lo que emites **desde ese momento**:

- «Comprobantes en papel (NCF serie B)»: facturas B01 (crédito fiscal) y B02 (consumo), notas B04 (y B03), compras B11 y gastos menores B13, con las secuencias que te autorizó la DGII en la Oficina Virtual. No llevan firma ni QR, no se envían a la DGII y se declaran en el 607. El ticket y la factura impresa dicen «NCF» y la fecha «Válido hasta» de la secuencia.
- «Facturación electrónica (e-CF)»: E31, E32, E34… firmados y enviados (lo que describen §2.3 y siguientes).

Puedes cambiar cuando quieras (pide confirmación). Lo ya emitido conserva su número. Una nota de crédito sigue la serie de la factura que modifica: sobre un e-CF siempre es E34; sobre un B02 es B04 si sigues en papel, o un E34 que lo referencia si ya pasaste a e-CF. Necesitas secuencias vigentes **de la serie que uses** (§2.4). La caja se entera del cambio al sincronizar y pide bloques de la serie nueva.

### 2.3 Certificado digital (.p12)

Aparece en **Configuración fiscal** cuando ya hay datos fiscales, en la sección «Certificado digital».

1. En «Archivo del certificado» elige el `.p12` o `.pfx`.
2. Escribe la «Contraseña del certificado».
3. Pulsa «Guardar certificado». Verás el titular, «Vigente hasta …» y la insignia «Listo para firmar» (o el problema, p. ej. vencido).
4. Para cambiarlo: el mismo formulario aparece como «Reemplazar certificado». Para quitarlo: «Quitar» (confirmación «Quitar el certificado»).

El archivo y la contraseña se guardan **cifrados** y no se pueden descargar. Sin certificado, los comprobantes se emiten sin firma ni QR (solo en Pruebas/Certificación) y se pueden firmar después.

### 2.4 Secuencias e-NCF

En **Configuración fiscal** → «Secuencias de comprobantes». Cada tipo de comprobante necesita un rango vigente de la serie con la que facturas (§2.2.1).

1. Pulsa «Nueva secuencia».
2. «Serie»: «Papel (NCF serie B)» o «Electrónica (e-NCF)» (por defecto, la que usas).
3. «Tipo de comprobante»: E31, E32, E33, E34, E41 o E43 (en papel se muestran como B01, B02, B03, B04, B11 y B13).
4. «Desde» / «Hasta»: el rango autorizado por la DGII (en papel, hasta 99,999,999).
5. «Vence»: fecha de vencimiento que dio la DGII.
6. «Aplica a»: «Toda la empresa» (lo normal) o una caja concreta.
7. Pulsa «Registrar secuencia».

Mínimo para operar: **E32** (consumo), **E31** (crédito fiscal), **E34** (notas de crédito); **E33** si harás notas de débito; **E41/E43** si registrarás compras a informales o gastos menores. La caja toma sus bloques del **final** de los rangos generales de E31, E32 y E34 (ver §4.6).

La tabla muestra «Tipo», «Rango», «Disponibles», «Vence» (con «Vencida») y «Aplica a» (con «Agotada» / «Inactiva»). Botones por fila: «Desactivar»/«Activar» y «Anular sobrantes» (ver §3.13; solo e-NCF: los NCF en papel sin usar se informan en el 608 desde la Oficina Virtual). Las secuencias no se borran ni se pueden solapar.

### 2.5 Sucursales y cajas

Panel → **Sucursales y cajas**.

1. «Nueva sucursal» → «Nombre», «Código» (ej. 001), «Dirección» → «Crear sucursal».
2. En la sucursal, «Nueva caja» → «Nombre» (ej. Caja 1), «Código» (ej. C01) → «Crear caja».

Necesitas al menos una sucursal para facturar y una caja para usar turnos o la caja Electron.

### 2.6 Productos y categorías

Panel → **Productos** (ver §3.6): primero «Categorías», luego «Nuevo producto». Si es restaurante, también «Modificadores».

### 2.7 Clientes

Panel → **Clientes** → «Nuevo cliente». Para crédito fiscal (E31) el cliente necesita RNC o cédula.

### 2.8 Equipo, invitaciones y PIN

Panel → **Equipo**:

1. «Invitar persona» → «Correo de la persona», «Rol» (Cajero o Administrador) → «Crear invitación». El enlace se copia solo («Enlace de invitación copiado»); si el navegador no deja copiar, se muestra para copiarlo a mano.
2. Envía el enlace por tu cuenta (**Pendiente:** el sistema no envía correos todavía).
3. La persona abre `/invitacion/<id>`, inicia sesión o crea su cuenta **con el mismo correo** y pulsa «Aceptar invitación».
4. Para la caja: en la fila de cada persona, «Definir» (o «Cambiar») el **PIN** de 4 a 6 dígitos («Guardar PIN»). Sin repetir el mismo dígito ni secuencias como 1234. Cada persona puede definir el suyo con «Mi PIN».

### 2.9 Lista de verificación antes de la primera venta

- [ ] Datos fiscales guardados y ambiente correcto.
- [ ] Certificado cargado («Listo para firmar»).
- [ ] Secuencias E31, E32 y E34 vigentes («Toda la empresa»).
- [ ] Sucursal y caja creadas.
- [ ] Productos con impuesto correcto.
- [ ] PIN definido para los cajeros (si usarán la caja).

---

## 3. El panel web, pantalla por pantalla

### 3.1 Resumen (`/panel`)

Estado general de la empresa.

- **Solo administradores**: tarjetas «Ventas de hoy · N comprobante(s)», «Ventas del mes», «ITBIS del mes», «Borradores sin emitir» (abre Facturas filtradas) y el gráfico «Ventas del mes por día».
- Para todos: «Productos activos», «Clientes», «Sucursales», «Cajas» (cada una lleva a su pantalla).
- Aviso de inventario: «N productos con stock bajo o agotado. Ver inventario».
- Si no hay sucursales: «Empieza creando tu primera sucursal y caja en Sucursales y cajas».

**Bloque «Envíos a la DGII»** (solo administradores; aparece solo si hay algo pendiente). Hasta 5 comprobantes por grupo, cada uno enlazado a su factura con el motivo:

| Grupo | Qué significa | Qué hacer |
|---|---|---|
| «Rechazados por la DGII: sustitúyelos por otro comprobante» | La DGII rechazó el e-CF. | Abrir la factura → «Sustituir con otro comprobante» (§3.2.7). |
| «No se pudieron enviar: revisa el motivo y reintenta» | Fallo definitivo (certificado no autorizado, XML rechazado en la recepción, configuración). | Corregir la causa → «Reintentar envío». |
| «Atrasados: la DGII exige enviarlos en 72 horas» | Lleva más de 48 h sin respuesta definitiva, o muchos intentos (DGII caída, sin red). | Revisar conexión y estado de la DGII; el sistema sigue intentando. |

### 3.2 Facturas (`/panel/facturas`)

Listado con «Buscar» (e-NCF, cliente o RNC/cédula), filtros «Tipo» y «Estado», y columnas Número, Tipo, Cliente, Fecha, Total, Estado.

Estados: «Borrador», «Emitida», «Firmada», «Enviada a la DGII», «Aceptada», «Aceptada condicional», «Rechazada».

#### 3.2.1 Crear y emitir una factura

1. «Nueva factura».
2. Encabezado:
   - «Tipo de comprobante»: E31 (Factura de crédito fiscal) o E32 (Factura de consumo). E33/E34 se crean desde una factura existente o, si la factura es de papel, eligiéndolas aquí (§3.2.4).
   - «Sucursal» y «Caja» («Sin caja» = back-office; con caja, el comprobante se ata al turno abierto de esa caja).
   - «Cliente»: buscador con autocompletado. En E31 solo muestra clientes con RNC o cédula («Buscar cliente con RNC o cédula…»).
   - «Moneda»: «Pesos (RD$)» o «Dólares (US$)» (con «Tasa de cambio»). **Pendiente:** los comprobantes en dólares no se firman ni se envían todavía.
   - En E32 sin cliente: «Nombre del comprador (opcional)», «Documento (obligatorio desde RD$250,000)» y «Número».
   - «Reemplaza un comprobante en papel (serie B) emitido durante una contingencia»: ver §5.4.
3. Detalle: busca en «Buscar producto por nombre, SKU o escanear código de barras…» (el lector de códigos funciona aquí) o pulsa «Agregar línea libre». Por línea: Descripción, Cant., Precio, Impuesto, Descuento (% o $) y «Precio con impuesto incluido». Todas las líneas deben usar la misma forma (todas con o todas sin ITBIS incluido): si las mezclas, aparece un aviso amarillo y la DGII no lo aceptaría.
4. Pagos: «Pagar el total en efectivo» llena un pago por el total; «Agregar pago» añade otro (pago mixto). Formas: Efectivo, Transferencia, Cheque, Tarjeta, Crédito, Otro. Abajo se ve «Pagado …» y si «faltan» o «sobran». Los pagos deben sumar el total para emitir.
5. Opcional: «Agregar propina legal (10 %)» y «Notas internas».
6. «Guardar borrador» (queda en estado Borrador) o «Guardar y emitir» (asigna el e-NCF, firma si hay certificado y encola el envío). Aviso: «Comprobante emitido: E32…».

Reglas que valida la emisión: E31 exige cliente con RNC o cédula y nombre; E32 desde RD$250,000 exige identificar al comprador; pagos completos; secuencia vigente; existencia suficiente si el inventario no permite negativos; turno abierto si se eligió una caja y la empresa lo exige.

#### 3.2.2 Venta a crédito (fecha límite de pago)

Si **todos** los pagos son «Crédito», aparece «Fecha límite de pago» (obligatoria; se propone a 30 días). La DGII la exige en ventas a crédito (`FechaLimitePago`). Se imprime en la factura.

#### 3.2.3 Borradores

En el detalle de un borrador: «Editar», «Emitir» y, abajo, «Eliminar borrador» (confirmación). Un comprobante emitido ya no se puede editar ni borrar (la base de datos lo impide).

#### 3.2.4 Nota de crédito y nota de débito

1. Abre la factura emitida → «Nota de crédito» (E34) o «Nota de débito» (E33).
2. «Motivo de la modificación»:
   - 1 · Anula el comprobante modificado (exige el total; repone inventario).
   - 2 · Corrige el texto del comprobante modificado (deja los precios en cero).
   - 3 · Corrige los montos del comprobante modificado.
3. Agrega líneas libres con el monto a acreditar o debitar → «Guardar y emitir».

El sistema no deja acreditar más de lo que queda por acreditar. Las notas no llevan pagos.

**Nota sobre una factura de papel** (anterior a la facturación electrónica o de serie B/A/P): «Nueva factura» → en «Tipo de comprobante» elige E34 o E33 → llena «NCF en papel que modifica» (p. ej. B0100000050), «Fecha de ese NCF» y «Cliente» → líneas → «Guardar y emitir». Aquí el sistema no puede controlar cuánto queda por acreditar: revísalo tú.

#### 3.2.5 Detalle, imprimir y guardar en PDF

El detalle reproduce la representación impresa de la DGII: emisor, «Fecha Emisión», e-NCF, «Fecha Vencimiento» (E31/E33), «NCF Modificado» y motivo (notas), comprador, tabla Cantidad/Descripción/Unidad de Medida/Precio/ITBIS («E» si es exento)/Valor, «Subtotal Gravado», ITBIS, propina, total, QR, «Código de Seguridad», «Fecha Firma» y leyendas.

Para imprimir o generar PDF: «Imprimir» → en el diálogo del navegador elige «Guardar como PDF». Los botones y paneles internos no salen impresos. La paginación «Página No. X de Y» funciona en Chrome/Edge 131+. **Pendiente:** logo y subtotales por página; envío por correo.

#### 3.2.6 Botones del detalle de un comprobante emitido

| Botón | Cuándo aparece | Qué hace |
|---|---|---|
| «Imprimir» | Siempre | Diálogo de impresión. |
| «Enviar a la DGII» | Admin; firmado y sin envío en curso | Lo pone en la cola de envío («Comprobante en cola para la DGII»). Útil si el envío automático está apagado. |
| «Reintentar envío» | Admin; envío en estado «Requiere revisión» | Lo vuelve a encolar. |
| «Consultar ahora» | Admin; envío «En cola» o «Enviado: esperando resultado» | Procesa y consulta en el momento sin esperar al trabajador. |
| «Firmar e-CF» | Admin; emitido sin firma y en pesos | Lo firma ahora con el certificado cargado. |
| «Sustituir con otro comprobante» | Estado «Rechazada» | Ver §3.2.7. |
| «Nota de crédito» / «Nota de débito» | Facturas E31/E32 | Ver §3.2.4. |

Recuadro «Envío a la DGII» (indica «resumen de factura de consumo (RFCE)» cuando aplica): estado («En cola para enviar», «Enviado: esperando resultado», «Requiere revisión» o el resultado de la DGII), TrackId, mensajes de la DGII, último error, intentos y próximo intento.

#### 3.2.7 Sustituir un comprobante rechazado

1. Abre la factura rechazada. El recuadro dice si «El e-NCF quedó gastado» o «no se gastó».
2. Pulsa «Sustituir con otro comprobante»: se crea un borrador con los mismos datos (nota «Sustituye el e-CF …») y se abre el editor.
3. Corrige lo que causó el rechazo y «Guardar y emitir». Sale con un **e-NCF nuevo** y **no vuelve a descontar inventario**.

Los reportes de ventas no cuentan los rechazados.

#### 3.2.8 Entrega al comprador electrónico

En E31, E33 y E34 con comprador identificado por RNC o cédula, al aceptarse en la DGII el sistema entrega el e-CF al servicio de recepción del comprador (según el directorio de la DGII) y guarda su acuse. Recuadro «Entrega al comprador (contribuyente electrónico)»: «Por entregar», «Recibido por el comprador», «El comprador no lo recibió» (con el motivo), «El comprador no es contribuyente electrónico» o «No se pudo entregar». En los tres últimos, los administradores ven «Reintentar entrega».

Si el cliente responde con una aprobación comercial, aparece «Respuesta comercial del cliente»: «Aprobó el comprobante» o «Rechazó el comprobante» con el motivo.

#### 3.2.9 Retenciones del cliente (607)

En facturas emitidas, los administradores ven «Retenciones del cliente (formato 607, en pesos)»: «ITBIS retenido», «Renta retenida», «Fecha de retención» → «Guardar». Se anotan después de emitir, cuando el cliente paga; el comprobante no cambia.

### 3.3 Turnos de caja (`/panel/turnos`)

Para abrir y cerrar turnos desde el panel (la caja Electron tiene los suyos, ver §4.3).

1. Elige la «Caja».
2. Sin turno: «Abrir turno» → «Fondo de caja (RD$)» → «Abrir turno».
3. Con turno abierto ves quién lo abrió, el fondo y los KPI en vivo (Comprobantes, Ventas netas, cobros por forma de pago). Botones «Informe X» y «Cerrar turno».
4. Cerrar: «Efectivo contado en la gaveta (RD$)» (incluido el fondo). El efectivo esperado **no se muestra** (conteo ciego). Si no cuadra se exige «Motivo de la diferencia»; si cuadra, «Notas del cierre (opcional)». Pulsa «Cerrar turno».
5. «Historial» con filtro Todos/Abiertos/Cerrados y enlace «Informe X» o «Informe Z». El informe es imprimible («Imprimir») con líneas de firma de Cajero y Supervisor.

El cajero solo ve sus turnos. Cerrar un turno puede hacerlo quien lo abrió o un administrador. Un turno cerrado no se puede modificar.

### 3.4 Reportes (`/panel/reportes`, solo administradores)

Tres pestañas: «Ventas», «Compras (606)», «Formatos DGII».

- **Ventas**: «Desde», «Hasta», «Agrupar por» (Día/Mes). KPI: Ventas netas, ITBIS, Subtotal sin ITBIS, Comprobantes; tablas «Por tipo de comprobante», «Por forma de pago», «ITBIS del período», «Más vendidos». «Exportar CSV». Las notas de crédito restan y los dólares se convierten con su tasa.
- **Compras (606)**: mismos filtros. KPI: Total comprado, ITBIS facturado (adelantado), Retenciones (ITBIS + ISR), Comprobantes; «Por tipo de compra», «Por tipo de gasto (606)», «Principales proveedores». «Exportar CSV».
- **Formatos DGII**: elige «Formato» (606 · Compras, 607 · Ventas, 608 · Comprobantes anulados) y «Período (mes)». Ves «Listo para enviar» o «N error(es) por corregir», la tabla de errores («Registro», «Qué corregir»), avisos, la vista previa y, en el 607, el «Resumen General de Facturas de Consumo» que se escribe en la Oficina Virtual. «Descargar archivo TXT» solo se activa sin errores.

Procedimiento completo de envío y de dónde sale cada dato: [FORMATOS-DGII.md](FORMATOS-DGII.md). **Pendiente:** validar los TXT con la Herramienta de Pre-validación de la DGII.

### 3.5 Restaurante (`/panel/restaurante`)

#### Salón

Mesas agrupadas por zona, con estado: «Libre · N puestos» o, si está ocupada, total, tiempo, comensales e insignias «N sin enviar», «N en preparación», «N listos». Se refresca sola.

- **Crear mesas** (admin): «Administrar mesas» → elige «Sucursal»; «Crear varias mesas» («Nombre base», «Cantidad», «Zona (opcional)», «Puestos» → «Crear») o «Agregar una mesa» («Nombre», «Zona», «Puestos» → «Agregar»). Casilla «Activa» por mesa (no se desactiva con comanda abierta).
- **Abrir una mesa**: toca una mesa libre → «Comensales (opcional)» → «Abrir mesa». Una mesa ocupada abre su comanda.

#### Comanda (`/panel/restaurante/comanda/<id>`)

1. Busca en «Buscar producto…» (filtro de categoría). Los productos con «Opciones» abren un diálogo con los grupos de modificadores (obligatorios u opcionales) y el precio en vivo, y «Nota (opcional)»; el botón dice «Elige …» hasta completar lo obligatorio y luego «Agregar». Los «Combo» se agregan con sus partes.
2. En cada línea sin enviar: «−», «+», «Nota», curso (1 · Entrada, 2 · Plato fuerte, 3 · Postre, 4, 5) y «Quitar». Lo ya enviado solo se puede «Anular» (pide motivo).
3. «Enviar a cocina (N)» manda todo lo pendiente; si hay varios cursos aparecen «Solo entrada», «Solo plato fuerte», etc. Lo que no se prepara queda listo directamente.
4. Totales: Subtotal, ITBIS, Total, «Propina legal (10 %)» y «Total con propina».
5. Otras acciones: «Salón», «Cambiar de mesa» (elige «Mesa de destino» libre → «Cambiar»), «Cancelar comanda» (pide motivo; si hay productos en cocina, solo un administrador).

#### Cobro

1. «Cobrar» → en «Qué se cobra» marca productos y cantidades (para **dividir la cuenta**, cobra una parte y luego el resto).
2. «Comprobante»: «Consumo (E32)» o «Crédito fiscal (E31)» (este exige cliente con RNC o cédula).
3. «Propina legal (10 %)» opcional.
4. Pagos; «Dividir el pago» para pago mixto. Debe cuadrar.
5. «Cobrar». Resultado: «Cobro registrado: E32… por …», «Ver factura» y «Volver al salón» (si la mesa quedó libre) o «Seguir en la mesa».

Si los pagos no cuadran no se cobra nada ni se gasta e-NCF.

#### Cocina y bar (`/panel/restaurante/cocina`)

Pestañas «Cocina» y «Bar» con lo enviado, del más antiguo al más reciente (opciones y notas incluidas). Botón «Listo» por producto. «Volver al salón».

**Pendiente:** impresión de comanda y pre-cuenta, unir/dividir mesas, reservas, PWA de meseros y restaurante en la caja Electron.

### 3.6 Productos (`/panel/productos`)

Búsqueda («Nombre, SKU o código de barras»), filtro de «Categoría», «Mostrar inactivos». Los administradores ven el último costo («costo RD$…») y los botones «Categorías», «Modificadores», «Nuevo producto», y por fila «Editar» y «Desactivar»/«Activar» (los productos no se borran).

**Ficha del producto** («Nuevo producto» / «Editar producto»):

- «Nombre», «Precio (RD$)», «Impuesto» (ITBIS 18 %, 16 %, 0 %, exento), «El precio ya incluye el impuesto».
- «Código de barras», «SKU», «Categoría», «Unidad» (UND, LB, KG, HORA…), «Se vende por peso o fracciones (acepta decimales)».
- «Controlar inventario (se descuenta al emitir una factura)» y «Existencia mínima».
- Sección «Restaurante»: «Estación de preparación» (No se prepara / Cocina / Bar), «Curso», «Modificadores» (grupos a los que aplica) y «Combo» («Agregar componente…» con cantidades; con componentes el producto es un combo).
- «Descripción» → «Guardar».

> Las cantidades del e-CF admiten 2 decimales: una línea con 3 decimales (1.250 kg) se rechaza al emitir.

**Categorías**: «Nueva categoría» → «Agregar»; por fila «Renombrar» y «Eliminar» (sus productos quedan sin categoría).

**Modificadores**: «Nuevo grupo» → «Nombre del grupo», «Mínimo a elegir» (0 = opcional; 1 = obligatorio), «Máximo a elegir», «Grupo activo», «Opciones» (nombre y recargo; «Agregar opción») → «Guardar». El recargo se suma al precio con el mismo impuesto del producto. Luego se asigna el grupo en la ficha del producto.

### 3.7 Inventario (`/panel/inventario`)

Pestañas «Existencias» y «Movimientos», filtro «Sucursal» («Todas (suma)»).

- **Existencias**: «Buscar», «Solo stock bajo o agotado»; estados «Disponible», «Stock bajo», «Agotado».
- **Entrada** (admin): «Entrada» → «Sucursal», «Cantidad», «Costo unitario (RD$)» (opcional), «Motivo o referencia (opcional)» → «Registrar».
- **Ajuste** (admin): «Ajustar» → «Tipo de ajuste» («Sumar o restar» o «Fijar la existencia contada»), cantidad, «Motivo del ajuste» (obligatorio) → «Registrar».
- **Movimientos**: libro con Fecha, Producto, Tipo (Entrada, Venta, Reingreso, Ajuste), Cantidad, Saldo, Detalle; filtro «Tipo».
- Interruptor (admin): «Permitir emitir facturas aunque falte existencia (el saldo queda en negativo)». Sin él, no se emite si falta existencia (las ventas de la caja sin conexión sí pueden dejar saldo negativo, porque ya ocurrieron).

Solo se controlan los productos con «Controlar inventario». **Pendiente:** transferencias entre sucursales, costo promedio y existencias en la caja.

### 3.8 Compras (`/panel/compras`, solo administradores)

Listado con «Buscar» (NCF, proveedor, RNC/cédula), «Tipo» y «Estado» (Borrador/Registrada).

**Nueva compra**:

1. «Tipo de compra»:
   - «Factura de proveedor»: el proveedor te dio su factura con NCF.
   - «Comprobante de compras (E41)»: compra a informales; lo emites tú (e-NCF propio).
   - «Gasto menor (E43)»: taxi, parqueo…; lo emites tú.
2. «Sucursal (entra el inventario aquí)», «Fecha del comprobante», «Proveedor» (opcional en gastos), «NCF de la factura» (solo factura de proveedor), «Tipo de gasto (606)», «Forma de pago», «Moneda».
3. Detalle por producto o «Agregar línea libre» (Costo unitario, «El costo ya incluye el impuesto», impuesto, descuento).
4. Retenciones (cuando aplica): «ITBIS retenido», «ISR retenido», «Tipo de retención en ISR».
5. «Fecha de pago» (para el 606) y «Notas internas».
6. «Guardar borrador» o «Guardar y registrar». Al registrar, la mercancía entra al inventario y se actualiza el último costo.

En el detalle de una compra: «Editar» y «Registrar» (borrador), «Ver inventario», «Eliminar borrador», y la sección **«Datos para el formato 606»** («Fecha de pago», «Tipo de retención en ISR», «ITBIS llevado al costo», «ITBIS por proporcionalidad» → «Guardar»), que se completa incluso con la compra ya registrada.

**E41 y E43 son comprobantes electrónicos que emites tú**: al registrarlos, el sistema les asigna el e-NCF, los firma con tu certificado y, con envío automático, los manda a la DGII por la misma cola que las facturas. El detalle de la compra muestra la sección «Comprobante electrónico» (código de seguridad y estado en la DGII); los problemas aparecen también en el Resumen → «Envíos a la DGII». El E41 exige proveedor con cédula o RNC y nombre; sus retenciones se reparten por línea; con ISR retenido las líneas se declaran servicios. En dólares todavía no se firman.

**Pendiente:** notas de crédito de proveedores, cuentas por pagar.

### 3.9 e-CF recibidos (`/panel/recibidos`, solo administradores)

Comprobantes que tus proveedores envían a tu servicio de recepción. Cada uno se confirma solo con un **acuse de recibo**; tú decides la **respuesta comercial**.

Listado con «Buscar» y filtro «Respuesta» (Por responder, Aprobados, Rechazados). Estados: «Recibido» (consumo, no lleva aprobación), «Por responder», «Entregando respuesta», «Respuesta sin entregar», «Aprobado», «Rechazado»; marca «Firma inválida».

Desplegable **«Dónde reciben tus servicios»**: las URL que se registran en la DGII (recepción, aprobación comercial y autenticación). Necesitas el certificado cargado para firmar los acuses.

**Aprobar o rechazar**:

1. Abre el comprobante (diálogo con emisor, tipo, fechas, total, ITBIS y «Firma digital»).
2. «Aprobar», o «Rechazar» → «Motivo del rechazo» → «Rechazar comprobante». Con firma inválida solo se puede rechazar.
3. La respuesta (ACECF) se firma y se entrega **al emisor** y **a la DGII**; el diálogo muestra cada entrega y, si falló, «Reintentar entrega».

**Registrar como compra** (tipos 31, 32, 44 y 45):

1. En el mismo diálogo, sección «Compra»: «Sucursal a la que entra la mercancía».
2. Revisa el plan: «Proveedor: … Se creará / Ya existe», cada línea con su producto reconocido («→ producto») o «sin producto (gasto)», y los avisos.
3. «Crear borrador y revisar» o «Registrar compra». Luego «Ver la compra».

Las líneas se reconocen por código (SKU o código de barras) o por nombre exacto. Un e-CF se registra una sola vez.

### 3.10 Proveedores (`/panel/proveedores`, solo administradores)

«Nuevo proveedor» → «Nombre o razón social», «Tipo de documento» (Sin documento, RNC, CEDULA, PASAPORTE), «Número», «Correo», «Teléfono», «Dirección» → «Guardar». Con RNC o cédula, al salir del campo «Número» se consulta el padrón de la DGII (§7.1): completa el nombre si está vacío y avisa si el contribuyente no existe o no está activo. Búsqueda, «Mostrar inactivos», «Editar», «Desactivar»/«Activar».

### 3.11 Clientes (`/panel/clientes`)

«Nuevo cliente» (también para cajeros) → «Nombre o razón social», «Tipo de documento» («Sin documento (consumidor final)», RNC, CEDULA, PASAPORTE), «Número», «Correo», «Teléfono», «Dirección» → «Guardar». «Editar» para todos; «Desactivar»/«Activar» solo administradores.

Con RNC o cédula, al salir del campo «Número» se consulta el padrón de la DGII (§7.1): completa el nombre si está vacío y avisa si no existe o no está activo.

**Pendiente:** ficha rápida de cliente dentro del editor de facturas.

### 3.12 Sucursales y cajas (`/panel/sucursales`)

Ver §2.5. Además: «Desactivar»/«Activar» sucursales y cajas. La caja Electron solo ofrece cajas activas.

### 3.13 Configuración fiscal (`/panel/fiscal`)

Contiene, en orden: «Datos de la empresa» (§2.2), «Certificado digital» (§2.3), «Secuencias de e-NCF» (§2.4) y «Anulaciones de e-NCF».

**Anular sobrantes (ANECF)** — para informar a la DGII números autorizados que no se usarán (secuencia vencida o sobrante):

1. En la fila de la secuencia, «Anular sobrantes» (no aparece en bloques de cajas sin conexión).
2. «Desde» / «Hasta»: solo se puede anular el **inicio o el final** de lo que queda sin usar.
3. «Anular en la DGII». Si la DGII anula: «Se anularon N e-NCF» y la secuencia se acorta o agota. Si no: queda exactamente como estaba, con el motivo.
4. Historial «Anulaciones de e-NCF»: «Anulados», «No se anularon» o «En curso». Una que quedó «En curso» (proceso caído) se puede «Cancelar» pasados 2 minutos; antes de reintentar, verifica en la Oficina Virtual.

El servicio de anulación **no existe en CerteCF**. Nada de esto se ha probado aún contra la DGII.

### 3.14 Usuarios y roles (`/panel/equipo`)

- «Usuarios»: persona, acceso (con «+N −M excepciones» si tiene), «PIN de caja» y «Editar» / «Quitar».
- «Editar» un usuario: nombre, contraseña, **Rol** y **Excepciones** → «Ajustar permisos» muestra, por módulo, lo que puede hacer. Marca lo que quieras darle además de su rol (queda como «Extra») o desmarca lo que no debe hacer (queda como «Quitado»). «Quitar excepciones» lo deja igual que su rol. A un administrador no se le ponen excepciones.
- «Roles»: «Administrador» (fijo, todos los permisos) y los roles de trabajo con sus permisos por módulo y cuántos usuarios lo tienen. «Nuevo rol» / «Editar»: casillas por permiso y una por módulo para marcarlo entero. Un rol asignado no se puede borrar.
- Quien administra usuarios sin ser administrador no puede dar permisos que él mismo no tiene.

Ver §2.8.

---

### 3.15 API de emisión (`/panel/api`, solo administradores)

Otro producto: para clientes que **ya tienen su propio sistema** (un ERP, una tienda en línea) y solo quieren emitir e-CF. Su sistema manda los campos del comprobante por la API y la plataforma arma el XML, lo firma con el certificado de la empresa, lo envía a la DGII y avisa la respuesta. La guía para su programador es [API-ECF.md](API-ECF.md).

1. La empresa necesita, como siempre, datos fiscales, certificado y (si la API asignará los números) secuencias.
2. «Nueva llave» → nombre (p. ej. «ERP de la tienda») → «Crear llave». La llave se muestra **una sola vez** («Copiar»): entrégasela al programador por un medio seguro. «Revocar» la desactiva al instante.
3. «Webhook (avisos de la DGII)»: la dirección https del sistema del cliente → «Guardar webhook». Se genera un **secreto** con el que se firma cada aviso; «Renovar secreto» lo cambia (avísale al programador).
4. «Emitido por la API»: lo que el sistema del cliente emitió, con su estado en la DGII. Los problemas aparecen también en el Resumen → «Envíos a la DGII».

La API no se puede usar para emitir a nombre de otro RNC: solo el de la empresa dueña de la llave.

## 4. La caja (punto de venta Electron)

### 4.1 Configurar una caja nueva

Requisitos en el panel: empresa con datos fiscales, una caja activa y secuencias generales E31/E32/E34.

1. Abre la caja. Pantalla «Configurar la caja».
2. «Dirección del servidor» (la URL de la API, p. ej. `http://localhost:3001` en local), «Correo», «Contraseña» → «Conectar». Usa una cuenta de **administrador**: así la caja baja también el certificado para firmar sin internet.
3. Si la cuenta tiene varias empresas: «¿Qué empresa?».
4. «¿Qué caja es esta?» → «Configurar esta caja». Descarga el catálogo y reserva números («Descargando el catálogo y reservando números de comprobante…»).

### 4.2 PIN y bloqueo

Si alguna persona tiene PIN (Equipo), la caja arranca bloqueada: el cajero toca su nombre y escribe el PIN en el teclado de la pantalla o físico («OK»). Se verifica **sin internet**. Cinco fallos seguidos bloquean 30 s a esa persona. Se bloquea sola tras 5 minutos sin uso; «Bloquear» la bloquea a mano. Sin ningún PIN configurado no pide nada.

### 4.3 Barra superior

Insignias: «En línea» / «Sin conexión» / «Sin sesión», «Turno abierto HH:MM» / «Sin turno», «Firma local» / «Sin firma local», «Actualización N %», «N por subir», «Turno sin subir», «N rechazadas», y los números que quedan «E32: N» y «E31: N» (en rojo si quedan menos de 20).

Botones: «Actualizar a vX» (cuando hay versión lista), «Iniciar sesión» (si la sesión expiró), «Abrir turno» o «Informe X» + «Cerrar turno», «Devolución», «Sincronizar», «Ventas», «Gaveta» (con térmica configurada), «Impresora», «Abrir al encender: sí/no», «Bloquear».

### 4.4 Turnos en la caja

- «Abrir turno» → «Fondo de la gaveta (RD$)» → «Abrir turno».
- «Informe X» muestra el turno en vivo (imprimible).
- «Cerrar turno» → «Efectivo contado en la gaveta (RD$)» (conteo ciego) → si hay diferencia, «Motivo de la diferencia»; si no, «Observaciones (opcional)» → «Cerrar turno». Sale el «Informe Z» para imprimir.
- Si la empresa exige turno, «Cobrar» queda desactivado con «Abre un turno para poder vender.».

Los turnos se suben a la nube en orden (apertura → ventas → cierre) y aparecen en el panel en Turnos de caja.

### 4.5 Vender

1. Escanea el código de barras (Enter) o busca en «Buscar producto o escanear código de barras…» y toca el producto. Filtro de categoría.
2. En «Venta actual» ajusta cantidades («−», «+» o escribe la cantidad). «Vaciar» limpia la venta.
3. Tipo: «Consumo» o «Crédito fiscal» (este exige «Elegir cliente con RNC o cédula…»). Cliente opcional en consumo; «Consumidor final» lo quita.
4. «Propina legal (10 %)» opcional.
5. «Cobrar RD$…» → forma de pago (Efectivo, Tarjeta, Transferencia, Cheque, Otro). Con un solo pago en efectivo, «Efectivo recibido (para el cambio)» muestra «Cambio». **Cobro mixto**: «Dividir el pago» y reparte montos hasta que no digan «Faltan/Sobran».
6. «Confirmar cobro» → «Venta registrada» con el ticket, «Imprimir/Reimprimir» y «Nueva venta».

La caja **no ofrece venta a crédito** (no tiene la forma de pago «Crédito»); esas ventas se hacen en el panel.

**«Ventas»** muestra las ventas de esta caja (e-NCF, fecha, total, estado «Por subir», «Sincronizada» o «Rechazada» con el motivo) con «Ver», «Devolver» y, en las rechazadas, «Reintentar».

### 4.6 Venta sin internet y sincronización

- La caja tiene **bloques propios de e-NCF** (por defecto 200 números de E32, E31 y E34) cortados del final de los rangos generales; pide otro bloque cuando quedan menos de 40. La nube y la caja nunca usan el mismo número.
- Sin conexión la venta se registra local con su e-NCF. Si la caja tiene el certificado («Firma local»), firma en el momento y el ticket sale con QR y código de seguridad. Si no, sale sin QR y la nube la firma al subirla.
- El ticket de una venta pendiente lleva la **leyenda de contingencia**: «e-CF emitido en modalidad de Contingencia, el cual podrá ser consultado para su validez fiscal, a partir de las setenta y dos (72) horas.» y, solo en pantalla, «Pendiente de subir a la nube (se envía sola al haber conexión).». El panel muestra la misma leyenda en esos comprobantes.
- La caja sincroniza sola cada minuto (o con «Sincronizar»): baja catálogo y clientes, sube ventas, notas y turnos en orden. Una venta que la nube rechaza queda «Rechazada» con su motivo y no frena las demás.
- Al subirse, la venta se emite en la nube con el e-NCF y la fecha de la caja y entra a la cola de la DGII. **Plazo legal: 72 horas** para enviarla; el Resumen del panel avisa desde las 48 h.
- Con conexión, la caja sube la venta antes de imprimir (espera hasta 4 s) para que el ticket salga con lo que firmó la nube.

### 4.7 Devoluciones

1. «Devolución» (o «Devolver» desde «Ventas») → «Buscar por e-NCF…» y elige la venta (solo ventas de esta caja).
2. Indica cuánto devolver de cada producto (columnas Vendido, Ya devuelto, Devolver).
3. «¿Cómo se le devuelve el dinero?».
4. Devolución total: «Se anula la venta completa: el inventario se repone automáticamente.» (código 1). Parcial: casilla «La mercancía vuelve al inventario» (código 3).
5. «Devolver RD$…». Se emite una nota de crédito E34 de su bloque, también sin internet. El efectivo devuelto baja el efectivo esperado del turno.

### 4.8 Impresora térmica y gaveta

«Impresora» → «Tipo de conexión»:

- «Sin impresora térmica (usar la del sistema)»: diálogo de impresión normal.
- «Impresora instalada en Windows»: elige la «Impresora».
- «Impresora de red (IP)»: «Dirección IP» y «Puerto» (normalmente 9100).

Luego «Papel» (80 mm / 58 mm), «Tildes y ñ» (CP858 recomendado; CP850 o CP437 si salen mal), «Imprimir el ticket al terminar cada venta o devolución», «Abrir la gaveta cuando hay efectivo». Prueba con «Imprimir prueba» y «Abrir gaveta», y «Guardar».

Si una impresión falla, la venta no se frena: aparece «No se pudo imprimir el ticket: …» con «Reintentar». Las reimpresiones no abren la gaveta. **No probado con una térmica física** (ver [PLAN.md §0.7](PLAN.md)).

### 4.9 Sesión perdida

Si la sesión con la nube expira, la caja sigue vendiendo. Aparece «Iniciar sesión» (o el diálogo al sincronizar): «Tus ventas y datos están a salvo en esta caja. Inicia sesión para sincronizarlos.»

### 4.10 Instalador y actualizaciones

Resumen de [CAJA-INSTALADOR.md](CAJA-INSTALADOR.md):

- Generar: `pnpm --filter @facturacion/pos dist` (sin firma) o `dist:signed`. Sale `apps/pos/dist/Caja-Facturacion-Setup-X.Y.Z.exe` (~110 MB), su `.blockmap` y `latest.yml`.
- Instalar: ejecutar el `.exe` (por usuario, sin administrador). Sin firma de código, Windows avisa: «Más información → Ejecutar de todas formas».
- Publicar: subir `version` en `apps/pos/package.json`, generar, copiar `.exe` y `.blockmap` a `POS_RELEASES_DIR` del servidor y **al final** `latest.yml`. No borrar versiones anteriores.
- Las cajas buscan versión 30 s después de abrir y cada 4 h, descargan en segundo plano y **nunca se reinician solas**: «Actualizar a vX» o se instala al cerrar.
- Los datos (`pos.sqlite` en `%APPDATA%`) sobreviven a actualizar y desinstalar.

**Pendiente:** certificado de firma de código real; probar el instalador en una PC limpia; restaurante e inventario en la caja.

---

## 5. Facturación electrónica de punta a punta

### 5.1 Qué pasa al emitir

En una sola transacción:

1. Se validan datos fiscales, reglas del comprador, pagos, turno, inventario y secuencia.
2. Se asigna el **e-NCF** de forma atómica (`E` + tipo + 10 dígitos). Si algo falla, no se gasta número.
3. Si hay certificado: se arma el **XML** del e-CF, se **firma** (XMLDSig), se obtiene el **código de seguridad** (6 primeros caracteres de la firma) y la **URL del QR** (consulta de timbre de la DGII). Si el XML no se puede armar, la emisión se cancela con el motivo.
4. El comprobante queda congelado (la base de datos impide modificarlo).
5. Si «Enviar … automáticamente» está activo, entra a la **cola de envío**.

### 5.2 La cola de envío

El trabajador de la API (cada 5 s; se apaga con `FISCAL_WORKER=false`) toma los pendientes:

- **e-CF completo** (E31, E33, E34 y E32 desde RD$250,000): se autentica (semilla → token), envía el XML, guarda el **TrackId** y consulta el resultado con pausas crecientes.
- **E32 menor a RD$250,000**: se envía el **resumen RFCE** (con el código de seguridad del e-CF); la DGII responde en el mismo envío. El e-CF completo se conserva.
- Fallo temporal (sin red, 5xx, límite de uso): reintenta de 30 s a 1 h. Con la DGII caída, la empresa entera espera y reintenta cada hora sin marcar fallido; sale como «atrasado» en el Resumen.
- Antes de reenviar tras un corte, **consulta si la DGII ya lo recibió** (no se reenvía el mismo e-NCF a ciegas).
- Error de configuración (certificado no autorizado, URL mala): pausa la cola **de esa empresa** y avisa.
- Fallo definitivo: «Requiere revisión» con el motivo → «Reintentar envío».

Estados del comprobante: Emitida/Firmada → «Enviada a la DGII» → «Aceptada», «Aceptada condicional» o «Rechazada».

### 5.3 Si la DGII rechaza

1. El Resumen lo lista en «Rechazados por la DGII».
2. Abre la factura y lee los mensajes de la DGII en «Envío a la DGII».
3. «Sustituir con otro comprobante», corrige y emite (e-NCF nuevo). El rechazado queda con «Documento no válido para fines fiscales: la DGII lo rechazó.»
4. Si el e-NCF «quedó gastado» y no se usará, no hace falta anularlo (ya está consumido); los sobrantes de una secuencia se anulan con ANECF (§3.13).

### 5.4 Si la DGII está caída o no hay internet

- **Panel/nube**: la cola espera y reintenta sola; nada que hacer salvo vigilar «Atrasados» en el Resumen.
- **Caja sin internet**: sigue vendiendo con su bloque y leyenda de contingencia (§4.6). Al volver la conexión, sube todo en orden.
- **Plazo**: 72 horas para enviar lo emitido en contingencia.
- **Imposibilidad técnica** (el sistema no puede emitir): declara la entrada en contingencia en la Oficina Virtual de la DGII, entrega facturas en papel **serie B** (B01 crédito fiscal, B02 consumo; máximo 15 días) y declara la salida. Después, en un plazo de **30 días**, emite por cada una el e-CF que la reemplaza: «Nueva factura» → E31 (para un B01) o E32 (para un B02) → marca «Reemplaza un comprobante en papel (serie B) emitido durante una contingencia» → «NCF en papel» y «Fecha del comprobante en papel» → mismas líneas y pagos → «Guardar y emitir». Va con el código de modificación 4 y se envía **solo a la DGII** (no se entrega al comprador). El registro de entrada/salida se hace en la Oficina Virtual; el sistema no lo lleva.

### 5.5 Entrega al comprador electrónico

Automática tras la aceptación, para E31/E33/E34 con comprador identificado (§3.2.8). Se busca al comprador en el directorio de la DGII, se le envía el e-CF y se guarda su acuse (ARECF). Reintentos automáticos (hasta 20) y «Reintentar entrega» manual.

### 5.6 Lo que te envían a ti (receptor electrónico)

Servicios públicos de la API (una sola URL para todas las empresas; se enruta por el RNC del comprador):

| Servicio | Ruta |
|---|---|
| Recepción de e-CF | `POST /fe/recepcion/api/ecf` |
| Aprobación comercial | `POST /fe/aprobacioncomercial/api/ecf` |
| Autenticación (opcional) | `GET /fe/autenticacion/api/semilla` · `POST /fe/autenticacion/api/validacioncertificado` |

- Al recibir un e-CF se responde en el mismo pedido con el **acuse de recibo** firmado (requiere certificado) y se guarda en «e-CF recibidos».
- La aprobación o rechazo comercial la das tú en el panel (§3.9).
- Las aprobaciones que **tus clientes** hacen sobre tus facturas llegan por `aprobacioncomercial` y se muestran en la factura («Respuesta comercial del cliente»).
- Protección: tamaño máximo, tipo de contenido, límite de uso por dirección y por empresa, rechazo de XML con `DOCTYPE`. Ver [PLAN.md §0.7](PLAN.md).

---

## 6. Certificación de un cliente nuevo ante la DGII

### 6.1 Modelo de negocio

Cada cliente se certifica **con su propio RNC como emisor electrónico**, declarando que usa **software de proveedor externo** (esta plataforma). Firma con **su propio certificado digital**, que sube a la plataforma en Configuración fiscal. Tú operas la plataforma; el cliente es el emisor ante la DGII.

> En [PLAN-ECF.md §8](PLAN-ECF.md) sigue anotada como decisión abierta la alternativa de que tú te certifiques como **Proveedor de Servicios de FE**, en cuyo caso tus clientes solo harían la simulación.

### 6.2 Trámites del cliente (no son código)

Llevan semanas; conviene arrancarlos de inmediato (detalle en [PLAN-ECF.md §2](PLAN-ECF.md)):

1. Requisitos de fondo: RNC activo, clave de la Oficina Virtual (OFV), Alta NCF y obligaciones al día.
2. **Usuario Administrador de e-CF** en el RNC (OFV → Solicitudes → Actualización al RNC). Antes de pedir ser emisor.
3. **Certificado digital para Procedimiento Tributario** a nombre de esa persona (Viafirma, Digifirma o Novofirma). Es el `.p12` que se sube.
4. Delegar los roles **«Firmante»** y **«Aprobador Comercial»**.
5. **Formulario FI-GDF-016** (Solicitud para ser Emisor Electrónico). Al aprobarse llega el acceso al portal de certificación y a TesteCF.
6. Descargar **App Firma Digital** (Windows) para firmar la postulación y la declaración jurada.

### 6.3 Preparar la empresa en la plataforma

1. Registrar la empresa (o invitar al cliente como propietario de una empresa que tú creas).
2. Configuración fiscal: datos con su RNC (o cédula), certificado `.p12`, ambiente «Pruebas (TesteCF)».
3. Secuencias de prueba que da la DGII en el portal (en TesteCF suelen ser del 1 al 10,000,000 por tipo; confírmalo).
4. Sucursal, caja, productos y clientes de prueba.

### 6.4 Ensayo en TesteCF

- Con el script (sin pasar por la app): `pnpm --filter @facturacion/ecf testecf --probe`, luego `--dry-run` y la corrida real. Guía completa: [PRUEBA-TESTECF.md](PRUEBA-TESTECF.md).
- Desde la aplicación: emitir E31, E32 (< y ≥ RD$250,000) y E34 con el ambiente en Pruebas, y revisar el recuadro «Envío a la DGII» de cada uno.
- Anota las respuestas a las dudas abiertas de [PLAN-ECF.md §7 E2](PLAN-ECF.md).

### 6.5 Modo certificación (set de pruebas), por ahora vía API

Las pruebas de datos de la DGII traen un Excel con e-CF cuyos números y datos son del set, no del sistema. Para eso existe el **modo certificación**: arma el XML campo por campo en el orden del XSD de su tipo (los 10 tipos de e-CF, RFCE, ANECF, ARECF, ACECF), lo firma con el certificado de la empresa activa y opcionalmente lo envía al ambiente configurado. **No guarda nada** en el sistema. Solo propietario/administrador.

| Ruta | Cuerpo | Respuesta |
|---|---|---|
| `POST /v1/certification/ecf` | `{ "fields": { …campos con los nombres de la DGII… }, "send": false }` | `{ data: { type, encf, kind: "ECF" \| "RFCE", environment, securityCode, signedAt, xml, summaryXml, dgii } }`. Con `send: true`, `dgii` trae el `trackId` (e-CF) o la respuesta del RFCE. Un E32 menor a RD$250,000 se envía como **RFCE**. |
| `GET /v1/certification/result/:trackId` | — | Resultado de la DGII para ese TrackId. |
| `POST /v1/certification/approval` | `{ "fields": { …ACECF… }, "send": false }` | `{ data: { encf, xml, dgii } }`: aprobación/rechazo comercial del set. |

- `fields` va **anidado como el XML** (con o sin el elemento raíz): `Encabezado` → `IdDoc`, `Emisor`, `Comprador`, `Totales`…, `DetallesItems`, etc. Las listas van como arreglos. Ejemplo real: `packages/ecf/src/fixtures/set-prueba-e47.json`.
- Si algo no cuadra con el XSD responde **422** con `issues`: la lista completa de lo que falta, sobra o se repite.
- Errores de la DGII: 503 si es temporal, 422 si rechaza la solicitud (`"DGII: …"`).

**Cómo llamarlo hoy** (no hay pantalla):

*Opción A — consola del navegador* (la más simple en local). Inicia sesión en el panel como administrador de la empresa, abre las herramientas de desarrollo en una pestaña de `http://localhost:3000` y ejecuta:

```js
const fields = { /* pega aquí el JSON de la fila del set */ };
const r = await fetch("http://localhost:3001/v1/certification/ecf", {
  method: "POST",
  credentials: "include",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ fields, send: false }), // primero sin enviar; luego send: true
});
console.log(r.status, await r.json());
```

Luego `fetch("http://localhost:3001/v1/certification/result/<trackId>", { credentials: "include" })` para el resultado.

*Opción B — `curl` con cookie*: inicia sesión con `POST /api/auth/sign-in/email` (`{"email","password"}`, cabecera `Origin: http://localhost:3000`, guardando la cookie con `-c`), asegúrate de que la sesión tenga empresa activa (`POST /api/auth/organization/set-active` con `{"organizationId"}` si no la tiene; `GET /v1/me` lo muestra) y llama a las rutas con `-b` y la misma cabecera `Origin`.

Recomendaciones: prueba cada fila con `send: false` hasta que no haya `issues`; recién entonces `send: true`. En la certificación **un rechazo reinicia el set completo**.

**Pendiente:** leer el Excel real de la DGII y una pantalla para cargarlo y ver el resultado fila por fila.

### 6.6 Servicios accesibles desde internet: túnel

La DGII llama a las URL de recepción, aprobación y autenticación durante las pruebas de comunicación. Como no se despliega hasta terminar el producto, se usa un **túnel HTTPS** (Cloudflare Tunnel) que solo expone `/fe/`. Pasos, configuración y comprobación: [TUNEL-CERTIFICACION.md](TUNEL-CERTIFICACION.md). Puntos clave: dominio estable, `TRUST_PROXY="true"`, `FISCAL_WORKER="true"`.

### 6.7 Etapas de la certificación en el portal DGII

Postulación (nombre/versión del software + 3 URL, firmada con App Firma Digital) → **pruebas de datos** (Excel e-CF + Excel aprobaciones, vía modo certificación) → **simulación** (facturas reales desde la app, RFCE + XML completo de E32 < 250 mil, PDF de cada representación impresa con «Imprimir → Guardar como PDF») → URL de prueba → **comunicación** (recibir e-CF y aprobaciones de la DGII) → URL de producción → **declaración jurada** → verificación → autorizado. Al autorizarse: ambiente «Producción (eCF)» y secuencias reales.

---

## 7. Administración y problemas frecuentes

### 7.1 Tareas de administración

| Tarea | Dónde |
|---|---|
| Alta de una empresa cliente | `/registro` (§2.1) y luego §2. |
| Dar acceso a alguien | Equipo → «Invitar persona» (§2.8). |
| Cambiar rol o quitar acceso | Equipo → selector de rol / «Quitar». |
| Renovar el certificado | Configuración fiscal → «Reemplazar certificado». Las cajas lo bajan en su próxima sincronización con sesión de administrador. |
| Nuevas secuencias | Configuración fiscal → «Nueva secuencia». Vigilar «Disponibles» y «Vence». |
| Anular números sobrantes | Configuración fiscal → «Anular sobrantes». |
| Formatos 606/607/608 del mes | Reportes → Formatos DGII ([FORMATOS-DGII.md](FORMATOS-DGII.md)). |
| Revisar envíos a la DGII | Resumen → «Envíos a la DGII». |
| Publicar versión de la caja | [CAJA-INSTALADOR.md](CAJA-INSTALADOR.md) §3. |
| Forzar el envío de una empresa | `POST /v1/fiscal/process` (admin) o «Consultar ahora» en la factura. |
| Firmar todo lo emitido sin firma (tras subir el certificado) | `POST /v1/documents/sign-pending` (admin; sin botón en el panel) o «Firmar e-CF» uno por uno. |
| Ver la bitácora | Tabla `audit_log` (`pnpm db:studio`); no hay pantalla. |
| Cargar o actualizar el padrón de RNC | Descarga «Listado de RNC registrados» de dgii.gov.do (`DGII_RNC.zip`), descomprímelo y corre `pnpm --filter @facturacion/db import:rnc "rutaDGII_RNC.TXT"`. Se puede repetir cuando la DGII lo actualice. |
| Desplegar a producción | Solo cuando el producto esté terminado: [DESPLIEGUE.md](DESPLIEGUE.md). |

### 7.2 Qué revisar si algo falla

| Síntoma | Causa probable | Qué hacer |
|---|---|---|
| «Aún no has registrado los datos fiscales…» / no deja emitir | Falta el perfil fiscal. | Configuración fiscal → «Guardar datos». |
| Error de secuencia al emitir | No hay rango vigente de ese tipo (vencido, agotado o inactivo). | Configuración fiscal → revisar o «Nueva secuencia». |
| E31 no deja emitir | Cliente sin RNC/cédula o sin nombre. | Corregir la ficha del cliente. |
| E32 grande no deja emitir | Desde RD$250,000 hay que identificar al comprador. | Elegir cliente o llenar «Documento» y «Número». |
| «faltan …» en pagos | Los pagos no suman el total. | Ajustar pagos («Pagar el total en efectivo»). |
| No deja emitir por existencia | Producto con inventario sin existencia y negativos prohibidos. | Inventario → «Entrada», o activar «Permitir emitir…». |
| Error por cantidad con 3 decimales | El e-CF admite 2 decimales. | Usar 2 decimales. |
| Sale sin QR / «Documento no válido para fines fiscales: … aún no está firmado» | Sin certificado al emitir. | Subir certificado → «Firmar e-CF». |
| No deja emitir en Producción | En producción la firma es obligatoria. | Cargar certificado vigente. |
| Envío «Requiere revisión» | Fallo definitivo (certificado no autorizado en ese ambiente, URL, XML). | Leer el motivo; revisar ambiente y habilitación en la OFV; «Reintentar envío». |
| Muchos «Atrasados» | DGII caída o sin internet en el servidor; `FISCAL_WORKER` apagado. | Verificar conectividad y que el trabajador corra en alguna réplica. |
| La caja dice «Sin sesión» | Sesión expirada. | «Iniciar sesión» en la caja (no se pierde nada). |
| La caja no vende: «Abre un turno para poder vender.» | Turno obligatorio. | «Abrir turno». |
| E32/E31 en rojo en la caja | Quedan pocos números del bloque. | Sincronizar con conexión; si no hay más, crear secuencias generales en el panel. |
| «Sin firma local» en la caja | La caja no tiene el certificado. | Sincronizar con sesión de **administrador**; si el equipo no tiene almacén seguro, firma la nube. |
| «Turno sin subir» / ventas «Rechazada» | La nube no aceptó el turno o la venta (p. ej. ya había un turno abierto allí). | Ver el motivo (pasar el mouse); cerrar el turno abierto en el panel; «Reintentar» en Ventas. |
| Ticket con tildes raras | Página de códigos. | Impresora → «Tildes y ñ»: probar CP850 o CP437. |
| No llegan e-CF de proveedores | URL no registrada en la DGII, túnel caído, sin certificado para el acuse, o «Exigir autenticación» activo sin URL de autenticación registrada. | Revisar «Dónde reciben tus servicios» y [TUNEL-CERTIFICACION.md](TUNEL-CERTIFICACION.md). |
| Invitado no puede aceptar | Usa otro correo. | Iniciar sesión o crear cuenta con el correo exacto de la invitación. |
| El panel no carga / «API sin conexión» | API caída, `.env` incompleto, puerto ocupado. | `pnpm dev`; ver [PLAN.md §0.7](PLAN.md) (puerto 3000, `tsbuildinfo`, cliente Prisma). |
| Errores falsos de TypeScript (`TS2737`) | `tsconfig.tsbuildinfo` viejo. | Borrar `apps/web/tsconfig.tsbuildinfo`. |

### 7.3 Variables de entorno relevantes de la API

`DATABASE_URL`, `DATABASE_URL_MIGRATE`, `BETTER_AUTH_SECRET`, `API_PORT`, `API_PUBLIC_URL`, `WEB_ORIGIN` (orígenes del panel, separados por coma), `COOKIE_DOMAIN`, `CERT_ENCRYPTION_KEY` (obligatoria en producción), `FISCAL_WORKER`, `AGENDA_WORKER`, `TRUST_PROXY`, `FE_RATE_LIMIT_PER_MINUTE`, `FE_RATE_LIMIT_PER_RNC_PER_MINUTE`, `FE_AUTH_RATE_LIMIT_PER_MINUTE`, `POS_RELEASES_DIR`. Plantilla en `.env.example`; definición en `apps/api/src/env.ts`.

### 7.4 Documentos de referencia

| Documento | Contenido |
|---|---|
| [PLAN.md](PLAN.md) | Estado, rutas de la API, backlog, decisiones y trampas (§0). |
| [PLAN-ECF.md](PLAN-ECF.md) | Plan de facturación electrónica y certificación. |
| [FORMATOS-DGII.md](FORMATOS-DGII.md) | 606, 607 y 608. |
| [PRUEBA-TESTECF.md](PRUEBA-TESTECF.md) | Ensayo contra TesteCF con el script. |
| [TUNEL-CERTIFICACION.md](TUNEL-CERTIFICACION.md) | Exponer `/fe` durante la certificación. |
| [CAJA-INSTALADOR.md](CAJA-INSTALADOR.md) | Instalador, versiones y firma de código de la caja. |
| [DESPLIEGUE.md](DESPLIEGUE.md) | Despliegue en Oracle Cloud + Dokploy (aplazado). |

### 7.5 Pendiente a nivel de producto (resumen)

- Modo certificación con el Excel de la DGII y su pantalla.
- Correr TesteCF con un certificado real (nada se ha contrastado aún con la DGII real).
- Envío de facturas e invitaciones por correo; recuperación de contraseña.
- Facturas y compras en dólares firmadas y enviadas.
- Restaurante e inventario en la caja; impresión de comandas.
- Firma de código del instalador; despliegue.
