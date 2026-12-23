FROM node:24-bookworm-slim AS build
WORKDIR /work
COPY package*.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund --prefer-offline
COPY tsconfig*.json vite.config.mjs ./
COPY src ./src
COPY web ./web
RUN npm run check && npm run build

FROM node:24-bookworm-slim AS production
WORKDIR /work
COPY package*.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --prefer-offline --no-audit --no-fund

FROM node:24-bookworm-slim
WORKDIR /app
COPY --from=production /work/node_modules ./node_modules
COPY --from=build /work/dist ./dist
COPY --chmod=0644 package.json ./
ENV NODE_ENV=production
USER 24378:24378
RUN node -e "require('./package.json'); require('sharp'); require('node:fs').accessSync('dist/index.js', 4)"
EXPOSE 8787
HEALTHCHECK --interval=30s --start-period=12s --start-interval=2s --timeout=6s CMD ["node","-e","require('https').get('https://127.0.0.1:8787/health',{ca:require('fs').readFileSync('secrets/server.crt')},r=>process.exit(r.statusCode===204?0:1))"]
CMD ["node","dist/index.js"]
