FROM node:22.19.0-bookworm AS workspace
WORKDIR /opt/agentcontext
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/ packages/
COPY apps/api/ apps/api/
COPY apps/credential-worker/ apps/credential-worker/
COPY apps/web/ apps/web/
RUN corepack enable && pnpm install --frozen-lockfile

FROM workspace AS web
RUN pnpm --filter @agentcontext/web build

FROM workspace AS restricted
RUN rm -rf packages/adapters-secrets-manager/src packages/adapters-aws-runtime/src \
    && find node_modules/.pnpm -maxdepth 1 \( -name '@aws-sdk+*' -o -name '@aws-crypto+*' \) -exec rm -rf {} + \
    && find apps/credential-worker/src -mindepth 1 -maxdepth 1 \
      ! -name github ! -name aws-acceptance-plan.ts ! -name aws-acceptance-deployment.ts ! -name workload-channel-io.ts ! -name session-proof.ts -exec rm -rf {} + \
    && find apps/credential-worker/src/github -mindepth 1 -maxdepth 1 \
      ! -name acceptance-plan.ts ! -name acceptance-deployment.ts ! -name management-edge.ts \
      ! -name management-routes.ts ! -name workload-channel.ts ! -name workload-requests.ts -exec rm -rf {} + \
    && rm -rf apps/web apps/api/src/github-acceptance-worker.ts

FROM node:22.19.0-bookworm AS ordinary
WORKDIR /opt/agentcontext
COPY --from=restricted /opt/agentcontext/ ./
COPY --from=web /opt/agentcontext/apps/web/dist/ ./apps/web/dist/
ENTRYPOINT ["node", "--import", "tsx/esm", "apps/api/src/github-acceptance-ordinary.ts"]

FROM node:22.19.0-bookworm AS edge
WORKDIR /opt/agentcontext
COPY --from=restricted /opt/agentcontext/ ./
ENTRYPOINT ["node", "--import", "tsx/esm", "apps/api/src/github-acceptance-edge.ts"]

FROM node:22.19.0-bookworm AS protected
WORKDIR /opt/agentcontext
COPY --from=workspace /opt/agentcontext/ ./
ENTRYPOINT ["flock", "--nonblock", "--no-fork", "/run/github-acceptance/worker.lock", "node", "--import", "tsx/esm", "apps/api/src/github-acceptance-worker.ts"]
