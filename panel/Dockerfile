# Panel local de mailhub (#811). Node 24 LTS fijado por digest. La construccion descarga los paquetes de
# package-lock.json (npm ci, sin scripts de instalacion); en ejecucion el contenedor no sale a Internet.
FROM node:24.22.1-alpine@sha256:6a1c190e17215d844926b0677f4bf87273ff7d5e54db06d3b5b5863ab0b09a3d AS construir
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json tsconfig.server.json tsconfig.test.json vite.config.ts index.html ./
COPY src ./src
COPY server ./server
COPY test ./test
# Las pruebas del cifrado remoto (#915, vectores sinteticos) se ejecutan en cada construccion: si fallan, no hay imagen.
RUN npm run build && npm test

# Solo las dependencias de ejecucion (pg y las suyas), instaladas aparte para no arrastrar binarios de la construccion.
FROM node:24.22.1-alpine@sha256:6a1c190e17215d844926b0677f4bf87273ff7d5e54db06d3b5b5863ab0b09a3d AS dependencias
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:24.22.1-alpine@sha256:6a1c190e17215d844926b0677f4bf87273ff7d5e54db06d3b5b5863ab0b09a3d
ENV NODE_ENV=production
WORKDIR /app
COPY --from=dependencias /app/package.json ./
COPY --from=dependencias /app/node_modules ./node_modules
COPY --from=construir /app/dist ./dist
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8080/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "dist/server/index.js"]
