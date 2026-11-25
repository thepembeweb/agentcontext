# Milestone 0 API Contract Parity

Generated contract source: `packages/contracts/src/index.ts`
OpenAPI source: `packages/contracts/src/openapi.ts`
Generated artifact: `packages/contracts/openapi.json`

| Operation | Contract status | Browser MSW | Fastify simulated | Notes |
|---|---|---|---|---|
| GET /api/v1/health | Implemented | 200 schema validated | 200 schema validated | Mock and simulated mode labels differ intentionally |
| GET /api/v1/workspaces/:id/agents | Implemented | 200/403/404 typed | 200/403/404 typed | Shared deterministic seed |
| POST /api/v1/workspaces/:id/agents | Implemented | 201/400/403/404/409 typed | 201/400/403/404/409 typed | Shared Zod input and Agent DTO |
| POST /api/v1/demo/reset | Demo-only implemented | 204 | 204 | Reset is outside the target production inventory |

## Error parity

The `BAD_REQUEST`, `FORBIDDEN`, `NOT_FOUND`, and `CONFLICT` envelopes use the shared Zod `ApiError` schema. Both transports map the same service exceptions to the same status families.
