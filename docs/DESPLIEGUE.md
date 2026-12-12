# Despliegue en Oracle Cloud + Dokploy

Servidor Ampere A1 (**arm64**) con Dokploy. Cuatro piezas por instancia de cliente: base de datos, `api`, `web` y `whatsapp` (los avisos de la agenda; opcional si el cliente no usa WhatsApp).

```
GitHub (push a main)
   └─ Actions: construye imágenes linux/arm64 ─► GHCR ─► webhook ─► Dokploy redespliega
```

## 0. Requisitos previos

- Dos registros DNS tipo **A** hacia la IP pública del servidor Oracle:
  `app.tudominio.com` (web) y `api.tudominio.com` (API).
- Puertos **80** y **443** abiertos en la *Security List* de la VCN de Oracle **y** en el firewall del sistema operativo (`iptables`/`firewalld`; en Oracle Linux/Ubuntu vienen cerrados por defecto).
- El repositorio en GitHub. Las imágenes se publican en `ghcr.io/<tu-usuario>/facturacion-api` y `…-web`.

## 1. Base de datos

1. Dokploy → proyecto **facturacion** → *Create Service* → **Database → PostgreSQL 18**. Nombre: `postgres`. **No** expongas el puerto al exterior.
2. Anota el *Internal Host* (algo como `facturacion-postgres-xxxx`), el usuario y la clave administrativa que muestra Dokploy.
3. Crea los roles y la base. Desde la terminal del contenedor de Postgres (Dokploy → servicio → *Terminal*) o con `docker exec`:

   ```bash
   createdb -U <admin> facturacion
   psql -U <admin> -d facturacion -v ON_ERROR_STOP=1 -v dbname=facturacion \
     -v migrator_password="'<CLAVE_MIGRATOR_LARGA>'" \
     -v app_password="'<CLAVE_APP_LARGA>'" \
     -f setup-roles.sql      # contenido de packages/db/scripts/setup-roles.sql
   ```

   Genera las claves con `openssl rand -hex 24`. Guárdalas en un gestor de contraseñas.
4. **Backups:** Dokploy → servicio de BD → *Backups* → destino **S3** (OCI Object Storage, ver §5) → programación diaria `0 3 * * *`, retención 14 días. Prueba una **restauración** antes de confiar en ellos.

## 2. Aplicación `api`

Dokploy → *Create Service* → **Application** → proveedor **Docker** (imagen):

| Campo | Valor |
|---|---|
| Docker Image | `ghcr.io/<usuario>/facturacion-api:latest` |
| Registry | GHCR: usuario de GitHub + *Personal Access Token* con `read:packages` |
| Puerto del contenedor | `3001` |
| Dominio | `api.tudominio.com`, HTTPS con Let's Encrypt |
| Health check | `GET /health` |

Variables de entorno:

```env
NODE_ENV=production
API_PORT=3001
DATABASE_URL=postgresql://facturacion_app:<CLAVE_APP_LARGA>@<host-interno-postgres>:5432/facturacion
DATABASE_URL_MIGRATE=postgresql://facturacion_migrator:<CLAVE_MIGRATOR_LARGA>@<host-interno-postgres>:5432/facturacion
BETTER_AUTH_SECRET=<salida de: openssl rand -base64 32>
API_PUBLIC_URL=https://api.tudominio.com
WEB_ORIGIN=https://app.tudominio.com
COOKIE_DOMAIN=.tudominio.com
LOG_LEVEL=info
# Detrás de Traefik (Dokploy): la IP real del cliente viene en X-Forwarded-For (límites de uso del portal y de /fe).
TRUST_PROXY=true
# Llave para cifrar los certificados .p12 (obligatoria en producción): openssl rand -hex 32
CERT_ENCRYPTION_KEY=<64 caracteres hex>

# Instancia por cliente: nadie se registra solo. Al arrancar se crean UNA sola vez la empresa, el súper admin
# (tú, el proveedor) y el dueño; si ya existen no se tocan. Luego las cuentas se crean en «Usuarios y roles».
PUBLIC_SIGNUP=false
INSTANCE_COMPANY_NAME=<Nombre de la empresa del cliente>
INSTANCE_MODULES=citas          # módulos encendidos al crearla, separados por coma (vacío = todos); luego se cambian en el panel
FISCAL_WORKER=false             # sin facturación electrónica en esta instancia: no corre el envío a la DGII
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
# WhatsApp (§3.1): dirección INTERNA del servicio y el secreto compartido (openssl rand -hex 24).
WHATSAPP_API_URL=http://<nombre-del-servicio-whatsapp>:3010
WHATSAPP_API_SECRET=<el mismo que en el servicio whatsapp>
```

Opcional, para la auto-actualización de las cajas (ver [CAJA-INSTALADOR.md](CAJA-INSTALADOR.md)): `POS_RELEASES_DIR=/data/releases/caja`, con un volumen persistente montado en esa ruta donde se copian el instalador, su `.blockmap` y `latest.yml`.

Al arrancar, el contenedor ejecuta `prisma migrate deploy` con `DATABASE_URL_MIGRATE` y luego inicia la API con `DATABASE_URL` (el rol sin privilegios, sujeto a RLS).

## 3. Aplicación `web`

Misma mecánica con la imagen `ghcr.io/<usuario>/facturacion-web:latest`, puerto `3000`, dominio `app.tudominio.com`.

```env
NODE_ENV=production
API_INTERNAL_URL=http://<nombre-del-servicio-api>:3001
```

`NEXT_PUBLIC_API_URL` **no** va aquí: se incrusta al construir la imagen. Defínela en GitHub → *Settings → Secrets and variables → Actions → Variables* como `NEXT_PUBLIC_API_URL = https://api.tudominio.com`. `NEXT_PUBLIC_PUBLIC_SIGNUP` se deja **sin definir** (sin registro público).

### 3.1 Aplicación `whatsapp` (avisos de la agenda)

Imagen `ghcr.io/<usuario>/facturacion-whatsapp:latest`, puerto `3010`, **sin dominio** (solo la API le habla, por la red interna de Dokploy).

| Campo | Valor |
|---|---|
| Volumen | uno persistente montado en **`/data`** (ahí queda la sesión; si se pierde, hay que volver a escanear el QR) |
| Variables | `WHATSAPP_API_SECRET=<el mismo de la API>` (y opcional `WHATSAPP_DEVICE_NAME`) |
| Réplicas | **1** (dos procesos con la misma sesión se desconectan entre sí) |

Para vincular el número: entra al panel como dueño → **Agenda → Servicios y recordatorios** → el QR aparece en «WhatsApp»; escanéalo desde el teléfono del negocio (WhatsApp → Dispositivos vinculados). Usa el número del cliente, no el tuyo. La sesión de tu PC (`services/whatsapp/.auth`) **no** se copia al servidor.

## 4. Webhooks y GitHub

1. En cada aplicación de Dokploy: *Deployments* → copia la **Webhook URL**.
2. En GitHub → *Settings → Secrets and variables → Actions*:
   - Secrets: `DOKPLOY_WEBHOOK_API`, `DOKPLOY_WEBHOOK_WEB`, `DOKPLOY_WEBHOOK_WHATSAPP` (los que falten se saltan: las imágenes igual se publican).
   - Variable: `NEXT_PUBLIC_API_URL`.
3. Haz push a `main`: `.github/workflows/deploy.yml` construye las imágenes arm64, las sube a GHCR y llama a los webhooks.
4. Primer despliegue: si GHCR creó los paquetes como privados, mantenlos así y usa el token del paso 2 en Dokploy.

## 5. Object Storage (para backups y, más adelante, XML/PDF)

1. OCI Console → *Storage → Buckets* → crea `facturacion-backups` y `facturacion-docs` (privados).
2. Perfil de usuario → *Customer secret keys* → genera una (access key + secret; el secret solo se muestra una vez).
3. En Dokploy → *Settings → S3 Destinations*:
   - Endpoint: `https://<namespace>.compat.objectstorage.<región>.oraclecloud.com`
   - Region: la de tu tenancy (p. ej. `us-ashburn-1`), Bucket: `facturacion-backups`.
   - Activa *path style* si el formulario lo ofrece.

## 6. Verificación

```bash
curl https://api.tudominio.com/health   # {"status":"ok"}
curl https://api.tudominio.com/ready    # {"status":"ready"}  → hay conexión a Postgres
```

Abre `https://app.tudominio.com` y entra con `ADMIN_EMAIL` / `ADMIN_PASSWORD` (la empresa la creó la API al arrancar). Después:

1. **Usuarios y roles**: crea las cuentas del cliente (por ejemplo, con el rol «Administrador de agenda»).
2. **Agenda → Servicios y recordatorios**: servicios, horario, vincular WhatsApp, «Enviar prueba» por WhatsApp y correo, y encender «Reservas en línea» si el cliente las usa (`https://app.tudominio.com/reservar`).
3. Una cita de prueba con tu teléfono: debe llegar el aviso de «agendada».

**Flujo de trabajo:** se desarrolla en `dev`; para publicar, se lleva `dev` a `main` y se hace push. Cada push a `main` reconstruye las imágenes y redespliega. Las migraciones se aplican solas al arrancar la API.

## Problemas comunes

| Síntoma | Causa probable |
|---|---|
| `exec format error` al arrancar | La imagen no es arm64. Revisa `platforms: linux/arm64` en `deploy.yml`. |
| Let's Encrypt no emite el certificado | Puertos 80/443 cerrados en la Security List u OS, o DNS aún sin propagar. |
| Login funciona pero el panel dice "no autenticado" | `COOKIE_DOMAIN` mal puesto (debe empezar con punto) o `WEB_ORIGIN` no coincide exactamente con la URL del navegador. |
| `permission denied for table …` | Las tablas se crearon con otro rol: ejecuta de nuevo `setup-roles.sql` **antes** de la primera migración. |
| `prisma migrate deploy` falla en el arranque | `DATABASE_URL_MIGRATE` apunta al rol equivocado o a un host público en lugar del interno. |
