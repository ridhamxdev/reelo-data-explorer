# Build context is the repo root (see docker-compose.yml) so the schema file can be copied in.
FROM node:22-alpine AS build
WORKDIR /app
COPY server/package*.json ./
RUN npm ci
COPY server/tsconfig.json ./
COPY server/src ./src
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY server/package*.json ./
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY clickhouse/sql/schema.sql ./clickhouse/sql/schema.sql
ENV SCHEMA_PATH=/app/clickhouse/sql/schema.sql
CMD ["node", "dist/api/server.js"]
