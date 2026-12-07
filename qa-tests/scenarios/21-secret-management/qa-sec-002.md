# QA-SEC-002 — Exercise disposable durable credential custody integration

## Metadata

- Test ID: QA-SEC-002
- Feature: Secret management
- Priority: P0
- Runtime: [Durable local](../../environments/durable-local.md), API-only
- Implementation status: Executable
- Persona: Disposable integration identities ([login and roles](../../fixtures/personas.md))
- Workspace: Fixture-scoped generated workspaces ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Credential worker integration
- Required fixture: Isolated local stack as defined in the [secret foundation](../../../docs/milestone-6/m6.11a-secret-management-foundation.md) and [CI](../../../.github/workflows/ci.yml)
- Estimated manual effort: 15 minutes
- Related specification: [Secret management specification](../../../specs/16-mongodb-secret-provider.md)
- Related automated tests: [credential.integration.ts](../../../apps/credential-worker/test/credential.integration.ts)

## Objective

Verify credential lifecycle and boundary assertions through the maintained integration fixture.

## Preconditions

Use the disposable integration environment and fixture in Metadata before running the suite.

## Test data

Use the suite's generated synthetic material and loopback/container fixture only.

## Steps and expected results

| Step | User action | Expected result |
|---|---|---|
| 1 | Start the disposable credential services following the [durable guide](../../environments/durable-local.md) and linked CI recipe. | The local credential stack reports healthy services. |
| 2 | Run `pnpm test:secrets:integration` against that stack and record the suite's exit status and assertions. | The fixture checks durable version metadata, protected storage behavior and denied cross-scope reads. |
| 3 | Run the documented `pnpm test:secrets:isolation` only if the local Linux isolation fixtures and separate roles are available. | The isolation suite verifies the local test boundary and reports any missing prerequisites explicitly. |

## Negative verification

Use only safe test output. A missing selected-provider compatibility receipt remains a live gate.

## Evidence to capture

Capture command, candidate SHA and sanitized suite outcome.

## Cleanup

Stop only this disposable Compose project following its runbook. Preserve sanitized results outside Git.

## Known limitations

No unified browser secret-custody workflow for the protected deployment.

## Execution status

Not run.
