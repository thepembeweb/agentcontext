FROM node:22.19.0-bookworm AS workspace
WORKDIR /opt/agentcontext
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/ packages/
COPY apps/api/ apps/api/
COPY apps/credential-worker/ apps/credential-worker/
COPY apps/web/package.json apps/web/package.json
RUN corepack enable && pnpm install --frozen-lockfile

FROM workspace AS ordinary-files
# The orchestration filesystem has no protected provider implementation or AWS SDK.
RUN rm -rf packages/adapters-secrets-manager/src packages/adapters-aws-runtime/src \
    && find node_modules/.pnpm -maxdepth 1 \( -name '@aws-sdk+*' -o -name '@aws-crypto+*' \) -exec rm -rf {} + \
    && find apps/credential-worker/src -mindepth 1 -maxdepth 1 \
      ! -name aws-acceptance-plan.ts ! -name aws-acceptance-deployment.ts ! -name workload-channel-io.ts ! -name permission.ts ! -name session.ts -exec rm -rf {} + \
    && rm -f apps/api/src/aws-controlled-worker.ts apps/api/src/aws-setup-server.ts

FROM node:22.19.0-bookworm AS orchestration
WORKDIR /opt/agentcontext
COPY --from=ordinary-files /opt/agentcontext/ ./
ENTRYPOINT ["node", "--import", "tsx/esm", "apps/api/src/aws-acceptance-execution.ts"]

FROM node:22.19.0-bookworm AS protected
WORKDIR /opt/agentcontext
COPY --from=workspace /opt/agentcontext/ ./
ENTRYPOINT ["node", "--import", "tsx/esm", "apps/api/src/aws-controlled-worker.ts"]
