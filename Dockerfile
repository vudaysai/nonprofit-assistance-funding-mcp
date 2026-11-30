# ---- deps: full dependency tree (pinned via package-lock.json) -------------
FROM node:24.22.3-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

# ---- dev: source + dev tooling; used for tests, lint, typecheck ------------
FROM deps AS dev
COPY . .
RUN npm run build
CMD ["npm", "test"]

# ---- runtime: production deps + compiled output only -----------------------
FROM node:24.22.3-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=dev /app/dist ./dist
COPY db ./db
USER node
# stdio MCP server: the client launches it with `docker compose run --rm -i -T`.
CMD ["node", "dist/src/index.js"]
