# QA-SEC-003 — Protected provider and deployment acceptance boundary

## Metadata

- Test ID: QA-SEC-003
- Feature: Secret management
- Priority: P0
- Runtime: Live-gated
- Implementation status: Blocked
- Persona: Unavailable in QA ([login and roles](../../fixtures/personas.md))
- Workspace: Unavailable in QA ([seeded workspaces](../../fixtures/workspaces.md))
- Scenario: Unavailable
- Required fixture: Separately approved provider compatibility and deployment evidence
- Estimated manual effort: Unavailable
- Related specification: [Secret management specification](../../../specs/16-mongodb-secret-provider.md)
- Related automated tests: [authority.integration.ts](../../../apps/credential-worker/test/authority.integration.ts)

## Objective

Track the acceptance boundary for external dispatch and protected custody.

## Preconditions

This case is outside the supported manual runtime. See Known limitations.

## Test data

Use the evidence gates in [Known issues](../../KNOWN-ISSUES.md).

## Steps and expected results

No manual steps are available at the current baseline. Record the applicable limitation in the run report.

## Negative verification

Local synthetic passes cannot close the open gate.

## Evidence to capture

Record the linked open finding or gate in the run report.

## Cleanup

No application state changes.

## Known limitations

Controlled AWS/GitHub acceptance, Atlassian activation/refresh and protected isolation have separate evidence requirements.

## Execution status

Not run.
