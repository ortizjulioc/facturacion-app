# Despliegue en Oracle Cloud + Dokploy

Servidor Ampere A1 (**arm64**) con Dokploy. Cuatro piezas por instancia de cliente, en un proyecto de Dokploy: base de
datos, `api`, `web` y `whatsapp` (los avisos de la agenda; opcional si el cliente no usa WhatsApp).

```
GitHub (push a main) ─► Dokploy (Auto Deploy) ─► construye el Dockerfile en el servidor ─► despliega
```

Dokploy construye cada aplicación desde el repositorio con su Dockerfile; no hay registro de imágenes ni webhooks que
configurar. La CI de GitHub (`.github/workflows/ci.yml`) solo corre lint, typecheck, pruebas y build.

## 0. Requisitos previos

- Dos registros DNS tipo **A** hacia la IP pública del servidor: `app.tudominio.com` (web) y `api.tudominio.com` (API).
  Con el **proxy de Cloudflare** (nube naranja), Cloudflare pone el HTTPS y en Dokploy no se usa Let's Encrypt (ver §2).
  Sin proxy (nube gris), Dokploy emite el certificado con Let's Encrypt.
- Puertos **80** y **443** abiertos en la *Security List* de la VCN de Oracle **y** en el firewall del sistema operativo.
- Dokploy conectado a GitHub (*Settings → Git → GitHub*) con acceso al repositorio `facturacion-app`.

## 1. Base de datos

1. Proyecto → *Create Service* → **Database → PostgreSQL**: Name `postgres`, Database Name `facturacion`, User
   `postgres`, una clave larga, imagen `postgres:18`. **Sin** puerto externo. *Deploy*.
2. Copia la **Internal Connection URL** que muestra Dokploy: es la que va en `DATABASE_URL` y `DATABASE_URL_MIGRATE`.

   Cada instancia tiene su propio contenedor de Postgres y **una sola empresa**, así que la API puede usar directamente
   el usuario `postgres`: el aislamiento entre clientes lo da el contenedor. Lo único que se pierde frente a los dos
   roles de `packages/db/scripts/setup-roles.sql` (`facturacion_migrator` dueño de las tablas, `facturacion_app` sin
   privilegios y sujeto a RLS) es una defensa extra; esos roles solo hacen falta si varias empresas comparten una base.
3. **Backups:** servicio de BD → *Backups* → destino **S3** (OCI Object Storage, ver §5), diario `0 3 * * *`, 14 días.
   Prueba una **restauración** antes de confiar en ellos.

## 2. Cómo se crea cada aplicación

*Create Service* → **Application** → pestaña *General*:

| Campo | Valor |
|---|---|
| Provider | **GitHub** → repositorio `facturacion-app`, rama `main` |
| Build Type | **Dockerfile** |
| Auto Deploy | **activado** (cada push a `main` redespliega) |

Cada aplicación cambia la ruta del Dockerfile, el contexto, el puerto y el dominio:

| Aplicación | Docker File | Docker Context Path | Puerto | Dominio |
|---|---|---|---|---|
| `whatsapp` | `services/whatsapp/Dockerfile` | `services/whatsapp` | 3010 | ninguno |
| `api` | `docker/Dockerfile.api` | `.` (raíz) | 3001 | `api.tudominio.com` (HTTPS) |
| `web` | `docker/Dockerfile.web` | `.` (raíz) | 3000 | `app.tudominio.com` (HTTPS) |

El dominio se agrega en la pestaña **Domains**: Host, Path `/`, Internal Path `/`, Strip Path apagado y Container Port
el de la tabla (Dokploy propone 3000: cámbialo en la API). HTTPS según Cloudflare: en modo SSL **Flexible**, HTTPS
apagado (si no, bucle de redirecciones); en **Full**, HTTPS encendido con Certificate *None*; sin proxy, Let's Encrypt.

Las variables van en **Environment**. Los nombres internos con los que se hablan las aplicaciones son los *App Name*
de Dokploy (aparecen en la línea `Building <app-name>` del log del deploy), p. ej. `http://proyecto-api-abc123:3001`.

## 3. Aplicación `whatsapp` (avisos de la agenda)

- **Volumen** (pestaña *Advanced → Mounts*): tipo *Volume*, Mount Path **`/data`**. Ahí queda la sesión; si se pierde,
  hay que volver a escanear el QR.
- **Environment:** `WHATSAPP_API_SECRET=<clave larga>` (la misma va en la API). **Obligatoria:** sin ella el servicio
  no arranca, para que la ruta de envío no quede abierta.
- **Watch Paths:** `services/whatsapp/**`, para que un push que solo toca la API o la web no lo reinicie.
- **Una sola réplica** (dos procesos con la misma sesión se desconectan entre sí).

Para vincular el número: panel como dueño → **Agenda → Servicios y recordatorios** → el QR de «WhatsApp»; escanéalo
desde el teléfono del negocio (WhatsApp → Dispositivos vinculados). Usa el número del cliente. La sesión de la PC de
desarrollo (`services/whatsapp/.auth`) **no** se copia al servidor.

## 4. Aplicación `api`

Health check: `GET /health`. **Environment:**

```env
NODE_ENV=production
API_PORT=3001
DATABASE_URL=<Internal Connection URL de la base>
DATABASE_URL_MIGRATE=<la misma URL>
BETTER_AUTH_SECRET=<32 bytes en base64>
API_PUBLIC_URL=https://api.tudominio.com
WEB_ORIGIN=https://app.tudominio.com
COOKIE_DOMAIN=.tudominio.com
LOG_LEVEL=info
# Detrás de Traefik (Dokploy): la IP real del cliente viene en X-Forwarded-For (límites de uso del portal y de /fe).
TRUST_PROXY=true
# Llave para cifrar los certificados .p12 (obligatoria en producción): 32 bytes en hex.
CERT_ENCRYPTION_KEY=<64 caracteres hex>

# Instancia por cliente: nadie se registra solo. Al arrancar se crean UNA sola vez la empresa, el súper admin
# (tú, el proveedor) y el dueño; si ya existen no se tocan. Luego las cuentas se crean en «Usuarios y roles».
PUBLIC_SIGNUP=false
INSTANCE_COMPANY_NAME=<Nombre de la empresa del cliente>
# Módulos encendidos al crearla, separados por coma (vacío = todos); luego se cambian en el panel (Módulos).
INSTANCE_MODULES=citas
# Sin facturación electrónica en esta instancia: no corre el envío a la DGII. Los avisos de la agenda los manda otro
# trabajador (AGENDA_WORKER, encendido por omisión): no hace falta ponerlo.
FISCAL_WORKER=false
SUPERADMIN_EMAIL=<tu correo>
SUPERADMIN_PASSWORD=<mínimo 10 caracteres>
SUPERADMIN_NAME=Soporte
ADMIN_EMAIL=<correo del dueño>
ADMIN_PASSWORD=<mínimo 10 caracteres; que la cambie al entrar>
ADMIN_NAME=<nombre del dueño>

# Agenda: enlace «confirmar o cancelar» de los avisos y portal de reservas.
WEB_PUBLIC_URL=https://app.tudominio.com
# Correo de los avisos (con Gmail: smtp.gmail.com, 587 y una «contraseña de aplicación»). Sin SMTP_HOST no se envían correos.
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_USER=<cuenta>
SMTP_PASS=<contraseña de aplicación>
SMTP_FROM=<remitente>
# WhatsApp: dirección INTERNA del servicio (su App Name) y el secreto compartido.
WHATSAPP_API_URL=http://<app-name-de-whatsapp>:3010
WHATSAPP_API_SECRET=<el mismo que en whatsapp>
```

Opcional, para la auto-actualización de las cajas (ver [CAJA-INSTALADOR.md](CAJA-INSTALADOR.md)):
`POS_RELEASES_DIR=/data/releases/caja`, con un volumen persistente montado en esa ruta.

Las claves se pueden generar en PowerShell:

```powershell
[Convert]::ToBase64String([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
[Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)).ToLower()
```

La primera es para `BETTER_AUTH_SECRET` y la segunda para `CERT_ENCRYPTION_KEY` (con 24 bytes en hex, para
`WHATSAPP_API_SECRET`).

Al arrancar, el contenedor ejecuta `prisma migrate deploy` con `DATABASE_URL_MIGRATE`, prepara la instancia si hay
`SUPERADMIN_EMAIL` y luego inicia la API con `DATABASE_URL` (el rol sin privilegios, sujeto a RLS).

## 5. Aplicación `web`

**Environment:**

```env
NODE_ENV=production
API_INTERNAL_URL=http://<app-name-de-la-api>:3001
```

**Build-time Arguments** (recuadro aparte en la misma pestaña, **no** en las variables de arriba: esas solo llegan al
contenedor al arrancar, y esta se incrusta en el JS del navegador al construir; cambiarla exige *Rebuild*). Si falta,
el build falla con un mensaje claro:

```env
NEXT_PUBLIC_API_URL=https://api.tudominio.com
```

`NEXT_PUBLIC_PUBLIC_SIGNUP` se deja sin definir (sin registro público).

## 6. Object Storage (para backups y, más adelante, XML/PDF)

1. OCI Console → *Storage → Buckets* → crea `facturacion-backups` y `facturacion-docs` (privados).
2. Perfil de usuario → *Customer secret keys* → genera una (access key + secret; el secret solo se muestra una vez).
3. En Dokploy → *Settings → S3 Destinations*: endpoint
   `https://<namespace>.compat.objectstorage.<región>.oraclecloud.com`, la región de tu tenancy, bucket
   `facturacion-backups`, *path style* si el formulario lo ofrece.

## 7. Verificación

```bash
curl https://api.tudominio.com/health   # {"status":"ok"}
curl https://api.tudominio.com/ready    # {"status":"ready"}  → hay conexión a Postgres
```

Abre `https://app.tudominio.com` y entra con `ADMIN_EMAIL` / `ADMIN_PASSWORD` (la empresa la creó la API al arrancar).
Después:

1. **Usuarios y roles**: crea las cuentas del cliente (por ejemplo, con el rol «Administrador de agenda»).
2. **Agenda → Servicios y recordatorios**: servicios, horario, vincular WhatsApp, «Enviar prueba» por WhatsApp y correo,
   y encender «Reservas en línea» si el cliente las usa (`https://app.tudominio.com/reservar`).
3. Una cita de prueba con tu teléfono: debe llegar el aviso de «agendada».

**Flujo de trabajo:** se desarrolla en `dev`; para publicar, se lleva `dev` a `main` y se hace push. Dokploy
reconstruye y redespliega solo. Las migraciones se aplican solas al arrancar la API.

## Problemas comunes

| Síntoma | Causa probable |
|---|---|
| El build de `api` o `web` falla con `tsconfig.base.json not found` | Docker Context Path no es la raíz del repositorio (`.`). |
| La web carga pero no inicia sesión (pide `/api/auth/...` a su propio dominio) | `NEXT_PUBLIC_API_URL` quedó en Environment y no en Build-time Arguments, o se cambió sin *Rebuild*. |
| `404 page not found` (texto plano) en el dominio | La aplicación no tiene ese dominio en *Domains*, o el contenedor aún está arrancando. |
| El contenedor de WhatsApp se reinicia en bucle | Falta `WHATSAPP_API_SECRET`. |
| Let's Encrypt no emite el certificado | Puertos 80/443 cerrados, DNS aún sin propagar, o el registro de Cloudflare con proxy (con proxy no se usa Let's Encrypt). |
| Bucle de redirecciones (`ERR_TOO_MANY_REDIRECTS`) | Cloudflare en SSL Flexible y el dominio de Dokploy con HTTPS encendido. |
| Login funciona pero el panel dice "no autenticado" | `COOKIE_DOMAIN` mal puesto (debe empezar con punto) o `WEB_ORIGIN` no coincide exactamente con la URL del navegador. |
| `prisma migrate deploy` falla en el arranque | `DATABASE_URL_MIGRATE` con un host público en lugar del interno, o el nombre de la base no coincide con el *Database Name*. |
| La prueba de WhatsApp llega, pero los avisos de las citas no | `AGENDA_WORKER=false`, o una versión anterior al 2026-12-12 con `FISCAL_WORKER=false` (entonces el mismo trabajador hacía las dos cosas). |
| WhatsApp «sin configurar» en la agenda | `WHATSAPP_API_URL` no usa el App Name interno del servicio, o el secreto no es el mismo en los dos. |
