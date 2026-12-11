FROM node:22.19.0-bookworm-slim@sha256:cff78eb5aa1cf27dc2b6aeea9d31366415a43e9a9ea0ddec00d780b2b66fad0f AS workspace
WORKDIR /opt/agentcontext
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/ packages/
COPY apps/api/ apps/api/
COPY apps/credential-worker/ apps/credential-worker/
COPY apps/web/package.json apps/web/package.json
RUN corepack enable && pnpm install --frozen-lockfile

FROM workspace AS workload
RUN rm -rf packages/adapters-secrets-manager/src \
    && rm -f apps/credential-worker/src/pilot-readiness.ts apps/credential-worker/src/pilot-vault.ts
USER 1000:1000

FROM workspace AS credential
USER 1000:1000
