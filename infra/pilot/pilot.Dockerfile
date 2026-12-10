FROM node:22.19.0-bookworm-slim AS workspace
WORKDIR /opt/agentcontext
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/ packages/
COPY apps/api/ apps/api/
COPY apps/credential-worker/ apps/credential-worker/
COPY apps/web/package.json apps/web/package.json
RUN corepack enable && pnpm install --frozen-lockfile

FROM workspace AS workload
RUN rm -rf packages/adapters-secrets-manager/src \
    && rm -f apps/credential-worker/src/pilot-readiness.ts
USER node

FROM workspace AS credential
USER node
