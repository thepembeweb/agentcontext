FROM node:22.19.0-bookworm-slim@sha256:cff78eb5aa1cf27dc2b6aeea9d31366415a43e9a9ea0ddec00d780b2b66fad0f AS workspace
WORKDIR /opt/agentcontext
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/ packages/
COPY apps/api/ apps/api/
COPY apps/credential-worker/ apps/credential-worker/
COPY apps/web/package.json apps/web/package.json
RUN corepack enable && pnpm install --prod --frozen-lockfile

FROM debian:bookworm-slim@sha256:311f7a192fd9a92b165a86b32fa3aae9005b11849bfb1db2d4fd784559ee464f AS runtime
RUN groupadd --gid 1000 node && useradd --uid 1000 --gid node --no-create-home --no-log-init node
WORKDIR /opt/agentcontext
COPY --from=workspace /usr/local/bin/node /usr/local/bin/node
COPY --from=workspace /opt/agentcontext/ ./
ENV HOME=/home/node

FROM runtime AS workload
RUN rm -rf packages/adapters-secrets-manager/src \
    && rm -f apps/credential-worker/src/pilot-readiness.ts apps/credential-worker/src/pilot-vault.ts
USER 1000:1000

FROM runtime AS credential
USER 1000:1000
