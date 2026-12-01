# API contract parity

The canonical operation inventory and status schemas are in
`packages/contracts/src/index.ts`; generated OpenAPI is
`packages/contracts/openapi.json`. The shared HTTP scenarios in
`apps/api/src/server.test.ts` run against MSW and Fastify and validate each
response against the schema registered for its actual status.

| Operations | Successful statuses exercised in both modes |
|---|---|
| Health | 200 |
| Login, current user, change password | 200 |
| Logout | 204 |
| List and retrieve agents | 200 |
| Agent catalog, knowledge options, profile detail, validation, immutable profile/skill publication, lifecycle and personal selection | 200 |
| Exact template discovery, version inspection, validation and template-based profile publication | 200 |
| Create agent | 201 |
| Start a Lambda investigation and retrieve its protected report | 202, 200 |
| Reset demo | 204 |
| List demo scenarios | 200 |
| Load demo scenario | 204 |
| List, retrieve, update and archive workspaces | 200 |
| Create workspace | 201 |
| List members | 200 |
| Add member | 201 |
| Update and remove member | 204 |
| List, retrieve and update organisation users | 200 |
| Revoke user sessions | 204 |
| Reset user credentials | 200 |
| Retrieve role permissions and resource grants | 200 |
| Create and remove resource grants | 201, 204 |
| Evaluate resource access | 200 |
| Governance overview and audit-event list/detail | 200 |
| List eligible tool policies, create and replace a policy | 200, 201, 200 |
| List redacted tool policy lifecycle records and retire a policy by expected revision | 200, 200 |
| List human approvals, retrieve protected detail with the trusted operation preview and request description, and resolve an approval or denial | 200 |
| Retry failed publication indexing | 200 |
| Search knowledge with diagnostics and evidence availability | 200 |
| Resolve exact historical citations | 200 |
| Knowledge freshness overview | 200 |
| Evaluation datasets, versions and runs | 200, 201 |

The contract coverage assertion fails if a declared operation lacks a shared
suite entry. The suite also exercises authentication and CSRF failures, denied
access, missing resources, conflicts, malformed JSON, body limits and media
types. Shared tests cover session expiry, unauthorized membership changes,
cookie protections, and credential and session-secret redaction. Secure-cookie
formatting is tested separately; the local simulated server runs over HTTP.
Playwright exercises workspace creation, existing-user membership, editor and
viewer permissions, workspace switching, resource denial and audit inspection
in both modes. Scenario
listing and loading require an organisation owner. Loading and resetting
restore ephemeral state, invalidate sessions and retain persistent identities
and ownership audit events. User management and organisation-wide audit queries require an
active organisation owner. Workspace owners may list and retrieve audit events
only with an authorised workspace scope; detail queries also enforce that scope.
Workspace listings include membership, administration, resource eligibility and
effective workspace-level permissions; resource decisions remain separate.
Resource grant management requires an active
workspace owner membership, including for organisation owners.

Both transports validate tool policy lifecycle responses against the canonical strict DTOs. When a target member leaves the workspace, detailed listing omits the restricted policy and the owner receives only its ID, revision, status, effect and selector availability through the lifecycle list. Retirement returns its ID, advanced revision and retired status. Shared cases exercise CSRF, roles, workspace isolation, stale revisions and logout during the mutation.

The M4.2 HTTP suite seeds a trusted, unadmitted ledger intent through a real simulated worker. Fastify and MSW serve the same canonical list, detail and resolution requests. The suite checks independent reviewer eligibility, current session, trusted origin, CSRF, stale revisions, equivalent and conflicting retries, scope, redaction and exclusive expiry at commit. Both modes reject logout and credential rotation injected between preparation and the write.

The shared publication journey exercises indexing failure, retry and retrieval
continuity against both browser mock and simulated HTTP transports. Dedicated
shared scenarios also cover historical citation continuity across replacement
publications, grant-expiry-driven diagnostics changes, reviewer provenance
invalidation at publish time, evaluation history inspection after replacement
or revocation, and the deterministic source-aware freshness overview. The
canonical connector resource schema includes synthetic Confluence `page` and
`page-tree` kinds; demo-runtime and browser E2E regressions verify their
distinct explicit share boundaries and stable source identifiers in both modes.

The shared investigation scenario verifies session and CSRF enforcement, safe identity and
workspace isolation, idempotent starts, conflicting input and protected report reads.
Fastify executes the simulated LangGraph investigation. Browser mock returns a labelled
synthetic replay through the same report contract.

The Knowledge Assistant scenario exercises the authenticated knowledge-question start and protected answer
routes in both transports. The shared tests cover principal and workspace isolation, CSRF, graph-specific
result routes and start-key conflicts. Fastify returns actual cited graph evidence. MSW labels its
single-turn response as a browser replay and returns an empty evidence registry.

The management scenarios publish and inspect versioned profiles, update the current pointer, change availability and select scoped skills. They check current membership, viewer denials and cross-organisation isolation through the same strict contracts.

Profile detail returns shared readiness and the authenticated caller's effective readiness, saved selection and selection revision. The common Fastify/MSW scenario checks a viewer, a compatible personal pin, a stale clear and a successful revision-checked clear through the canonical configuration and selection operations. Both Playwright projects also cover a saved preference becoming incompatible after profile publication.

Both transports return typed errors and prevent caching API responses. The body
limit is 1 MiB. Browser mock cookies and state are only a simulation; the
simulated backend uses HTTP-only session cookies and a local identity file.
Browser mock ownership persistence lasts only until the page is reloaded.

### M4.4 synthetic Jira Tasks

Both transports expose the strict Jira Task start input, informed approval preview and `getJiraTaskResult` read. Fastify returns the independently approved, observed issue to its initiating principal under current access. Browser mock has no registered write provider and declines the start. The shared HTTP test covers CSRF, identity, workspace scope, a premature result read, independent resolution and the synthetic provider identity. [Execution and evidence](milestone-4/m4.04-safe-write-execution.md) · [Shared HTTP tests](../apps/api/src/server.test.ts)

### M4.3 approval interruption and resumption

Start, waiting summary, eligible approval list/detail, resolution, cancellation, history, events and protected result reads use the shared authenticated contracts. Only simulated Fastify runs the compiled graph and issues governed reads. The mock project continues to label its replay; the native Playwright cases run in simulated mode. An execution stream carries safe status and event names. Reading the operation preview requires a separate authorised detail request. [Integration and failure matrix](milestone-4/m4.03-approval-interruption-resumption.md) · [Browser journeys](../apps/web/tests/approval-resumption.spec.ts)

### M4.2 protected approval detail

The shared Fastify and MSW regression checks the canonical preview and trusted request description for both the requester and eligible reviewer. List responses include only summary fields. An ineligible viewer receives a generic 404 on detail and resolution. Both transports reject a supplied preview or request description in a resolution body and enforce the same revision, session and CSRF rules. [Shared HTTP tests](../apps/api/src/human-approval-http.test.ts)

### M3.13 execution observation

Both transports use the canonical start, history, replay, original-question and cancellation operations. The simulated Fastify API additionally negotiates SSE on the event route. Browser mock reads the same bounded JSON pages and renders labelled replay results. The compiled graph and protected provider evidence run in the simulated API. See the [execution contract and acceptance evidence](milestone-3/m3.13-agent-execution-experience.md).
