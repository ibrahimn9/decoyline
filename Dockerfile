# The images of Decoyline: `docker build --target api .` and `docker build --target worker .`
# Both run as the `node` user, and work with a read-only file system except /tmp (tech spec §8).

FROM node:26.15.0-trixie-slim AS base
ENV CI=true NODE_ENV=production
RUN npm install --global --no-fund --no-audit pnpm@12.30.1
WORKDIR /app

# Everything needed to build, from the lockfile only.
FROM base AS build
COPY . .
RUN pnpm install --frozen-lockfile && pnpm build

# What the two programs need at run time: no test tools, no compilers. The packages stay in the
# workspace layout, outside node_modules, because Node runs their TypeScript only there.
FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
COPY packages/contracts/package.json packages/contracts/
COPY packages/db/package.json packages/db/
COPY packages/engine/package.json packages/engine/
COPY packages/runtime/package.json packages/runtime/
COPY packages/testing/package.json packages/testing/
RUN pnpm install --frozen-lockfile --prod --filter @decoyline/api... --filter @decoyline/worker...

FROM base AS app
COPY --from=deps /app/node_modules node_modules
COPY --from=deps /app/apps/api/node_modules apps/api/node_modules
COPY --from=deps /app/apps/worker/node_modules apps/worker/node_modules
COPY --from=deps /app/packages packages
COPY --from=build /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=build /app/packages/contracts/src packages/contracts/src
COPY --from=build /app/packages/db/src packages/db/src
COPY --from=build /app/packages/db/migrations packages/db/migrations
COPY --from=build /app/packages/engine/src packages/engine/src
COPY --from=build /app/packages/runtime/src packages/runtime/src
USER node

FROM app AS api
COPY --from=build /app/apps/api/package.json apps/api/
COPY --from=build /app/apps/api/dist apps/api/dist
COPY --from=build /app/apps/web/dist web
ENV WEB_DIR=/app/web PORT=4000 METRICS_PORT=9464
EXPOSE 4000
CMD ["node", "apps/api/dist/main.js"]

FROM app AS worker
USER root
# pg_dump and pg_restore of every supported version (BR-03), from the PostgreSQL project.
RUN apt-get update \
  && apt-get install --yes --no-install-recommends ca-certificates curl \
  && install -d /usr/share/postgresql-common/pgdg \
  && curl -fsSL -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
     https://www.postgresql.org/media/keys/ACCC4CF8.asc \
  && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt trixie-pgdg main" \
     > /etc/apt/sources.list.d/pgdg.list \
  && apt-get update \
  && apt-get install --yes --no-install-recommends postgresql-client-15 postgresql-client-16 \
     postgresql-client-17 postgresql-client-18 postgresql-client-19 \
  && apt-get purge --yes curl && apt-get autoremove --yes && rm -rf /var/lib/apt/lists/* \
  && install -d -o node -g node -m 700 /keys
USER node
COPY --from=build /app/apps/worker/package.json apps/worker/
COPY --from=build /app/apps/worker/dist apps/worker/dist
ENV PG_TOOLS_DIR=/usr/lib/postgresql METRICS_PORT=9464
CMD ["node", "apps/worker/dist/main.js"]
