# Web app build baked into the Nginx image: the served app and the API share
# one origin, so no separate runtime container is needed. The pnpm version
# comes from the packageManager field in the workspace root.
FROM node:24.14.1-alpine AS web-build
WORKDIR /src
RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile --filter @tanzin/web

COPY apps/web ./apps/web
RUN pnpm --filter @tanzin/web build

FROM nginxinc/nginx-unprivileged:1.29.8-alpine AS web-runtime
COPY --from=web-build /src/apps/web/dist /usr/share/nginx/html

FROM web-runtime AS production
COPY infra/nginx/nginx.prod.conf /etc/nginx/conf.d/default.conf

FROM web-runtime AS development
