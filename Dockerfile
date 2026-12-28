FROM node:22-bookworm-slim AS build

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build

FROM node:22-bookworm-slim AS runtime

ENV NODE_ENV=production \
    PORT=5700 \
    MES_DISK_CACHE_PATH=/app/.cache/mes-tasks-snapshot.json.gz \
    MES_BROWSER_PATH=/usr/bin/chromium \
    MES_BROWSER_NO_SANDBOX=true

RUN apt-get update \
    && apt-get install -y --no-install-recommends chromium ca-certificates fonts-liberation smbclient \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node server.mjs serverCacheStore.mjs dashboardSettingsStore.mjs mesService.mjs mesBrowserCollector.mjs sapSessionManager.mjs fqm0301Engine.mjs noticeAttachmentResolver.mjs ./

RUN mkdir -p /app/.cache && chown -R node:node /app
USER node

EXPOSE 5700

HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:5700/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.mjs"]
