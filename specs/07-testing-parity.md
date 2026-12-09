# Testing and parity specification
Vitest unit and shared adapter suites, Playwright E2E, MSW network tests, generated OpenAPI checks. CI without cloud credentials through simulated release. Test actual API status/body against Zod for success and errors; verify route coverage by mode and contract operation ID. Browser-only unsupported operations explicitly listed; production deferred adapters tracked and block production release. No silent skips.
## Suites
- Schema/fixture validation and API breaking-change diff.
- Domain rules and permission matrix, including cross-workspace ID guessing.
- Repository contract suite run against memory and MongoDB once implemented: CRUD, uniqueness, pagination, concurrency, deletion, scoping.
- Tool/model adapter conformance: schemas, failures, timeout, cancellation, structured calls.
- Graph tests: actual nodes/edges, loop budgets, checkpoint resume, approval denial and idempotent writes.
- HTTP parity: same requests against MSW and simulated server for supported routes; real server same suite later.
- SSE: ordered replay, disconnect/reconnect, terminal event, access revocation, redaction.
- E2E: knowledge publish -> agent retrieve -> approval -> artifact -> audit; restricted user; failure/reset.
- Production adapter integration: container MongoDB, controlled AWS/live model tests; distinguish mocked retrieval and live relevance.
## CI gates
Install frozen lockfile, lint, typecheck, dependency boundaries, unit, contract, fixture, OpenAPI diff, graph, build, E2E browser and simulated. Fail unhandled MSW calls, external network in offline suite, secrets in fixtures, production import of mock modules. Publish test reports and parity matrix. Production gate requires all mandatory real adapters, integration/security tests and deployment checks. No coverage percentage alone establishes correctness.

## Temporary pilot validation

[ENG-002](../docs/engineering/eng-002-temporary-accelerated-pilot-delivery.md) defines the owner-authorized, time-limited deferral of routine hosted checks for eligible packages. Record deferral explicitly, retain applicable targeted local and security evidence, and complete independent review before authorized integration. Restore standard ENG-001 validation at the start of M7.8 and complete full exact-candidate validation before pilot acceptance.
