# Contract-first API specification
Zod schemas are canonical wire definitions; infer TypeScript types. Use ts-rest for REST contracts and generate OpenAPI from the same definitions. Pin mutually compatible versions after a proof of concept. Validate incoming and outgoing payloads at transport boundaries, including errors. JSON timestamps ISO UTC, opaque IDs, explicit enums, pagination cursor, bounded page size. Never expose persistence records or secrets.
## Endpoint inventory (prefix /api/v1)
| Method | Path | Purpose |
|---|---|---|
| POST | /auth/login | session |
| POST | /auth/logout | revoke session |
| GET | /me | current identity |
| GET, POST | /workspaces | list/create |
| GET, POST | /workspaces/:id/members | membership |
| PATCH, DELETE | /workspaces/:id/members/:userId | role/revoke |
| GET, POST | /workspaces/:id/collections | knowledge collections |
| GET, POST | /collections/:id/documents | documents |
| GET, PATCH, DELETE | /documents/:id | document CRUD |
| POST | /documents/:id/publish | publish approved revision |
| GET, POST | /workspaces/:id/notes | quick notes |
| GET, POST | /workspaces/:id/sources | sources |
| POST | /sources/:id/sync | ingestion job |
| GET, POST | /workspaces/:id/connectors | connector configuration |
| POST | /workspaces/:id/search | authorised retrieval |
| POST | /workspaces/:id/refinements | refinement session |
| POST | /refinements/:id/answers | interview answer |
| GET, POST | /workspaces/:id/agents | profiles |
| GET | /workspaces/:id/agent-templates | Discover registered versions and current configuration dependencies |
| GET | /workspaces/:id/agent-templates/:templateId/versions/:version | Inspect an exact template under current workspace authority |
| POST | /workspaces/:id/agent-templates/validate | Validate bounded inputs against an exact template version and simulation generation |
| POST | /workspaces/:id/agent-profiles | Publish a profile proposal or re-resolve a template request with version and revision checks |
| GET, PATCH | /agents/:id | profile |
| GET, POST | /workspaces/:id/skills | skills |
| POST | /workspaces/:id/skill-authoring | Open a private session for the current profile version and generation, optionally revising an exact owned skill |
| GET | /workspaces/:id/skill-authoring/:sessionId | Read the current authorised draft, revision and publication receipt |
| POST | /workspaces/:id/skill-authoring/:sessionId | Apply one bounded revision-checked answer, confirmation, generation, edit, validation, publication or discard |
| GET | /workspaces/:id/tools | tool registry |
| POST | /agent-executions | start execution |
| GET | /agent-executions/:id | execution state |
| GET | /agent-executions/:id/events | SSE/replay |
| POST | /agent-executions/:id/cancel | cancellation |
| GET, POST | /workspaces/:id/triggers | triggers |
| GET | /workspaces/:id/artifacts | artifacts |
| GET | /artifacts/:id | artifact version |
| POST | /workspaces/:id/artifacts/:artifactId/versions/:version/export | Authorise and audit an exact immutable report download for the requested generation and format |
| GET, POST | /workspaces/:id/policies | policies |
| GET | /workspaces/:id/approvals | pending approvals |
| POST | /approvals/:id/decision | approve/deny |
| GET | /workspaces/:id/audit-events | audit |
| GET, POST | /workspaces/:id/evaluations/datasets | immutable evaluation datasets |
| PUT | /workspaces/:id/evaluations/datasets/:datasetId | create a new immutable dataset version |
| GET | /workspaces/:id/evaluations/datasets/:datasetId/versions | inspect accessible dataset versions |
| GET, POST | /workspaces/:id/evaluations/runs | version-pinned runs and run history |
| GET | /evaluations/:id | results |

Inventory is a target, not a requirement to implement all routes in milestone 0. Define each route before its feature. All resource IDs resolved server-side to workspace and checked against principal. Error envelope `{code,message,requestId,details?}`; 400 invalid, 401 unauthenticated, 403 forbidden, 404 missing/concealed, 409 conflict, 429 rate limited, 503 unavailable. Mutations use revision checks where concurrent edits matter; execution start and approval support idempotency. Never trust caller-supplied identity.
## Execution protocol
POST returns 202 with executionId and status. States queued/running/awaiting_approval/completed/failed/cancelled. SSE event envelope: executionId, sequence, eventId, timestamp, type, payload; discriminated Zod union for node started/finished, tool requested/result, approval required/resolved, output delta, terminal status. Resume via Last-Event-ID or cursor; deduplicate by sequence; authorised replay. Use separate SSE contract and tests if REST tooling cannot express streaming. No raw chain-of-thought or secrets in events.
Interactive and generic execution creation accept an optional `expectedProfileVersionId`. A mismatched pinned version returns HTTP 409 before enqueue, including on idempotent recovery. Callers that omit the field retain current-version admission. [Builder execution and recovery](../docs/milestone-5/m5.07-no-code-agent-builder.md)

Authoring test runs also supply optional `expectedPersonalSkill` and `expectedGeneration` preconditions on the existing execution endpoint. A mismatch prevents admission. Session routes use CSRF-protected mutations and private, uncached responses in both HTTP transports. [Contracts and publication recovery](../docs/milestone-5/m5.08-ai-assisted-skill-authoring.md)

## Resource Group and migration contracts

The workspace connector contract supplies a filtered group library, revisioned group changes, migration assessment, inspection and a conditional decision. Exact member DTOs discriminate provider, kind and region. Mutations require generation and CSRF. Inspection requires the original session and current workspace management authority. Both transports validate the same response and check authority again before disclosure. [M5.9 operations](../docs/milestone-5/m5.09-connector-management-extensions.md#shared-transport-and-limits)

## Change policy
Same PR updates schema, client, handlers, fixtures, route and tests. Generate OpenAPI in CI and detect breaking changes. Explicitly track unsupported mode capabilities; no silent success. API client uses TanStack Query with stable query keys, invalidation after mutations and typed error mapping.

## Simulation controls

The canonical demo contracts share the request executor between Fastify and MSW. Scenario discovery returns the current generation, revision, operational UTC time, supported faults and manifests. Every mutation compares both generation and revision. Live-compatible hosts register business routes independently. [Scenario Lab contracts](../packages/contracts/src/scenario-lab.ts)
