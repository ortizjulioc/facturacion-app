# Servicio con la conexion de WhatsApp de la agenda. Se despliega como aplicacion
# aparte en Dokploy, apuntando a esta carpeta (services/whatsapp).
#
# IMPORTANTE: necesita un volumen montado en /data. Ahi viven las credenciales
# de la sesion, y si se pierden hay que volver a escanear el QR. No deben ir
# nunca en la imagen ni en el repositorio: equivalen al acceso completo a esa
# cuenta de WhatsApp.
FROM node:22-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY index.mjs ./

RUN addgroup --system --gid 1001 nodejs \
  && adduser --system --uid 1001 whatsapp \
  && mkdir -p /data \
  && chown -R whatsapp:nodejs /app /data
USER whatsapp

ENV NODE_ENV=production
ENV PORT=3010
ENV AUTH_DIR=/data/auth
EXPOSE 3010

CMD ["node", "index.mjs"]
