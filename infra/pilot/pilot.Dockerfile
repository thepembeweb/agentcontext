FROM node:22.24.0-trixie-slim@sha256:da924ad3f63821db0b36c849e9bef925fed4201f7d6172944e6c9a2a95f84db2 AS workspace
WORKDIR /opt/agentcontext
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/ packages/
COPY apps/api/ apps/api/
COPY apps/credential-worker/ apps/credential-worker/
COPY apps/web/package.json apps/web/package.json
RUN corepack enable && pnpm install --prod --frozen-lockfile

FROM debian:trixie-slim@sha256:ab3b3c8c5159eebfca4376430132d53c4d425f869c765ecbe47177a030da575d AS runtime
# Apply the signed Trixie security updates published after the pinned base.
RUN apt-get update \
    && apt-get install -y --no-install-recommends --only-upgrade \
        libc-bin=2.41-12+deb13u6 libc6=2.41-12+deb13u6 \
        libssl3t64=3.5.10-1~deb13u1 openssl-provider-legacy=3.5.10-1~deb13u1 gzip=1.13-1+deb13u1 \
    && rm -rf /var/lib/apt/lists/*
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
