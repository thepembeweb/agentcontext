# Milestone 0.1 API contract parity

The canonical operation inventory and schemas are in
`packages/contracts/src/index.ts`; generated OpenAPI is
`packages/contracts/openapi.json`. The same HTTP scenarios in
`apps/api/src/server.test.ts` run against MSW and Fastify and validate the
complete response against the schema registered for its actual status.

| Operation | Declared statuses | Both transports exercised |
|---|---|---|
| `health` GET `/api/v1/health` | 200, 400, 500 | 200, 500 |
| `listAgents` GET `/api/v1/workspaces/:id/agents` | 200, 400, 401, 403, 404, 500 | 200, 401, 403, 404 |
| `createAgent` POST `/api/v1/workspaces/:id/agents` | 201, 400, 401, 403, 404, 409, 500 | 201, 400, 401, 403, 404, 409 |
| `resetDemo` POST `/api/v1/demo/reset` | 204, 400, 401, 403, 500 | 204, 400, 401, 403 |

The contract coverage assertion fails if a new operation lacks a shared-suite
entry. Internal failures use typed 500 responses, and malformed JSON produces a
typed 400 in both transports. Health intentionally identifies the actual mode.
Real-mode transports and production adapters remain unimplemented.
